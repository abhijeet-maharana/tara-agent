import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { generateVAPIDKeys, sendNotification } from 'web-push';
import type { Attention, AttentionItem } from '../http/attention.js';
import { DEFAULT_QUIET, inQuietHours, type QuietHours } from '../http/glance.js';
import type { UnreadItem } from '../http/unread.js';
import type { Logger } from '../sessions/manager.js';
import type { PushSubscriptionRow, Store } from '../store/store.js';

/**
 * Web Push: the dashboard, installed as an app, gets a notification for each new `urgent` item of
 * `/attention`, and one for what is unread (src/http/unread.ts) that replaces itself rather than piling
 * up: a chat's reply soon after it is done, job results at most every `unreadEveryMinutes`. Notifications
 * go through the browser's push service (Apple, Google, Mozilla), encrypted end to end with the
 * subscription's keys. During quiet hours they are held, and what is still open when quiet hours end
 * comes as one notification of each kind.
 */

export interface PushPayload {
  title: string;
  body?: string;
  /** Opened on a tap: a dashboard path such as `/inbox`, or a full URL. */
  url?: string;
  /** A notification with the same tag replaces the older one. */
  tag?: string;
  /** The app icon's badge: how many things are unread. */
  count?: number;
}

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

/** Sends one encrypted message to one subscription (web-push's `sendNotification`). */
export type PushSend = (
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  opts: { vapidDetails: VapidKeys & { subject: string }; TTL: number; urgency: 'high' },
) => Promise<unknown>;

export interface PushOptions {
  store: Store;
  /** The VAPID keys are made once and kept here (`vapid.json`, readable by tara-agent only). */
  stateDir: string;
  /** Who sends, for the push services: `mailto:` or an `https:` URL. */
  subject: string;
  /** What needs the owner; only `urgent` items are pushed. */
  attention: () => Promise<Attention>;
  projectTitle?: (name: string) => string;
  timeZone: string;
  quietHours?: QuietHours;
  /** What is unread now (newest first), for the unread notification. */
  unread?: () => UnreadItem[];
  /** host `push.unread`: `all` (replies and results), `chats` (replies only) or `off`. */
  unreadMode?: 'all' | 'chats' | 'off';
  /** host `push.unreadEveryMinutes`: job results are pushed at most this often. */
  unreadEveryMinutes?: number;
  log: Logger;
  now?: () => number;
  send?: PushSend;
}

/** Pushed keys are kept this long. */
const KEEP_MS = 30 * 86_400_000;
/** A push service keeps an undelivered message this long (a phone that is off). */
const TTL_SECONDS = 12 * 3600;
/**
 * A reply is pushed once it has been done this long: a session page that is open marks its thread read
 * every 20 s, so a reply the owner watched arrive is read by then and not pushed.
 */
export const REPLY_SETTLE_MS = 45_000;
/** When the last unread notification went out (`push_sent`). */
const UNREAD_KEY = 'unread';

/** The VAPID key pair in `<stateDir>/vapid.json`, made on first use. */
export function vapidKeys(stateDir: string): VapidKeys {
  const file = path.join(stateDir, 'vapid.json');
  try {
    const keys = JSON.parse(readFileSync(file, 'utf8')) as Partial<VapidKeys>;
    if (keys.publicKey && keys.privateKey) return { publicKey: keys.publicKey, privateKey: keys.privateKey };
  } catch {
    // Not made yet.
  }
  const keys = generateVAPIDKeys();
  writeFileSync(file, `${JSON.stringify(keys)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return keys;
}

/** A PushSubscription as the browser sends it (`subscription.toJSON()`), or undefined when it isn't one. */
export function parseSubscription(input: unknown): Omit<PushSubscriptionRow, 'createdAt'> | undefined {
  const s = input as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | undefined;
  const endpoint = typeof s?.endpoint === 'string' ? s.endpoint : '';
  const { p256dh, auth } = s?.keys ?? {};
  if (!URL.canParse(endpoint) || new URL(endpoint).protocol !== 'https:') return undefined;
  if (typeof p256dh !== 'string' || typeof auth !== 'string' || !p256dh || !auth) return undefined;
  if (endpoint.length > 2_000 || p256dh.length > 200 || auth.length > 100) return undefined;
  return { endpoint, keys: { p256dh, auth } };
}

/** What one notification says for these new urgent items. */
export function payloadFor(items: AttentionItem[], projectTitle = (n: string) => n): PushPayload {
  const [first] = items;
  if (items.length === 1 && first)
    return {
      title: first.title,
      body:
        [first.project && projectTitle(first.project), first.detail].filter(Boolean).join(': ') || undefined,
      url: first.url ?? '/approvals',
      tag: first.key,
    };
  return {
    title: `${items.length} urgent items`,
    body: items.map((i) => `• ${i.title}`).join('\n'),
    url: '/approvals',
    tag: 'urgent',
  };
}

/** The unread notification: new replies lead; otherwise the newest results, as a short list. */
export function unreadPayload(news: UnreadItem[], shown: UnreadItem[], total: number): PushPayload {
  const replies = news.filter((u) => u.chat);
  const [reply] = replies;
  const more = total - replies.length;
  const line = (u: UnreadItem) => `• ${u.title}: ${u.headline}`.slice(0, 140);
  if (reply)
    return {
      title: replies.length === 1 ? `Reply ready: ${reply.title}` : `${replies.length} replies ready`,
      body: [
        replies.length === 1 ? reply.headline : replies.slice(0, 4).map(line).join('\n'),
        more > 0 && `+${more} more unread`,
      ]
        .filter(Boolean)
        .join('\n'),
      url: replies.length === 1 && !more ? reply.href : '/sessions',
      tag: UNREAD_KEY,
      count: total,
    };
  const list = shown.slice(0, 4).map(line);
  if (total > list.length) list.push(`+${total - list.length} more`);
  return { title: `${total} unread`, body: list.join('\n'), url: '/sessions', tag: UNREAD_KEY, count: total };
}

export class Push {
  readonly publicKey: string;
  private readonly keys: VapidKeys;
  private readonly now: () => number;
  private readonly sendOne: PushSend;
  private ticking = false;

  constructor(private readonly opts: PushOptions) {
    this.keys = vapidKeys(opts.stateDir);
    this.publicKey = this.keys.publicKey;
    this.now = opts.now ?? Date.now;
    this.sendOne = opts.send ?? (sendNotification as unknown as PushSend);
  }

  subscribe(input: unknown, userAgent?: string): boolean {
    const sub = parseSubscription(input);
    if (!sub) return false;
    this.opts.store.savePushSubscription({
      ...sub,
      ...(userAgent && { userAgent: userAgent.slice(0, 300) }),
      createdAt: this.now(),
    });
    return true;
  }

  unsubscribe(endpoint: string): boolean {
    return this.opts.store.deletePushSubscription(endpoint);
  }

  get count(): number {
    return this.opts.store.pushSubscriptions().length;
  }

  /** One notification to every subscribed browser. Subscriptions the push service says are gone are dropped. */
  async send(payload: PushPayload): Promise<{ sent: number; failed: number }> {
    const body = JSON.stringify(payload);
    let sent = 0;
    let failed = 0;
    await Promise.all(
      this.opts.store.pushSubscriptions().map(async (sub) => {
        try {
          await this.sendOne(sub, body, {
            vapidDetails: { subject: this.opts.subject, ...this.keys },
            TTL: TTL_SECONDS,
            urgency: 'high',
          });
          sent++;
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) {
            this.opts.store.deletePushSubscription(sub.endpoint);
            this.opts.log.info(`push: dropped a subscription its service says is gone (${status})`);
            return;
          }
          failed++;
          const host = URL.canParse(sub.endpoint) ? new URL(sub.endpoint).host : 'push service';
          this.opts.log.warn(`push to ${host} failed: ${status ?? ''} ${(err as Error).message}`.trim());
        }
      }),
    );
    return { sent, failed };
  }

  /**
   * Pushes urgent items not pushed before, as one notification, then what is unread (pushUnread); nothing
   * during quiet hours or with no subscriber. A send that reached no browser is tried again on the next
   * tick. Returns the items pushed.
   */
  async tick(): Promise<number> {
    if (this.ticking || !this.count) return 0;
    const at = this.now();
    if (inQuietHours(at, this.opts.timeZone, this.opts.quietHours ?? DEFAULT_QUIET)) return 0;
    this.ticking = true;
    try {
      this.opts.store.prunePushed(at - KEEP_MS);
      return (await this.pushUrgent(at)) + (await this.pushUnread(at));
    } finally {
      this.ticking = false;
    }
  }

  /**
   * One notification (tag `unread`, so it replaces the last) when a chat's reply is new, or when job
   * results are new and the last one went out `unreadEveryMinutes` ago or more. It lists everything
   * unread; what it showed is not pushed again.
   */
  private async pushUnread(at: number): Promise<number> {
    const mode = this.opts.unreadMode ?? 'all';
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
    // The app icon shows the Sessions page's Active count, as the pages do.
    const { sent } = await this.send({
      ...unreadPayload(news, shown, all.length),
      count: store.activeCount(),
    });
    if (!sent) return 0;
    store.markPushed(shown.map(key), at);
    store.setPushed(UNREAD_KEY, at);
    return news.length;
  }

  private async pushUrgent(at: number): Promise<number> {
    const { store } = this.opts;
    const urgent = (await this.opts.attention()).items.filter((i) => i.tier === 'urgent');
    const fresh = new Set(store.unpushed(urgent.map((i) => i.key)));
    const items = urgent.filter((i) => fresh.has(i.key));
    if (!items.length) return 0;
    const { sent } = await this.send(payloadFor(items, this.opts.projectTitle));
    if (!sent) return 0;
    store.markPushed(
      items.map((i) => i.key),
      at,
    );
    return items.length;
  }
}
