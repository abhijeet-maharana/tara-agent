import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { generateVAPIDKeys, sendNotification } from 'web-push';
import type { Attention, AttentionItem } from '../http/attention.js';
import { DEFAULT_QUIET, inQuietHours, type QuietHours } from '../http/glance.js';
import type { Logger } from '../sessions/manager.js';
import type { PushSubscriptionRow, Store } from '../store/store.js';

/**
 * Web Push: the dashboard, installed as an app, gets a notification for each new `urgent` item of
 * `/attention`, and for nothing else. Notifications go through the browser's push service (Apple, Google,
 * Mozilla), encrypted end to end with the subscription's keys. During quiet hours they are held, and the
 * items still urgent when quiet hours end come as one notification.
 */

export interface PushPayload {
  title: string;
  body?: string;
  /** Opened on a tap: a dashboard path such as `/inbox`, or a full URL. */
  url?: string;
  /** A notification with the same tag replaces the older one. */
  tag?: string;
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
  log: Logger;
  now?: () => number;
  send?: PushSend;
}

/** Pushed keys are kept this long. */
const KEEP_MS = 30 * 86_400_000;
/** A push service keeps an undelivered message this long (a phone that is off). */
const TTL_SECONDS = 12 * 3600;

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
   * Pushes urgent items not pushed before, as one notification; nothing during quiet hours or with no
   * subscriber. A send that reached no browser is tried again on the next tick. Returns the items pushed.
   */
  async tick(): Promise<number> {
    if (this.ticking || !this.count) return 0;
    const at = this.now();
    if (inQuietHours(at, this.opts.timeZone, this.opts.quietHours ?? DEFAULT_QUIET)) return 0;
    this.ticking = true;
    try {
      const { store } = this.opts;
      store.prunePushed(at - KEEP_MS);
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
    } finally {
      this.ticking = false;
    }
  }
}
