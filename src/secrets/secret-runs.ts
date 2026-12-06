import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { parseStatus } from '../code/repo.js';
import type { HostConfig, Project } from '../config/schema.js';
import { signalGroup } from '../runner/as-user.js';
import { nodeBin } from '../util/node-bin.js';

/**
 * Secret runs (host `secretRuns`): commands a chat run may start with secrets it never sees, like a dev
 * server that needs the production env. tara-agent keeps the values in a file only its own user reads,
 * a person approves each command on a card that lists the files changed since the last commit, and the
 * command runs as a separate user with only its listed keys. The values reach it through a pipe (never a
 * command line, which `ps` shows to every user), and every value is hidden in what the run reads back.
 * Scheduled jobs never get it. See docs/security.md "Secret runs".
 */

export const SECRET_RUN_KIND = 'secret-run';
/** The card option that also lets this session run the same command again without a card. */
export const SECRET_ALLOW_OPTION = 'Run it, and allow it again this session';
/** The card field a person types a value into (Approvals page only). */
export const SECRET_INPUT_FIELD = 'secret-input';
/** The card field with the code's fingerprint when the card was made (hidden on the page). */
export const SECRET_FINGERPRINT_FIELD = 'fingerprint';

type SecretRunsConfig = NonNullable<HostConfig['secretRuns']>;
type CommandConfig = SecretRunsConfig['projects'][string]['commands'][string];

export interface SecretCommandInfo {
  id: string;
  description: string;
  args: string[];
  /** What a person types on the card, when the command takes a value. */
  input?: string;
  background: boolean;
}

export interface SecretPlan {
  project: string;
  id: string;
  description: string;
  argv: string[];
  /** The command as one line, for cards. */
  command: string;
  cwd: string;
  keys: string[];
  input?: { name: string; label: string };
  background: boolean;
  timeoutMs: number;
  env: Record<string, string>;
}

export interface SecretRunResult {
  /** Run id, for `secret_run_output` and `secret_run_stop`. */
  id: string;
  command: string;
  ok: boolean;
  /** Still running (a background command once it started). */
  running: boolean;
  exitCode: number | null;
  /** The end of stdout and stderr, every secret value replaced by its name. */
  output: string;
}

export class SecretRunError extends Error {}

interface Running {
  id: string;
  plan: SecretPlan;
  child: ChildProcess;
  /** Raw output (secrets included); masked whenever it is read. */
  buffer: string;
  values: Record<string, string>;
  exitCode: number | null;
  done: boolean;
  startedAt: number;
}

export interface Launch {
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface SecretRunsOptions {
  log: { info(m: string): void; warn(m: string): void };
  now?: () => number;
  newId?: () => string;
  /**
   * How the helper starts as the command's user. Default: sudo, keeping fd 3 open (the values) and
   * passing only plain settings on the command line. Tests start it directly.
   */
  launch?: (helperArgv: string[], plainEnv: Record<string, string>) => Launch;
  /** Started background commands report back after this long (or when they exit). */
  startupMs?: number;
}

const BUFFER_MAX = 400_000;
const OUTPUT_MAX = 6_000;
const GRANT_MS = 12 * 3_600_000;
const DEFAULT_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
/**
 * Runs as the command's user: reads the values from fd 3 (a pipe), closes it, starts the command with
 * them and passes signals and the exit code on. Short enough for `node -e`, so no file of its own.
 */
export const SECRET_EXEC = [
  "const fs=require('fs'),{spawn}=require('child_process');",
  "let v={};try{v=JSON.parse(fs.readFileSync(3,'utf8')||'{}')}finally{try{fs.closeSync(3)}catch{}}",
  'const [cmd,...a]=process.argv.slice(1);',
  "const c=spawn(cmd,a,{stdio:'inherit',env:{...process.env,...v}});",
  "for(const s of ['SIGTERM','SIGINT','SIGHUP'])process.on(s,()=>c.kill(s));",
  "c.on('error',e=>{console.error('could not start '+cmd+': '+e.message);process.exit(127)});",
  "c.on('exit',(code,sig)=>process.exit(code??(sig?128:1)));",
].join('');
const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** `KEY=value` lines (optional `export`, quotes, comments) → values. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    let v = (m[2] ?? '').trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1] as string] = v;
  }
  return out;
}

/** Every value (and its base64 and URL-encoded forms) becomes `[NAME]`. Values under 4 characters are left. */
export function maskSecrets(text: string, values: Record<string, string>): string {
  const pairs: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(values)) {
    if (value.length < 4) continue;
    for (const form of new Set([value, Buffer.from(value).toString('base64'), encodeURIComponent(value)]))
      pairs.push([form, `[${name}]`]);
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  let out = text;
  for (const [form, label] of pairs) out = out.split(form).join(label);
  return out;
}

export class SecretRuns {
  private readonly runs = new Map<string, Running>();
  private readonly grants = new Map<string, { until: number; fingerprint: string }>();
  private readonly now: () => number;
  private n = 0;
  /** The last foreground run of each project: the next one waits for it. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(
    private readonly cfg: SecretRunsConfig,
    private readonly projects: Project[],
    private readonly opts: SecretRunsOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  /** The OS user commands run as. */
  get user(): string {
    return this.cfg.user;
  }

  /** Whether a project has any command. */
  has(project: string): boolean {
    return Object.keys(this.cfg.projects[project]?.commands ?? {}).length > 0;
  }

  /** What a project's runs may start, for the tool's description. */
  commands(project: string): SecretCommandInfo[] {
    return Object.entries(this.cfg.projects[project]?.commands ?? {}).map(([id, c]) => ({
      id,
      description: c.description,
      args: Object.keys(c.args),
      input: c.input?.label,
      background: c.background,
    }));
  }

  /** Checks a request against the allowlist; throws with the reason when it doesn't fit. */
  plan(project: string, id: string, args: Record<string, string> = {}): SecretPlan {
    const p = this.cfg.projects[project];
    if (!p) throw new SecretRunError(`No commands with secrets for project "${project}"`);
    const c: CommandConfig | undefined = p.commands[id];
    if (!c) throw new SecretRunError(`No command "${id}" (have: ${Object.keys(p.commands).join(', ')})`);
    for (const name of Object.keys(args))
      if (!(name in c.args)) throw new SecretRunError(`"${id}" takes no argument "${name}"`);
    for (const [name, pattern] of Object.entries(c.args)) {
      const v = args[name];
      if (v === undefined) throw new SecretRunError(`"${id}" needs "${name}"`);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
      if (/[\u0000-\u001f\u007f]/.test(v) || v.includes('..'))
        throw new SecretRunError(`"${name}" has a control character or ".."`);
      if (!new RegExp(`^(?:${pattern})$`).test(v))
        throw new SecretRunError(`"${name}" does not match ${pattern}`);
    }
    const repo = this.projects.find((x) => x.config.name === project)?.dir;
    if (!repo) throw new SecretRunError(`Unknown project "${project}"`);
    const cwd = path.resolve(repo, c.cwd);
    if (cwd !== repo && !cwd.startsWith(`${repo}${path.sep}`))
      throw new SecretRunError(`cwd "${c.cwd}" is outside the repo`);
    const argv = c.run.map((part) => part.replace(/\{(\w+)\}/g, (_, name: string) => args[name] ?? ''));
    return {
      project,
      id,
      description: c.description,
      argv,
      command: argv.map(quote).join(' '),
      cwd,
      keys: c.keys,
      input: c.input,
      background: c.background,
      timeoutMs: c.timeoutMinutes * 60_000,
      env: c.env,
    };
  }

  /**
   * The code a command would run: files changed since the last commit (at most 40 listed) and a
   * fingerprint of HEAD plus every changed file's content. The fingerprint is taken again when a card
   * is approved, so code changed after the person saw the card (by this run or any other) stops it.
   */
  async changes(project: string): Promise<{ files: string[]; fingerprint: string }> {
    const repo = this.projects.find((x) => x.config.name === project)?.dir;
    if (!repo) throw new SecretRunError(`Unknown project "${project}"`);
    const git = (args: string[]) =>
      new Promise<string>((resolve, reject) =>
        execFile(
          'git',
          // tara-agent's user doesn't own the repo: trust this one repo for this call only (git
          // refuses "dubious ownership" otherwise), and never run its fsmonitor or hooks.
          [
            '-c',
            `safe.directory=${repo}`,
            '-c',
            'core.fsmonitor=false',
            '-c',
            'core.hooksPath=/dev/null',
            '-C',
            repo,
            ...args,
          ],
          {
            env: { PATH: process.env.PATH, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
            timeout: 30_000,
            maxBuffer: 16 << 20,
          },
          (err, stdout) =>
            err
              ? reject(new SecretRunError(`git ${args[0]} failed: ${err.message.split('\n')[0]}`))
              : resolve(String(stdout)),
        ),
      );
    const [head, status] = await Promise.all([
      git(['rev-parse', 'HEAD']).catch(() => 'no commit'),
      git(['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all']),
    ]);
    const entries = parseStatus(status).sort((a, b) => (a.path < b.path ? -1 : 1));
    const hash = createHash('sha256').update(head.trim());
    for (const e of entries) {
      hash.update(`\0${e.xy}\0${e.path}\0`);
      const file = path.join(repo, e.path);
      const st = await lstat(file).catch(() => undefined);
      if (!st) hash.update('missing');
      else if (st.isSymbolicLink()) hash.update(`link:${await readlink(file)}`);
      else if (st.isFile()) hash.update(await readFile(file));
      else hash.update(`type:${st.mode}`);
    }
    const all = entries.map((e) => `${e.xy.trim() || '?'} ${e.path}`);
    return {
      files: all.length > 40 ? [...all.slice(0, 40), `… and ${all.length - 40} more`] : all,
      fingerprint: hash.digest('hex'),
    };
  }

  /**
   * The session may start this command again without a card while the code stays as it was (until
   * tara-agent restarts, at most 12 h). Any change in the repo needs a new card.
   */
  allow(session: string, project: string, id: string, fingerprint: string): void {
    this.grants.set(`${session}|${project}|${id}`, { until: this.now() + GRANT_MS, fingerprint });
  }

  allowed(session: string, project: string, id: string, fingerprint: string): boolean {
    const g = this.grants.get(`${session}|${project}|${id}`);
    return g !== undefined && g.until > this.now() && g.fingerprint === fingerprint;
  }

  /**
   * Starts a command with its keys (and the value a person typed, for a command with `input`). A
   * foreground command is awaited; a background one returns once it started. One background run per
   * command at a time.
   */
  async start(
    project: string,
    id: string,
    args: Record<string, string>,
    input?: string,
  ): Promise<SecretRunResult> {
    const plan = this.plan(project, id, args);
    if (plan.background) return this.launch(project, id, args, input);
    // Foreground runs of a project go one at a time: two approved close together (an env change
    // each) would otherwise both edit the same file and restart the same server at once.
    const before = this.queues.get(project) ?? Promise.resolve();
    const run = before.then(() => this.launch(project, id, args, input));
    const settled = run.catch(() => {});
    this.queues.set(project, settled);
    void settled.then(() => {
      if (this.queues.get(project) === settled) this.queues.delete(project);
    });
    return run;
  }

  private async launch(
    project: string,
    id: string,
    args: Record<string, string>,
    input?: string,
  ): Promise<SecretRunResult> {
    const plan = this.plan(project, id, args);
    if (plan.background) {
      const live = [...this.runs.values()].find(
        (r) => !r.done && r.plan.project === project && r.plan.id === id,
      );
      if (live)
        return this.result(
          live,
          `Already running as ${live.id}: read it with secret_run_output, or stop it first.`,
        );
    }
    if (plan.input && !input) throw new SecretRunError(`"${id}" needs the value a person types on the card`);
    const values = this.values(project, plan.keys);
    if (plan.input && input) values[plan.input.name] = input;

    const plainEnv = {
      PATH: DEFAULT_PATH,
      HOME: this.cfg.home,
      // Its own temp folder (add-service-user.sh makes <home>/tmp), not the shared /tmp.
      TMPDIR: path.join(this.cfg.home, 'tmp'),
      USER: this.cfg.user,
      LOGNAME: this.cfg.user,
      ...plan.env,
    };
    const launch = (this.opts.launch ?? this.sudoLaunch)(
      [nodeBin(), '-e', SECRET_EXEC, '--', ...plan.argv],
      plainEnv,
    );
    const child = spawn(launch.bin, launch.args, {
      cwd: plan.cwd,
      env: launch.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    const runId =
      this.opts.newId?.() ?? `${plan.id}-${(++this.n).toString(36)}${this.now().toString(36).slice(-4)}`;
    const run: Running = {
      id: runId,
      plan,
      child,
      buffer: '',
      values,
      exitCode: null,
      done: false,
      startedAt: this.now(),
    };
    this.runs.set(runId, run);
    const take = (chunk: Buffer) => {
      run.buffer += chunk.toString('utf8');
      if (run.buffer.length > BUFFER_MAX) run.buffer = run.buffer.slice(-BUFFER_MAX);
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    const exited = new Promise<void>((resolve) => {
      child.on('error', (err) => {
        run.buffer += `\n(could not start: ${err.message})`;
        run.exitCode = -1;
        run.done = true;
        resolve();
      });
      child.on('close', (code, signal) => {
        run.exitCode = code ?? (signal ? 128 : -1);
        run.done = true;
        resolve();
      });
    });
    // The values go through the pipe on fd 3, then it closes; nothing else carries them.
    const pipe = child.stdio[3] as NodeJS.WritableStream | null;
    pipe?.on('error', () => {});
    pipe?.end(JSON.stringify(values));
    this.opts.log.info(`secret run ${runId}: ${project} ${id} (${plan.keys.join(', ') || 'no keys'})`);

    if (plan.background) {
      await Promise.race([exited, new Promise((r) => setTimeout(r, this.opts.startupMs ?? 8_000))]);
      return this.result(run);
    }
    const timer = setTimeout(() => {
      run.buffer += `\n(stopped after ${Math.round(plan.timeoutMs / 60_000)} min)`;
      this.kill(run);
    }, plan.timeoutMs);
    await exited;
    clearTimeout(timer);
    return this.result(run);
  }

  /** The end of a run's output (masked). Only runs of the same project. */
  output(project: string, runId: string, tail = OUTPUT_MAX): SecretRunResult {
    return this.result(this.own(project, runId), undefined, tail);
  }

  /** Stops a run (its whole process group). */
  async stop(project: string, runId: string): Promise<SecretRunResult> {
    const run = this.own(project, runId);
    if (!run.done) {
      this.kill(run);
      await new Promise((r) => setTimeout(r, 1_500));
      if (!run.done) this.kill(run, 'SIGKILL');
    }
    return this.result(run);
  }

  /** The project's runs, newest first. */
  list(
    project: string,
  ): Array<{ id: string; command: string; running: boolean; exitCode: number | null; startedAt: number }> {
    return [...this.runs.values()]
      .filter((r) => r.plan.project === project)
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((r) => ({
        id: r.id,
        command: r.plan.id,
        running: !r.done,
        exitCode: r.exitCode,
        startedAt: r.startedAt,
      }));
  }

  /** Stops every run (tara-agent is shutting down). */
  stopAll(): void {
    for (const run of this.runs.values()) if (!run.done) this.kill(run);
  }

  private own(project: string, runId: string): Running {
    const run = this.runs.get(runId);
    if (!run || run.plan.project !== project) throw new SecretRunError(`No run "${runId}" in this project`);
    return run;
  }

  private kill(run: Running, signal: NodeJS.Signals = 'SIGTERM'): void {
    if (run.child.pid) signalGroup(run.child.pid, signal, this.opts.launch ? undefined : this.runAs());
  }

  private runAs() {
    return { user: this.cfg.user, home: this.cfg.home, gid: -1 };
  }

  private result(run: Running, note?: string, tail = OUTPUT_MAX): SecretRunResult {
    const masked = maskSecrets(run.buffer, run.values).trim();
    const output = masked.length > tail ? `…${masked.slice(-tail)}` : masked;
    return {
      id: run.id,
      command: run.plan.command,
      ok: run.done ? run.exitCode === 0 : true,
      running: !run.done,
      exitCode: run.exitCode,
      output: note ? `${note}${output ? `\n${output}` : ''}` : output,
    };
  }

  /** Reads the project's file each time, so a changed value needs no restart. */
  private values(project: string, keys: string[]): Record<string, string> {
    const file = this.cfg.projects[project]?.file;
    if (!keys.length) return {};
    if (!file) throw new SecretRunError(`No secrets file for "${project}"`);
    let all: Record<string, string>;
    try {
      all = parseEnvFile(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new SecretRunError(`Cannot read the secrets file: ${(err as Error).message}`);
    }
    const missing = keys.filter((k) => !(k in all));
    if (missing.length) throw new SecretRunError(`Missing in the secrets file: ${missing.join(', ')}`);
    return Object.fromEntries(keys.map((k) => [k, all[k] as string]));
  }

  /** sudo resets the environment, so plain settings go through `env -i`; the values stay on fd 3 (`-C 4`). */
  private readonly sudoLaunch = (helperArgv: string[], plainEnv: Record<string, string>): Launch => ({
    bin: 'sudo',
    args: [
      '-n',
      '-C',
      '4',
      '-u',
      this.cfg.user,
      '--',
      '/usr/bin/env',
      '-i',
      ...Object.entries(plainEnv).map(([k, v]) => `${k}=${v}`),
      ...helperArgv,
    ],
    env: { PATH: process.env.PATH ?? DEFAULT_PATH },
  });
}

/** How a secret run went, for the run that asked for it. */
export function secretRunNote(r: SecretRunResult): string {
  const head = r.running
    ? `Started \`${r.command}\` with secrets as run ${r.id}; it keeps running. Read it with secret_run_output, stop it with secret_run_stop.`
    : r.ok
      ? `Ran \`${r.command}\` with secrets (run ${r.id}): exit 0.`
      : `\`${r.command}\` FAILED with secrets (run ${r.id}, exit ${r.exitCode}).`;
  return r.output ? `${head}\nOutput (secret values shown as [NAME]):\n\`\`\`\n${r.output}\n\`\`\`` : head;
}
