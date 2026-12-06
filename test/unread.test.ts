import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Project } from '../src/config/schema.js';
import { ADMIN_COOKIE, adminCookieValue } from '../src/http/guards.js';
import { startHttpServer } from '../src/http/server.js';
import { type UnreadItem, unreadItems } from '../src/http/unread.js';
import type { Scheduler } from '../src/scheduler/scheduler.js';
import { type RunRecord, Store } from '../src/store/store.js';
import { Push, REPLY_SETTLE_MS, unreadPayload } from '../src/web/push.js';

const silent = { info() {}, warn() {}, error() {} };
/** 12:00 UTC: outside the default quiet hours. */
const NOON = Date.parse('2026-12-05T12:00:00Z');
const MIN = 60_000;

const run = (over: Partial<RunRecord>): RunRecord => ({
  kind: 'job',
  project: 'shop',
  threadKey: 'web-shop:1.000001',
  startedAt: NOON - 2 * MIN,
  endedAt: NOON - MIN,
  status: 'ok',
  output: 'Done: 3 orders shipped\n---\ndetails',
  ...over,
});

describe('unread threads', () => {
  it('lists threads with a run that ended after they were read, newest first', () => {
    let now = NOON;
    const store = new Store(':memory:', () => now);
    store.recordRun(run({ jobId: 'sync', endedAt: NOON - 5 * MIN }));
    store.recordRun(
      run({ kind: 'chat', threadKey: 'web-shop:2.000001', sessionId: 's2', output: 'Sales are up' }),
    );
    // Nothing to read: a check that found nothing, a learning turn, a run outside any thread.
    store.recordRun(run({ jobId: 'quiet', threadKey: 'web-shop:3.000001', status: 'skipped' }));
    store.recordRun(run({ kind: 'learn', threadKey: 'web-shop:4.000001' }));
    store.recordRun(run({ jobId: 'step', threadKey: undefined }));
    expect(store.unreadThreads().map((t) => t.threadKey)).toEqual(['web-shop:2.000001', 'web-shop:1.000001']);
    expect(store.unreadCount()).toBe(2);

    store.markRead(['web-shop:1.000001']);
    expect(store.unreadCount()).toBe(1);
    // A later run makes it unread again; marking older never undoes a newer mark.
    now = NOON + 10 * MIN;
    store.recordRun(run({ jobId: 'sync', startedAt: NOON + 2 * MIN, endedAt: NOON + 3 * MIN }));
    store.markRead(['web-shop:1.000001'], NOON - 10 * MIN);
    const [first] = store.unreadThreads();
    expect(first).toMatchObject({ threadKey: 'web-shop:1.000001', runs: 1, jobId: 'sync' });
    expect(first?.lastRun.endedAt).toBe(NOON + 3 * MIN);
  });

  it('keeps a thread active until it is marked done, and brings it back when a run ends later', () => {
    let now = NOON;
    const store = new Store(':memory:', () => now);
    for (const key of ['web-shop:1.000001', 'web-shop:2.000001', 'web-shop:3.000001'])
      store.saveSession({ threadKey: key, project: 'shop', sessionId: key, model: 'opus', started: true });
    store.recordRun(run({ jobId: 'sync' }));
    store.recordRun(run({ kind: 'chat', threadKey: 'web-shop:2.000001' }));
    // A check that found nothing: never active.
    store.recordRun(run({ jobId: 'quiet', threadKey: 'web-shop:3.000001', status: 'skipped' }));
    expect(store.activeCount()).toBe(2);
    expect(store.sessionsCount({ state: 'done' })).toBe(1);

    // Reading is not done; done also reads.
    store.markRead(['web-shop:1.000001']);
    expect(store.activeCount()).toBe(2);
    store.markDone(['web-shop:1.000001']);
    expect(store.activeCount()).toBe(1);
    expect(store.sessionsOverview({ state: 'active' }).map((s) => s.threadKey)).toEqual([
      'web-shop:2.000001',
    ]);
    expect(
      store.sessionsOverview({ state: 'done' }).find((s) => s.threadKey === 'web-shop:1.000001'),
    ).toMatchObject({
      active: false,
      unread: false,
    });

    now = NOON + 10 * MIN;
    store.recordRun(run({ jobId: 'sync', startedAt: NOON + 2 * MIN, endedAt: NOON + 3 * MIN }));
    expect(store.sessionsOverview({ state: 'active' })[0]).toMatchObject({
      threadKey: 'web-shop:1.000001',
      active: true,
      unread: true,
    });
    store.markDone(['web-shop:1.000001', 'web-shop:2.000001']);
    expect(store.activeCount()).toBe(0);
    store.markNotDone(['web-shop:2.000001']);
    expect(store.activeCount()).toBe(1);
  });

  it('brings a done thread back to Active, at the top, when a message comes in before any run ends', () => {
    let now = NOON;
    const store = new Store(':memory:', () => now);
    for (const key of ['web-shop:1.000001', 'web-shop:2.000001'])
      store.saveSession({ threadKey: key, project: 'shop', sessionId: key, model: 'opus', started: true });
    store.recordRun(run({ kind: 'chat', startedAt: NOON - 20 * MIN, endedAt: NOON - 19 * MIN }));
    store.recordRun(run({ kind: 'chat', threadKey: 'web-shop:2.000001' }));
    store.markDone(['web-shop:1.000001']);
    expect(store.sessionsOverview({ state: 'active' }).map((s) => s.threadKey)).toEqual([
      'web-shop:2.000001',
    ]);

    // The owner replies in it (or a card or file is posted): back on Active, first.
    now = NOON + MIN;
    store.addWebMessage({
      channel: 'web-shop',
      threadTs: '1.000001',
      ts: '9.000001',
      kind: 'text',
      text: 'one more thing',
      user: 'owner',
    });
    expect(store.sessionsOverview({ state: 'active' }).map((s) => s.threadKey)).toEqual([
      'web-shop:1.000001',
      'web-shop:2.000001',
    ]);
    expect(store.activeCount()).toBe(2);
    expect(store.sessionsCount({ state: 'done' })).toBe(0);
    store.markDone(['web-shop:1.000001']);
    expect(store.activeCount()).toBe(1);
  });

  it('names a job by its job, a chat by its title, and labels what it needs', () => {
    const store = new Store(':memory:', () => NOON);
    store.recordRun(run({ jobId: 'sync' }));
    store.recordRun(run({ kind: 'chat', threadKey: 'web-shop:2.000001', status: 'failed', error: 'boom' }));
    store.setThreadTitle('web-shop:2.000001', 'Sales question', 'auto');
    const items = unreadItems(store, { job: (_p, id) => (id === 'sync' ? 'Order sync' : undefined) });
    expect(items.map((u) => [u.title, u.label, u.chat, u.href])).toEqual([
      ['Order sync', 'done', false, '/t/web-shop/1.000001'],
      ['Sales question', 'failed', true, '/t/web-shop/2.000001'],
    ]);
    expect(items[0]?.headline).toBe('Done: 3 orders shipped');
  });
});

describe('unread push', () => {
  const SUB = {
    endpoint: 'https://push.example.com/send/abc',
    keys: { p256dh: 'BPublicKeyOfTheBrowser', auth: 'authsecret' },
  };
  const item = (over: Partial<UnreadItem>): UnreadItem => ({
    threadKey: 'web-shop:1.000001',
    href: '/t/web-shop/1.000001',
    title: 'Order sync',
    project: 'shop',
    headline: 'Done',
    at: NOON - 10 * MIN,
    runs: 1,
    label: 'done',
    chat: false,
    ...over,
  });
  const make = (mode: 'all' | 'chats' | 'off' = 'all') => {
    const state = { now: NOON, unread: [] as UnreadItem[] };
    const sent: Array<Record<string, unknown>> = [];
    const push = new Push({
      store: new Store(':memory:'),
      stateDir: mkdtempSync(path.join(tmpdir(), 'tara-push-')),
      subject: 'mailto:owner@example.com',
      attention: async () => ({ items: [], notes: [] }),
      timeZone: 'UTC',
      log: silent,
      now: () => state.now,
      unread: () => state.unread,
      unreadMode: mode,
      unreadEveryMinutes: 120,
      send: async (_s, payload) => void sent.push(JSON.parse(payload)),
    });
    push.subscribe(SUB);
    return { state, sent, push };
  };

  it('pushes a reply once it has settled, as one notification that replaces the last', async () => {
    const { state, sent, push } = make();
    const reply = item({
      threadKey: 'web-shop:2.000001',
      href: '/t/web-shop/2.000001',
      title: 'Sales',
      chat: true,
      label: 'reply',
      headline: 'Sales are up',
      at: NOON - 10_000,
    });
    state.unread = [reply];
    expect(await push.tick()).toBe(0); // its page may be open
    state.now = NOON + REPLY_SETTLE_MS;
    expect(await push.tick()).toBe(1);
    expect(sent).toEqual([
      {
        title: 'Reply ready: Sales',
        body: 'Sales are up',
        url: '/t/web-shop/2.000001',
        tag: 'unread',
        count: 0, // the Active count: this store has no runs
      },
    ]);
    expect(await push.tick()).toBe(0); // not again
  });

  it('pushes job results at most every unreadEveryMinutes, listing all that is unread', async () => {
    const { state, sent, push } = make();
    state.unread = [item({})];
    expect(await push.tick()).toBe(1);
    expect(sent[0]).toMatchObject({ title: '1 unread', tag: 'unread', count: 0 });
    state.now = NOON + 30 * MIN;
    state.unread = [item({ threadKey: 'web-shop:5.000001', title: 'Backup', at: NOON + 20 * MIN }), item({})];
    expect(await push.tick()).toBe(0); // held: the last went out 30 min ago
    state.now = NOON + 121 * MIN;
    expect(await push.tick()).toBe(1);
    expect(sent[1]).toMatchObject({ title: '2 unread', body: '• Backup: Done\n• Order sync: Done' });
  });

  it('pushes replies only in chats mode, and nothing when off', async () => {
    const chats = make('chats');
    chats.state.unread = [item({})];
    expect(await chats.push.tick()).toBe(0);
    const off = make('off');
    off.state.unread = [item({ chat: true })];
    expect(await off.push.tick()).toBe(0);
  });

  it('leads with new replies and counts the rest', () => {
    const reply = item({ title: 'Sales', chat: true, headline: 'Sales are up' });
    expect(unreadPayload([reply], [reply, item({})], 3)).toMatchObject({
      title: 'Reply ready: Sales',
      body: 'Sales are up\n+2 more unread',
      url: '/sessions',
    });
  });
});

describe('unread pages', () => {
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

  it('lists Active and Done on Sessions, reads a thread when opened, and marks done one, back, and all', async () => {
    const store = new Store(':memory:');
    const now = Date.now();
    for (const [i, ts] of ['1.000001', '2.000001', '3.000001'].entries()) {
      store.saveSession({
        threadKey: `web-shop:${ts}`,
        project: 'shop',
        sessionId: `s${i}`,
        model: 'opus',
        started: true,
      });
      store.recordRun(
        run({
          jobId: `job${i}`,
          threadKey: `web-shop:${ts}`,
          sessionId: `s${i}`,
          startedAt: now - (10 - i) * MIN,
          endedAt: now - (9 - i) * MIN,
        }),
      );
    }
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
      attention: async () => ({ items: [], notes: [] }),
      dashboard: { projects: [project], timeZone: 'UTC', agentName: 'Tara' },
    });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const page = async (p: string) =>
      (await fetch(base + p, { headers: { accept: 'text/html', ...unlocked } })).text();

    const list = await page('/sessions');
    expect(list).toContain('Active<small>3</small>');
    expect(list).toContain('Done<small>0</small>');
    expect(list).toContain('data-done="web-shop:3.000001"');
    expect(list).toContain('data-pick="web-shop:1.000001"');
    expect(list).toContain('<span class="tag">unread</span>');
    expect(list).toContain('data-active="3"');
    expect(await page('/inbox')).not.toContain('id="unread"');

    // Opening the newest reads it (still active) and offers "Done & next".
    const session = await page('/t/web-shop/3.000001');
    expect(session).toContain('data-read-thread="web-shop:3.000001"');
    expect(session).toContain('data-done="web-shop:3.000001" data-go="/sessions/s1">✓ Done &amp; next (2) →');
    expect(store.unreadCount()).toBe(2);
    expect(store.activeCount()).toBe(3);

    const post = (body: unknown, headers: Record<string, string> = unlocked) =>
      fetch(`${base}/done`, { method: 'POST', headers, body: JSON.stringify(body) });
    expect((await post({ threads: ['web-shop:2.000001'] }, { cookie: 'tara_token=tok' })).status).toBe(403);
    // Done marks it read too.
    expect(await (await post({ threads: ['web-shop:2.000001'] })).json()).toEqual({
      ok: true,
      active: 2,
      unread: 1,
    });
    expect(await page('/sessions?state=done')).toContain('data-thread-row="web-shop:2.000001"');
    expect(await page('/sessions/s1')).toContain('data-undo-done="web-shop:2.000001"');
    expect(await (await post({ threads: ['web-shop:2.000001'], undo: true })).json()).toEqual({
      ok: true,
      active: 3,
      unread: 1,
    });
    expect(await (await post({ all: Date.now(), project: 'shop' })).json()).toEqual({
      ok: true,
      active: 0,
      unread: 0,
    });
    expect(await page('/sessions')).toContain('Nothing active: all done');
    expect(await page('/sessions?state=done')).toContain('Done<small>3</small>');
  });
});
