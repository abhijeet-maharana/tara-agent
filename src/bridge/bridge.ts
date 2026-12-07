import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  constants,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ApprovalError,
  type Approvals,
  ownKind,
  PRIVILEGED_KIND,
  type ProposeInput,
  privilegedNote,
} from '../approvals/approvals.js';
import type { PermissionMode, Project } from '../config/schema.js';
import { type CiJob, CiJobError, type CiJobs } from '../github/actions.js';
import {
  type OpenedPullRequest,
  PullRequestError,
  type PullRequests,
  type StartedPullRequest,
} from '../github/pull-requests.js';
import { projectBrowser } from '../http/browser-usage.js';
import { dataCall } from '../http/data.js';
import type { Privileged } from '../privileged/privileged.js';
import { ReminderError, type ReminderInput, type Reminders } from '../reminders/reminders.js';
import { type RunAs, readableBy } from '../runner/as-user.js';
import { TARA_MCP } from '../runner/run.js';
import { describeTool } from '../runner/stream.js';
import type { JobControl } from '../scheduler/scheduler.js';
import {
  SECRET_ALLOW_OPTION,
  SECRET_FINGERPRINT_FIELD,
  SECRET_INPUT_FIELD,
  SECRET_RUN_KIND,
  SecretRunError,
  type SecretRunResult,
  type SecretRuns,
  secretRunNote,
} from '../secrets/secret-runs.js';
import type { Block, ChatPort, IncomingMessage, Logger } from '../sessions/manager.js';
import { threadKey } from '../sessions/manager.js';
import { ITEM_STATUSES, type ItemStatus, type Store } from '../store/store.js';
import { nodeBin } from '../util/node-bin.js';
import type { SignInResult } from '../vault/sign-in.js';
import { type Vault, VaultError } from '../vault/vault.js';

/** One Claude run that may call tara's MCP tools: where its thread is and what it may ask for. */

/** A press of a `tara:` button on a message in a dashboard thread (`POST /buttons`). */
export interface ButtonTap {
  actionId: string;
  value: string;
  /** Who pressed it (`dashboard`: an unlocked browser). */
  user: string;
  channel: string;
  messageTs: string;
  /** Thread the button message sits in. */
  threadTs?: string;
}

export interface RunContext {
  project: Project;
  channel: string;
  threadTs: string;
  kind: 'chat' | 'job';
  /** Route permission prompts to Allow/Deny buttons (chat turns outside bypass mode). */
  permissionPrompts: boolean;
  /** Who is talking (chat turns): jobs Claude starts are run in their name. */
  user?: string;
  /** The job this run belongs to (its decisions continue the run as that job). */
  jobId?: string;
  /** Approved items this run was given by a queue; only these can be reported with `finish_item`. */
  items?: string[];
  /** The OS user the run runs as when it isn't `claude.runAs` (a session the chat user took over). */
  osUser?: string;
}

export interface RunHandle {
  /** Pass to `claude --mcp-config`. */
  mcpConfigPath: string;
  dispose(): void;
}

export type PermissionResult =
  | { behavior: 'allow'; updatedInput: Record<string, unknown> }
  | { behavior: 'deny'; message: string };

interface PendingPermission {
  ctx: RunContext;
  messageTs: string;
  title: string;
  input: Record<string, unknown>;
  /** Too long to show whole: it can't be allowed from the thread. */
  cut: boolean;
  /** When it was asked. */
  at: number;
  result?: PermissionResult;
  waiters: Array<(r: PermissionResult) => void>;
  timer: NodeJS.Timeout;
}

/** One `data_*` tool call (`Bridge.data`). */
export interface DataOp {
  action: 'tables' | 'sql' | 'rows' | 'get' | 'upsert' | 'patch';
  table?: unknown;
  key?: unknown;
  sql?: unknown;
  params?: unknown;
  row?: unknown;
  fields?: unknown;
  limit?: number;
  offset?: number;
}

export class BridgeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Appended for chat turns, which can also start the channel's scheduled jobs. */
/** An item reported `later` without a time is tried again after this long (as for a URL executor). */
const LATER_MS = 3_600_000;

/** Appended (with BRIDGE_PROMPT) when the reminder tools are on, in chat turns and job runs alike. */
export const REMINDER_TOOLS_PROMPT = `Later and on a schedule (tara MCP server):
- \`schedule_task\`: you, later. At the given time tara-agent opens a fresh "Run <title>" thread in this channel and starts a new run of you there, with your note as the only instructions. Use it whenever something should be done at a later time ("check the PR at 5pm", "tomorrow at 9 post the summary", "follow up on Friday if they haven't replied") or when you must come back to something yourself (a deploy, a reply, a price change). It runs once and is then gone; repeating work belongs in a job. The future run remembers nothing of this conversation: write the note so it stands alone (what to do, links, ids, file paths, names, what counts as done, who to tell). Tell the person when it will run.
- \`set_reminder\`: a line posted for a person at a time or on a schedule; no run. Use it when they want to be reminded, not when work needs doing.
- \`list_reminders\` shows both (tasks have \`task: true\`); check it first so you don't add the same one twice. \`cancel_reminder\` stops either.
- Times are ISO with their offset (e.g. 2026-11-19T09:30:00+05:30); run \`date\` first if you need the current time.`;

export const JOB_TOOLS_PROMPT = `- To run one of this channel's scheduled jobs now, call \`run_job\` (\`list_jobs\` shows them). The job runs in its own message in the channel; tell the person it started, don't wait for it.`;

/** Appended to the system prompt of every run that has tara's MCP tools. */
export const BRIDGE_PROMPT = `tara tools (tara MCP server):
- Everything that needs a person goes through \`request_approval\`: a card on the Approvals page and in this thread. There is no other task list. Raise a card for:
  - a decision, before you act (spending money; changing prices, listings, ads, orders or data; publishing; sending messages to other people): the exact proposal and numbers. End your turn without acting.
  - a suggestion worth acting on: approving it means you do it.
  - something only a person can do (a login, an OTP, a captcha, a call, a failure you could not fix): say exactly what, with options like "Done, continue" / "Skip".
  No card for OK or FYI news: that stays in your reply.
  The decision always comes back to this session, in this thread, as your next message starting with "USER DECISION". Put what acting on it needs (every id, URL, file path, number and command) in the card's \`handoff\` notes: they stay with the card, so nothing is lost if this conversation gets compacted before the answer comes.
- Drafts that should go out later (messages, emails, applications, posts) go through \`propose_item\` with the queue that sends them: one card each, approved or edited on the Approvals page, then run at the queue's time. Never send them yourself.
- Close a waiting card yourself with \`withdraw_card\` (its id from \`list_items\`, and why) whenever it no longer needs the person: they did it themselves, the role or post is gone, it is a duplicate, or a newer card replaces it. No approval is needed to close a card. Never ask them to tap a button just to clear it, and never leave a card they cannot act on.
- To share a screenshot, PDF, CSV or image, save it inside the project (e.g. .scratch/) and call \`send_file\`.
- When you end your turn with a question whose answer is one of a few choices, also call \`ask_question\` with those choices, the one you recommend and why in one sentence: they become buttons under your reply (the person is usually on a phone), and the one tapped arrives as your next message. Keep the question in your reply too. Decisions before acting stay \`request_approval\` cards.`;

/** Appended when the vault is on (TARA_VAULT_KEY set). */
export const VAULT_PROMPT = `Saved logins (tara MCP server): when a site in the shared Chrome asks you to sign in, check \`vault_logins\` and, if one fits, call \`vault_sign_in\` before raising a login card; then reload your own tab. Raise the card only when it reports captcha, needs-code, failed or wrong-site, or no login fits. Never ask a person for a password, and never type one yourself.`;

/** Without root actions on the host: a run can still ask a person to run a command for it. */
export const PRIVILEGED_MANUAL_PROMPT = `Root access (you have no sudo): when something needs root or fails with Permission denied outside your reach, call \`request_privileged\` with \`command\` (the exact shell command a person should run) and end your turn; you continue once they have run it.`;

/**
 * The `action_id` prefix of a question's answer buttons (`ask_question`); the index follows, or `other`
 * for the person's own words from the box under them (`ANSWER_OTHER`).
 */
export const ANSWER = 'tara:answer:';
export const ANSWER_OTHER = `${ANSWER}other`;

/** Modes in which Claude never asks, so there is nothing to route to buttons. */
const NEVER_ASKS: PermissionMode[] = ['bypassPermissions', 'dontAsk'];
export const wantsPermissionPrompts = (mode: PermissionMode) => !NEVER_ASKS.includes(mode);

const MAX_FILE_BYTES = 100 * 1024 * 1024;
/** The longest `reason` and `command` of a `request_privileged` call (the MCP tool's limits too). */
export const PRIVILEGED_TEXT_MAX = 2_000;
/** The longest tool input a permission prompt shows whole, and so can be allowed from its thread. */
export const PERMISSION_PREVIEW_MAX = 5_000;

export interface BridgeDeps {
  /** tara-agent's local API, as the MCP server reaches it. */
  apiUrl: string;
  chat: ChatPort;
  store: Store;
  /** Approval items (request_approval, propose_item, finish_item). */
  approvals: Approvals;
  /** Root actions (`request_privileged`); unset = runs can only ask a person to run a command. */
  privileged?: Privileged;
  /** Commands with secrets (host `secretRuns`); only chat runs of projects listed there get the tools. */
  secretRuns?: SecretRuns;
  /** Pull requests (host `github`); only projects listed there get the tools. */
  pullRequests?: PullRequests;
  /** Reading CI jobs (host `github`, read-only); same projects as pull requests. */
  ciJobs?: CiJobs;
  /** Saved website logins (`vault_logins`, `vault_sign_in`); the tools are on when it has its key. */
  vault?: Vault;
  log: Logger;
  projects: Project[];
  timeZone: string;
  permissionTimeoutMs?: number;
  /** Built MCP server entry point (dist/mcp/server.js). */
  mcpServerPath?: string;
  /** `claude.runAs`: who reads a run's MCP config (`readableBy`); its group may enter the config folder. */
  runAs?: RunAs;
  /** `claude.chatRunAs`: who reads the MCP config of a run that runs as that user (`RunContext.osUser`). */
  chatUser?: RunAs;
  now?: () => number;
  newId?: () => string;
}

/**
 * Connects Claude runs to the dashboard beyond plain text: approval cards (a decision resumes the
 * thread's session), Allow/Deny permission prompts, and file uploads. Claude reaches it
 * through tara's MCP server, which calls the local API with a per-run token.
 */
export class Bridge {
  /** Delivers a decision into its thread as if the person had typed it (set to SessionManager.handle). */
  onDecision?: (msg: IncomingMessage) => Promise<void>;
  /** The scheduler, for the `list_jobs` / `run_job` tools in chat turns. */
  jobs?: JobControl;
  /** For the `set_reminder` / `list_reminders` / `cancel_reminder` tools. */
  reminders?: Reminders;

  private readonly runs = new Map<string, RunContext>();
  private readonly permissions = new Map<string, PendingPermission>();
  /** Questions already answered (by message ts): a second tap, or a double tap, sends nothing. */
  private readonly answered = new Set<string>();
  private configDir: string | undefined;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: BridgeDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
    // Decisions on chat cards continue the thread the way a typed reply would.
    deps.approvals.onChat ??= (msg) => this.onDecision?.(msg) ?? Promise.resolve();
  }

  /** Registers a run and writes its MCP config (mode 600; the token never appears on a command line). */
  open(ctx: RunContext): RunHandle {
    if (!this.configDir) {
      this.configDir = mkdtempSync(path.join(tmpdir(), 'tara-mcp-'));
      // Every run user is in the run user's group: each may enter the folder, and reads only its own file.
      if (this.deps.runAs) {
        chownSync(this.configDir, process.getuid?.() ?? -1, this.deps.runAs.gid);
        chmodSync(this.configDir, 0o750);
      }
    }
    const token = randomBytes(24).toString('hex');
    // A name that says nothing of the token: the folder can be listed by every run user.
    const file = path.join(this.configDir, `${randomUUID()}.json`);
    const server = this.deps.mcpServerPath ?? fileURLToPath(new URL('../mcp/server.js', import.meta.url));
    const config = {
      mcpServers: {
        [TARA_MCP]: {
          command: nodeBin(),
          args: [server],
          env: {
            TARA_API: this.deps.apiUrl,
            TARA_RUN_TOKEN: token,
            TARA_PERMISSION_PROMPTS: ctx.permissionPrompts ? '1' : '0',
            TARA_JOB_TOOLS: ctx.kind === 'chat' && this.jobs ? '1' : '0',
            TARA_REMINDER_TOOLS: this.reminders ? '1' : '0',
            TARA_GITHUB_TOOLS: this.deps.pullRequests?.has(ctx.project.config.name) ? '1' : '0',
            TARA_DATA_TOOLS: ctx.project.config.dataUrl ? '1' : '0',
            TARA_VAULT_TOOLS: this.deps.vault?.on ? '1' : '0',
            TARA_SECRET_COMMANDS: this.secretTools(ctx)
              ? JSON.stringify(this.deps.secretRuns?.commands(ctx.project.config.name))
              : '',
          },
        },
      },
    };
    writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
    const reader =
      ctx.osUser && ctx.osUser === this.deps.chatUser?.user ? this.deps.chatUser : this.deps.runAs;
    if (reader) readableBy(file, reader);
    this.runs.set(token, ctx);
    return {
      mcpConfigPath: file,
      dispose: () => {
        this.runs.delete(token);
        rmSync(file, { force: true });
      },
    };
  }

  /** Secret runs are for chats a person is in, never scheduled jobs (or a job's run thread). */
  private secretTools(ctx: RunContext): boolean {
    return ctx.kind === 'chat' && !ctx.jobId && Boolean(this.deps.secretRuns?.has(ctx.project.config.name));
  }

  /** The system prompt part for runs with tara's MCP tools. */
  prompt(): string {
    return [
      BRIDGE_PROMPT,
      this.deps.vault?.on && VAULT_PROMPT,
      this.reminders && REMINDER_TOOLS_PROMPT,
      this.deps.privileged?.prompt() || PRIVILEGED_MANUAL_PROMPT,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /** The run a token belongs to; throws 401 for unknown or finished runs. */
  run(token: string | undefined): RunContext {
    const ctx = token ? this.runs.get(token) : undefined;
    if (!ctx) throw new BridgeError(401, 'Unknown or finished run');
    return ctx;
  }

  async requestApproval(
    token: string | undefined,
    input: { title: string; details: string; options?: string[]; kind?: string; handoff?: string },
  ): Promise<{ id: string; options: string[] }> {
    const ctx = this.run(token);
    if (ownKind(input.kind))
      throw new BridgeError(400, `"${input.kind}" cards come only from their own tools`);
    return this.deps.approvals.requestDecision(ctx, input).catch(asBridgeError);
  }

  /**
   * An allowlisted command with secrets (host `secretRuns`). It becomes a card that lists what will run
   * and the files changed since the last commit; approving it starts the command and continues the run
   * with its masked output. A session a person allowed runs it again at once (not a command that takes
   * a typed value).
   */
  async requestSecretRun(
    token: string | undefined,
    input: { command: string; args?: Record<string, string>; reason: string; title?: string },
  ): Promise<{ id?: string; ran?: boolean; ok?: boolean; result?: string; options?: string[] }> {
    const ctx = this.run(token);
    const runs = this.deps.secretRuns;
    if (!runs || !this.secretTools(ctx)) throw new BridgeError(403, 'No commands with secrets for this run');
    const project = ctx.project.config.name;
    const args = input.args ?? {};
    let plan: ReturnType<SecretRuns['plan']>;
    try {
      plan = runs.plan(project, input.command, args);
    } catch (err) {
      throw new BridgeError(400, (err as Error).message);
    }
    const { files: changed, fingerprint } = await runs.changes(project).catch((err: Error) => {
      throw new BridgeError(500, err.message);
    });
    const details = [
      input.reason.trim(),
      '',
      `Runs as \`${runs.user}\` in \`${path.relative(ctx.project.dir, plan.cwd) || '.'}\`:`,
      '```',
      plan.command,
      '```',
      `Secrets it gets: ${plan.keys.length ? plan.keys.join(', ') : 'none'}${plan.input ? `, plus ${plan.input.label} (${plan.input.name}) that you type on the Approvals page` : ''}.`,
      plan.background
        ? 'It keeps running until stopped.'
        : `Stopped after ${Math.round(plan.timeoutMs / 60_000)} min.`,
      '',
      changed.length
        ? `Files changed since the last commit (check them: the command runs this code with the secrets; if any changes before you approve, nothing runs):\n${changed.map((f) => `• ${f}`).join('\n')}`
        : 'No files changed since the last commit.',
    ].join('\n');
    const card = {
      title: input.title?.trim() || `Run with secrets: ${plan.description}`.slice(0, 150),
      details,
      fields: [
        { key: 'command', label: 'Command', type: 'text' as const, value: plan.id, readOnly: true },
        ...(Object.keys(args).length
          ? [
              {
                key: 'args',
                label: 'Arguments',
                type: 'text' as const,
                value: JSON.stringify(args),
                readOnly: true,
              },
            ]
          : []),
        {
          key: SECRET_FINGERPRINT_FIELD,
          label: 'Code fingerprint',
          type: 'text' as const,
          value: fingerprint,
          readOnly: true,
        },
        ...(plan.input
          ? [
              {
                key: SECRET_INPUT_FIELD,
                label: plan.input.label,
                type: 'text' as const,
                value: '',
                readOnly: true,
              },
            ]
          : []),
      ],
    };
    if (!plan.input && runs.allowed(threadKey(ctx.channel, ctx.threadTs), project, plan.id, fingerprint)) {
      const result: SecretRunResult = await this.deps.approvals.runAutoSecret(ctx, card).catch(asBridgeError);
      return { ran: true, ok: result.ok, result: secretRunNote(result) };
    }
    return this.deps.approvals
      .requestDecision(ctx, {
        ...card,
        kind: SECRET_RUN_KIND,
        options: plan.input ? ['Run it', 'Reject'] : ['Run it', SECRET_ALLOW_OPTION, 'Reject'],
      })
      .catch(asBridgeError);
  }

  /** The end of a secret run's output (masked), or the project's runs when no id is given. */
  secretRunOutput(token: string | undefined, runId?: string): unknown {
    const ctx = this.run(token);
    const runs = this.deps.secretRuns;
    if (!runs || !this.secretTools(ctx)) throw new BridgeError(403, 'No commands with secrets for this run');
    if (!runId) return { runs: runs.list(ctx.project.config.name) };
    try {
      return runs.output(ctx.project.config.name, runId);
    } catch (err) {
      throw err instanceof SecretRunError ? new BridgeError(404, err.message) : err;
    }
  }

  async secretRunStop(token: string | undefined, runId: string): Promise<SecretRunResult> {
    const ctx = this.run(token);
    const runs = this.deps.secretRuns;
    if (!runs || !this.secretTools(ctx)) throw new BridgeError(403, 'No commands with secrets for this run');
    return runs.stop(ctx.project.config.name, runId).catch((err: Error) => {
      throw err instanceof SecretRunError ? new BridgeError(404, err.message) : err;
    });
  }

  /**
   * Something only root can do. An allowlisted action either runs at once (`auto`) and returns how it
   * went, or becomes a card whose approval runs it and continues the run (a chat or a scheduled job
   * alike); a free-form `command` becomes a card asking a person to run it.
   */
  async requestPrivileged(
    token: string | undefined,
    input: {
      action?: string;
      args?: Record<string, string>;
      command?: string;
      reason: string;
      title?: string;
    },
  ): Promise<{ id?: string; ran?: boolean; ok?: boolean; result?: string; options?: string[] }> {
    const ctx = this.run(token);
    const reason = input.reason.trim();
    if (!input.action === !input.command?.trim())
      throw new BridgeError(400, 'Give either an "action" or a "command"');
    // The MCP tool's own limits, kept here too: a run can call /internal directly, and a card's text
    // must always fit its message whole, so the command a person approves is never cut from view.
    if (reason.length > PRIVILEGED_TEXT_MAX)
      throw new BridgeError(400, `"reason" is longer than ${PRIVILEGED_TEXT_MAX} characters`);
    if (input.command) {
      const command = input.command.trim();
      if (command.length > PRIVILEGED_TEXT_MAX)
        throw new BridgeError(400, `"command" is longer than ${PRIVILEGED_TEXT_MAX} characters`);
      const move = this.deps.approvals.continueOption();
      const run = this.deps.approvals.commandOption();
      const user = this.deps.privileged?.commandUser;
      return this.deps.approvals
        .requestDecision(ctx, {
          kind: PRIVILEGED_KIND,
          title: input.title?.trim() || `Run as ${user ?? 'root'}: ${command.split('\n')[0]?.slice(0, 100)}`,
          // The command first: what a tap runs is the first thing a person reads.
          details: `${
            run ? `**${run}** runs exactly this:` : 'Please run this on the machine, then continue:'
          }\n\`\`\`\n${command}\n\`\`\`\n\n${reason}`,
          // The command the card runs is this read-only field: the seal covers it and nobody edits it.
          fields: run
            ? [{ key: 'command', label: 'Command', type: 'textarea', value: command, readOnly: true }]
            : undefined,
          options: [...(run ? [run] : []), 'I ran it, continue', ...(move ? [move] : []), 'Reject'],
        })
        .catch(asBridgeError);
    }
    const privileged = this.deps.privileged;
    if (!privileged) throw new BridgeError(404, 'No root actions on this host: ask for a "command" instead');
    const args = input.args ?? {};
    const plan = await privileged.plan(input.action as string, args).catch((err: Error) => {
      throw new BridgeError(400, err.message);
    });
    const card = {
      title: input.title?.trim() || `Root: ${plan.description}`,
      details: `${reason}\n\nRuns as root:\n\`\`\`\n${plan.command}\n\`\`\``,
      fields: [
        { key: 'action', label: 'Action', type: 'text' as const, value: plan.id, readOnly: true },
        ...(Object.keys(args).length
          ? [
              {
                key: 'args',
                label: 'Arguments',
                type: 'text' as const,
                value: JSON.stringify(args),
                readOnly: true,
              },
            ]
          : []),
      ],
    };
    if (plan.auto) {
      const result = await this.deps.approvals.runAutoPrivileged(ctx, card).catch(asBridgeError);
      return { ran: true, ok: result.ok, result: privilegedNote(result) };
    }
    return this.deps.approvals
      .requestDecision(ctx, { ...card, kind: PRIVILEGED_KIND, options: ['Run it', 'Reject'] })
      .catch(asBridgeError);
  }

  /** A draft for later, as an approval card of this run's project. */
  async proposeItem(
    token: string | undefined,
    input: ProposeInput,
  ): Promise<{ id: string; status: string; reply?: string; checks: unknown[] }> {
    const ctx = this.run(token);
    const item = await this.deps.approvals
      .propose(ctx.project, input, {
        channel: ctx.channel,
        threadTs: ctx.threadTs,
        jobId: ctx.jobId,
        source: ctx.jobId ?? (ctx.kind === 'chat' ? 'chat' : undefined),
      })
      .catch(asBridgeError);
    return { id: item.id, status: item.status, reply: item.reply, checks: item.checks };
  }

  /**
   * The executor's report on one item it was given: done, failed, or later (it can't go yet, e.g. a daily
   * cap: back in its queue until `retryAt`, or an hour from now), as a URL executor answers.
   */
  finishItem(
    token: string | undefined,
    input: { id: string; status: 'done' | 'failed' | 'later'; result?: string; retryAt?: number },
  ) {
    const ctx = this.run(token);
    if (!ctx.items?.includes(input.id))
      throw new BridgeError(403, `Item ${input.id} was not given to this run`);
    if (input.status === 'later') {
      const now = this.now();
      const at = input.retryAt && input.retryAt > now ? input.retryAt : now + LATER_MS;
      const item = this.deps.store.deferItem(input.id, at, input.result);
      if (!item) throw new BridgeError(409, `Item ${input.id} is not running (already reported?)`);
      return { id: item.id, status: item.status, runAfter: at };
    }
    const item = this.deps.store.finishItem(input.id, input.status, input.result);
    if (!item) throw new BridgeError(409, `Item ${input.id} is not running (already reported?)`);
    this.deps.approvals.finished(item, ctx.threadTs);
    return { id: item.id, status: item.status };
  }

  /**
   * Takes back a waiting card of this run's project (the person did it themselves, it no longer applies,
   * a duplicate). Any card of the project, so a tidy-up job can clear what other runs raised; never
   * another project's.
   */
  withdrawCard(token: string | undefined, input: { id: string; reason?: string }) {
    const ctx = this.run(token);
    const item = this.deps.store.getItem(input.id);
    if (!item || item.project !== ctx.project.config.name)
      throw new BridgeError(403, `Card ${input.id} is not a card of ${ctx.project.config.name}`);
    try {
      const withdrawn = this.deps.approvals.withdraw(item.id, input.reason, ctx.jobId ?? 'chat');
      return { id: withdrawn.id, status: withdrawn.status };
    } catch (err) {
      asBridgeError(err);
    }
  }

  /** This project's items, for checking before proposing again. */
  listItems(token: string | undefined, filter: { status?: string; kind?: string }) {
    const ctx = this.run(token);
    const statuses = filter.status
      ? filter.status
          .split(',')
          .filter((s): s is ItemStatus => (ITEM_STATUSES as readonly string[]).includes(s))
      : (['pending', 'approved', 'running'] as ItemStatus[]);
    return this.deps.store
      .items({ project: ctx.project.config.name, kind: filter.kind, statuses, limit: 200 })
      .map(({ id, kind, key, title, status, queue, window, decision, reply, result }) => ({
        id,
        kind,
        key,
        title,
        status,
        queue,
        window,
        decision,
        reply,
        result,
      }));
  }

  async sendFile(
    token: string | undefined,
    input: { path: string; comment?: string },
  ): Promise<{ name: string }> {
    const ctx = this.run(token);
    let real: string;
    try {
      real = realpathSync(path.resolve(ctx.project.dir, input.path));
    } catch {
      throw new BridgeError(404, `No such file: ${input.path}`);
    }
    // Resolved through symlinks, so a link can't point the upload outside these roots.
    const roots = [ctx.project.dir, tmpdir()].map((r) => realpathSync(r));
    const inside = (p: string) => roots.some((root) => p.startsWith(root + path.sep));
    if (!inside(real)) {
      throw new BridgeError(403, 'Only files inside the project or the temp directory can be sent');
    }
    const data = await readChecked(real, inside, input.path);
    await this.deps.chat.uploadFile(
      ctx.channel,
      ctx.threadTs,
      { name: path.basename(real), data },
      input.comment?.slice(0, 2_000),
    );
    return { name: path.basename(real) };
  }

  /** The run's project's saved logins (`vault_logins`): never a secret. */
  vaultLogins(token: string | undefined): { logins: unknown[] } {
    const ctx = this.run(token);
    const vault = this.deps.vault;
    if (!vault?.on) throw new BridgeError(404, vault?.problem ?? 'The vault is off');
    return {
      logins: vault.list(ctx.project.config.name).map((l) => ({
        id: l.id,
        service: l.service,
        account: l.account,
        sites: l.sites,
        loginUrl: l.loginUrl,
        authenticator: l.hasTotp,
        ...(l.note && { note: l.note }),
        ...(l.unreadable && { unreadable: true }),
      })),
    };
  }

  /** Signs the project's Chrome in with a saved login (`vault_sign_in`); the run gets only how it went. */
  async vaultSignIn(
    token: string | undefined,
    input: { login: string; url?: string },
  ): Promise<SignInResult> {
    const ctx = this.run(token);
    const vault = this.deps.vault;
    if (!vault?.on) throw new BridgeError(404, vault?.problem ?? 'The vault is off');
    const name = ctx.project.config.name;
    return vault
      .signIn({
        project: name,
        by: `${name}/${ctx.jobId ?? ctx.kind}`,
        login: input.login,
        url: input.url,
        cdpUrl: projectBrowser(ctx.project.dir).cdpUrl,
      })
      .catch((err) => {
        throw err instanceof VaultError ? new BridgeError(err.status, err.message) : err;
      });
  }

  /** A workspace for a pull request (`start_pull_request`). */
  startPullRequest(token: string | undefined, input: { branch: string }): Promise<StartedPullRequest> {
    const ctx = this.run(token);
    return this.pullRequest(() => this.deps.pullRequests?.start(ctx.project.config.name, input.branch));
  }

  /**
   * One call on the run's own project database, through the project's data API (`dataUrl`; the `data_*`
   * tools). The run never learns the URL and can't reach another project's data; the project's API
   * applies its own table rules (only `agentWritable` tables take writes). Writes are logged.
   */
  async data(token: string | undefined, op: DataOp): Promise<unknown> {
    const ctx = this.run(token);
    const base = ctx.project.config.dataUrl;
    if (!base) throw new BridgeError(404, 'This project has no data API (dataUrl)');
    const table = (name: unknown) => {
      if (typeof name !== 'string' || !/^[a-z_][a-z0-9_]*$/.test(name))
        throw new BridgeError(400, '"table" must be a plain table name (data_tables lists them)');
      return `/${name}`;
    };
    const key = (k: unknown) => {
      if (typeof k !== 'string' || !k) throw new BridgeError(400, '"key" is required');
      return `/${encodeURIComponent(k)}`;
    };
    const object = (v: unknown, name: string) => {
      if (!v || typeof v !== 'object' || Array.isArray(v))
        throw new BridgeError(400, `"${name}" must be an object`);
      return v;
    };
    const call = (path: string, init?: { method?: string; body?: unknown }) =>
      dataCall(base, path, init).catch((err: Error) => {
        throw new BridgeError(400, err.message);
      });
    const where = `${ctx.project.config.name}${ctx.jobId ? `/${ctx.jobId}` : ''}`;
    switch (op.action) {
      case 'tables':
        return call('/tables');
      case 'sql':
        return call('/sql', { method: 'POST', body: { sql: op.sql, params: op.params ?? [] } });
      case 'rows': {
        const q = new URLSearchParams({ limit: String(op.limit ?? 50), offset: String(op.offset ?? 0) });
        return call(`${table(op.table)}?${q}`);
      }
      case 'get':
        return call(`${table(op.table)}${key(op.key)}`);
      case 'upsert': {
        const row = await call(table(op.table), { method: 'POST', body: object(op.row, 'row') });
        this.deps.log.info(`[${where}] data: upsert ${op.table}`);
        return row;
      }
      case 'patch': {
        const row = await call(`${table(op.table)}${key(op.key)}`, {
          method: 'PATCH',
          body: object(op.fields, 'fields'),
        });
        this.deps.log.info(`[${where}] data: patch ${op.table} ${op.key}`);
        return row;
      }
      default:
        throw new BridgeError(400, 'Unknown data action');
    }
  }

  /** Commits the workspace and opens or updates the PR (`open_pull_request`). */
  openPullRequest(
    token: string | undefined,
    input: { branch: string; title: string; body?: string },
  ): Promise<OpenedPullRequest> {
    const ctx = this.run(token);
    return this.pullRequest(() => this.deps.pullRequests?.open(ctx.project.config.name, input));
  }

  /** A GitHub Actions job of the project's repo, with its failed steps and log excerpt (`read_ci_job`). */
  async readCiJob(token: string | undefined, input: { job: string }): Promise<CiJob> {
    const ctx = this.run(token);
    if (!this.deps.ciJobs?.has(ctx.project.config.name))
      throw new BridgeError(404, 'CI jobs are not set up for this project');
    try {
      return await this.deps.ciJobs.read(ctx.project.config.name, input.job);
    } catch (err) {
      if (err instanceof CiJobError) throw new BridgeError(400, err.message);
      throw err;
    }
  }

  private async pullRequest<T>(call: () => Promise<T> | undefined): Promise<T> {
    try {
      const result = await call();
      if (result === undefined) throw new BridgeError(404, 'Pull requests are not set up on this host');
      return result;
    } catch (err) {
      if (err instanceof PullRequestError) throw new BridgeError(400, err.message);
      throw err;
    }
  }

  listJobs(token: string | undefined) {
    const ctx = this.run(token);
    return (this.jobs?.list(ctx.project.config.name) ?? []).map((j) => ({
      id: j.id,
      name: j.name,
      enabled: j.enabled,
      running: j.running,
      // Busy but not started yet: 'slot', 'lock' or 'thread'.
      waitingFor: j.waitingFor ?? null,
      nextRun: j.nextRun?.toISOString() ?? null,
      lastStatus: j.lastStatus ?? null,
    }));
  }

  setReminder(token: string | undefined, input: Omit<ReminderInput, 'by'>) {
    const ctx = this.run(token);
    return this.withReminders((r) =>
      r.add(ctx.project.config.name, { ...input, by: ctx.user ?? ctx.jobId ?? 'Claude' }),
    );
  }

  listReminders(token: string | undefined) {
    const ctx = this.run(token);
    return this.withReminders((r) => r.list(ctx.project.config.name));
  }

  cancelReminder(token: string | undefined, id: string) {
    const ctx = this.run(token);
    const cancelled = this.withReminders((r) => r.cancel(ctx.project.config.name, id));
    if (!cancelled) throw new BridgeError(404, `No reminder "${id}" still to come; call list_reminders`);
    return { id, cancelled };
  }

  private withReminders<T>(fn: (r: Reminders) => T): T {
    if (!this.reminders) throw new BridgeError(403, 'Reminders are off');
    try {
      return fn(this.reminders);
    } catch (err) {
      if (err instanceof ReminderError) throw new BridgeError(400, err.message);
      throw err;
    }
  }

  runJob(token: string | undefined, id: string): { result: string; name?: string } {
    const ctx = this.run(token);
    if (ctx.kind !== 'chat' || !this.jobs)
      throw new BridgeError(403, 'Jobs can only be started from a chat turn');
    const job = this.jobs.list(ctx.project.config.name).find((j) => j.id === id);
    if (!job) throw new BridgeError(404, `No job "${id}" in this channel; call list_jobs`);
    if (!job.enabled) return { result: 'paused', name: job.name };
    return { result: this.jobs.trigger(ctx.project.config.name, id, ctx.user ?? 'Claude'), name: job.name };
  }

  /** Posts Allow/Deny buttons for a tool call and returns the request id to wait on. */
  async askPermission(
    token: string | undefined,
    input: { tool_name: string; input: Record<string, unknown> },
  ): Promise<{ id: string }> {
    const ctx = this.run(token);
    if (!ctx.permissionPrompts) throw new BridgeError(403, 'Permission prompts are off for this run');
    const id = this.newId();
    const title = describeTool(input.tool_name, input.input);
    const full = JSON.stringify(input.input, null, 1);
    // Allow approves the whole input: when it is too long to show whole, there is only Deny, so nothing
    // past the cut can be approved unseen.
    const cut = full.length > PERMISSION_PREVIEW_MAX;
    const preview = cut ? full.slice(0, PERMISSION_PREVIEW_MAX) : full;
    const blocks: Block[] = [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*🔐 Claude wants to run:* ${title}\n\`\`\`${preview}${cut ? '\n…' : ''}\`\`\`${
            cut
              ? `\n_Too long to show whole (${full.length} characters), so it can only be denied here. Ask for it in smaller steps, or allow the tool in the project's settings._`
              : ''
          }`,
        },
      },
      {
        type: 'actions',
        elements: [
          ...(cut
            ? []
            : [
                {
                  type: 'button' as const,
                  text: { type: 'plain_text' as const, text: 'Allow' },
                  action_id: 'tara:perm:allow',
                  value: id,
                  style: 'primary' as const,
                },
              ]),
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Deny' },
            action_id: 'tara:perm:deny',
            value: id,
            style: 'danger',
          },
        ],
      },
    ];
    const messageTs = await this.deps.chat.postBlocks(
      ctx.channel,
      ctx.threadTs,
      `Permission needed: ${title}`,
      blocks,
    );
    const timeoutMs = this.deps.permissionTimeoutMs ?? 10 * 60_000;
    const timer = setTimeout(() => {
      void this.decidePermission(
        id,
        { behavior: 'deny', message: 'Nobody answered the permission prompt in time.' },
        '⌛ No answer in time; denied',
      );
    }, timeoutMs);
    timer.unref();
    this.permissions.set(id, {
      ctx,
      messageTs,
      title,
      input: input.input,
      cut,
      at: this.now(),
      waiters: [],
      timer,
    });
    return { id };
  }

  /** Permission prompts nobody has answered yet. */
  pendingPermissions(): Array<{ project: string; title: string; at: number; url: string }> {
    return [...this.permissions.values()]
      .filter((p) => !p.result)
      .map((p) => ({
        project: p.ctx.project.config.name,
        title: p.title,
        at: p.at,
        url: `/t/${p.ctx.channel}/${p.ctx.threadTs}`,
      }));
  }

  /** Resolves with the decision, or undefined if none arrived within `waitMs` (callers poll again). */
  waitPermission(
    token: string | undefined,
    id: string,
    waitMs: number,
  ): Promise<PermissionResult | undefined> {
    this.run(token);
    const pending = this.permissions.get(id);
    if (!pending) throw new BridgeError(404, 'No such permission request');
    if (pending.result) return Promise.resolve(pending.result);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.waiters = pending.waiters.filter((w) => w !== done);
        resolve(undefined);
      }, waitMs);
      const done = (r: PermissionResult) => {
        clearTimeout(timer);
        resolve(r);
      };
      pending.waiters.push(done);
    });
  }

  /** Posts a question with one button per answer (`ask_question`): a tap is sent into the thread as a reply. */
  async askQuestion(
    token: string | undefined,
    input: { question: string; options: string[]; recommended?: number; reason?: string },
  ): Promise<{ ts: string }> {
    const ctx = this.run(token);
    const best = input.recommended ?? 0;
    const blocks: Block[] = [
      { type: 'section', text: { type: 'mrkdwn', text: `*❓ ${input.question}*` } },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: `⭐ Recommended: *${input.options[best]}*${input.reason ? `. ${input.reason}` : ''}`,
          },
        ],
      },
      {
        type: 'actions',
        elements: input.options.map((option, i) => ({
          type: 'button',
          text: { type: 'plain_text', text: i === best ? `⭐ ${option}` : option },
          action_id: `${ANSWER}${i}`,
          value: option,
          ...(i === best && { style: 'primary' }),
        })),
      },
    ];
    const ts = await this.deps.chat.postBlocks(ctx.channel, ctx.threadTs, `❓ ${input.question}`, blocks);
    return { ts };
  }

  /**
   * A tap on one of a question's answers: the question shows what was chosen (its buttons go), and the
   * answer continues the thread like a typed reply. Not awaited: the turn it starts can take long.
   */
  private async answer(tap: ButtonTap): Promise<void> {
    if (this.answered.has(tap.messageTs)) return;
    this.answered.add(tap.messageTs);
    const threadTs = tap.threadTs ?? tap.messageTs;
    const asked = this.deps.store
      .webThread(tap.channel, threadTs)
      .find((m) => m.ts === tap.messageTs)
      ?.text.replace(/^❓\s*/, '');
    await this.deps.chat
      .update(tap.channel, tap.messageTs, `❓ ${asked ?? 'Question'}: ${tap.value}`, [
        { type: 'section', text: { type: 'mrkdwn', text: `*❓ ${asked ?? 'Question'}*` } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: `✅ ${tap.value}` }] },
      ])
      .catch((err: Error) => this.deps.log.warn(`could not update the question: ${err.message}`));
    void this.onDecision?.({
      channel: tap.channel,
      threadTs,
      ts: tap.messageTs,
      user: tap.user,
      text: tap.value,
    }).catch((err: Error) => this.deps.log.warn(`answer in ${tap.channel}:${threadTs}: ${err.message}`));
  }

  /** Handles a tap on a permission prompt's Allow or Deny, or a question's answer (`ask_question`). */
  async handleButton(tap: ButtonTap): Promise<void> {
    if (tap.actionId.startsWith(ANSWER)) return this.answer(tap);
    if (tap.actionId !== 'tara:perm:allow' && tap.actionId !== 'tara:perm:deny') return;
    const pending = this.permissions.get(tap.value);
    if (!pending || pending.result) return;
    const allow = tap.actionId === 'tara:perm:allow';
    // No Allow was shown for it: a tap made by hand can't allow what nobody saw.
    if (allow && pending.cut) return;
    await this.decidePermission(
      tap.value,
      allow
        ? { behavior: 'allow', updatedInput: pending.input }
        : { behavior: 'deny', message: 'Denied by the user.' },
      `${allow ? '✅ Allowed' : '❌ Denied'} at ${this.time()}`,
    );
  }

  private time(): string {
    return new Date(this.now()).toLocaleTimeString('en-GB', {
      timeZone: this.deps.timeZone,
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  private async decidePermission(id: string, result: PermissionResult, note: string): Promise<void> {
    const pending = this.permissions.get(id);
    if (!pending || pending.result) return;
    pending.result = result;
    clearTimeout(pending.timer);
    for (const waiter of pending.waiters.splice(0)) waiter(result);
    // Keep the answer around briefly for a poll that arrives just after the decision.
    setTimeout(() => this.permissions.delete(id), 120_000).unref();
    await this.deps.chat
      .update(pending.ctx.channel, pending.messageTs, `${pending.title}: ${note}`, [
        { type: 'section', text: { type: 'mrkdwn', text: `*🔐 ${pending.title}*` } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: note }] },
      ])
      .catch((err: Error) => this.deps.log.warn(`could not update permission message: ${err.message}`));
  }
}

/** Approval errors keep their HTTP status on the way back to the MCP server. */
function asBridgeError(err: unknown): never {
  if (err instanceof ApprovalError) throw new BridgeError(err.status, err.message);
  throw err;
}

/**
 * Reads a file for `send_file` so that what is uploaded is what was checked. The run's user can change
 * its own folders at any moment: checking a path and reading it later would let it swap a folder for a
 * symlink in between and have tara-agent upload a file only tara-agent can read (its own environment,
 * with its secrets). So the file is opened once (never following a final symlink, never blocking on
 * a FIFO), the open file is checked (Linux: the path the kernel opened, through /proc/self/fd; elsewhere:
 * the same file still at a path inside the roots), and the upload reads from that same open file.
 */
export async function readChecked(
  real: string,
  inside: (p: string) => boolean,
  shown: string,
): Promise<Buffer> {
  let handle: FileHandle;
  try {
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM')
      throw new BridgeError(
        403,
        `tara-agent cannot read this file: run \`chmod g+r ${shown}\` and send it again`,
      );
    if (code === 'ELOOP') throw new BridgeError(403, 'The file changed into a symlink: send the file itself');
    throw new BridgeError(404, `No such file: ${shown}`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new BridgeError(400, 'Not a file');
    if (stat.size > MAX_FILE_BYTES) throw new BridgeError(413, 'File is larger than 100 MB');
    let opened: string | undefined;
    try {
      opened = readlinkSync(`/proc/self/fd/${handle.fd}`);
    } catch {
      // No /proc (macOS): the same file must still be there, at a path inside the roots.
      try {
        const again = realpathSync(real);
        const now = statSync(again);
        if (now.dev === stat.dev && now.ino === stat.ino) opened = again;
      } catch {}
    }
    if (!opened || !inside(opened))
      throw new BridgeError(403, 'Only files inside the project or the temp directory can be sent');
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}
