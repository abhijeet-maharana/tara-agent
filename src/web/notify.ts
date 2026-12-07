import type { Attention, AttentionItem } from '../http/attention.js';
import { DEFAULT_QUIET, inQuietHours, type QuietHours } from '../http/glance.js';
import type { UnreadItem } from '../http/unread.js';
import type { Logger } from '../sessions/manager.js';
import type { Store } from '../store/store.js';

/**
 * Alerts in Slack (host `notify`): a Slack app's bot posts (`chat.postMessage`, token in
 * `TARA_SLACK_BOT_TOKEN`, scope `chat:write`) to `notify.channel`, a channel or a person's user id (a direct
 * message, which notifies by default): each new `urgent` item of `/attention`, each new `waiting` one (a
 * card to decide, a job that failed), and what is unread (src/http/unread.ts). One way only: tara-agent
 * posts and reads nothing back, so no events and no open port. Each message links to its page on the
 * dashboard. During quiet hours they are held, and what is still open when quiet hours end comes as one
 * message of each kind.
 */

export interface Notice {
  title: string;
  /** Plain text under the title. */
  body?: string;
  /** Lines under that, already Slack mrkdwn (with links): built here, never from outside text. */
  list?: string;
  /** Opened from the message: a dashboard path such as `/inbox`, or a full URL. */
  url?: string;
}

/** Posts one message with the bot token (`chat.postMessage` by default). Throws when Slack doesn't take it. */
export type SlackPost = (token: string, body: { channel: string; text: string }) => Promise<void>;

export interface NotifyOptions {
  store: Store;
  /** The bot token (`TARA_SLACK_BOT_TOKEN`); unset: nothing goes out, and Health says why. */
  token?: string;
  /** Where messages go (host `notify.channel`): a channel id or `#name`, or a user id for a direct message. */
  channel: string;
  /** The dashboard's address, for links (host `dashboardUrl`). */
  dashboardUrl: string;
  /** What needs the owner. */
  attention: () => Promise<Attention>;
  /** host `notify.waiting`: also new `waiting` items, not only `urgent` ones. */
  waiting?: boolean;
  projectTitle?: (name: string) => string;
  timeZone: string;
  quietHours?: QuietHours;
  /** What is unread now (newest first). */
  unread?: () => UnreadItem[];
  /** host `notify.unread`: `all` (replies and results), `chats` (replies only) or `off`. */
  unreadMode?: 'all' | 'chats' | 'off';
  /** host `notify.unreadEveryMinutes`: job results are sent at most this often. */
  unreadEveryMinutes?: number;
  log: Logger;
  now?: () => number;
  post?: SlackPost;
}

/** Sent keys are kept this long. */
const KEEP_MS = 30 * 86_400_000;
/**
 * A reply is sent once it has been done this long: a session page that is open marks its thread read
 * every 20 s, so a reply the owner watched arrive is read by then and not sent.
 */
export const REPLY_SETTLE_MS = 45_000;
/** When the last unread message went out (`push_sent`). */
const UNREAD_KEY = 'unread';

/** Slack's mrkdwn escapes: `&`, `<` and `>` only. */
export const slackEscape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A Slack link; the text can't hold `|` or `>`. */
const slackLink = (url: string, text: string) => `<${url}|${slackEscape(text).replace(/\|/g, '/')}>`;

const defaultPost: SlackPost = async (token, body) => {
  const res = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
    // Links go to the dashboard, which Slack can't reach: no previews.
    body: JSON.stringify({ ...body, unfurl_links: false, unfurl_media: false }),
    signal: AbortSignal.timeout(15_000),
  });
  // Slack answers 200 with `ok: false` for its own errors (not_in_channel, invalid_auth, …).
  const answer = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!res.ok || !answer.ok) throw new Error(`Slack answered ${answer.error ?? res.status}`);
};

/** Whether an attention item goes out: urgent ones, and waiting ones when asked (never a `quiet` health check). */
export const notifies = (i: AttentionItem, waiting: boolean) =>
  i.tier === 'urgent' || (waiting && i.tier === 'waiting' && i.kind !== 'health');

export class Notifier {
  private readonly now: () => number;
  private readonly postOne: SlackPost;
  private ticking = false;
  /** The last send: when it went out, or why it didn't (Health shows it). */
  private last: { at: number; error?: string } | undefined;

  constructor(private readonly opts: NotifyOptions) {
    this.now = opts.now ?? Date.now;
    this.postOne = opts.post ?? defaultPost;
  }

  /** For Health: why alerts can't go out, or when the last one did. */
  status(): { error?: string; lastAt?: number } {
    if (!this.opts.token) return { error: 'TARA_SLACK_BOT_TOKEN is not set' };
    return this.last?.error ? { error: this.last.error, lastAt: this.last.at } : { lastAt: this.last?.at };
  }

  /** A dashboard path as a full link. */
  private link(url: string): string {
    return /^https?:\/\//.test(url) ? url : `${this.opts.dashboardUrl}${url}`;
  }

  /** The message's text: the title in bold, its lines, and a link to open it. */
  text(n: Notice): string {
    const open = n.url && this.opts.dashboardUrl ? `\n${slackLink(this.link(n.url), 'Open')}` : '';
    const body = [n.body && slackEscape(n.body), n.list].filter(Boolean).join('\n');
    return `*${slackEscape(n.title)}*${body ? `\n${body}` : ''}${open}`;
  }

  /** One message to the channel. `sent` is 1 when Slack took it. */
  async send(n: Notice): Promise<{ sent: number; failed: number }> {
    const { token, channel } = this.opts;
    if (!token) return { sent: 0, failed: 1 };
    try {
      await this.postOne(token, { channel, text: this.text(n) });
      this.last = { at: this.now() };
      return { sent: 1, failed: 0 };
    } catch (err) {
      // The token is a secret: never in the log or on Health.
      const error = (err as Error).message.replaceAll(token, '<token>');
      this.last = { at: this.now(), error };
      this.opts.log.warn(`Slack alert failed: ${error}`);
      return { sent: 0, failed: 1 };
    }
  }

  /** What one message says for these new items. */
  noticeFor(items: AttentionItem[]): Notice {
    const name = this.opts.projectTitle ?? ((n: string) => n);
    const [first] = items;
    if (items.length === 1 && first)
      return {
        title: first.title,
        body: [first.project && name(first.project), first.detail].filter(Boolean).join(': ') || undefined,
        url: first.url ?? '/approvals',
      };
    const line = (i: AttentionItem) =>
      `• ${i.tier === 'urgent' ? '🔴 ' : ''}${i.url && this.opts.dashboardUrl ? slackLink(this.link(i.url), i.title) : slackEscape(i.title)}`;
    return {
      title: `${items.length} things need you`,
      list: items.map(line).join('\n'),
      url: '/approvals',
    };
  }

  /** The unread message: new replies lead; otherwise the newest results, as a short list. */
  unreadNotice(news: UnreadItem[], shown: UnreadItem[], total: number): Notice {
    const replies = news.filter((u) => u.chat);
    const [reply] = replies;
    const more = total - replies.length;
    const line = (u: UnreadItem) =>
      `• ${this.opts.dashboardUrl ? slackLink(this.link(u.href), u.title) : slackEscape(u.title)}: ${slackEscape(u.headline.slice(0, 140))}`;
    if (reply) {
      const extra = more > 0 ? [`+${more} more unread`] : [];
      return replies.length === 1
        ? {
            title: `Reply ready: ${reply.title}`,
            body: reply.headline,
            ...(extra.length && { list: extra.join('\n') }),
            url: more ? '/sessions' : reply.href,
          }
        : {
            title: `${replies.length} replies ready`,
            list: [...replies.slice(0, 4).map(line), ...extra].join('\n'),
            url: '/sessions',
          };
    }
    const list = shown.slice(0, 4).map(line);
    if (total > list.length) list.push(`+${total - list.length} more`);
    return { title: `${total} unread`, list: list.join('\n'), url: '/sessions' };
  }

  /**
   * Sends items not sent before, as one message, then what is unread; nothing during quiet hours or
   * without a token. A send Slack didn't take is tried again on the next tick. Returns the items sent.
   */
  async tick(): Promise<number> {
    if (this.ticking || !this.opts.token) return 0;
    const at = this.now();
    if (inQuietHours(at, this.opts.timeZone, this.opts.quietHours ?? DEFAULT_QUIET)) return 0;
    this.ticking = true;
    try {
      this.opts.store.prunePushed(at - KEEP_MS);
      return (await this.sendNew(at)) + (await this.sendUnread(at));
    } finally {
      this.ticking = false;
    }
  }

  /**
   * One message when a chat's reply is new, or when job results are new and the last one went out
   * `unreadEveryMinutes` ago or more. It lists everything unread; what it showed is not sent again.
   */
  private async sendUnread(at: number): Promise<number> {
    const mode = this.opts.unreadMode ?? 'chats';
    if (mode === 'off' || !this.opts.unread) return 0;
    const { store } = this.opts;
    const all = this.opts.unread();
    // A reply that just ended may be on screen: its open page marks it read within REPLY_SETTLE_MS.
    const shown = all.filter((u) => (u.chat ? at - u.at >= REPLY_SETTLE_MS : mode === 'all'));
    const key = (u: UnreadItem) => `unread:${u.threadKey}:${u.at}`;
    const fresh = new Set(store.unpushed(shown.map(key)));
    const news = shown.filter((u) => fresh.has(key(u)));
    const everyMs = (this.opts.unreadEveryMinutes ?? 120) * 60_000;
    const due =
      news.some((u) => u.chat) || (news.length > 0 && at - (store.pushedAt(UNREAD_KEY) ?? 0) >= everyMs);
    if (!due) return 0;
    const { sent } = await this.send(this.unreadNotice(news, shown, all.length));
    if (!sent) return 0;
    store.markPushed(shown.map(key), at);
    store.setPushed(UNREAD_KEY, at);
    return news.length;
  }

  private async sendNew(at: number): Promise<number> {
    const { store } = this.opts;
    const wanted = (await this.opts.attention()).items.filter((i) => notifies(i, this.opts.waiting ?? true));
    const fresh = new Set(store.unpushed(wanted.map((i) => i.key)));
    const items = wanted.filter((i) => fresh.has(i.key));
    if (!items.length) return 0;
    const { sent } = await this.send(this.noticeFor(items));
    if (!sent) return 0;
    store.markPushed(
      items.map((i) => i.key),
      at,
    );
    return items.length;
  }
}
