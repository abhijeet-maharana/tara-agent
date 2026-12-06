import { createHmac } from 'node:crypto';
import { loadQueues } from '../config/load.js';
import type { Project } from '../config/schema.js';
import type { Privileged, PrivilegedResult } from '../privileged/privileged.js';
import {
  buildDecisionPrompt,
  type DecidedCard,
  decidedCardPost,
  decisionResultPost,
} from '../scheduler/prompt.js';
import { openRunThread } from '../scheduler/run-trigger.js';
import {
  SECRET_ALLOW_OPTION,
  SECRET_FINGERPRINT_FIELD,
  SECRET_INPUT_FIELD,
  SECRET_RUN_KIND,
  type SecretRunResult,
  type SecretRuns,
  secretRunNote,
} from '../secrets/secret-runs.js';
import {
  type Block,
  type ChatPort,
  type IncomingMessage,
  type Logger,
  threadKey,
} from '../sessions/manager.js';
import type { Item, ItemCheck, ItemField, ItemMedia, SessionMode, Store } from '../store/store.js';
import { webChannel } from '../web/chat.js';
import { textBlock } from '../web/format.js';
import { sealItem } from './seal.js';
import { choiceLine, type SessionChoice, sessionChoice } from './session-choice.js';

/**
 * Approval items: the cards on the Approvals page (and, for a paused run, in its thread).
 *   resume  a run stopped for a decision (`request_approval`). The answer either continues that run's
 *           session or (with handoff notes) starts a fresh one in a new `Run` thread (the job's, or a
 *           chat's): the card advises one (session-choice.ts) and a person can pick the other. A project
 *           server can ask too (`ask`): the answer then starts the agent in the card's thread
 *   queue   a draft (`propose_item`) that, once approved, runs later through one of the project's
 *           queues (scheduler/queues.ts)
 * Decisions come from the dashboard (human-only, see http/server.ts) through `decide`, so an item is
 * decided once.
 */

export class ApprovalError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const DEFAULT_OPTIONS = ['Approve', 'Reject'];
/** Options that turn an item down. */
export const NEGATIVE = /^(reject|deny|no|cancel|stop|decline|skip)/i;
/** The option that asks for a new draft instead of deciding. */
export const REVISE = 'Revise';
/** Cards that tell rather than ask (`POST /items/ask` with this kind): the first option only acknowledges. */
export const NOTICE_KIND = 'notice';
/** Cards for root actions (`request_privileged`): approving one runs its action, then the run continues. */
export const PRIVILEGED_KIND = 'privileged';
/** How much of a card's text its thread message shows; the Approvals page has it all. */
const SECTION_MAX = 6_000;

/** What a run proposes for later (`propose_item`). */
export interface ProposeInput {
  kind: string;
  key?: string;
  title: string;
  body?: string;
  fields?: ItemField[];
  checks?: ItemCheck[];
  media?: ItemMedia[];
  options?: string[];
  queue: string;
  window?: string;
  /** Not before this time (epoch ms). */
  runAfter?: number;
  /** Ranking, higher first: the Approvals page lists the kind's drafts by it and the queue runs higher ones first. */
  priority?: number;
  /** Ask the host's `autoApprove` entry for this kind to approve it (project servers only). */
  autoApprove?: boolean;
}

/** Where a proposal came from, when a run made it. */
export interface Origin {
  channel?: string;
  threadTs?: string;
  jobId?: string;
  source?: string;
}

export interface Decision {
  option: string;
  /** Who decided (the unlocked browser). */
  by: string;
  /** New values for editable fields. */
  fields?: Record<string, string | string[]>;
  reply?: string;
  /** Run as soon as the queue is free, ignoring its windows and slots. */
  runNow?: boolean;
  /**
   * Where the decision is acted on, when the person picked it (the card's other option, or its advice
   * as shown). Unset: the advice the card shows. One the card can't use is ignored.
   */
  session?: SessionMode;
  /**
   * The card's `updatedAt` as the person saw it. A run can re-propose a pending card with the same key
   * and new content; if it changed since, the decision is refused instead of approving unseen content.
   */
  seen?: number;
  /**
   * The value typed into a secret-run card's password box (Approvals page only). Handed to the command
   * and nothing else: never stored, logged or echoed.
   */
  secret?: string;
  /** Where it was chosen, for the card and the agent (`in its thread`). Unset: on the Approvals page. */
  where?: string;
}

export interface ApprovalsDeps {
  store: Store;
  chat: ChatPort;
  log: Logger;
  projects: Project[];
  timeZone: string;
  /** APPROVAL_SEAL_KEY. */
  sealKey?: string;
  /** Runs the action of an approved privileged card (host `privileged`). */
  privileged?: Privileged;
  /** Starts the command of an approved secret-run card (host `secretRuns`). */
  secretRuns?: SecretRuns;
  /** Host `autoApprove`: kinds a project's server may approve itself, and where to ask. */
  autoApprove?: { project: string; kind: string; url: string }[];
  fetch?: typeof fetch;
  now?: () => number;
  newId?: () => string;
  /** A thread's page on the dashboard. */
  threadUrl?: (channel: string, ts: string) => string | undefined;
  /**
   * Host `claude.continueIn`: a "run this yourself" card also offers `label`, which starts a chat in
   * `project` to run the command and finish the task (web/continue-in.ts) instead of continuing its thread.
   */
  continueIn?: {
    project: string;
    label: string;
    move: (item: Item, by: string, note?: string) => Promise<void>;
  };
}

export class Approvals {
  /** Continues a chat thread with a decision (SessionManager.handle). */
  onChat?: (msg: IncomingMessage) => Promise<void>;
  /** Continues a job's run with a decision, as that job (Scheduler.resume). */
  onJob?: (
    project: string,
    jobId: string,
    r: { channel?: string; threadTs: string; text: string; by: string; card?: DecidedCard },
  ) => Promise<unknown>;
  /** Acts on a decision in a fresh session of the job, in a new `Run` thread (Scheduler.decided). */
  onJobDecision?: (
    project: string,
    jobId: string,
    r: { by: string; text: string; card: DecidedCard; from: { channel: string; threadTs: string } },
  ) => Promise<unknown>;

  private readonly now: () => number;
  /** Decisions still being handed to their run or chat (see `handOff`). */
  private readonly handing = new Set<Promise<void>>();

  constructor(private readonly deps: ApprovalsDeps) {
    this.now = deps.now ?? Date.now;
    // A run or turn ended in a thread: its waiting cards' advice may have changed (a bigger context).
    deps.store.onRun((key) => {
      void this.refreshAdvice(key).catch((err: Error) =>
        deps.log.warn(`${key}: card advice not refreshed: ${err.message}`),
      );
    });
  }

  /**
   * The extra option of a "run this yourself" card raised in `project`: continuing in the
   * `continueIn` project (none in that project itself).
   */
  continueOption(project: string): string | undefined {
    const to = this.deps.continueIn;
    return to && to.project !== project ? to.label : undefined;
  }

  /** The option of a "run this yourself" card that runs its command (host `privileged.commandUser`). */
  commandOption(): string | undefined {
    const user = this.deps.privileged?.commandUser;
    return user ? `Run as ${user}`.slice(0, 75) : undefined;
  }

  /**
   * A waiting card's advice on where its decision is acted on (a new session or the same one), from
   * the session of its thread as it is now. Undefined for cards without that choice.
   */
  choiceFor(item: Item): SessionChoice | undefined {
    const { store } = this.deps;
    const key = item.threadTs ? threadKey(item.channel ?? '', item.threadTs) : undefined;
    return sessionChoice(
      item,
      key ? store.getSession(key) : undefined,
      key ? store.threadState(key) : undefined,
      { rootAction: item.kind === PRIVILEGED_KIND || item.kind === SECRET_RUN_KIND },
    );
  }

  /**
   * Recomputes the advice of the waiting cards in a thread once a run there has ended, and edits the
   * cards' thread messages when it changed, so the page and the thread show the same.
   */
  async refreshAdvice(key: string): Promise<void> {
    const { store } = this.deps;
    const at = key.indexOf(':');
    if (at < 1) return;
    const cards = store
      .itemsInThread(key.slice(0, at), key.slice(at + 1), 200)
      .filter((i) => i.status === 'pending' && i.mode === 'resume');
    for (const item of cards) await this.syncAdvice(item).done;
  }

  /**
   * A waiting card's advice as it is now (the Approvals page shows this). When it differs from what the
   * card's message says (its session started since, say), the message is edited too (`done`), so the
   * page and the thread always offer the same default.
   */
  syncAdvice(item: Item): { choice: SessionChoice | undefined; done: Promise<void> } {
    const { store, chat, log } = this.deps;
    const choice = this.choiceFor(item);
    if (item.status !== 'pending' || choice?.mode === item.session)
      return { choice, done: Promise.resolve() };
    store.setItemSession(item.id, choice?.mode);
    if (!item.channel || !item.messageTs || item.kind === PRIVILEGED_KIND || item.kind === SECRET_RUN_KIND)
      return { choice, done: Promise.resolve() };
    const blocks = this.cardBlocks({ ...item, session: choice?.mode }, cardDetails(item.body ?? ''), choice);
    const done = chat
      .update(item.channel, item.messageTs, `Approval needed: ${item.title}`, blocks)
      .catch((err: Error) => log.warn(`could not update card ${item.id}: ${err.message}`));
    return { choice, done };
  }

  /**
   * A waiting card's message in its thread: its text, one button
   * per option (each carrying where it is acted on), the card's other session as one more button
   * ("Approve · new session"), and a line with the advice and why.
   */
  private cardBlocks(item: Item, details: string, choice: SessionChoice | undefined): Block[] {
    const mode = choice?.mode;
    // A value to type is typed on the Approvals page only.
    const typed = secretAction(item)?.input === true;
    const buttons = item.options
      .map((option, i) => ({
        type: 'button',
        text: { type: 'plain_text', text: option },
        action_id: `tara:approval:${i}${mode ? `:${mode}` : ''}`,
        value: item.id,
        ...(i === 0 ? { style: 'primary' } : NEGATIVE.test(option) ? { style: 'danger' } : {}),
      }))
      .filter((_, i) => !(typed && i === 0));
    const other = choice?.alternative;
    const first = item.options[0];
    if (other && first && !NEGATIVE.test(first))
      buttons.splice(1, 0, {
        type: 'button',
        text: {
          type: 'plain_text',
          text: `${first.slice(0, 40)} · ${other === 'new' ? 'new session' : 'same session'}`,
        },
        action_id: `tara:approval:0:${other}`,
        value: item.id,
      });
    const where = choice ? choiceLine(choice) : 'A decision continues the conversation that asked.';
    return [
      textBlock(`**🟡 Approval needed: ${item.title}**\n${details}`, SECTION_MAX + 200),
      { type: 'actions', elements: buttons },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: typed
              ? 'Type the value and run it on the Approvals page.'
              : `${where}. Decide here or on the Approvals page, or reply in this thread.`,
          },
        ],
      },
    ];
  }

  project(name: string): Project {
    const project = this.deps.projects.find((p) => p.config.name === name);
    if (!project) throw new ApprovalError(404, `Unknown project "${name}"`);
    return project;
  }

  /**
   * A paused run's decision: stored as a card and posted in the run's thread. A pending card with the
   * same `key` is updated in place (page and thread message) instead.
   */
  async requestDecision(
    ctx: { project: Project; channel: string; threadTs: string; jobId?: string },
    input: {
      title: string;
      details: string;
      options?: string[];
      kind?: string;
      key?: string;
      fields?: ItemField[];
      /** Notes for a fresh session that may act on the decision in a new thread (`session: 'new'`). */
      handoff?: string;
    },
  ): Promise<{ id: string; options: string[] }> {
    const title = input.title.trim().slice(0, 150);
    const options = cleanOptions(input.options);
    if (!title || options.length < 2) throw new ApprovalError(400, 'Need a title and at least 2 options');
    const item = this.deps.store.proposeItem({
      id: this.deps.newId?.(),
      project: ctx.project.config.name,
      kind: input.kind || 'decision',
      key: input.key,
      mode: 'resume',
      title,
      body: input.details.trim(),
      handoff: input.handoff,
      fields: input.fields?.map(cleanField),
      options,
      source: ctx.jobId,
      jobId: ctx.jobId,
      channel: ctx.channel,
      threadTs: ctx.threadTs,
    });

    const refresh =
      item.messageTs && item.channel ? { channel: item.channel, ts: item.messageTs } : undefined;
    const details = cardDetails(input.details.trim());
    const choice = this.choiceFor(item);
    this.deps.store.setItemSession(item.id, choice?.mode);
    const blocks = this.cardBlocks({ ...item, session: choice?.mode }, details, choice);
    if (refresh) {
      await this.deps.chat
        .update(refresh.channel, refresh.ts, `Approval needed: ${title}`, blocks)
        .catch((err: Error) => this.deps.log.warn(`could not update card ${item.id}: ${err.message}`));
      return { id: item.id, options };
    }
    const ts = await this.deps.chat.postBlocks(
      ctx.channel,
      ctx.threadTs,
      `Approval needed: ${title}`,
      blocks,
    );
    this.deps.store.setItemMessage(item.id, ts);
    return { id: item.id, options };
  }

  /**
   * A card a project server raises (a login that expired, a send that bounced). For a run or chat
   * (`thread`) it goes with its buttons in that thread; outside any it waits on the Approvals page
   * only, and a decision opens the `Run <Kind>` thread the agent acts in
   * (`openCardThread`). A pending card with the same `key` is updated in place (a project keeps one
   * live card, e.g. one a day, and adds to it); unchanged, it is returned as is.
   */
  async ask(
    project: Project,
    input: { title: string; details: string; options?: string[]; kind?: string; key?: string },
    /** The run or chat thread the card belongs to (`runThread`); without one, the Approvals page only. */
    thread?: { channel: string; threadTs: string },
  ): Promise<Item> {
    const { store } = this.deps;
    const title = input.title.trim().slice(0, 150);
    if (!title) throw new ApprovalError(400, 'Need a title');
    if (ownKind(input.kind))
      throw new ApprovalError(400, `"${input.kind}" cards come only from their own tools`);
    const pending = input.key
      ? store
          .items({ project: project.config.name, statuses: ['pending'], limit: 500 })
          .find((i) => i.key === input.key)
      : undefined;
    if (pending) {
      const options = cleanOptions(input.options);
      const same =
        pending.title === title &&
        (pending.body ?? '') === input.details.trim() &&
        JSON.stringify(pending.options) === JSON.stringify(options);
      if (same) return pending;
      if (!pending.channel || !pending.threadTs)
        return this.pageCard(project, { ...input, title, kind: input.kind || pending.kind });
      await this.requestDecision(
        { project, channel: pending.channel, threadTs: pending.threadTs },
        { ...input, title, kind: input.kind || pending.kind },
      );
      return this.deps.store.getItem(pending.id) as Item;
    }
    if (!thread) return this.pageCard(project, { ...input, title });
    const { channel, threadTs } = thread;
    const { id } = await this.requestDecision({ project, channel, threadTs }, { ...input, title });
    return store.getItem(id) as Item;
  }

  /** A card no run or chat raised: stored for the Approvals page, with nothing posted in a thread. */
  private pageCard(
    project: Project,
    input: { title: string; details: string; options?: string[]; kind?: string; key?: string },
  ): Item {
    const options = cleanOptions(input.options);
    if (options.length < 2) throw new ApprovalError(400, 'Need a title and at least 2 options');
    return this.deps.store.proposeItem({
      id: this.deps.newId?.(),
      project: project.config.name,
      kind: input.kind || 'decision',
      key: input.key,
      mode: 'resume',
      title: input.title,
      body: input.details.trim(),
      options,
    });
  }

  /** A draft for later: checked, then waits on the Approvals page. Same key = update the pending one. */
  async propose(project: Project, input: ProposeInput, origin: Origin = {}): Promise<Item> {
    if (ownKind(input.kind))
      throw new ApprovalError(400, `"${input.kind}" cards come only from their own tools`);
    const queues = loadQueues(project);
    const queue = queues[input.queue];
    if (!queue) {
      const known = Object.keys(queues);
      throw new ApprovalError(
        400,
        `No queue "${input.queue}" in ${project.config.name}/.tara/queues.json${known.length ? ` (queues: ${known.join(', ')})` : ''}`,
      );
    }
    if (input.window && !queue.windows?.[input.window])
      throw new ApprovalError(400, `Queue "${input.queue}" has no window "${input.window}"`);
    const fields = (input.fields ?? []).map(cleanField);
    const checks = [...(input.checks ?? []), ...(await this.checks(project, input.kind, input.key, fields))];
    // Decided before the card is stored: only a key's first card can be approved without a person,
    // also when it is refreshed or revised while still pending; never once a card for it was decided.
    const auto =
      input.autoApprove &&
      input.key &&
      !checks.length &&
      !this.deps.store.hasDecidedKey(project.config.name, input.key)
        ? await this.askAutoApprove(project, input.kind, input.key, fields)
        : undefined;
    const proposed = this.deps.store.proposeItem({
      id: this.deps.newId?.(),
      project: project.config.name,
      kind: input.kind,
      key: input.key,
      mode: 'queue',
      title: input.title.trim().slice(0, 200),
      body: input.body,
      fields,
      checks,
      media: input.media,
      options: cleanOptions(input.options),
      source: origin.source,
      jobId: origin.jobId,
      channel: origin.channel,
      threadTs: origin.threadTs,
      queue: input.queue,
      window: input.window,
      runAfter: input.runAfter,
      priority: input.priority,
    });
    const options = proposed.options;
    // Asked again here, with no await since: another proposal of the same key may have been approved
    // while this one waited for its checks and the project's answer, and it must not go out twice.
    const item =
      auto &&
      !NEGATIVE.test(options[0] as string) &&
      !this.deps.store.hasDecidedKey(project.config.name, input.key as string)
        ? (this.deps.store.decideItem(proposed.id, {
            status: 'approved',
            decision: options[0] as string,
            by: 'auto',
            reply: auto,
            seal: sealItem(proposed, this.deps.sealKey),
          }) ?? proposed)
        : proposed;
    if (item.status === 'approved') {
      this.deps.log.info(`[${item.project}] ${item.kind} ${item.id} auto-approved: ${auto}`);
      this.notify(item, 'decided');
    }
    await this.postDraft(item);
    return this.deps.store.getItem(item.id) as Item;
  }

  /**
   * A draft proposed by a run or chat: the whole card goes in that thread, with its options as buttons
   * (decided there like on the Approvals page; edits and Revise stay on the page). A re-proposal of the
   * same key edits that message. Proposed outside any thread: the Approvals page only. A failed post
   * never loses the card: it still waits on the Approvals page.
   */
  private async postDraft(item: Item): Promise<void> {
    const { chat, store, log } = this.deps;
    if (!item.channel || !item.threadTs) return;
    const shown = (v: string | string[]) => (Array.isArray(v) ? v.join('\n') : v).trim();
    const fields = item.fields
      .filter((f) => shown(f.value))
      .map(
        (f) =>
          `**${f.label}**\n${shown(f.value)
            .slice(0, 1_200)
            .split('\n')
            .map((l) => `> ${l}`)
            .join('\n')}`,
      );
    const checks = item.checks.map((c) => `${c.blocking ? '⛔' : '⚠️'} ${c.text}`);
    const details = cardDetails([item.body ?? '', ...fields, ...checks].filter(Boolean).join('\n\n'));
    const blocked = item.checks.some((c) => c.blocking);
    const pending = item.status === 'pending';
    const buttons = item.options
      .map((option, i) => ({
        type: 'button',
        text: { type: 'plain_text', text: option },
        action_id: `tara:approval:${i}`,
        value: item.id,
        ...(i === 0 ? { style: 'primary' } : NEGATIVE.test(option) ? { style: 'danger' } : {}),
      }))
      // Only the first option sends it; with a blocking check it waits for a fix first.
      .filter((_, i) => !(blocked && i === 0));
    const status = pending
      ? `Goes out with the ${item.queue} queue once approved. Decide here or on the Approvals page.`
      : `✅ ${item.reply ?? 'Auto-approved'}. Goes out with the ${item.queue} queue.`;
    const blocks: Block[] = [
      textBlock(`**📝 ${pending ? 'Draft' : 'Approved'}: ${item.title}**\n${details}`, SECTION_MAX + 200),
      ...(pending && buttons.length ? [{ type: 'actions', elements: buttons }] : []),
      { type: 'context', elements: [{ type: 'mrkdwn', text: status }] },
    ];
    const text = `${pending ? 'Approval needed' : 'Approved'}: ${item.title}`;
    try {
      if (item.messageTs) await chat.update(item.channel, item.messageTs, text, blocks);
      else store.setItemMessage(item.id, await chat.postBlocks(item.channel, item.threadTs, text, blocks));
    } catch (err) {
      log.warn(`[${item.project}] could not post draft ${item.id} in its thread: ${(err as Error).message}`);
    }
  }

  /**
   * Host `autoApprove`: asks the project's server whether this card needs a person. The reason when it
   * says no person is needed, else undefined (no entry, a no, or no answer).
   */
  private async askAutoApprove(
    project: Project,
    kind: string,
    key: string,
    fields: ItemField[],
  ): Promise<string | undefined> {
    const rule = this.deps.autoApprove?.find((r) => r.project === project.config.name && r.kind === kind);
    if (!rule) return undefined;
    try {
      const res = await (this.deps.fetch ?? fetch)(rule.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind, key, fields: Object.fromEntries(fields.map((f) => [f.key, f.value])) }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { approve?: unknown; reason?: unknown };
      if (json.approve !== true) return undefined;
      return `Auto-approved: ${typeof json.reason === 'string' && json.reason.trim() ? json.reason.trim().slice(0, 300) : 'nothing needed a person'}`;
    } catch (err) {
      this.deps.log.warn(
        `[${project.config.name}] auto-approve check failed for ${key}: ${(err as Error).message}`,
      );
      return undefined;
    }
  }

  /**
   * An item finished (any executor: a job's finish_item, a URL executor's answer, an external
   * project's report, or a run that ended without reporting): say how it went in the card's thread, unless the run that reported it is already posting in that thread. Then tell the hook.
   */
  finished(item: Item, runThread?: string): void {
    if (item.channel && item.messageTs && item.threadTs && item.threadTs !== runThread)
      this.postInThread(
        item,
        `${item.status === 'done' ? '✅ Done' : '❌ Failed'}${item.result ? `: ${item.result}` : ''}`,
      );
    this.notify(item, 'finished');
  }

  /**
   * A run acting on an approved card timed out or failed before it finished: the card turns `failed`
   * (not `done`), and a "Not finished" card goes in that run's thread. "Continue it" resumes the run's
   * session, which knows how far it got; a new session gets the original handoff notes plus what
   * happened. Never throws: the run has already ended.
   */
  async unfinished(input: {
    project: string;
    jobId: string;
    card: DecidedCard;
    reason: string;
    thread: { channel: string; threadTs: string };
    link?: string;
  }): Promise<void> {
    const { store, log } = this.deps;
    try {
      const project = this.project(input.project);
      const original = input.card.itemId ? store.getItem(input.card.itemId) : undefined;
      const failed = input.card.itemId
        ? store.failDecidedItem(input.card.itemId, `Not finished: ${input.reason}`)
        : undefined;
      if (failed) this.notify(failed, 'finished');
      const title = input.card.title.replace(/^Not finished: /, '');
      const where = input.link ? ` (<${input.link}|the run>)` : '';
      const details = [
        `The run acting on your decision stopped before it finished: ${input.reason}${where}.`,
        'Part of it may be done. "Continue it" picks up from where it stopped; it checks what is already done first and does only the rest.',
        `## The approved card\n${input.card.body.trim() || '(no details)'}`,
      ].join('\n\n');
      const handoff = [
        `A run already acted on this approved card and stopped before it finished (${input.reason})${input.link ? `; its thread: ${input.link}` : ''}. Check the current state first and do only what is not done yet; never repeat a step that already took effect.`,
        input.card.handoff?.trim() ?? original?.handoff?.trim() ?? '',
      ]
        .filter(Boolean)
        .join('\n\n');
      await this.requestDecision(
        { project, channel: input.thread.channel, threadTs: input.thread.threadTs, jobId: input.jobId },
        {
          title: `Not finished: ${title}`,
          details,
          options: ['Continue it', 'Skip'],
          kind: input.card.kind ?? original?.kind,
          handoff,
        },
      );
    } catch (err) {
      log.warn(`[${input.project}] could not raise the not-finished card: ${(err as Error).message}`);
    }
  }

  private postInThread(item: Item, text: string): void {
    void this.deps.chat
      .post(item.channel as string, item.threadTs, text.slice(0, 2_000))
      .catch((err: Error) => this.deps.log.warn(`could not post to the card's thread: ${err.message}`));
  }

  /** A card's thread message once it closed without a decision (withdrawn, cancelled). */
  private closeMessage(item: Item, note: string): void {
    if (!item.channel || !item.messageTs) return;
    void this.deps.chat
      .update(item.channel, item.messageTs, `${item.title}: ${note}`, [
        { type: 'section', text: { type: 'mrkdwn', text: `*${item.title}*` } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: note }] },
      ])
      .catch((err: Error) => this.deps.log.warn(`could not update approval message: ${err.message}`));
  }

  /**
   * One decision on a pending item. Approving seals what was approved; a paused run continues;
   * Revise on a draft asks the agent for a new version and leaves the card waiting for it.
   */
  async decide(id: string, d: Decision): Promise<Item> {
    const { store } = this.deps;
    let item = store.getItem(id);
    if (!item) throw new ApprovalError(404, 'No such item');
    if (item.status !== 'pending') throw new ApprovalError(409, `Already ${item.status}`);
    if (d.seen !== undefined && d.seen !== item.updatedAt)
      throw new ApprovalError(409, 'This card changed since you opened it. Reload and check it again.');
    const project = this.project(item.project);
    const revise = d.option === REVISE;
    if (!revise && !item.options.includes(d.option))
      throw new ApprovalError(400, `Unknown option "${d.option}"`);
    if (revise && !d.reply?.trim()) throw new ApprovalError(400, 'Say what to change');

    if (d.fields && Object.keys(d.fields).length) {
      const before = item;
      const fields = item.fields.map((f) =>
        f.readOnly || !(f.key in (d.fields as object))
          ? f
          : cleanField({ ...f, value: (d.fields as Record<string, string | string[]>)[f.key] as string }),
      );
      // The edit is checked again; only the old checks of the fields are dropped. What the proposer said
      // (⛔ "recipient opted out", say) stays: editing a typo doesn't clear it.
      const [stale, fresh] = await Promise.all([
        this.checks(project, item.kind, item.key, item.fields),
        this.checks(project, item.kind, item.key, fields),
      ]);
      const kept = item.checks.filter((c) => !stale.some((s) => s.text === c.text));
      // The checks took a moment: a run may have re-proposed this card meanwhile (new title or body).
      // The edits were made on what the person saw, so they only go on that version.
      const current = store.getItem(id);
      if (current?.status !== 'pending' || current.updatedAt !== before.updatedAt)
        throw new ApprovalError(409, 'This card changed since you opened it. Reload and check it again.');
      item = store.updateItemFields(id, fields, [...kept, ...fresh]) ?? item;
    }

    const when = this.clock();
    const where = d.where ?? 'on the Approvals page';
    if (revise && item.mode === 'queue') {
      store.noteRevision(id, (d.reply as string).trim());
      this.handOff(
        item,
        this.continueConversation(project, item, d.by, reviseText(item, (d.reply as string).trim())),
      );
      return store.getItem(id) as Item;
    }

    const negative = revise || NEGATIVE.test(d.option);
    // On a draft only the first option runs it; the others close it (Skip, "Applied by hand").
    const runs = !negative && (item.mode === 'resume' || d.option === item.options[0]);
    const blocking = item.checks.filter((c) => c.blocking);
    if (runs && blocking.length)
      throw new ApprovalError(409, `Fix this first: ${blocking.map((c) => c.text).join('; ')}`);
    // An approved root action runs first (approved → running → done/failed), then its run continues.
    const action = runs && item.mode === 'resume' ? privilegedAction(item) : undefined;
    // "Run as <user>" on a "run this yourself" card runs its command exactly as the card shows it.
    const command =
      runs && item.kind === PRIVILEGED_KIND && !action && d.option === this.commandOption()
        ? cardCommand(item)
        : undefined;
    if (runs && item.kind === PRIVILEGED_KIND && d.option === this.commandOption() && !command)
      throw new ApprovalError(400, 'This card has no command to run');
    // An approved secret-run card starts its command; a value to type must come with the decision.
    const secretRun = runs && item.mode === 'resume' ? secretAction(item) : undefined;
    const secret = secretRun?.input ? d.secret : undefined;
    if (secretRun?.input && !secret?.trim())
      throw new ApprovalError(400, 'Type the value on the Approvals page, then run it');
    // Where it is acted on: what the person picked, else the advice the card showed them, else today's.
    const choice = this.choiceFor(item);
    const usable = (m?: SessionMode) =>
      m && (m === choice?.mode || m === choice?.alternative) ? m : undefined;
    const session = usable(d.session) ?? usable(item.session) ?? choice?.mode;
    // "Continue in <project>" on a "run this yourself" card: the work continues there instead.
    const moveTo =
      item.kind === PRIVILEGED_KIND && !action && d.option === this.deps.continueIn?.label
        ? this.deps.continueIn
        : undefined;
    // A paused run's card is finished once decided (the run gets the answer); a draft waits in its queue.
    const decided = store.decideItem(id, {
      status: negative
        ? 'rejected'
        : action || command || secretRun
          ? 'approved'
          : item.mode === 'resume' || !runs
            ? 'done'
            : 'approved',
      decision: d.option,
      by: d.by,
      reply: d.reply?.trim() || undefined,
      seal: runs ? sealItem(item, this.deps.sealKey) : undefined,
      runNow: d.runNow && runs,
    });
    if (!decided) throw new ApprovalError(409, 'Already decided');
    if (session !== decided.session) {
      store.setItemSession(id, session);
      decided.session = session;
    }

    if (decided.channel && decided.messageTs) {
      await this.deps.chat
        .update(decided.channel, decided.messageTs, `${decided.title}: ${d.option}`, [
          { type: 'section', text: { type: 'mrkdwn', text: `*${decided.title}*` } },
          {
            type: 'context',
            elements: [
              {
                type: 'mrkdwn',
                text: `${negative ? '❌' : '✅'} *${d.option}*, chosen ${where} at ${when}${
                  !moveTo && session && (!negative || d.reply?.trim())
                    ? session === 'new'
                      ? ' · acted on in a new session'
                      : ' · continues in the same session'
                    : ''
                }`,
              },
            ],
          },
        ])
        .catch((err: Error) => this.deps.log.warn(`could not update approval message: ${err.message}`));
    }
    const ran = action
      ? `\n${privilegedNote(await this.runPrivileged(decided.id, action))}`
      : command
        ? `\n${privilegedNote(await this.runCommand(decided.id, command), this.deps.privileged?.commandUser)}`
        : '';
    if (secretRun && d.option === SECRET_ALLOW_OPTION && decided.channel && decided.threadTs)
      this.deps.secretRuns?.allow(
        threadKey(decided.channel, decided.threadTs),
        project.config.name,
        secretRun.id,
        secretRun.fingerprint,
      );
    // A notice's first option ("Seen") just closes it; any other option goes to the agent as usual.
    const acknowledged = decided.kind === NOTICE_KIND && d.option === decided.options[0];
    if (moveTo) this.handOff(decided, moveTo.move(decided, d.by, d.reply?.trim() || undefined));
    else if (decided.mode === 'resume' && !acknowledged) {
      const edits =
        d.fields && Object.keys(d.fields).length ? `\nEdited values: ${JSON.stringify(d.fields)}` : '';
      const note = d.reply?.trim() ? `\nNote: ${d.reply.trim()}` : '';
      const text = `USER DECISION on "${decided.title}": ${d.option}${note}${edits} (chosen ${where} at ${when})${ran}`;
      const card = {
        title: decided.title,
        body: decided.body ?? '',
        declined: negative,
        handoff: decided.handoff,
        itemId: decided.id,
        kind: decided.kind,
        option: d.option,
        note: d.reply?.trim() || undefined,
      };
      // A new session acts on it in a new thread (from the handoff notes). A plain "no" needs no run: the
      // card shows it, and later runs see it in the project memory's recent decisions.
      if (secretRun) {
        store.startItems([decided.id]);
        this.handOff(
          decided,
          this.runSecret(decided, secretRun, secret).then((r) =>
            this.continueConversation(project, decided, d.by, `${text}\n${secretRunNote(r)}`, { card }),
          ),
        );
      } else if (session === 'new' && !action) {
        if (!negative || d.reply?.trim())
          this.handOff(decided, this.actInNewThread(project, decided, d.by, text, card));
      } else this.handOff(decided, this.continueConversation(project, decided, d.by, text, { card }));
    }
    const final = action || command || secretRun ? (store.getItem(id) as Item) : decided;
    this.notify(final, 'decided');
    return final;
  }

  /**
   * A tap on a card's button in its dashboard thread (`tara:approval:<option>[:<session>]`, the item id
   * as its value): the same decision as on the Approvals page, without edits or a note.
   */
  async tap(actionId: string, id: string, by: string): Promise<Item> {
    const m = /^tara:approval:(\d+)(?::(new|continue))?$/.exec(actionId);
    const option = m ? this.deps.store.getItem(id)?.options[Number(m[1])] : undefined;
    if (!option) throw new ApprovalError(400, 'Unknown button');
    return this.decide(id, {
      option,
      by,
      session: m?.[2] as SessionMode | undefined,
      where: 'in its thread',
    });
  }

  /**
   * A root action that needs no approval (`auto`): it runs at once and is kept as a finished card,
   * so the Approvals page still shows what ran as root and when.
   */
  async runAutoPrivileged(
    ctx: { project: Project; channel: string; threadTs: string; jobId?: string; kind?: string },
    input: { title: string; details: string; fields: ItemField[] },
  ): Promise<PrivilegedResult> {
    const { store } = this.deps;
    const item = store.proposeItem({
      id: this.deps.newId?.(),
      project: ctx.project.config.name,
      kind: PRIVILEGED_KIND,
      mode: 'resume',
      title: input.title.trim().slice(0, 150),
      body: input.details.trim(),
      fields: input.fields.map(cleanField),
      options: ['Run it'],
      source: ctx.jobId ?? (ctx.kind === 'chat' ? 'chat' : undefined),
      jobId: ctx.jobId,
      channel: ctx.channel,
      threadTs: ctx.threadTs,
    });
    store.decideItem(item.id, { status: 'approved', decision: 'Run it', by: 'auto' });
    const action = privilegedAction(item);
    if (!action) throw new ApprovalError(400, 'No action to run');
    return this.runPrivileged(item.id, action);
  }

  /** Runs an approved privileged card's action and records how it went on the card. */
  private runPrivileged(id: string, action: { id: string; args: Record<string, string> }) {
    const { privileged } = this.deps;
    return this.recordRun(id, action.id, () =>
      privileged
        ? privileged.run(action.id, action.args)
        : Promise.resolve({
            ok: false,
            exitCode: -1,
            command: action.id,
            output: 'Privileged actions are off on this host',
          }),
    );
  }

  /** Runs an approved "run this yourself" card's command as `privileged.commandUser`. */
  private runCommand(id: string, command: string) {
    const { privileged } = this.deps;
    return this.recordRun(id, command, () =>
      privileged
        ? privileged.runCommand(command)
        : Promise.resolve({
            ok: false,
            exitCode: -1,
            command,
            output: 'Running commands is off on this host',
          }),
    );
  }

  /** A card's run: running, then done or failed with its exit code and output on the card. */
  private async recordRun(
    id: string,
    label: string,
    run: () => Promise<PrivilegedResult>,
  ): Promise<PrivilegedResult> {
    const { store } = this.deps;
    store.startItems([id]);
    const result = await run().catch(
      (err: Error): PrivilegedResult => ({ ok: false, exitCode: -1, command: label, output: err.message }),
    );
    store.finishItem(
      id,
      result.ok ? 'done' : 'failed',
      `${result.command}: exit ${result.exitCode}${result.output ? `\n${result.output}` : ''}`,
    );
    this.deps.log.info(`privileged ${label.split('\n')[0]?.slice(0, 80)} (${id}) exited ${result.exitCode}`);
    return result;
  }

  /**
   * A secret run the session was already allowed (the card's "allow it again" option): it starts at
   * once and is kept as a finished card, so the Approvals page shows every secret run.
   */
  async runAutoSecret(
    ctx: { project: Project; channel: string; threadTs: string; jobId?: string; kind?: string },
    input: { title: string; details: string; fields: ItemField[] },
  ): Promise<SecretRunResult> {
    const { store } = this.deps;
    const item = store.proposeItem({
      id: this.deps.newId?.(),
      project: ctx.project.config.name,
      kind: SECRET_RUN_KIND,
      mode: 'resume',
      title: input.title.trim().slice(0, 150),
      body: input.details.trim(),
      fields: input.fields.map(cleanField),
      options: ['Run it'],
      source: ctx.kind === 'chat' ? 'chat' : undefined,
      channel: ctx.channel,
      threadTs: ctx.threadTs,
    });
    store.decideItem(item.id, { status: 'approved', decision: 'Run it', by: 'auto' });
    const action = secretAction(item);
    if (!action || action.input) throw new ApprovalError(400, 'This command needs a card');
    store.startItems([item.id]);
    return this.runSecret(item, action);
  }

  /** Starts an approved secret-run card's command and records how it went (masked) on the card. */
  private async runSecret(
    item: Item,
    action: { id: string; args: Record<string, string>; fingerprint: string },
    secret?: string,
  ): Promise<SecretRunResult> {
    const runs = this.deps.secretRuns;
    const start = async (r: SecretRuns) => {
      // The person approved the code as the card listed it: anything changed since, nothing runs.
      const now = await r.changes(item.project);
      if (now.fingerprint !== action.fingerprint)
        throw new Error(
          `Nothing ran: the code changed after this card was made. Ask again so a new card lists it. Changed now:\n${now.files.join('\n') || '(no files)'}`,
        );
      return r.start(item.project, action.id, action.args, secret);
    };
    const result: SecretRunResult = runs
      ? await start(runs).catch((err: Error) => ({
          id: '-',
          command: action.id,
          ok: false,
          running: false,
          exitCode: -1,
          output: err.message,
        }))
      : {
          id: '-',
          command: action.id,
          ok: false,
          running: false,
          exitCode: -1,
          output: 'Secret runs are off on this host',
        };
    this.deps.store.finishItem(
      item.id,
      result.ok ? 'done' : 'failed',
      `${result.command}: ${result.running ? `running as ${result.id}` : `exit ${result.exitCode}`}${result.output ? `\n${result.output}` : ''}`,
    );
    this.deps.log.info(
      `secret run ${action.id} (${item.id}): ${result.running ? 'started' : `exit ${result.exitCode}`}`,
    );
    return result;
  }

  /**
   * Tells the project's own server (`approvals.hookUrl`) that an item was decided or finished, so it
   * can do its side of it (log a send, drop a draft). Signed with the seal key, so nobody else can
   * fake one. Never throws: a project server that is down only misses the note.
   */
  notify(item: Item, event: 'decided' | 'finished'): void {
    const project = this.deps.projects.find((p) => p.config.name === item.project);
    const url = project?.config.approvals?.hookUrl;
    if (!url) return;
    const body = JSON.stringify({ event, item });
    const signature = this.deps.sealKey
      ? createHmac('sha256', this.deps.sealKey).update(body).digest('hex')
      : '';
    void (this.deps.fetch ?? fetch)(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tara-signature': signature },
      body,
      signal: AbortSignal.timeout(10_000),
    })
      .then((res) => {
        if (!res.ok)
          this.deps.log.warn(`[${item.project}] approvals hook answered ${res.status} for ${item.id}`);
      })
      .catch((err: Error) =>
        this.deps.log.warn(`[${item.project}] approvals hook failed for ${item.id}: ${err.message}`),
      );
  }

  /**
   * A person settles an `uncertain` item (its run never said whether it went out): `sent` (done),
   * `retry` (back in its queue) or `drop` (failed).
   */
  resolve(id: string, outcome: 'sent' | 'retry' | 'drop', by: string): Item {
    const item = this.deps.store.resolveUncertain(id, outcome, by);
    if (!item) throw new ApprovalError(409, 'Only an item marked uncertain can be settled this way');
    this.closeMessage(
      item,
      { sent: '✅ Marked as sent', retry: '🔁 Queued again', drop: '➖ Dropped, not sent' }[outcome],
    );
    this.notify(item, 'decided');
    return item;
  }

  cancel(id: string, by: string): Item {
    const item = this.deps.store.cancelItem(id, by);
    if (!item) throw new ApprovalError(409, 'Only waiting or scheduled items can be cancelled');
    this.closeMessage(item, '➖ Cancelled on the Approvals page');
    this.notify(item, 'decided'); // a project that runs it itself must stop now
    return item;
  }

  /**
   * A person moves an approved item within its queue (Queue page), for a queue with `reorder`. A
   * queue that alternates kinds takes turns by kind, so the item moves among the items of its kind.
   */
  move(id: string, to: 'up' | 'down' | 'top' | 'bottom' | number): Item {
    const { store } = this.deps;
    const item = store.getItem(id);
    if (!item) throw new ApprovalError(404, 'No such item');
    const queue = item.queue ? loadQueues(this.project(item.project))[item.queue] : undefined;
    if (item.queue && !queue?.reorder)
      throw new ApprovalError(
        409,
        `Queue "${item.queue}" runs in approval order (no "reorder" in queues.json)`,
      );
    const moved = store.moveItem(id, to, Boolean(queue?.alternate?.length));
    if (!moved) throw new ApprovalError(409, 'Only approved items waiting in a queue can be moved');
    return moved;
  }

  /**
   * A project server, or the run that raised it, takes back a card still waiting for a decision (the
   * thing was done or posted by hand, or deleted). It ends as cancelled, and the hook is told.
   * Harmless if misused: a project that still has the draft proposes it again.
   */
  withdraw(id: string, reason?: string, by = 'project'): Item {
    const { store } = this.deps;
    const item = store.getItem(id);
    if (!item) throw new ApprovalError(404, 'No such item');
    if (item.status !== 'pending') throw new ApprovalError(409, `Already ${item.status}`);
    const cancelled = store.cancelItem(id, by) as Item;
    store.noteItem(id, reason);
    this.closeMessage(cancelled, `➖ Withdrawn${reason ? `: ${reason}` : ''}`);
    this.notify(cancelled, 'decided');
    return store.getItem(id) as Item;
  }

  /**
   * A note or question about a waiting card, from the Approvals page, without deciding it. It shows in
   * the card's thread and goes to the agent there, which answers in that session (the page then opens it,
   * live); the card keeps waiting. (A note typed before picking an option still goes with that decision.)
   */
  async note(id: string, text: string, by: string): Promise<Item> {
    const item = this.deps.store.getItem(id);
    if (!item) throw new ApprovalError(404, 'No such item');
    if (item.status !== 'pending') throw new ApprovalError(409, `Already ${item.status}`);
    if (!this.onChat) throw new ApprovalError(503, 'Chat is not running, so the note has nowhere to go');
    const project = this.project(item.project);
    // A card no run proposed has no thread yet: the agent answers in a new `Run <Kind>` one.
    const { channel, threadTs } = item.threadTs
      ? { channel: item.channel ?? webChannel(project.config.name), threadTs: item.threadTs }
      : await this.openCardThread(project, item);
    await this.toThread(
      { channel, threadTs, ts: threadTs, user: by },
      `About the waiting card "${item.title}" (item ${id}), sent from the Approvals page without a decision. The card is still waiting: answer in this thread, and change or withdraw the card only if the note asks for that.\n\n${text}`,
      { shown: `📝 Note from the Approvals page: ${text}`, background: true },
    );
    // With the thread it went to (a card no run raised has one now): the page opens its session.
    return this.deps.store.getItem(id) ?? item;
  }

  /**
   * A project server's report on an item of one of its `external` queues: done or failed (finished,
   * and the hook is told), or `waiting` with a status line for the Scheduled tab.
   */
  report(id: string, status: 'done' | 'failed' | 'waiting', result?: string): Item {
    const { store } = this.deps;
    const item = store.getItem(id);
    if (!item) throw new ApprovalError(404, 'No such item');
    const queue = loadQueues(this.project(item.project))[item.queue ?? ''];
    if (!queue || !('external' in queue.executor))
      throw new ApprovalError(409, 'Only items of an external queue are reported by their project');
    if (item.status !== 'approved' && item.status !== 'running')
      throw new ApprovalError(409, `Already ${item.status}`);
    if (status === 'waiting') {
      if (result && result !== item.result && item.messageTs) this.postInThread(item, `⏳ ${result}`);
      return store.noteItem(id, result) as Item;
    }
    store.startItems([id]);
    const finished = store.finishItem(id, status, result) as Item;
    this.finished(finished);
    return finished;
  }

  /** The project's own checks plus the field rules (required, maxLength). */
  async checks(
    project: Project,
    kind: string,
    key: string | undefined,
    fields: ItemField[],
  ): Promise<ItemCheck[]> {
    const checks: ItemCheck[] = [];
    for (const f of fields) {
      const value = Array.isArray(f.value) ? f.value.join('\n') : f.value;
      if (f.required && !value.trim()) checks.push({ text: `${f.label} is empty`, blocking: true });
      if (f.maxLength && value.length > f.maxLength)
        checks.push({ text: `${f.label}: ${value.length}/${f.maxLength} characters`, blocking: true });
    }
    const url = project.config.approvals?.validateUrl;
    if (url) {
      try {
        const res = await (this.deps.fetch ?? fetch)(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind,
            key,
            fields: Object.fromEntries(fields.map((f) => [f.key, f.value])),
          }),
          signal: AbortSignal.timeout(5_000),
        });
        const json = (await res.json()) as { checks?: ItemCheck[] };
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        for (const c of json.checks ?? [])
          checks.push({ text: String(c.text), blocking: Boolean(c.blocking) });
      } catch (err) {
        checks.push({
          text: `Note: the project's checks could not run (${(err as Error).message})`,
          blocking: false,
        });
      }
    }
    return checks;
  }

  /**
   * The thread of a run or chat a project server is working for: `TARA_THREAD` (`<channel>:<ts>`) of
   * that run, passed on by the server so its card lands in that thread like one the run proposed itself.
   * Only a thread tara-agent has a session for, in this project's channel; anything else is undefined
   * (the card then waits on the Approvals page only, so it is never lost).
   */
  runThread(project: Project, value: string | undefined): { channel: string; threadTs: string } | undefined {
    if (!value) return undefined;
    const at = value.indexOf(':');
    const channel = value.slice(0, at);
    const threadTs = value.slice(at + 1);
    if (at < 1 || !threadTs || channel !== webChannel(project.config.name)) return undefined;
    const session = this.deps.store.getSession(value);
    return session?.project === project.config.name ? { channel, threadTs } : undefined;
  }

  /**
   * The thread the agent acts in on a card no run or chat raised, once a person decides it, asks for a
   * revise or sends a note: a `Run <Kind>` message (the only kind tara starts in a channel) with the
   * card's title and details as its first reply. Kept on the card, so its outcome and later notes go there too.
   */
  private async openCardThread(
    project: Project,
    item: Item,
  ): Promise<{ channel: string; threadTs: string; ts: string }> {
    const channel = webChannel(project.config.name);
    const threadTs = await openRunThread(
      this.deps.chat,
      channel,
      item.queue ?? item.kind,
      project.config.words,
    );
    const ts = await this.deps.chat.post(
      channel,
      threadTs,
      decidedCardPost({ title: item.title, body: item.body ?? '', declined: false }),
    );
    this.deps.store.setItemThread(item.id, channel, threadTs, ts);
    return { channel, threadTs, ts };
  }

  /** Puts a decision (or a revise request) into the conversation that asked: the job's run, or a chat. */
  private async continueConversation(
    project: Project,
    item: Item,
    by: string,
    text: string,
    opts: { card?: DecidedCard } = {},
  ): Promise<void> {
    const user = by;
    if (item.jobId && item.threadTs && item.mode === 'resume' && this.onJob) {
      const status = await this.onJob(project.config.name, item.jobId, {
        channel: item.channel,
        threadTs: item.threadTs,
        text,
        by: user,
        card: opts.card,
      });
      if (status !== 'unknown') return;
      // The job was renamed or removed after it asked (e.g. merged into another job): without this the
      // decision would be dropped. A chat in the card's thread acts on it instead.
      this.deps.log.warn(
        `[${project.config.name}] item ${item.id}: job ${item.jobId} no longer exists, continuing as a chat`,
      );
    }
    // Proposed by a project server, not a run: the agent acts on it in a new `Run <Kind>` thread.
    const where = item.threadTs
      ? {
          channel: item.channel ?? webChannel(project.config.name),
          threadTs: item.threadTs,
          ts: item.messageTs,
        }
      : await this.openCardThread(project, item);
    const { channel, threadTs } = where;
    await this.toThread({ channel, threadTs, ts: where.ts ?? threadTs, user }, text, {});
  }

  /**
   * A decision on a card with handoff notes: a fresh session acts on it in a new `Run` thread, from the
   * card, its notes and the project memory, instead of resuming the run that raised it. A job's card
   * runs as that job (its slot, locks and timeout); a chat's card, or one whose job is gone, as a chat.
   * Each thread links to the other.
   */
  private async actInNewThread(
    project: Project,
    item: Item,
    by: string,
    text: string,
    card: DecidedCard,
  ): Promise<void> {
    const user = by;
    const from =
      item.channel && item.threadTs ? { channel: item.channel, threadTs: item.threadTs } : undefined;
    if (item.jobId && from && this.onJobDecision) {
      const status = await this.onJobDecision(project.config.name, item.jobId, {
        by: user,
        text,
        card,
        from,
      });
      if (status !== 'unknown') return;
      this.deps.log.warn(
        `[${project.config.name}] item ${item.id}: job ${item.jobId} no longer exists, acting on it as a chat`,
      );
    }
    const { chat, store, threadUrl } = this.deps;
    const channel = webChannel(project.config.name);
    const threadTs = await openRunThread(chat, channel, item.kind, project.config.words);
    const here = threadUrl?.(channel, threadTs);
    const there = from && threadUrl?.(from.channel, from.threadTs);
    await chat.post(channel, threadTs, decidedCardPost(card, there));
    if (from)
      await chat
        .post(
          from.channel,
          from.threadTs,
          `➡️ Your decision on "${item.title}" continues in ${here ? `<${here}|a new session>` : 'a new session'}`,
        )
        .catch((err: Error) => this.deps.log.warn(`could not link the new thread: ${err.message}`));
    const earlier = from && store.getSession(threadKey(from.channel, from.threadTs));
    const prompt = buildDecisionPrompt(card, text, {
      earlier: from && { url: there, sessionId: earlier?.sessionId, harness: earlier?.harness },
    });
    await this.toThread({ channel, threadTs, ts: threadTs, user }, prompt, {});
    // The earlier thread ends with what happened here, so it reads as finished without opening this one.
    const done = store.getSession(threadKey(channel, threadTs));
    const run = done && store.latestSessionRun(done.sessionId);
    if (from && run)
      await chat
        .post(from.channel, from.threadTs, decisionResultPost(item.title, run, here))
        .catch((err: Error) =>
          this.deps.log.warn(`could not post the result in the earlier thread: ${err.message}`),
        );
  }

  /**
   * Hands the agent a message in a card's thread, as a turn there. `shown` is posted first (a note), and
   * the turn answers that line. `background`: resolve once posted, without waiting for the turn.
   */
  private async toThread(
    msg: Omit<IncomingMessage, 'text'>,
    text: string,
    opts: { shown?: string; background?: boolean },
  ): Promise<void> {
    const { chat, log } = this.deps;
    const shownTs = opts.shown ? await chat.post(msg.channel, msg.threadTs, opts.shown) : undefined;
    const turn = this.onChat?.({ ...msg, ts: shownTs ?? msg.ts, text });
    if (!opts.background) return turn;
    turn?.catch((err: Error) => log.error(`${threadKey(msg.channel, msg.threadTs)}: ${err.message}`));
  }

  /**
   * The run or chat a decision continues can take minutes (and waits for its job to be free first), so
   * `decide` does not wait for it: the card is decided and its thread message updated at once.
   */
  private handOff(item: Item, work: Promise<void>): void {
    const p = work
      .catch((err: Error) =>
        this.deps.log.error(
          `[${item.project}] item ${item.id}: could not continue with the decision: ${err.message}`,
        ),
      )
      .finally(() => this.handing.delete(p));
    this.handing.add(p);
  }

  /** Resolves once every decision handed off so far has reached its run or chat and that has ended. */
  async settled(): Promise<void> {
    while (this.handing.size) await Promise.all([...this.handing]);
  }

  private clock(): string {
    return new Date(this.now()).toLocaleTimeString('en-GB', {
      timeZone: this.deps.timeZone,
      hour: '2-digit',
      minute: '2-digit',
    });
  }
}

/** A card's text as its message shows it: in full when it fits, else cut with a pointer to the page. */
function cardDetails(body: string): string {
  return body.length > SECTION_MAX
    ? `${body.slice(0, SECTION_MAX - 200)}…\n_Full text on the Approvals page._`
    : body;
}

/** The action a privileged card runs when approved (none for "run this yourself" cards). */
function privilegedAction(item: Item): { id: string; args: Record<string, string> } | undefined {
  return item.kind === PRIVILEGED_KIND ? cardAction(item, 'action') : undefined;
}

/** A "run this yourself" card's command (its read-only `command` field), exactly as the card shows it. */
function cardCommand(item: Item): string | undefined {
  const v = item.fields.find((f) => f.key === 'command' && f.readOnly)?.value;
  return typeof v === 'string' && v.trim() ? v : undefined;
}

/** The id (field `idKey`) and JSON arguments (field `args`) of a card that runs something. */
function cardAction(item: Item, idKey: string): { id: string; args: Record<string, string> } | undefined {
  const value = (key: string) => {
    const v = item.fields.find((f) => f.key === key)?.value;
    return typeof v === 'string' ? v : undefined;
  };
  const id = value(idKey);
  if (!id) return undefined;
  try {
    const args = JSON.parse(value('args') || '{}') as unknown;
    if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined;
    return { id, args: args as Record<string, string> };
  } catch {
    return undefined;
  }
}

/** Kinds only tara-agent's own tools make: a card of one runs something when approved. */
export const ownKind = (kind?: string) => kind === PRIVILEGED_KIND || kind === SECRET_RUN_KIND;

/** The command a secret-run card starts when approved; `input` when a person must type a value. */
function secretAction(
  item: Item,
): { id: string; args: Record<string, string>; fingerprint: string; input: boolean } | undefined {
  if (item.kind !== SECRET_RUN_KIND || item.mode !== 'resume') return undefined;
  const action = cardAction(item, 'command');
  const fingerprint = item.fields.find((f) => f.key === SECRET_FINGERPRINT_FIELD)?.value;
  if (!action || typeof fingerprint !== 'string' || !fingerprint) return undefined;
  return { ...action, fingerprint, input: item.fields.some((f) => f.key === SECRET_INPUT_FIELD) };
}

/** How a root action went, for the run that asked for it. */
export function privilegedNote(r: PrivilegedResult, user = 'root'): string {
  const head = r.ok
    ? `Ran \`${r.command}\` as ${user}: exit 0.`
    : `\`${r.command}\` FAILED as ${user} (exit ${r.exitCode}).`;
  return r.output ? `${head}\nOutput:\n\`\`\`\n${r.output}\n\`\`\`` : head;
}

function cleanOptions(options: string[] | undefined): string[] {
  return (options?.length ? options : DEFAULT_OPTIONS)
    .map((o) => o.trim().slice(0, 75))
    .filter((o) => o && o !== REVISE)
    .slice(0, 5);
}

function cleanField(f: ItemField): ItemField {
  const value =
    f.type === 'list'
      ? Array.isArray(f.value)
        ? f.value
        : String(f.value).split('\n')
      : String(f.value ?? '');
  return { ...f, key: String(f.key).slice(0, 60), label: String(f.label ?? f.key).slice(0, 80), value };
}

const reviseText = (item: Item, reply: string) =>
  `USER REVISE REQUEST for ${item.kind} "${item.title}"${item.key ? ` (key ${item.key})` : ''}, item ${item.id}: ${reply}
Make the change. If your skill says the project's server makes these cards, change it through the project and the card refreshes; otherwise call propose_item again with the same key and queue. Either way the new version replaces this card.`;
