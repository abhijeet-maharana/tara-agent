import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { Project } from '../src/config/schema.js';
import type { AttentionItem } from '../src/http/attention.js';
import { ADMIN_COOKIE, adminCookieValue } from '../src/http/guards.js';
import { runLabel } from '../src/http/inbox.js';
import { iconPng, manifest } from '../src/http/pwa.js';
import { audioFormat } from '../src/http/routes/app.js';
import { type HttpOptions, startHttpServer } from '../src/http/server.js';
import { Activity } from '../src/runner/activity.js';
import type { Scheduler } from '../src/scheduler/scheduler.js';
import { Store, type StoredRun } from '../src/store/store.js';
import { Notifier } from '../src/web/notify.js';

const silent = { info() {}, warn() {}, error() {} };
const item = (over: Partial<AttentionItem>): AttentionItem => ({
  key: 'job-failing:shop/sync:1',
  tier: 'urgent',
  kind: 'job-failing',
  project: 'shop',
  title: 'Sync failed',
  ...over,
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

  it('shows the Inbox with one line for the Approvals page, the chat box and the mic for an unlocked browser', async () => {
    const { base } = await start({
      startChat: async () => ({ channel: 'web-shop', ts: '1.000001' }),
      transcribe: async () => 'hi',
    });
    const html = await (
      await fetch(`${base}/inbox`, { headers: { accept: 'text/html', ...unlocked } })
    ).text();
    expect(html).toContain('1 to decide · 1 failing job');
    expect(html).not.toContain('Post on X'); // decided on the Approvals page
    expect(html).toContain('id="chat"');
    expect(html).toContain('data-mic');
    expect(html).toContain('rel="manifest"');
  });

  it('counts red health checks in the Approvals line and keeps the chat box last, outside the refreshed list', async () => {
    const health = (name: string) =>
      item({ key: `health:${name}:1`, kind: 'health', title: `${name} has a problem`, url: '/health' });
    const { base } = await start({
      startChat: async () => ({ channel: 'web-shop', ts: '1.000001' }),
      attention: async () => ({ items: [item({}), health('Disk'), health('Cloudflare')], notes: [] }),
    });
    const html = await (
      await fetch(`${base}/inbox`, { headers: { accept: 'text/html', ...unlocked } })
    ).text();
    expect(html).toContain('1 failing job · 2 health problems');
    expect(html).not.toContain('Disk has a problem');
    expect(html).toContain('3 need you');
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

  it('takes a typed answer on a question, and on nothing else', async () => {
    const taps: string[] = [];
    const { base, store } = await start({
      button: async (tap) => void taps.push(`${tap.actionId} ${tap.value}`),
    });
    const question = (ts: string, actionId: string) =>
      store.addWebMessage({
        channel: 'web-shop',
        threadTs: '5.000001',
        ts,
        kind: 'blocks',
        text: '❓ Which plan?',
        data: [{ type: 'actions', elements: [{ type: 'button', action_id: actionId, value: 'Small' }] }],
      });
    question('5.000002', 'tara:answer:0');
    question('5.000003', 'tara:perm:allow');
    const typed = (ts: string, value: string) =>
      fetch(`${base}/buttons`, {
        method: 'POST',
        headers: unlocked,
        body: JSON.stringify({
          channel: 'web-shop',
          ts,
          threadTs: '5.000001',
          actionId: 'tara:answer:other',
          value,
        }),
      });
    expect((await typed('5.000002', 'Neither: a medium one')).status).toBe(200);
    expect((await typed('5.000002', '  ')).status).toBe(404);
    expect((await typed('5.000003', 'sneaky')).status).toBe(404);
    expect(taps).toEqual(['tara:answer:other Neither: a medium one']);
  });

  it("streams a session's run to its page as Server-Sent Events", async () => {
    const activity = new Activity();
    const { base, store } = await start({ activity });
    store.saveSession({
      threadKey: 'web-shop:6.000001',
      project: 'shop',
      sessionId: 'sess-6',
      model: 'sonnet',
      started: true,
    });
    const run = activity.wrap(async (o) => {
      o.onEvent?.({ kind: 'text', text: 'Hello there' });
      await new Promise((r) => setTimeout(r, 400));
      return { status: 'ok', text: 'Hello there', durationMs: 1, toolCalls: 0, permissionDenials: [] };
    });
    const res = await fetch(`${base}/sessions/sess-6/events`, { headers: { authorization: 'Bearer tok' } });
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const done = run({
      bin: 'x',
      args: [],
      cwd: '/',
      env: {},
      prompt: '',
      timeoutMs: 1000,
      label: { project: 'shop', kind: 'chat', title: 'hi', thread: { channel: 'web-shop', ts: '6.000001' } },
    });
    let got = '';
    while (!got.includes('"running":false,"task":{')) {
      const { value } = await reader.read();
      got += new TextDecoder().decode(value);
    }
    await done;
    await reader.cancel();
    // First what runs now (nothing), then the run as it writes, then its end.
    expect(got.startsWith('data: {"running":false,"task":null}')).toBe(true);
    expect(got).toContain('"text":"Hello there"');
    expect(got).toMatch(/"running":true/);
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

  it('sends a test alert to Slack from an unlocked browser', async () => {
    const posted: string[] = [];
    const notifier = new Notifier({
      store: new Store(':memory:'),
      token: 'xoxb-test',
      channel: 'U0OWNER01',
      dashboardUrl: 'https://desk.example.ts.net',
      attention: async () => ({ items: [], notes: [] }),
      timeZone: 'UTC',
      log: silent,
      post: async (_token, body) => void posted.push(body.text),
    });
    const { base } = await start({ notifier });
    expect(
      (await fetch(`${base}/notify/test`, { method: 'POST', headers: { cookie: 'tara_token=tok' } })).status,
    ).toBe(403);
    const test = await fetch(`${base}/notify/test`, { method: 'POST', headers: unlocked });
    expect(await test.json()).toEqual({ sent: 1, failed: 0 });
    expect(posted).toEqual([
      '*Test alert*\nAlerts reach this Slack channel.\n<https://desk.example.ts.net/inbox|Open>',
    ]);
  });
});
