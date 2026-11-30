import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type Bridge, JOB_TOOLS_PROMPT, type RunContext, wantsPermissionPrompts } from '../bridge/bridge.js';
import type { HostConfig, Project } from '../config/schema.js';
import { memoryBlock } from '../memory/memory.js';
import { buildAgyArgs } from '../runner/agy.js';
import { buildClaudeArgs } from '../runner/args.js';
import { buildChildEnv } from '../runner/env.js';
import type { Runner, RunOutcome } from '../runner/run.js';
import { sessionScratch } from '../runner/workspace.js';
import { limitResetAt } from '../scheduler/limits.js';
import { foldersNote, identityPrompt } from '../scheduler/prompt.js';
import type { JobControl, JobInfo } from '../scheduler/scheduler.js';
import { findRunJob, parseScheduledRun, SCHEDULE_BY } from '../scheduler/slack-trigger.js';
import type { ButtonTap } from '../slack/app.js';
import { formatDuration } from '../slack/format.js';
import { EditReply, type StreamPort, StreamReply, type TurnReply } from '../slack/reply.js';
import type { SessionRow, Store } from '../store/store.js';
import { Semaphore } from '../util/concurrency.js';
import { isWebChannel, streamFor, webChannel, webOf } from '../web/chat.js';
import { postSummary } from '../web/summary.js';
import { matchJob } from './job-match.js';
import { learnFromRun, learnReasons } from './learn.js';
import { Threads } from './threads.js';

/** The chat platform as the session manager sees it. Slack implements it; tests fake it. */
export interface ChatPort {
  /** Posts into a thread (or top-level when `threadTs` is undefined) and returns the new message's ts. */
  post(channel: string, threadTs: string | undefined, text: string): Promise<string>;
  /**
   * Posts as a person (a user token): scheduled-run triggers (top-level) and messages from the Approvals
   * page that start a chat in a card's thread. Unset: they are posted as the bot.
   */
  postAsUser?(channel: string, text: string, threadTs?: string): Promise<string>;
  delete(channel: string, ts: string): Promise<void>;
  update(channel: string, ts: string, text: string, blocks?: SlackBlock[]): Promise<void>;
  /** Posts a Block Kit message (text is the notification/fallback text), top-level without `threadTs`. */
  postBlocks(
    channel: string,
    threadTs: string | undefined,
    text: string,
    blocks: SlackBlock[],
  ): Promise<string>;
  /** Uploads a local file into a thread. */
  /** Uploads bytes already read (see bridge `readChecked`), never a path read later. */
  uploadFile(
    channel: string,
    threadTs: string,
    file: { name: string; data: Buffer },
    comment?: string,
  ): Promise<void>;
  /** Native message streaming, when the platform has it. */
  stream?: StreamPort;
  /** The stream for one channel (the router: the dashboard always streams, Slack when it can). */
  streamFor?(channel: string): StreamPort | undefined;
  react(channel: string, ts: string, emoji: string): Promise<void>;
  unreact(channel: string, ts: string, emoji: string): Promise<void>;
}

/** A Slack Block Kit block, kept loose on purpose: only the bridge builds them. */
export type SlackBlock = { type: string; block_id?: string; [key: string]: unknown };

export interface IncomingMessage {
  channel: string;
  /** Thread root ts; equals `ts` for a top-level message. */
  threadTs: string;
  ts: string;
  user: string;
  text: string;
  /** Files posted with the message (photos, PDFs), saved to the session's scratch folder for Claude. */
  attachments?: Attachment[];
  /** Posted by the bot itself: only its scheduled-run trigger messages get this far. */
  fromSelf?: boolean;
  /**
   * A Slack user id to mention in a new message once the turn has answered (whoever sent a note from
   * the Approvals page, not `user`, which may be the user token's account), so they get a notification:
   * Slack doesn't notify on a streamed or edited answer.
   */
  mentionWhenDone?: string;
  /**
   * A run nobody is watching (a scheduled task, a voice request, a card's decision) in a dashboard
   * thread: its result is posted in Slack under this name (Slack mrkdwn) when the turn ends.
   */
  summary?: string;
}

export interface Attachment {
  name: string;
  fetch(): Promise<Buffer>;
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
  env?: NodeJS.ProcessEnv;
  log?: Logger;
  newSessionId?: () => string;
  now?: () => number;
  /** A thread's link: a Slack thread's, or a dashboard thread's page (for chat summaries). */
  threadUrl?: (channel: string, ts: string) => string | undefined;
  /** The Approvals page, linked from a chat summary whose turn left cards there. */
  approvalsUrl?: string;
}

const BASE_PROMPT = `You are running headless for a Slack thread, through tara-agent.
- People read your replies in Slack, often on a phone: lead with the answer, keep it short, use a markdown table whenever the content fits one, bullets otherwise.
- Your text appears in the thread as you write it, including notes between tool calls, so keep those to a word or two and put the answer at the end.
- Each message starts with the sender's Slack mention, e.g. "<@U123>: ...". Several people may share a thread.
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

  constructor(private readonly deps: ManagerDeps) {
    this.byChannel = new Map(
      deps.projects.flatMap((p) => [
        [p.config.slackChannel, p] as const,
        // Dashboard threads: messages typed on a session page, and runs started there.
        [webChannel(p.config.name), p] as const,
      ]),
    );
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
    if (msg.fromSelf) {
      await this.scheduledRun(project, msg);
      return;
    }
    const onDashboard = isWebChannel(msg.channel);
    const { allowedUsers } = project.config;
    // A dashboard message comes from someone who unlocked the dashboard, not a Slack member.
    if (!onDashboard && allowedUsers.length > 0 && !allowedUsers.includes(msg.user)) {
      this.log.warn(`[${project.config.name}] ignored message from ${msg.user} (not in allowedUsers)`);
      return;
    }
    const text = msg.text.trim();
    if (!text && !msg.attachments?.length) return;
    // "Run <id>" at the top level: the scheduler's trigger when a slot of that job is waiting for it,
    // otherwise a person's own request, handled as "run <job name>" below.
    if (msg.threadTs === msg.ts && parseScheduledRun(text) && (await this.scheduledRun(project, msg))) return;
    // A reply under a dashboard run's Slack summary (or a copy of its card) continues that run's session:
    // the answer comes in this Slack thread, the session and its lock are the dashboard thread's.
    const own = threadKey(msg.channel, msg.threadTs);
    const key = (!onDashboard && msg.threadTs !== msg.ts && this.deps.store.threadAlias(own)) || own;
    const reply = (text: string) => this.deps.chat.post(msg.channel, msg.threadTs, text);

    // "stop" stops whatever runs in this thread (a chat turn or a job) right away.
    if (isStopRequest(text)) {
      if (!this.threads.stop(key)) await reply('Nothing is running in this thread.');
      return;
    }

    // "Run Weekly Redis Health Audit": start the job straight away, no model needed.
    if (await this.runRequest(project, msg, text)) return;

    // Kept in the store until its turn ends: a crash while it waits (or works) doesn't lose it (`recover`).
    const inboxId = this.deps.store.addInbox({
      channel: msg.channel,
      threadTs: msg.threadTs,
      ts: msg.ts,
      user: msg.user,
      text: msg.text,
      summary: msg.summary,
      mention: msg.mentionWhenDone,
      files: msg.attachments?.length ?? 0,
    });
    try {
      // The running turn can't read new messages; this one goes next, once it has finished.
      if (this.threads.busy(key))
        await reply('⏳ Noted. I’ll read this when the current work finishes. Say *stop* to stop it now.');
      await this.threads.run(key, (signal) => this.turn(project, key, msg, signal, inboxId));
    } finally {
      this.deps.store.removeInbox(inboxId);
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
      if (m.files > 0 || now - m.receivedAt > RECOVER_MAX_MS) {
        await note(
          `⚠️ Your message ${said} was lost in a restart${m.files ? ' with its files' : ''}. Send it again if it still matters.`,
        );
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
          ...(m.summary && { summary: m.summary }),
          ...(m.mention && { mentionWhenDone: m.mention }),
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
    if (!match) return false;
    // A top-level request gets its own thread for the run; inside a conversation, the run posts its own message.
    const ownThread = msg.threadTs === msg.ts;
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
   * A trigger message for a scheduled slot: the run happens in its thread. False when no slot of that
   * job is waiting (a person typed "Run <id>", or Slack redelivered an old trigger).
   */
  private async scheduledRun(project: Project, msg: IncomingMessage): Promise<boolean> {
    const said = parseScheduledRun(msg.text);
    const job =
      said && this.deps.jobs ? findRunJob(this.deps.jobs.list(project.config.name), said) : undefined;
    if (!job || msg.threadTs !== msg.ts || !this.deps.jobs) return false;
    // The bot's own "Run <id>" that opened a thread for a run already going (a queue, Run now): nothing to start.
    if (!job.enabled && msg.fromSelf) return true;
    // A trigger that can't run says why inside its own thread (never at the channel's top level) and
    // gets a reaction, so the channel's list of runs shows it didn't run.
    if (!job.enabled) {
      await this.startJob(project, job, SCHEDULE_BY, msg.channel, msg.ts, true); // says it's paused
      await this.deps.chat.react(msg.channel, msg.ts, 'double_vertical_bar').catch(() => {});
      return true;
    }
    const result = this.deps.jobs.trigger(project.config.name, job.id, SCHEDULE_BY, {
      channel: msg.channel,
      ts: msg.ts,
    });
    if (result === 'running') {
      await this.deps.chat.post(msg.channel, msg.ts, `🔄 *${job.name}* is already running.`);
      await this.deps.chat.react(msg.channel, msg.ts, 'repeat').catch(() => {});
    }
    return result !== 'unknown';
  }

  /** A tap on one of the "Which job should I run?" buttons. */
  async runButton(tap: ButtonTap): Promise<void> {
    const project = this.byChannel.get(tap.channel);
    const [id = '', own] = tap.value.split('|');
    const job = project && this.deps.jobs?.list(project.config.name).find((j) => j.id === id);
    if (!project || !job) return;
    const { allowedUsers } = project.config;
    if (allowedUsers.length > 0 && !allowedUsers.includes(tap.user)) return;
    await this.deps.chat
      .update(tap.channel, tap.messageTs, `▶️ ${job.name}`, [
        { type: 'section', text: { type: 'mrkdwn', text: `▶️ *${job.name}*, picked by <@${tap.user}>` } },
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
    // Asked for as a reply in a Slack thread (a run's summary, a chat): a dashboard run answers there.
    const answersHere = !ownThread && !isWebChannel(channel) && job.delivery !== 'thread';
    const result = this.deps.jobs?.trigger(
      project.config.name,
      job.id,
      user,
      ownThread ? { channel, ts: threadTs } : undefined,
      answersHere ? { replyIn: { channel, ts: threadTs } } : undefined,
    );
    if (result === 'running') await reply(`🔄 *${job.name}* is already running.`);
    else if (result === 'started' && !ownThread)
      await reply(
        answersHere
          ? `▶️ Started *${job.name}*. Its result comes in this thread; the run itself is on the dashboard.`
          : `▶️ Started *${job.name}*. It posts its own message in this channel.`,
      );
  }

  /** Stops every running turn (used on shutdown). */
  stopAll(): void {
    this.threads.stopAll();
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

  /** Saves the message's files to `<scratch>/slack/` and returns the prompt lines naming them ('' if none). */
  private async saveAttachments(scratch: string, msg: IncomingMessage): Promise<string> {
    if (!msg.attachments?.length) return '';
    const dir = path.join(scratch, 'slack');
    await mkdir(dir, { recursive: true });
    const lines: string[] = [];
    for (const [i, file] of msg.attachments.entries()) {
      const target = path.join(dir, `${msg.ts}-${i + 1}-${file.name.replace(/[^\w.-]+/g, '_')}`);
      try {
        await writeFile(target, await file.fetch());
        lines.push(`- ${target}`);
      } catch (err) {
        this.log.warn(`attachment ${file.name} not saved: ${(err as Error).message}`);
        lines.push(`- ${file.name} (could not be downloaded)`);
      }
    }
    return `\n\nAttached files (read them with the Read tool):\n${lines.join('\n')}`;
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
    const streaming = streamFor(chat, msg.channel);
    const reply: TurnReply = streaming
      ? new StreamReply(
          chat,
          streaming,
          msg.channel,
          msg.threadTs,
          msg.user,
          this.slots.busy,
          Math.min(intervalMs, 1000),
        )
      : new EditReply(chat, msg.channel, msg.threadTs, this.slots.busy, intervalMs);
    await chat.react(msg.channel, msg.ts, 'eyes').catch(() => {});
    let session = store.getSession(key) ?? this.freshSession(project, key);
    store.saveSession(session);
    const permissionPrompts = wantsPermissionPrompts(project.config.permissionMode);
    // A reply in a job's thread: cards it raises belong to that job, so their decisions continue as the
    // job (its locks, timeout and `handoff`), like the cards of the run itself.
    const jobId = store.threadJob(key);
    // A job's own effort carries on into replies in its thread (and their learning turns).
    const effort = (jobId && this.deps.jobs?.effort?.(name, jobId)) || host.claude.effort;
    const bridgeContext: RunContext = {
      project,
      channel: msg.channel,
      threadTs: msg.threadTs,
      kind: 'chat',
      permissionPrompts,
      user: msg.user,
      jobId,
    };
    const bridged = this.deps.bridge?.open(bridgeContext);
    const appendSystemPrompt = [
      identityPrompt(host.agentName),
      BASE_PROMPT,
      bridged && this.deps.bridge?.prompt(),
      bridged && this.deps.jobs && JOB_TOOLS_PROMPT,
      project.systemPrompt,
    ]
      .filter(Boolean)
      .join('\n\n');
    // The slot is taken only after the setup above, and released in the finally below: a setup error
    // (SQLite busy, a bridge file that can't be written) must never leak a chat slot.
    const release = await this.slots.acquire();
    if (inboxId !== undefined) store.startInbox(inboxId);
    reply.working();
    const startedAt = this.now();
    let env: NodeJS.ProcessEnv = {};
    let toolErrors = 0;
    let outcome: RunOutcome;
    try {
      const scratch = sessionScratch(project, host.stateDir as string, 'chat', session.sessionId);
      // TARA_THREAD: a project server that makes a card for this chat passes it on, so the card lands here.
      env = {
        ...buildChildEnv(this.env, project.config.billing),
        TARA_SCRATCH: scratch,
        TARA_THREAD: key,
      };
      const files = await this.saveAttachments(scratch, msg);
      // The first message of a session says where the folder is (the Write tool needs absolute paths).
      const cards = session.started ? '' : threadCards(store, msg.channel, msg.threadTs);
      // A new conversation starts from the project memory; a continued one has it already.
      const memory = session.started
        ? ''
        : memoryBlock(project, store, { now: this.now(), timeZone: host.timezone });
      const prompt = `${memory ? `${memory}\n\n` : ''}${cards}<@${msg.user}>: ${msg.text}${files}${session.started ? '' : `\n\n${foldersNote({ scratch })}`}`;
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
            permissionMode: project.config.permissionMode,
            model: session.model,
            effort,
            allowedTools: project.config.allowedTools,
            mcpConfig: bridged?.mcpConfigPath,
            permissionPrompts,
            partialMessages: Boolean(streaming),
          }),
        agy: agy && { mcpConfig: bridged?.mcpConfigPath, settings: agy.settings },
        cwd: project.dir,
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
      // Setup failed before the CLI ran (e.g. billing "api" without a key).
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
      await this.report(project, key, msg, reply, outcome);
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
    });
    this.log.info(
      `[${name}] turn ${outcome.status} in ${formatDuration(outcome.durationMs)} (${outcome.toolCalls} tools)`,
    );

    // Learning turn (selfImprove). Still inside this thread's queue, so the next message waits for it
    // instead of resuming the same session at the same time.
    // Only when the CLI really started the session (setup errors have nothing to learn from).
    // Learning turns resume with Claude, so agy sessions don't get one.
    const reasons =
      session.started && session.harness !== 'agy'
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
            model: session.model,
            appendSystemPrompt,
            bridge: bridged ? bridgeContext : undefined,
            allowedTools: project.config.allowedTools,
            env,
            reasons,
            channel: msg.channel,
            threadTs: msg.threadTs,
            threadKey: key,
            label: 'This conversation',
            effort,
          },
        );
      } finally {
        releaseLearn();
      }
    }
  }

  private async report(project: Project, key: string, msg: IncomingMessage, reply: TurnReply, o: RunOutcome) {
    const { chat, store } = this.deps;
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
    let reaction: string;
    switch (o.status) {
      case 'ok':
        summary = `✅ Done · ${meta}${cost}`;
        reaction = 'white_check_mark';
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
        reaction = 'double_vertical_bar';
        break;
      }
      case 'timeout':
        summary = `⌛ Timed out after ${formatDuration(o.durationMs)}. The session is kept; reply to continue.`;
        reaction = 'hourglass';
        break;
      case 'aborted':
        summary = `⏹ Stopped after ${formatDuration(o.durationMs)}.`;
        reaction = 'black_square_for_stop';
        break;
      default: {
        if (/no conversation found/i.test(o.error ?? '')) {
          store.deleteSession(key);
          summary =
            '❌ This thread’s session no longer exists on the host. The next message starts a fresh one.';
        } else {
          summary = `❌ Failed: ${(o.error ?? 'unknown error').slice(0, 800)}`;
        }
        reaction = 'x';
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
    // A run nobody watches, in a dashboard thread: its result goes to Slack. Stopped or silent: nothing.
    const web = webOf(chat);
    if (msg.summary && web && isWebChannel(msg.channel) && o.status !== 'aborted') {
      // The summary says how many cards wait; they follow in its Slack thread (`postSummary`).
      const since = this.now() - o.durationMs - 60_000;
      const cards = store
        .itemsInThread(msg.channel, msg.threadTs, 200)
        .filter((i) => i.status === 'pending' && i.createdAt >= since).length;
      const said =
        (o.status === 'ok' ? o.text : summary).trim() ||
        (cards ? `Left ${cards} ${cards === 1 ? 'card' : 'cards'} for you` : '');
      if (said)
        await postSummary({
          chat,
          store,
          web,
          log: this.log,
          slackChannel: project.config.slackChannel,
          thread: { channel: msg.channel, ts: msg.threadTs },
          title: msg.summary,
          text: said,
          meta: formatDuration(o.durationMs),
          link: this.deps.threadUrl?.(msg.channel, msg.threadTs),
          since,
          cards,
          approvalsUrl: this.deps.approvalsUrl,
        });
    }
    if (msg.mentionWhenDone && !isWebChannel(msg.channel))
      await chat
        .post(
          msg.channel,
          msg.threadTs,
          `<@${msg.mentionWhenDone}> ↑ answered your note from the Approvals page.`,
        )
        .catch((err: Error) => this.log.warn(`could not mention ${msg.mentionWhenDone}: ${err.message}`));
    await chat.unreact(msg.channel, msg.ts, 'eyes').catch(() => {});
    await chat.react(msg.channel, msg.ts, reaction).catch(() => {});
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
  return `## Cards in this thread\nThese cards were posted in this Slack thread (oldest first). The message below is most likely about them.\n${lines.join('\n')}\n\n`;
}
