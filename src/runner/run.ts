import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Harness, RunMcpServer } from '../config/schema.js';
import { projectBrowser } from '../http/browser-usage.js';
import { nodeBin } from '../util/node-bin.js';
import { asUser, type RunAs, readableBy, signalGroup } from './as-user.js';
import { parseStreamLine, type RateLimit, type StreamEvent, type TokenUsage } from './stream.js';

export interface RunOptions {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  /**
   * Appended to Claude's system prompt. It goes in a file (`--append-system-prompt-file`), never on
   * the command line, where it would fill sudo's log on every run and show in `ps`.
   */
  systemPrompt?: string;
  timeoutMs: number;
  /** How long a process the CLI left behind may hold its pipes after it exits (default 10 s; tests). */
  exitGraceMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: StreamEvent) => void;
  /** Run as another OS user (host `claude.runAs`). */
  runAs?: RunAs;
  /**
   * The session's own user (`SessionRow.runAs`): host `claude.chatRunAs`, instead of `runAs`. The
   * host's runner accepts no other name.
   */
  user?: string;
  /** What the run is for, so Command can show it live (src/live/activity.ts). */
  label?: RunLabel;
  /** The CLI to run (default `claude`); `args` must come from that harness's builder. */
  harness?: Harness;
  /** `agy` runs: tara's MCP config (from the bridge) and session-only settings (permissions). */
  agy?: { mcpConfig?: string; settings?: object };
  /** The job's own MCP servers (`${VAR}` already replaced), next to tara's. */
  mcpServers?: Record<string, RunMcpServer>;
  /** A CLI operation that is not a turn (`--rewind-files`): it writes no result, and exit code 0 is ok. */
  standalone?: boolean;
}

/** What a run is for. Runs without one (e.g. learning after a session) aren't shown on Command. */
export interface RunLabel {
  project: string;
  /** `learn`: the follow-up turn after a run that improves its skill (`selfImprove`). */
  kind: 'chat' | 'job' | 'ask' | 'learn';
  /** One short line: the message, the job's name, the question. */
  title: string;
  /** The thread it works in. */
  thread?: { channel: string; ts: string };
  jobId?: string;
}

export type RunStatus = 'ok' | 'error' | 'timeout' | 'limit' | 'aborted' | 'over-budget';

export interface RunOutcome {
  status: RunStatus;
  text: string;
  sessionId?: string;
  model?: string;
  costUsd?: number;
  durationMs: number;
  numTurns?: number;
  toolCalls: number;
  usage?: TokenUsage;
  /** The session's context size when the run ended (tokens of its last model call), when the CLI says. */
  contextTokens?: number;
  rateLimit?: RateLimit;
  permissionDenials: string[];
  error?: string;
}

export type Runner = (options: RunOptions) => Promise<RunOutcome>;

const KILL_GRACE_MS = 5_000;
/**
 * After the CLI exits, how long what it left in its process group (a browser, an MCP server) may keep
 * its output pipes open before the group is killed and the pipes closed, so the run can end.
 */
const EXIT_GRACE_MS = 10_000;
const STDERR_TAIL = 4_000;
const LIMIT_TEXT = /usage limit|rate limit|out of extra usage/i;

/** Writes the system prompt where only this process and the run's user can read it (`readableBy`); removed after the run. */
function systemPromptFile(text: string, runAs: RunAs | undefined): { file: string; dispose: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'tara-prompt-'));
  const file = path.join(dir, 'system-prompt.md');
  writeFileSync(file, text, { mode: 0o600 });
  if (runAs) {
    readableBy(dir, runAs, true);
    readableBy(file, runAs);
  }
  return { file, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Whether `runAs` can read a run's files (system prompt, MCP config) as tara-agent writes them: a probe
 * file made the same way, read through sudo as that user. Undefined when it can, else why not. Without
 * this, a wrong TMPDIR or group showed only as every run failing with EACCES on its prompt file.
 */
export async function probeRunFiles(runAs: RunAs): Promise<string | undefined> {
  let probe: { file: string; dispose: () => void } | undefined;
  try {
    probe = systemPromptFile('probe', runAs);
    const file = probe.file;
    return await new Promise((resolve) =>
      execFile('sudo', ['-n', '-u', runAs.user, '/bin/test', '-r', file], (err) =>
        resolve(
          err ? `${runAs.user} can't read run files in ${path.dirname(path.dirname(file))}` : undefined,
        ),
      ),
    );
  } catch (err) {
    return `can't write run files for ${runAs.user}: ${(err as Error).message}`;
  } finally {
    probe?.dispose();
  }
}

/** Adds flags before `--allowedTools`, which is variadic and must stay last. */
function beforeAllowedTools(args: string[], flag: string[]): string[] {
  const at = args.indexOf('--allowedTools');
  return at === -1 ? [...args, ...flag] : [...args.slice(0, at), ...flag, ...args.slice(at)];
}

/**
 * Writes the run's own MCP servers (the job's and the project's remote ones) to their own config file for
 * `--mcp-config` (variadic: the file goes right after tara's config when there is one). Mode like the
 * system prompt file (it may hold a remote server's token); removed after the run.
 */
function withMcpServers(
  args: string[],
  servers: Record<string, RunMcpServer>,
  runAs: RunAs | undefined,
): { args: string[]; dispose: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'tara-mcp-job-'));
  const file = path.join(dir, 'mcp.json');
  writeFileSync(file, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
  if (runAs) {
    readableBy(dir, runAs, true);
    readableBy(file, runAs);
  }
  const at = args.indexOf('--mcp-config');
  const next =
    at === -1
      ? beforeAllowedTools(args, ['--mcp-config', file])
      : [...args.slice(0, at + 2), file, ...args.slice(at + 2)];
  return { args: next, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

export interface CliExit {
  code: number | null;
  stderr: string;
  stopReason?: 'timeout' | 'aborted';
  spawnError?: Error;
}

/**
 * Starts a CLI in its own process group (so a timeout also stops whatever it started: shells, MCP
 * servers), feeds `stdin`, hands each stdout line to `onLine` and resolves when it exits. Never rejects.
 */
export function spawnCli(
  options: RunOptions,
  args: string[],
  stdin: string,
  onLine: (line: string) => void,
): Promise<CliExit> {
  return new Promise((resolve) => {
    let stderr = '';
    let stopReason: CliExit['stopReason'];
    let spawnError: Error | undefined;
    // The Claude token file (env.ts): read here and written to the CLI's fd 3, never passed as a value.
    // A pipe, not the open file: the CLI (2.1.334, macOS) reads no token from a file descriptor.
    const { TARA_CLAUDE_OAUTH_TOKEN_FILE: tokenFile, ...env } = options.env;
    let token: string | undefined;
    if (tokenFile && (options.harness ?? 'claude') === 'claude') {
      try {
        token = readFileSync(tokenFile, 'utf8').trim();
        env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR = '3';
      } catch (err) {
        stderr = `Can't read the Claude token file ${tokenFile}: ${(err as Error).message}\n`;
      }
    }
    const cmd = options.runAs
      ? asUser(options.bin, args, env, options.runAs, token !== undefined)
      : { bin: options.bin, args, env };
    const child = spawn(cmd.bin, cmd.args, {
      cwd: options.cwd,
      env: cmd.env,
      stdio: token === undefined ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', 'pipe'],
      detached: true,
    }) as ChildProcessWithoutNullStreams;
    if (token !== undefined) {
      const tokenPipe = child.stdio[3] as Writable | null;
      tokenPipe?.on('error', () => {}); // CLI exiting early closes it; the exit handler reports it.
      tokenPipe?.end(token);
    }

    // The whole group, even once the CLI itself has exited: what it started may still be running.
    let closed = false;
    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined || closed) return;
      signalGroup(child.pid, signal, options.runAs);
    };
    const stop = (reason: 'timeout' | 'aborted') => {
      stopReason ??= reason;
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS).unref();
    };

    const timer = setTimeout(() => stop('timeout'), options.timeoutMs);
    const onAbort = () => stop('aborted');
    if (options.signal?.aborted) onAbort();
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      spawnError = err;
    });
    child.stdin.on('error', () => {}); // CLI exiting early closes stdin; the exit handler reports it.
    child.stdin.end(stdin);

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });
    createInterface({ input: child.stdout }).on('line', onLine);

    // A process the CLI left behind can hold stdout open, and then 'close' never comes: the run would
    // hang (holding its thread, job slot and locks) even past its timeout. Give it a moment after the
    // CLI exits, then end the group and close the pipes ourselves.
    let leftover: NodeJS.Timeout | undefined;
    child.on('exit', () => {
      leftover = setTimeout(() => {
        killGroup('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
      }, options.exitGraceMs ?? EXIT_GRACE_MS);
      leftover.unref();
    });

    child.on('close', (code) => {
      closed = true;
      clearTimeout(timer);
      clearTimeout(leftover);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stderr, stopReason, spawnError });
    });
  });
}

/** Hands an event to the run's listener; a failing listener must not break the run. */
export function emit(options: RunOptions, event: StreamEvent): void {
  try {
    options.onEvent?.(event);
  } catch {}
}

/** Runs one headless `claude -p` turn and resolves when the process exits. Never rejects. */
/** The own-tabs hook script, built next to this file (dist/hooks/own-tabs.js). */
export const OWN_TABS_HOOK = fileURLToPath(new URL('../hooks/own-tabs.js', import.meta.url));

/**
 * `--settings` with the own-tabs hook on the repo's browser MCP servers (its `.mcp.json`), or undefined
 * when it has none. Settings from a flag add to the user's and project's own, hooks included.
 */
export function ownTabsSettings(cwd: string): string | undefined {
  const { servers } = projectBrowser(cwd);
  if (servers.length === 0) return undefined;
  const names = servers.map((s) => s.replace(/[^\w-]/g, '')).join('|');
  const hook = [{ type: 'command', command: `"${nodeBin()}" "${OWN_TABS_HOOK}"`, timeout: 10 }];
  const matcher = `mcp__(${names})__.*`;
  // The vault's sign-in tab, when vault_sign_in hands it over at a code step, becomes the run's too.
  const handOver = { matcher: 'mcp__tara__vault_sign_in', hooks: hook };
  return JSON.stringify({
    hooks: { PreToolUse: [{ matcher, hooks: hook }], PostToolUse: [{ matcher, hooks: hook }, handOver] },
  });
}

/** The name of tara's own MCP server in a run's MCP config (`Bridge.open`). */
export const TARA_MCP = 'tara';
export const TARA_MCP_FAILED =
  "tara's MCP server failed to start, so this run could not ask you anything (cards, questions, permission prompts) and was stopped before it did anything. Usually the run user can't start `node` or read the run's MCP config: see tara-agent's log.";

export const runClaude: Runner = async (options) => {
  const started = Date.now();
  let result: Extract<StreamEvent, { kind: 'result' }> | undefined;
  let init: Extract<StreamEvent, { kind: 'init' }> | undefined;
  let rateLimit: RateLimit | undefined;
  let contextTokens: number | undefined;
  let toolCalls = 0;
  /**
   * tara's own MCP server (the bridge's `tara`) failed to start: without it the run can't ask a person
   * (cards, questions, permission prompts), so it must not go on and act unasked. Stopped at once,
   * before any tool call, with a reason that says where to look.
   */
  let taraMissing = false;
  const stopOnMissingTara = new AbortController();

  const prompt = options.systemPrompt ? systemPromptFile(options.systemPrompt, options.runAs) : undefined;
  const servers =
    options.mcpServers && Object.keys(options.mcpServers).length
      ? withMcpServers(options.args, options.mcpServers, options.runAs)
      : undefined;
  const base = servers?.args ?? options.args;
  const withPrompt = prompt ? beforeAllowedTools(base, ['--append-system-prompt-file', prompt.file]) : base;
  // A shared browser: keep this run on its own tabs (hooks/own-tabs.ts), whoever else uses it.
  const tabHooks = ownTabsSettings(options.cwd);
  const args = tabHooks ? beforeAllowedTools(withPrompt, ['--settings', tabHooks]) : withPrompt;
  // Snapshots of files before Claude edits them, so an edited message can also put the files back
  // (`--rewind-files`, runner/args.ts): headless runs keep none unless asked.
  const env = {
    ...options.env,
    CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: '1',
    ...(tabHooks && { TARA_RUN_NONCE: randomUUID() }),
  };
  const signal = options.signal
    ? AbortSignal.any([options.signal, stopOnMissingTara.signal])
    : stopOnMissingTara.signal;
  const exit = await spawnCli({ ...options, env, signal }, args, options.prompt, (line) => {
    for (const event of parseStreamLine(line)) {
      if (event.kind === 'init') {
        init = event;
        if (event.failedMcp?.includes(TARA_MCP) && toolCalls === 0) {
          taraMissing = true;
          stopOnMissingTara.abort();
        }
      } else if (event.kind === 'tool') toolCalls++;
      else if (event.kind === 'rate_limit') rateLimit = event.rateLimit;
      else if (event.kind === 'context') contextTokens = event.tokens;
      else if (event.kind === 'result') result = event;
      emit(options, event);
    }
  }).finally(() => {
    prompt?.dispose();
    servers?.dispose();
  });

  const outcome = {
    text: result?.text ?? '',
    sessionId: result?.sessionId || init?.sessionId,
    model: init?.model,
    costUsd: result?.costUsd,
    durationMs: Date.now() - started,
    numTurns: result?.numTurns,
    toolCalls,
    usage: result?.usage,
    contextTokens,
    rateLimit,
    permissionDenials: result?.permissionDenials ?? [],
  };

  let status: RunStatus;
  let error: string | undefined;
  if (exit.spawnError) {
    status = 'error';
    error =
      (exit.spawnError as NodeJS.ErrnoException).code === 'ENOENT'
        ? `Claude Code CLI not found ("${options.bin}"). Install it and log in as this user.`
        : exit.spawnError.message;
  } else if (taraMissing && !options.signal?.aborted) {
    status = 'error';
    error = TARA_MCP_FAILED;
  } else if (exit.stopReason) {
    status = exit.stopReason;
  } else if (
    // A turn that finished cleanly is done, whatever the limit event said (with extra usage on, the CLI can
    // report `rejected` and still finish): as `limit` it would hold every job and run this one again.
    (rateLimit?.status === 'rejected' && !(exit.code === 0 && result && !result.isError)) ||
    (result?.isError && LIMIT_TEXT.test(result.text))
  ) {
    status = 'limit';
    error = result?.text || 'Claude usage limit reached';
  } else if (result?.subtype === 'error_max_budget_usd') {
    // The job's `budgetUsd` (--max-budget-usd): the CLI stopped between turns.
    status = 'over-budget';
    error = `Stopped at its budget: $${(result.costUsd ?? 0).toFixed(2)} spent`;
  } else if (exit.code === 0 && ((result && !result.isError) || options.standalone)) {
    status = 'ok';
  } else {
    status = 'error';
    error = result?.isError
      ? result.text || result.subtype
      : exit.stderr.trim() || `claude exited with code ${exit.code}`;
  }
  return { ...outcome, status, error };
};
