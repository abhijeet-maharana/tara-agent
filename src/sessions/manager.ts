import { randomUUID } from 'node:crypto';
import {
  type Bridge,
  type ButtonTap,
  JOB_TOOLS_PROMPT,
  type RunContext,
  wantsPermissionPrompts,
} from '../bridge/bridge.js';
import type { HostConfig, Project, RemoteMcpServer } from '../config/schema.js';
import { memoryBlock } from '../memory/memory.js';
import { buildAgyArgs } from '../runner/agy.js';
import { buildClaudeArgs, rewindFilesArgs } from '../runner/args.js';
import { ownUserPrompt } from '../runner/as-user.js';
import { buildChildEnv } from '../runner/env.js';
import type { Runner, RunOutcome } from '../runner/run.js';
import { sessionScratch } from '../runner/workspace.js';
import { limitResetAt } from '../scheduler/limits.js';
import { foldersNote, identityPrompt } from '../scheduler/prompt.js';
import type { JobControl, JobInfo } from '../scheduler/scheduler.js';
import type { SessionRow, Store } from '../store/store.js';
import { Semaphore } from '../util/concurrency.js';
import { webChannel } from '../web/chat.js';
import { formatDuration } from '../web/format.js';
import { type StreamPort, StreamReply, type TurnReply } from '../web/reply.js';
import { matchJob } from './job-match.js';
import { learnFromRun, learnReasons } from './learn.js';
import { Threads } from './threads.js';

/** Where conversations happen: dashboard threads (src/web/chat.ts); tests fake it. */
export interface ChatPort {
  /** Posts into a thread (or top-level when `threadTs` is undefined) and returns the new message's ts. */
  post(channel: string, threadTs: string | undefined, text: string): Promise<string>;
  delete(channel: string, ts: string): Promise<void>;
  update(channel: string, ts: string, text: string, blocks?: Block[]): Promise<void>;
  /** Posts a message with blocks (text, buttons; `text` is its plain version), top-level without `threadTs`. */
  postBlocks(channel: string, threadTs: string | undefined, text: string, blocks: Block[]): Promise<string>;
  /** Uploads bytes already read (see bridge `readChecked`), never a path read later. */
  uploadFile(
    channel: string,
    threadTs: string,
    file: { name: string; data: Buffer },
    comment?: string,
  ): Promise<void>;
  /** Live replies: the text and task list grow as Claude writes. */
  stream: StreamPort;
}

/** A message block (Block Kit's shape: `section`, `context`, `actions` with `tara:` buttons), kept loose. */
/** Comes before the message in a chat prompt, after its context (memory, cards). */
export const MESSAGE_HEADING = '## Message\n\n';

export type Block = { type: string; block_id?: string; [key: string]: unknown };

export interface IncomingMessage {
  channel: string;
  /** Thread root ts; equals `ts` for a top-level message. */
  threadTs: string;
  ts: string;
  user: string;
  text: string;
  /** "Send now" on a session page: stops the running turn, so this message is read next. */
  now?: boolean;
  /** An edited message (the session page's Edit): sent in place of an earlier one, dropping what followed. */
  rewind?: Rewind;
  /**
   * The person chose to go on with full access ("Do it with full access" on a card): the thread moves to
   * the chat user even when it is a job's (whose session may have read untrusted pages).
   */
  fullAccess?: boolean;
}

/**
 * Where an edited message goes. The conversation resumes after `at` (`--resume-session-at`); with no
 * `at` (the first message was edited) the thread already has a fresh session (`POST /sessions/<id>/edit`).
 */
export interface Rewind {
  /** The session the edited message is in. */
  sessionId: string;
  /** The edited message's uuid. */
  message: string;
  /** The assistant message to resume after; unset: a fresh session. */
  at?: string;
  /** Also put back the files Claude's edit tools changed since that message (`--rewind-files`). */
  files?: boolean;
}

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface ManagerDeps {
  projects: Project[];
  host: HostConfig;
  store: Store;
  chat: ChatPort;
  run: Runner;
  /** Scheduler, for "run <job name>". */
  jobs?: JobControl;
  /** Shared with the scheduler, so a reply in a job's thread waits for the job and "stop" reaches it. */
  threads?: Threads;
  /** Approval buttons, permission prompts and file uploads (tara's MCP tools). */
  bridge?: Bridge;
  /** The project's remote MCP servers from the Vault page (src/vault/mcp-servers.ts). */
  remoteMcpServers?: (project: string) => Record<string, RemoteMcpServer>;
  /**
   * Host `claude.chatRunAs`: a person's message hands the thread's session to this user, who runs it
   * from then on; `move` copies a started session into that user's Claude config.
   */
  chatUser?: { user: string; move: (cwd: string, sessionId: string) => Promise<void> };
  env?: NodeJS.ProcessEnv;
  log?: Logger;
  newSessionId?: () => string;
  now?: () => number;
}

/** Message senders that are a person: the dashboard (an unlocked browser) and the admin-token API. */
const PEOPLE = new Set(['dashboard', 'admin']);

const BASE_PROMPT = `You are running headless for a conversation on tara-agent's dashboard.
- The owner reads your replies on the dashboard, often on a phone: lead with the answer, keep it short, use a markdown table whenever the content fits one, bullets otherwise.
- Your text appears in the conversation as you write it, including notes between tool calls, so keep those to a word or two and put the answer at the end.
- You cannot ask questions mid-turn. If you need input, end your turn with the question.
- Messages sent while you work reach you as the next turn, after this one ends; one that follows a stopped turn may change the plan.
- Temporary files go in $TARA_SCRATCH (this conversation's own folder, deleted automatically later), never in the repo.`;

/** "stop", "please stop", "cancel it": the whole message, nothing else in it. */
const STOP =
  /^!?\s*(?:please\s+|pls\s+)?(?:stop|cancel|abort|halt)(?:\s+(?:it|now|this|that|please|pls))*\s*[.!]*$/i;

export const isStopRequest = (text: string) => STOP.test(text.trim());

export const threadKey = (channel: string, threadTs: string) => `${channel}:${threadTs}`;

/** A message older than this when found after a restart is not answered late: its sender is asked to resend. */
export const RECOVER_MAX_MS = 6 * 3_600_000;

/** A message as a recovery note quotes it: "“plan next week's posts”" (its first line, short). */
function quoteOf(text: string): string {
  const line =
    text
      .split('\n')
      .find((l) => l.trim())
      ?.trim() ?? '';
  return `“${line.length > 80 ? `${line.slice(0, 79)}…` : line}”`;
}

export class SessionManager {
  private readonly byChannel: Map<string, Project>;
  private readonly threads: Threads;
  private readonly slots: Semaphore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly log: Logger;
  private readonly newSessionId: () => string;
  private readonly now: () => number;
  private drainingNow = false;
  /** Messages that came while draining, kept in the store too (`inboxId`). */
  private readonly held: Array<{ msg: IncomingMessage; inboxId: number }> = [];

  constructor(private readonly deps: ManagerDeps) {
    this.byChannel = new Map(deps.projects.map((p) => [webChannel(p.config.name), p] as const));
    this.threads = deps.threads ?? new Threads();
    this.slots = new Semaphore(deps.host.concurrency);
    this.env = deps.env ?? process.env;
    this.log = deps.log ?? console;
    this.newSessionId = deps.newSessionId ?? randomUUID;
    this.now = deps.now ?? Date.now;
  }

  /** Resolves once the message is fully handled (for a prompt: after its turn finished). */
  async handle(msg: IncomingMessage): Promise<void> {
    const project = this.byChannel.get(msg.channel);
    if (!project) return;
    const text = msg.text.trim();
    if (!text) return;
    const key = threadKey(msg.channel, msg.threadTs);
    const reply = (text: string) => this.deps.chat.post(msg.channel, msg.threadTs, text);

    // "stop" stops whatever runs in this thread (a chat turn or a job) right away.
    if (!msg.rewind && isStopRequest(text)) {
      if (!this.threads.stop(key)) await reply('Nothing is running in this session.');
      return;
    }

    // "Run Weekly Redis Health Audit": start the job straight away, no model needed.
    if (!msg.rewind && (await this.runRequest(project, msg, text))) return;

    // Kept in the store until its turn ends: a crash while it waits (or works) doesn't lose it (`recover`).
    // Not an edit: recovered as a plain message it would land after the replies it was meant to replace.
    const inboxId = msg.rewind
      ? undefined
      : this.deps.store.addInbox({
          channel: msg.channel,
          threadTs: msg.threadTs,
          ts: msg.ts,
          user: msg.user,
          text: msg.text,
        });
    // Draining for a restart: a turn started now would be cut by it. The message waits (it is in the
    // store) and is answered once the drain ends, or after the restart (`recover`).
    if (this.drainingNow && inboxId !== undefined) {
      this.held.push({ msg, inboxId });
      await reply('⏸ tara-agent is restarting for an update. I’ll answer this as soon as it is back.');
      return;
    }
    try {
      // The running turn can't read new messages; this one goes next, once it has finished (or at once
      // with "Send now", which stops it).
      if (msg.now) this.threads.stop(key);
      else if (this.threads.busy(key))
        await reply('⏳ Noted. I’ll read this when the current work finishes. Say *stop* to stop it now.');
      await this.threads.run(key, (signal) => this.turn(project, key, msg, signal, inboxId));
    } finally {
      if (inboxId !== undefined) this.deps.store.removeInbox(inboxId);
    }
  }

  /**
   * Chat messages left unanswered by a crash (or a restart that didn't wait), found in the store at
   * start. One that was still waiting is answered now, as if it had just arrived; one older than
   * `RECOVER_MAX_MS`, or whose files are gone, gets a note asking to send it again. One whose turn had
   * started is not run again (it may have half done something): its thread says it was interrupted.
   */
  async recover(): Promise<void> {
    const { store, chat } = this.deps;
    const left = store.inbox();
    if (!left.length) return;
    this.log.warn(
      `${left.length} chat ${left.length === 1 ? 'message' : 'messages'} left from before the restart`,
    );
    const now = this.now();
    const runs: Promise<void>[] = [];
    for (const m of left) {
      store.removeInbox(m.id);
      const said = quoteOf(m.text);
      const note = (text: string) =>
        chat
          .post(m.channel, m.threadTs, text)
          .catch((err: Error) => this.log.warn(`recovery note not posted: ${err.message}`));
      if (m.startedAt !== undefined) {
        await note(
          `⚠️ tara-agent restarted while I was working on ${said}. I may have done part of it: reply to continue, or check before asking again.`,
        );
        continue;
      }
      if (now - m.receivedAt > RECOVER_MAX_MS) {
        await note(`⚠️ Your message ${said} was lost in a restart. Send it again if it still matters.`);
        continue;
      }
      await note(`↩️ Picking up your message ${said}: it was waiting when tara-agent restarted.`);
      runs.push(
        this.handle({
          channel: m.channel,
          threadTs: m.threadTs,
          ts: m.ts,
          user: m.user,
          text: m.text,
        }).catch((err: Error) => this.log.error(`recovered message: ${err.message}`)),
      );
    }
    await Promise.all(runs);
  }

  /** Handles "run <job name>". False when the message isn't one (it then goes to Claude). */
  private async runRequest(project: Project, msg: IncomingMessage, text: string): Promise<boolean> {
    const jobs = this.deps.jobs;
    if (!jobs) return false;
    const match = matchJob(text, jobs.list(project.config.name));
    // A top-level request gets its own thread for the run; inside a conversation, the run posts its own message.
    const ownThread = msg.threadTs === msg.ts;
    if (!match) return ownThread && this.offerOtherProject(project, msg, text);
    if ('job' in match) {
      await this.startJob(project, match.job, msg.user, msg.channel, msg.threadTs, ownThread);
      return true;
    }
    await this.deps.chat.postBlocks(msg.channel, msg.threadTs, 'Which job should I run?', [
      { type: 'section', text: { type: 'mrkdwn', text: '*Which job should I run?*' } },
      {
        type: 'actions',
        elements: match.choices.map((job, i) => ({
          type: 'button',
          text: { type: 'plain_text', text: job.name.slice(0, 75) },
          action_id: `tara:runjob:${i}`,
          value: `${job.id}|${ownThread ? 1 : 0}`,
        })),
      },
    ]);
    return true;
  }

  /**
   * "run <job>" asked in a project with no such job, when exactly one other project has it: a
   * "Run in <project>" button instead of a model turn. The tap is the Inbox's "Ask in <project>" move
   * (src/web/start-chat.ts), which asks the thread's first message there, where it starts the job.
   */
  private async offerOtherProject(project: Project, msg: IncomingMessage, text: string): Promise<boolean> {
    const jobs = this.deps.jobs;
    if (!jobs) return false;
    const found = this.deps.projects.flatMap((p) => {
      if (p === project) return [];
      const m = matchJob(text, jobs.list(p.config.name));
      return m && 'job' in m ? [{ project: p, job: m.job }] : [];
    });
    const [only] = found;
    if (found.length !== 1 || !only) return false;
    const there = only.project.config.title ?? only.project.config.name;
    const here = project.config.title ?? project.config.name;
    const note = `🧭 *${only.job.name}* is a job of *${there}*, not ${here}.`;
    await this.deps.chat.postBlocks(msg.channel, msg.threadTs, note, [
      { type: 'section', text: { type: 'mrkdwn', text: note } },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: `tara:move:${only.project.config.name}`,
            value: only.project.config.name,
            text: { type: 'plain_text', text: `Run in ${there}`.slice(0, 75) },
          },
        ],
      },
    ]);
    return true;
  }

  /** A tap on one of the "Which job should I run?" buttons. */
  async runButton(tap: ButtonTap): Promise<void> {
    const project = this.byChannel.get(tap.channel);
    const [id = '', own] = tap.value.split('|');
    const job = project && this.deps.jobs?.list(project.config.name).find((j) => j.id === id);
    if (!project || !job) return;
    await this.deps.chat
      .update(tap.channel, tap.messageTs, `▶️ ${job.name}`, [
        { type: 'section', text: { type: 'mrkdwn', text: `▶️ *${job.name}*` } },
      ])
      .catch(() => {});
    await this.startJob(project, job, tap.user, tap.channel, tap.threadTs ?? tap.messageTs, own === '1');
  }

  private async startJob(
    project: Project,
    job: JobInfo,
    user: string,
    channel: string,
    threadTs: string,
    ownThread: boolean,
  ): Promise<void> {
    const reply = (text: string) => this.deps.chat.post(channel, threadTs, text);
    if (!job.enabled) {
      await reply(
        `⏸ *${job.name}* is paused. Turn it back on in \`.tara/jobs.json\` (or the dashboard) first.`,
      );
      return;
    }
    const result = this.deps.jobs?.trigger(
      project.config.name,
      job.id,
      user,
      ownThread ? { channel, ts: threadTs } : undefined,
    );
    if (result === 'running') await reply(`🔄 *${job.name}* is already running.`);
    else if (result === 'started' && !ownThread)
      await reply(`▶️ Started *${job.name}*. It runs in a session of its own (see Sessions or the Inbox).`);
  }

  /** Stops every running turn (used on shutdown). */
  stopAll(): void {
    this.threads.stopAll();
  }

  /** Draining before a restart (`POST /drain`): new chat turns wait. A drain that ends without one lets them go. */
  set draining(on: boolean) {
    this.drainingNow = on;
    if (on) return;
    for (const { msg, inboxId } of this.held.splice(0)) {
      this.deps.store.removeInbox(inboxId);
      void this.handle(msg).catch((err: Error) => this.log.error(`held message: ${err.message}`));
    }
  }

  /**
   * Before an edited message is sent: checks the thread is still on the session it was edited in, and
   * puts the files back when asked. Files go first: once the conversation is cut, the CLI no longer
   * knows the edited message. Throws (the turn then fails with the reason, and nothing is sent).
   */
  private async rewind(
    project: Project,
    session: SessionRow,
    rewind: Rewind,
    signal: AbortSignal,
  ): Promise<void> {
    if (rewind.at && (session.sessionId !== rewind.sessionId || !session.started))
      throw new Error(
        'This conversation changed since the message was edited. Open it again and edit there.',
      );
    if (!rewind.files) return;
    const undo = await this.deps.run({
      bin: this.deps.host.claude.bin,
      args: rewindFilesArgs(rewind.sessionId, rewind.message),
      cwd: project.dir,
      user: session.runAs,
      env: buildChildEnv(this.env, project.config.billing),
      prompt: '',
      timeoutMs: 120_000,
      signal,
      standalone: true,
    });
    if (undo.status !== 'ok')
      throw new Error(
        `Could not put the files back, so the edited message was not sent: ${undo.error ?? undo.status}`,
      );
  }

  /**
   * A person writing in a thread hands its session to the chat user (host `claude.chatRunAs`), who runs
   * every later turn of it, even in a job's thread. A started session is copied into that user's Claude
   * config first; if that fails, it stays where it is. agy sessions live in agy's own store and stay.
   */
  private async handOver(project: Project, session: SessionRow): Promise<SessionRow> {
    const to = this.deps.chatUser;
    if (!to || session.runAs === to.user || session.harness === 'agy') return session;
    if (session.started)
      try {
        await to.move(project.dir, session.sessionId);
      } catch (err) {
        this.log.error(
          `[${project.config.name}] could not hand session ${session.sessionId} to ${to.user}: ${(err as Error).message}`,
        );
        return session;
      }
    return { ...session, runAs: to.user };
  }

  private freshSession(project: Project, key: string): SessionRow {
    return {
      threadKey: key,
      project: project.config.name,
      sessionId: this.newSessionId(),
      model: project.config.chatModel,
      started: false,
    };
  }

  private async turn(
    project: Project,
    key: string,
    msg: IncomingMessage,
    signal: AbortSignal,
    /** Its `inbox` row, marked started once the turn has its slot. */
    inboxId?: number,
  ): Promise<void> {
    const { chat, store, host } = this.deps;
    const name = project.config.name;
    const intervalMs = host.statusIntervalSeconds * 1000;
    const reply: TurnReply = new StreamReply(
      chat.stream,
      msg.channel,
      msg.threadTs,
      this.slots.busy,
      Math.min(intervalMs, 1000),
    );
    let session: SessionRow;
    let permissionPrompts: boolean;
    let jobId: string | undefined;
    let effort: string | undefined;
    let bridgeContext: RunContext;
    let bridged: ReturnType<NonNullable<typeof this.deps.bridge>['open']> | undefined;
    let remote: Record<string, RemoteMcpServer> | undefined;
    let appendSystemPrompt: string;
    try {
      session = store.getSession(key) ?? this.freshSession(project, key);
      // A reply in a job's thread: cards it raises belong to that job, so their decisions continue as the
      // job (its locks, timeout and `handoff`), like the cards of the run itself.
      jobId = store.threadJob(key);
      // A person's message moves the thread to the chat user, except in a job's thread: the job may have
      // read pages written by anyone, and its session would take that text along to a user with more
      // rights. There it stays the run user until the person picks "Do it with full access" on a card.
      if (msg.fullAccess || (PEOPLE.has(msg.user) && !jobId)) session = await this.handOver(project, session);
      store.saveSession(session);
      permissionPrompts = wantsPermissionPrompts(project.config.permissionMode);
      // A job's own effort carries on into replies in its thread (and their learning turns).
      effort = (jobId && this.deps.jobs?.effort?.(name, jobId)) || host.claude.effort;
      bridgeContext = {
        project,
        channel: msg.channel,
        threadTs: msg.threadTs,
        kind: 'chat',
        permissionPrompts,
        user: msg.user,
        jobId,
        osUser: session.runAs,
      };
      bridged = this.deps.bridge?.open(bridgeContext);
      const remoteServers = this.deps.remoteMcpServers?.(name) ?? {};
      remote = Object.keys(remoteServers).length ? remoteServers : undefined;
      appendSystemPrompt = [
        identityPrompt(host.agentName),
        BASE_PROMPT,
        bridged && this.deps.bridge?.prompt(),
        bridged && this.deps.jobs && JOB_TOOLS_PROMPT,
        session.runAs && ownUserPrompt(session.runAs),
        project.systemPrompt,
      ]
        .filter(Boolean)
        .join('\n\n');
    } catch (err) {
      // Setup failed before a slot or the CLI (a bridge file that can't be written, SQLite busy): the
      // person still hears why, instead of a message with no reply at all.
      const error = (err as Error).message;
      this.log.error(`[${name}] chat turn could not start: ${(err as Error).stack ?? error}`);
      bridged?.dispose();
      const at = this.now();
      const failed: RunOutcome = {
        status: 'error',
        text: '',
        durationMs: 0,
        toolCalls: 0,
        permissionDenials: [],
        error,
      };
      await this.report(project, key, reply, failed).catch((e) =>
        this.log.error(`[${name}] failed to post result: ${(e as Error).message}`),
      );
      store.recordRun({
        kind: 'chat',
        project: name,
        threadKey: key,
        startedAt: at,
        endedAt: at,
        status: 'error',
        error,
      });
      return;
    }
    // The slot is taken only after the setup above, and released in the finally below: a setup error
    // (SQLite busy, a bridge file that can't be written) must never leak a chat slot.
    const release = await this.slots.acquire();
    if (inboxId !== undefined) store.startInbox(inboxId);
    reply.working();
    const startedAt = this.now();
    let env: NodeJS.ProcessEnv = {};
    let toolErrors = 0;
    let outcome: RunOutcome;
    let setupFailed = false;
    try {
      if (msg.rewind) await this.rewind(project, session, msg.rewind, signal);
      const scratch = sessionScratch(project, host.stateDir as string, 'chat', session.sessionId);
      // TARA_THREAD: a project server that makes a card for this chat passes it on, so the card lands here.
      env = {
        ...buildChildEnv(this.env, project.config.billing),
        TARA_SCRATCH: scratch,
        TARA_THREAD: key,
      };
      // The first message of a session says where the folder is (the Write tool needs absolute paths).
      const cards = session.started ? '' : threadCards(store, msg.channel, msg.threadTs);
      // A new conversation starts from the project memory; a continued one has it already.
      const memory = session.started
        ? ''
        : memoryBlock(project, store, { now: this.now(), timeZone: host.timezone });
      // Context first; the message after a `## Message` heading, so pages can show it alone.
      const prompt = `${memory ? `${memory}\n\n` : ''}${cards}${MESSAGE_HEADING}${msg.text}${session.started ? '' : `\n\n${foldersNote({ scratch })}`}`;
      // A reply in the thread of a job that ran on agy continues that agy conversation, under the job's
      // own rules. Without them (the job is gone or has none) only tara's tools are allowed: a reply must
      // never get more than the run had, so it never skips agy's checks.
      const timeoutMs = host.claude.chatTimeoutMinutes * 60_000;
      const agy =
        session.harness === 'agy'
          ? buildAgyArgs({
              conversationId: session.started ? session.sessionId : undefined,
              model: session.model,
              permissionMode: project.config.permissionMode,
              permissions: (jobId && this.deps.jobs?.agyPermissions?.(name, jobId)) || {
                allow: [],
                deny: [],
                ask: [],
              },
              timeoutMs,
            })
          : undefined;
      outcome = await this.deps.run({
        harness: session.harness,
        bin: agy ? host.agy.bin : host.claude.bin,
        args:
          agy?.args ??
          buildClaudeArgs({
            sessionId: session.sessionId,
            resume: session.started,
            resumeAt: msg.rewind?.at,
            permissionMode: project.config.permissionMode,
            model: session.model,
            effort,
            allowedTools: project.config.allowedTools,
            mcpConfig: bridged?.mcpConfigPath,
            permissionPrompts,
            partialMessages: true,
          }),
        agy: agy && { mcpConfig: bridged?.mcpConfigPath, settings: agy.settings },
        mcpServers: remote,
        cwd: project.dir,
        user: session.runAs,
        env,
        prompt,
        systemPrompt: appendSystemPrompt,
        timeoutMs,
        signal,
        label: {
          project: name,
          kind: 'chat',
          title: msg.text,
          thread: { channel: msg.channel, ts: msg.threadTs },
        },
        onEvent: (event) => {
          if (event.kind === 'init' && !session.started) {
            session = { ...session, sessionId: event.sessionId || session.sessionId, started: true };
            store.saveSession(session);
          }
          // Sub-agents work out of sight; their parent "Agent" step stands for them.
          if ('parent' in event && event.parent) return;
          if (event.kind === 'tool') reply.toolStart(event.id, event.status);
          else if (event.kind === 'tool_result') {
            if (event.isError) toolErrors++;
            reply.toolEnd(event.id, !event.isError);
          } else if (event.kind === 'text_start') reply.textBreak();
          else if (event.kind === 'text') reply.text(event.text);
        },
      });
    } catch (err) {
      // Setup failed before the CLI ran (e.g. billing "api" without a key, an edit that can't be sent).
      setupFailed = true;
      outcome = {
        status: 'error',
        text: '',
        durationMs: 0,
        toolCalls: 0,
        permissionDenials: [],
        error: (err as Error).message,
      };
    } finally {
      bridged?.dispose();
      release();
    }

    try {
      await this.report(project, key, reply, outcome);
    } catch (err) {
      this.log.error(`[${name}] failed to post result: ${(err as Error).message}`);
    }
    store.recordRun({
      kind: 'chat',
      project: name,
      threadKey: key,
      sessionId: outcome.sessionId ?? session.sessionId,
      model: outcome.model ?? session.model,
      startedAt,
      endedAt: this.now(),
      status: outcome.status,
      costUsd: outcome.costUsd,
      inputTokens: outcome.usage?.input,
      outputTokens: outcome.usage?.output,
      cacheReadTokens: outcome.usage?.cacheRead,
      cacheCreationTokens: outcome.usage?.cacheCreation,
      contextTokens: outcome.contextTokens,
      toolCalls: outcome.toolCalls,
      rateLimitUtilization: outcome.rateLimit?.utilization,
      error: outcome.error,
      output: outcome.text,
    });
    this.log.info(
      `[${name}] turn ${outcome.status} in ${formatDuration(outcome.durationMs)} (${outcome.toolCalls} tools)`,
    );

    // Learning turn (selfImprove). Still inside this thread's queue, so the next message waits for it
    // instead of resuming the same session at the same time.
    // Only when the CLI really started the session (setup errors have nothing to learn from).
    // Learning turns resume with Claude, so agy sessions don't get one.
    const reasons =
      session.started && !setupFailed && session.harness !== 'agy'
        ? learnReasons(project.config.selfImprove, outcome, toolErrors)
        : undefined;
    if (reasons) {
      const releaseLearn = await this.slots.acquire();
      try {
        await learnFromRun(
          { host, store, chat, run: this.deps.run, log: this.log, bridge: this.deps.bridge, now: this.now },
          {
            project,
            sessionId: outcome.sessionId ?? session.sessionId,
            user: session.runAs,
            model: session.model,
            appendSystemPrompt,
            bridge: bridged ? bridgeContext : undefined,
            allowedTools: project.config.allowedTools,
            env,
            mcpServers: remote,
            reasons,
            channel: msg.channel,
            threadTs: msg.threadTs,
            threadKey: key,
            label: 'This conversation',
            effort,
            signal,
          },
        );
      } finally {
        releaseLearn();
      }
    }
  }

  private async report(project: Project, key: string, reply: TurnReply, o: RunOutcome) {
    const { store } = this.deps;
    const meta = [
      formatDuration(o.durationMs),
      `${o.toolCalls} ${o.toolCalls === 1 ? 'step' : 'steps'}`,
      o.model,
    ]
      .filter(Boolean)
      .join(' · ');
    const cost =
      project.config.billing === 'api' && o.costUsd !== undefined ? ` · $${o.costUsd.toFixed(2)}` : '';

    let summary: string;
    switch (o.status) {
      case 'ok':
        summary = `✅ Done · ${meta}${cost}`;
        break;
      case 'limit': {
        const resetAt = limitResetAt(o, this.deps.host.timezone, this.now());
        // Scheduled runs on this CLI wait for the reset too, instead of each starting and failing.
        this.deps.jobs?.noteLimit?.(store.getSession(key)?.harness ?? 'claude', resetAt);
        const resets = ` Resets ${new Intl.DateTimeFormat('en-GB', {
          timeZone: this.deps.host.timezone,
          weekday: 'short',
          hour: '2-digit',
          minute: '2-digit',
        }).format(resetAt)}.`;
        summary = `⏸ Claude usage limit reached.${resets} Reply again later to continue.`;
        break;
      }
      case 'timeout':
        summary = `⌛ Timed out after ${formatDuration(o.durationMs)}. The session is kept; reply to continue.`;
        break;
      case 'aborted':
        summary = `⏹ Stopped after ${formatDuration(o.durationMs)}.`;
        break;
      default: {
        if (/no conversation found/i.test(o.error ?? '')) {
          store.deleteSession(key);
          summary = '❌ This session no longer exists on the host. The next message starts a fresh one.';
        } else {
          summary = `❌ Failed: ${(o.error ?? 'unknown error').slice(0, 800)}`;
        }
      }
    }

    // In bypassPermissions only hooks (e.g. own-tabs) and deny rules refuse a tool, and `allowedTools`
    // overrides neither: the run already saw the hook's reason, so the advice would only mislead.
    const notes =
      o.permissionDenials.length > 0 && project.config.permissionMode !== 'bypassPermissions'
        ? [
            `⚠️ Blocked by permission mode \`${project.config.permissionMode}\`: ${o.permissionDenials.join(', ')}. ` +
              'Allow them with `allowedTools` in `.tara/config.json`.',
          ]
        : [];
    await reply.finish({ summary, ok: o.status === 'ok', answer: o.text, notes });
  }
}

/**
 * What a chat that starts in a thread of cards needs to know first: the cards posted there (a run's
 * thread, a card's `Run <Kind>` thread, or an older `📌` day thread), so "this one" or "the captcha" makes sense.
 */
export function threadCards(store: Pick<Store, 'itemsInThread'>, channel: string, threadTs: string): string {
  const items = store.itemsInThread(channel, threadTs);
  if (items.length === 0) return '';
  const lines = items.map((i) => {
    const detail = (i.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
    return `- ${i.title} (item ${i.id}, ${i.kind}, ${i.status}${i.decision ? `: ${i.decision}` : ''})${detail ? `: ${detail}` : ''}`;
  });
  return `## Cards in this thread\nThese cards were raised in this conversation (oldest first). The message below is most likely about them.\n${lines.join('\n')}\n\n`;
}
