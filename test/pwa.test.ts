import { mkdtempSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Project } from '../src/config/schema.js';
import type { Attention, AttentionItem } from '../src/http/attention.js';
import { ADMIN_COOKIE, adminCookieValue } from '../src/http/guards.js';
import { runLabel } from '../src/http/inbox.js';
import { iconPng, manifest } from '../src/http/pwa.js';
import { audioFormat } from '../src/http/routes/app.js';
import { type HttpOptions, startHttpServer } from '../src/http/server.js';
import type { Scheduler } from '../src/scheduler/scheduler.js';
import { Store, type StoredRun } from '../src/store/store.js';
import { Push, type PushSend, parseSubscription, payloadFor, vapidKeys } from '../src/web/push.js';

const silent = { info() {}, warn() {}, error() {} };
const SUB = {
  endpoint: 'https://push.example.com/send/abc',
  keys: { p256dh: 'BPublicKeyOfTheBrowser', auth: 'authsecret' },
};
const item = (over: Partial<AttentionItem>): AttentionItem => ({
  key: 'job-failing:shop/sync:1',
  tier: 'urgent',
  kind: 'job-failing',
  project: 'shop',
  title: 'Sync failed',
  ...over,
});
const stateDir = () => mkdtempSync(path.join(tmpdir(), 'tara-push-'));
/** 12:00 UTC: outside the default quiet hours. */
const NOON = Date.parse('2026-12-05T12:00:00Z');

describe('push', () => {
  const make = (items: AttentionItem[], over: { now?: number; send?: PushSend } = {}) => {
    const store = new Store(':memory:');
    const sent: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
    const attention: Attention = { items, notes: [] };
    const push = new Push({
      store,
      stateDir: stateDir(),
      subject: 'mailto:owner@example.com',
      attention: async () => attention,
      timeZone: 'UTC',
      log: silent,
      now: () => over.now ?? NOON,
      send:
        over.send ??
        (async (sub, payload) => {
          sent.push({ endpoint: sub.endpoint, body: JSON.parse(payload) });
        }),
    });
    return { store, push, sent, attention };
  };

  it('keeps one VAPID key pair in the state folder, readable by its owner only', () => {
    const dir = stateDir();
    const keys = vapidKeys(dir);
    expect(keys.publicKey).toMatch(/^[\w-]{80,}$/);
    expect(vapidKeys(dir)).toEqual(keys);
    expect(statSync(path.join(dir, 'vapid.json')).mode & 0o777).toBe(0o600);
  });

  it('takes only https subscriptions with both keys', () => {
    expect(parseSubscription(SUB)).toEqual(SUB);
    expect(parseSubscription({ ...SUB, endpoint: 'http://push.example.com/x' })).toBeUndefined();
    expect(parseSubscription({ endpoint: SUB.endpoint, keys: { p256dh: 'x' } })).toBeUndefined();
    expect(parseSubscription('nope')).toBeUndefined();
  });

  it('pushes each new urgent item once, and nothing that is only waiting', async () => {
    const { push, sent, attention } = make([
      item({}),
      item({ key: 'approval:1', tier: 'waiting', title: 'Card' }),
    ]);
    expect(await push.tick()).toBe(0); // nobody subscribed
    push.subscribe(SUB, 'iPhone');
    expect(await push.tick()).toBe(1);
    expect(sent).toEqual([
      {
        endpoint: SUB.endpoint,
        body: { title: 'Sync failed', body: 'shop', url: '/inbox', tag: 'job-failing:shop/sync:1' },
      },
    ]);
    expect(await push.tick()).toBe(0);
    // Failing again is a new key: pushed again.
    attention.items.push(item({ key: 'job-failing:shop/sync:2', title: 'Sync failed 2 times in a row' }));
    expect(await push.tick()).toBe(1);
    expect(sent).toHaveLength(2);
  });

  it('holds urgent items in quiet hours and sends those still open after, as one', async () => {
    let now = Date.parse('2026-12-05T23:30:00Z');
    const store = new Store(':memory:');
    const sent: string[] = [];
    const push = new Push({
      store,
      stateDir: stateDir(),
      subject: 'mailto:owner@example.com',
      attention: async () => ({ items: [item({}), item({ key: 'k2', title: 'Backup failed' })], notes: [] }),
      timeZone: 'UTC',
      log: silent,
      now: () => now,
      send: async (_s, payload) => void sent.push(payload),
    });
    push.subscribe(SUB);
    expect(await push.tick()).toBe(0);
    expect(sent).toEqual([]);
    now = Date.parse('2026-12-06T07:01:00Z');
    expect(await push.tick()).toBe(2);
    expect(JSON.parse(sent[0] as string)).toMatchObject({ title: '2 urgent items', url: '/inbox' });
  });

  it('drops subscriptions the push service says are gone, and retries when nothing got through', async () => {
    let status = 500;
    const { push, store } = make([item({})], {
      send: async () => {
        throw Object.assign(new Error('nope'), { statusCode: status });
      },
    });
    push.subscribe(SUB);
    expect(await push.tick()).toBe(0);
    expect(store.unpushed(['job-failing:shop/sync:1'])).toHaveLength(1); // tried again next tick
    status = 410;
    expect(await push.send({ title: 'x' })).toEqual({ sent: 0, failed: 0 });
    expect(push.count).toBe(0);
  });

  it('says one item in full and many as a list', () => {
    expect(payloadFor([item({ detail: 'login expired', url: '/health' })], () => 'Shop')).toEqual({
      title: 'Sync failed',
      body: 'Shop: login expired',
      url: '/health',
      tag: 'job-failing:shop/sync:1',
    });
    expect(payloadFor([item({}), item({ key: 'b', title: 'B' })]).body).toBe('• Sync failed\n• B');
  });
});

describe('installed app files', () => {
  it('makes a valid PNG icon of the asked size', () => {
    const png = iconPng(192);
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect(png.readUInt32BE(16)).toBe(192);
    expect(png.readUInt32BE(20)).toBe(192);
  });
  it('opens the app on the Inbox', () => {
    expect(JSON.parse(manifest('Tara'))).toMatchObject({
      name: 'Tara',
      start_url: '/inbox',
      display: 'standalone',
    });
  });
  it('maps recordings to the format the speech model is told', () => {
    expect(audioFormat('audio/mp4')).toBe('m4a');
    expect(audioFormat('audio/webm;codecs=opus')).toBe('webm');
    expect(audioFormat('text/plain')).toBeUndefined();
  });
  it('labels runs', () => {
    const run = { status: 'ok' } as StoredRun;
    expect(runLabel(run, true)).toBe('needs you');
    expect(runLabel({ ...run, status: 'timeout' }, false)).toBe('failed');
    expect(runLabel(run, false)).toBe('done');
  });
});

describe('app routes', () => {
  const servers: Array<{ close(): void }> = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
  });
  const project: Project = {
    dir: '/srv/shop',
    config: {
      name: 'shop',
      permissionMode: 'default',
      chatModel: 'opus',
      allowedTools: [],
      billing: 'subscription',
      selfImprove: 'trouble',
      title: 'Shop',
    },
  };
  const unlocked = { cookie: `${ADMIN_COOKIE}=${adminCookieValue('key')}; tara_token=tok` };
  const start = async (extra: Partial<HttpOptions> = {}) => {
    const store = new Store(':memory:');
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler: { list: () => [], plannedRuns: () => [] } as unknown as Scheduler,
      store,
      projects: ['shop'],
      log: silent,
      token: 'tok',
      adminToken: 'key',
      decisionsFromLocal: true,
      attention: async () => ({
        items: [
          item({}),
          item({
            key: 'approval:1',
            tier: 'waiting',
            kind: 'approval',
            title: 'Post on X',
            url: '/approvals',
          }),
        ],
        notes: [],
      }),
      dashboard: { projects: [project], timeZone: 'UTC', agentName: 'Tara' },
      ...extra,
    });
    servers.push(server);
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, store };
  };

  it('serves the manifest, service worker and icons without the token', async () => {
    const { base } = await start();
    for (const [p, type] of [
      ['/manifest.webmanifest', 'application/manifest+json'],
      ['/sw.js', 'text/javascript; charset=utf-8'],
      ['/icons/icon-512.png', 'image/png'],
    ]) {
      const res = await fetch(base + p);
      expect(res.status, p).toBe(200);
      expect(res.headers.get('content-type')).toBe(type);
    }
  });

  it('gives a browser without the token a sign-in form', async () => {
    const { base } = await start();
    const res = await fetch(`${base}/inbox`, { headers: { accept: 'text/html' } });
    expect(res.status).toBe(401);
    expect(await res.text()).toContain('name="token"');
  });

  it('shows the Inbox in tiers, with the chat box and the mic for an unlocked browser', async () => {
    const { base } = await start({
      startChat: async () => ({ channel: 'web-shop', ts: '1.000001' }),
      transcribe: async () => 'hi',
    });
    const html = await (
      await fetch(`${base}/inbox`, { headers: { accept: 'text/html', ...unlocked } })
    ).text();
    expect(html).toContain('<h2>Urgent</h2>');
    expect(html).toContain('<h2>Waiting</h2>');
    expect(html).toContain('Post on X');
    expect(html).toContain('id="chat"');
    expect(html).toContain('data-mic');
    expect(html).toContain('rel="manifest"');
  });

  it('folds several red health checks into one card and keeps the chat box last, outside the refreshed list', async () => {
    const health = (name: string) =>
      item({ key: `health:${name}:1`, kind: 'health', title: `${name} has a problem`, url: '/health' });
    const { base } = await start({
      startChat: async () => ({ channel: 'web-shop', ts: '1.000001' }),
      attention: async () => ({ items: [item({}), health('Disk'), health('Cloudflare')], notes: [] }),
    });
    const html = await (
      await fetch(`${base}/inbox`, { headers: { accept: 'text/html', ...unlocked } })
    ).text();
    expect(html).toContain('2 health checks failing');
    expect(html).toContain('Disk · Cloudflare');
    expect(html).not.toContain('Disk has a problem');
    expect(html).toContain('2 need you');
    const live = html.indexOf('id="inbox-live"');
    const runs = html.indexOf('<h2>Runs</h2>');
    expect(live).toBeGreaterThan(-1);
    expect(html.indexOf('id="chat"')).toBeGreaterThan(runs);
  });

  it('starts a chat, and shows it starting until its session exists', async () => {
    const asked: string[] = [];
    const { base, store } = await start({
      startChat: async (p, text) => {
        asked.push(`${p}: ${text}`);
        store.addWebMessage({
          channel: 'web-shop',
          threadTs: '1.000001',
          ts: '1.000001',
          kind: 'text',
          user: 'dashboard',
          text,
        });
        return { channel: 'web-shop', ts: '1.000001' };
      },
    });
    const post = (body: unknown, headers: Record<string, string> = unlocked) =>
      fetch(`${base}/chat`, { method: 'POST', headers, body: JSON.stringify(body) });
    expect((await post({ project: 'shop', text: 'hi' }, { cookie: 'tara_token=tok' })).status).toBe(403);
    expect((await post({ project: 'nope', text: 'hi' })).status).toBe(400);
    const res = await post({ project: 'shop', text: 'how are sales?' });
    expect(await res.json()).toEqual({ ok: true, url: '/t/web-shop/1.000001' });
    expect(asked).toEqual(['shop: how are sales?']);
    const page = await (
      await fetch(`${base}/t/web-shop/1.000001`, { headers: { accept: 'text/html', ...unlocked } })
    ).text();
    expect(page).toContain('how are sales?');
    expect(page).toContain('Starting');
  });

  it('offers Auto only with a picker, shows the pick with its buttons, and moves on a tap', async () => {
    const asked: string[] = [];
    const taps: string[] = [];
    const { base, store } = await start({
      autoPick: true,
      startChat: async (p, text) => {
        asked.push(`${p}: ${text}`);
        store.addWebMessage({
          channel: 'web-shop',
          threadTs: '2.000001',
          ts: '2.000001',
          kind: 'text',
          user: 'dashboard',
          text,
        });
        store.addWebMessage({
          channel: 'web-shop',
          threadTs: '2.000001',
          ts: '2.000002',
          kind: 'blocks',
          text: '🧭 Auto-picked *Shop*.',
          data: [
            { type: 'section', text: { type: 'mrkdwn', text: '🧭 Auto-picked *Shop*. Wrong project?' } },
            {
              type: 'actions',
              elements: [
                {
                  type: 'button',
                  action_id: 'tara:move:home',
                  value: 'home',
                  text: { type: 'plain_text', text: 'Ask in Home' },
                },
              ],
            },
          ],
        });
        return { channel: 'web-shop', ts: '2.000001' };
      },
      button: async (tap) => {
        taps.push(`${tap.actionId} ${tap.value}`);
        return { url: '/t/web-home/3.000001' };
      },
    });
    const inbox = await (
      await fetch(`${base}/inbox`, { headers: { accept: 'text/html', ...unlocked } })
    ).text();
    expect(inbox).toContain('<option value="auto">Auto</option>');
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: unlocked,
      body: JSON.stringify({ project: 'auto', text: 'groceries list' }),
    });
    expect(await res.json()).toEqual({ ok: true, url: '/t/web-shop/2.000001' });
    expect(asked).toEqual(['auto: groceries list']);

    // Starting: the message, then what was picked with the other projects to ask in.
    const page = await (
      await fetch(`${base}/t/web-shop/2.000001`, { headers: { accept: 'text/html', ...unlocked } })
    ).text();
    expect(page).toContain('Starting');
    expect(page).toContain('Auto-picked <b>Shop</b>');
    expect(page).toContain('data-tap="tara:move:home"');

    const tap = await fetch(`${base}/buttons`, {
      method: 'POST',
      headers: unlocked,
      body: JSON.stringify({
        channel: 'web-shop',
        ts: '2.000002',
        threadTs: '2.000001',
        actionId: 'tara:move:home',
        value: 'home',
      }),
    });
    expect(await tap.json()).toEqual({ ok: true, url: '/t/web-home/3.000001' });
    expect(taps).toEqual(['tara:move:home home']);
  });

  it('refuses Auto without a picker', async () => {
    const { base } = await start({ startChat: async () => ({ channel: 'web-shop', ts: '1.000001' }) });
    const inbox = await (
      await fetch(`${base}/inbox`, { headers: { accept: 'text/html', ...unlocked } })
    ).text();
    expect(inbox).not.toContain('value="auto"');
    const res = await fetch(`${base}/chat`, {
      method: 'POST',
      headers: unlocked,
      body: JSON.stringify({ project: 'auto', text: 'hi' }),
    });
    expect(res.status).toBe(400);
  });

  it('transcribes a voice note', async () => {
    const got: Array<[number, string]> = [];
    const { base } = await start({
      transcribe: async (audio, format) => {
        got.push([audio.length, format]);
        return 'ship it';
      },
    });
    const send = (type: string) =>
      fetch(`${base}/voice`, {
        method: 'POST',
        headers: { 'content-type': type, ...unlocked },
        body: Buffer.alloc(64),
      });
    expect((await send('text/plain')).status).toBe(415);
    const res = await send('audio/mp4');
    expect(await res.json()).toEqual({ text: 'ship it' });
    expect(got).toEqual([[64, 'm4a']]);
  });

  it('subscribes a browser for push', async () => {
    const store = new Store(':memory:');
    const push = new Push({
      store,
      stateDir: stateDir(),
      subject: 'mailto:owner@example.com',
      attention: async () => ({ items: [], notes: [] }),
      timeZone: 'UTC',
      log: silent,
      send: async () => {},
    });
    const { base } = await start({ push });
    const key = (await (
      await fetch(`${base}/push/key`, { headers: { cookie: 'tara_token=tok' } })
    ).json()) as { publicKey: string };
    expect(key.publicKey).toBe(push.publicKey);
    const sub = (body: unknown) =>
      fetch(`${base}/push/subscribe`, { method: 'POST', headers: unlocked, body: JSON.stringify(body) });
    expect((await sub({ subscription: { endpoint: 'x' } })).status).toBe(400);
    expect((await sub({ subscription: SUB })).status).toBe(200);
    expect(push.count).toBe(1);
    const test = await fetch(`${base}/push/test`, { method: 'POST', headers: unlocked });
    expect(await test.json()).toEqual({ sent: 1, failed: 0 });
  });
});
