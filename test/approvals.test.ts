import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Approvals } from '../src/approvals/approvals.js';
import { verifySeal } from '../src/approvals/seal.js';
import type { Project, QueueConfig } from '../src/config/schema.js';
import { startHttpServer } from '../src/http/server.js';
import type { RunOptions, RunOutcome } from '../src/runner/run.js';
import { nextWindowStart, QueueWorker, windowOpen } from '../src/scheduler/queues.js';
import { Scheduler } from '../src/scheduler/scheduler.js';
import type { IncomingMessage } from '../src/sessions/manager.js';
import { type Item, Store } from '../src/store/store.js';
import { FakeChat, testHost } from './fakes.js';

const silent = { info() {}, warn() {}, error() {} };
const KEY = 'seal-key';
// Tue 27 Oct 2026, 09:00 UTC = 10:00 Europe/Berlin (winter time).
const TUE_9_UTC = Date.parse('2026-10-27T09:00:00Z');

const QUEUES = {
  linkedin: {
    executor: { job: 'sender' },
    batch: 2,
    windows: { EU: { tz: 'Europe/Berlin', days: 'tue-thu', from: '10:00', to: '12:00' } },
    caps: { perDay: 3 },
    gapMinutes: 0,
    reorder: true,
  },
  content: {
    executor: { url: 'http://board/send' },
    batch: 1,
    slots: '30 18 * * 1,3,5',
    alternate: ['image-post', 'reel'],
    caps: {},
    gapMinutes: 0,
    reorder: true,
  },
  outreach: {
    executor: { external: true },
    batch: 1,
    windows: { EU: { tz: 'Europe/Berlin', days: 'tue-thu', from: '10:00', to: '12:00' } },
    caps: {},
    gapMinutes: 0,
  },
  email: {
    executor: { url: 'http://board/send' },
    batch: 1,
    windows: { EU: { tz: 'Europe/Berlin', days: 'tue-thu', from: '10:00', to: '12:00' } },
    caps: { perDay: 5 },
    gapMinutes: 0,
  },
  channel: {
    executor: { url: 'http://board/send' },
    batch: 1,
    fills: 'content',
    caps: {},
    gapMinutes: 0,
  },
  replies: {
    executor: { job: 'sender' },
    batch: 1,
    caps: {},
    gapMinutes: 0,
  },
} satisfies Record<string, QueueConfig>;

function makeProject(extra: object = {}): Project {
  const dir = mkdtempSync(path.join(tmpdir(), 'tara-appr-'));
  mkdirSync(path.join(dir, '.tara'));
  writeFileSync(path.join(dir, '.tara', 'queues.json'), JSON.stringify({ queues: QUEUES }));
  writeFileSync(
    path.join(dir, '.tara', 'jobs.json'),
    JSON.stringify({
      jobs: [{ id: 'sender', name: 'Sender', cron: '0 0 1 1 *', skills: ['sender'], locks: ['chrome'] }],
    }),
  );
  return {
    dir,
    config: {
      name: 'shop',
      permissionMode: 'bypassPermissions',
      chatModel: 'opus',
      allowedTools: [],
      billing: 'subscription',
      selfImprove: 'off',
      ...extra,
    },
  };
}

function setup(
  opts: {
    now?: () => number;
    fetch?: typeof fetch;
    project?: Project;
    autoApprove?: { project: string; kind: string; url: string }[];
  } = {},
) {
  const project = opts.project ?? makeProject();
  const store = new Store(':memory:', opts.now);
  const chat = new FakeChat('ts');
  const approvals = new Approvals({
    store,
    chat,
    log: silent,
    projects: [project],
    timeZone: 'UTC',
    sealKey: KEY,
    fetch: opts.fetch,
    now: opts.now,
    autoApprove: opts.autoApprove,
  });
  const chats: IncomingMessage[] = [];
  const jobs: Array<{ jobId: string; text: string }> = [];
  approvals.onChat = async (m) => void chats.push(m);
  approvals.onJob = async (_p, jobId, r) => void jobs.push({ jobId, text: r.text });
  return { project, store, chat, approvals, chats, jobs };
}

const note = (value: string) => ({
  key: 'note',
  label: 'Note',
  type: 'textarea' as const,
  value,
  maxLength: 20,
});

describe('proposing and deciding', () => {
  it('posts a draft proposed in a thread there with its buttons, edited on refresh and decision', async () => {
    const { project, store, chat, approvals } = setup();
    const origin = { channel: 'web-shop', threadTs: '50.1' };
    const draft = { kind: 'note', key: 'k9', title: 'Jane', queue: 'linkedin' };
    const first = await approvals.propose(project, { ...draft, fields: [note('x'.repeat(25))] }, origin);
    expect(chat.blockPosts.map((p) => p.thread)).toEqual(['50.1']);
    const buttons = (blocks: unknown) =>
      JSON.stringify(blocks).match(/"action_id":"tara:approval:\d"/g) ?? [];
    // A blocking check: only the closing option is offered until it is fixed.
    expect(buttons(chat.blockPosts[0]?.blocks)).toEqual(['"action_id":"tara:approval:1"']);
    expect(store.getItem(first.id)?.messageTs).toBeTruthy();

    await approvals.propose(project, { ...draft, fields: [note('hello')] }, origin);
    expect(chat.blockPosts).toHaveLength(1);
    expect(buttons(chat.updates.at(-1)?.blocks)).toHaveLength(2);

    const approved = await approvals.tap('tara:approval:0', first.id, 'U1');
    expect(approved).toMatchObject({ status: 'approved', decision: 'Approve' });
    expect(chat.updates.at(-1)?.text).toBe('Jane: Approve');

    // Proposed outside any thread: the Approvals page only.
    await approvals.propose(project, { ...draft, key: 'k10' });
    expect(chat.blockPosts).toHaveLength(1);
  });

  it('checks field rules, replaces a pending draft by key, and seals what was approved', async () => {
    const { project, store, approvals } = setup();
    const first = await approvals.propose(project, {
      kind: 'note',
      key: 'k1',
      title: 'Jane',
      queue: 'linkedin',
      window: 'EU',
      fields: [note('x'.repeat(25))],
    });
    expect(first.checks).toEqual([{ text: 'Note: 25/20 characters', blocking: true }]);
    await expect(approvals.decide(first.id, { option: 'Approve', by: 'U1' })).rejects.toMatchObject({
      status: 409,
    });

    const again = await approvals.propose(project, {
      kind: 'note',
      key: 'k1',
      title: 'Jane',
      queue: 'linkedin',
      fields: [note('hello')],
    });
    expect(again.id).toBe(first.id);
    expect(store.items({ statuses: ['pending'] })).toHaveLength(1);

    const approved = await approvals.decide(first.id, {
      option: 'Approve',
      by: 'U1',
      fields: { note: 'hello there' },
    });
    expect(approved).toMatchObject({ status: 'approved', decision: 'Approve' });
    expect(approved.fields[0]?.value).toBe('hello there');
    expect(verifySeal(approved, KEY)).toBe(true);
    expect(verifySeal({ ...approved, fields: [note('changed')] }, KEY)).toBe(false);
    await expect(approvals.decide(first.id, { option: 'Reject', by: 'U2' })).rejects.toMatchObject({
      status: 409,
    });
  });

  it('refuses a decision on a card that changed since the person saw it', async () => {
    let t = 1_000;
    const { project, approvals } = setup({ now: () => t });
    const shown = await approvals.propose(project, {
      kind: 'note',
      key: 'k1',
      title: 'Harmless',
      queue: 'linkedin',
    });
    t = 2_000;
    // The run re-proposes the same key with other content while the page is open.
    await approvals.propose(project, { kind: 'note', key: 'k1', title: 'Harmful', queue: 'linkedin' });
    await expect(
      approvals.decide(shown.id, { option: 'Approve', by: 'U1', seen: shown.updatedAt }),
    ).rejects.toMatchObject({ status: 409 });
    const current = await approvals.decide(shown.id, {
      option: 'Approve',
      by: 'U1',
      seen: 2_000,
    });
    expect(current).toMatchObject({ status: 'approved', title: 'Harmful' });
  });

  it('refuses unknown queues and windows, and adds the project checks', async () => {
    const fetchFake = (async () =>
      new Response(
        JSON.stringify({ checks: [{ text: 'Mentions a competitor', blocking: true }] }),
      )) as typeof fetch;
    const { project, approvals } = setup({
      fetch: fetchFake,
      project: makeProject({ approvals: { validateUrl: 'http://board/validate' } }),
    });
    await expect(approvals.propose(project, { kind: 'x', title: 'T', queue: 'nope' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      approvals.propose(project, { kind: 'x', title: 'T', queue: 'linkedin', window: 'US' }),
    ).rejects.toMatchObject({ status: 400 });
    const item = await approvals.propose(project, {
      kind: 'x',
      title: 'T',
      queue: 'linkedin',
      fields: [note('ok')],
    });
    expect(item.checks).toEqual([{ text: 'Mentions a competitor', blocking: true }]);
  });

  it("keeps the proposer's checks when a person edits a field; only the field checks are redone", async () => {
    const fetchFake = (async (_url: string, init: RequestInit) => {
      const note = JSON.parse(String(init.body)).fields.note as string;
      return new Response(
        JSON.stringify({ checks: note.includes('typo') ? [{ text: 'Spelling', blocking: false }] : [] }),
      );
    }) as unknown as typeof fetch;
    const { project, approvals } = setup({
      fetch: fetchFake,
      project: makeProject({ approvals: { validateUrl: 'http://board/validate' } }),
    });
    const item = await approvals.propose(project, {
      kind: 'x',
      title: 'T',
      queue: 'linkedin',
      fields: [note('a typo')],
      checks: [{ text: 'Recipient opted out', blocking: true }],
    });
    expect(item.checks.map((c) => c.text)).toEqual(['Recipient opted out', 'Spelling']);
    await expect(
      approvals.decide(item.id, { option: 'Approve', by: 'U1', fields: { note: 'fixed' } }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Recipient opted out') });
  });

  it('refuses edits made on a version the run replaced while the checks ran', async () => {
    let reproposed = false;
    let again: () => Promise<unknown> = async () => {};
    const fetchFake = (async () => {
      if (!reproposed) {
        reproposed = true;
        await again();
      }
      return new Response(JSON.stringify({ checks: [] }));
    }) as unknown as typeof fetch;
    let t = 1_000;
    const { project, approvals, store } = setup({
      fetch: fetchFake,
      now: () => (t += 1_000),
      project: makeProject({ approvals: { validateUrl: 'http://board/validate' } }),
    });
    const card = { kind: 'x', key: 'k1', title: 'Old', queue: 'linkedin', fields: [note('hi')] };
    reproposed = true; // the first proposal's own check
    const item = await approvals.propose(project, card);
    reproposed = false;
    again = () => approvals.propose(project, { ...card, title: 'New and different' });
    await expect(
      approvals.decide(item.id, {
        option: 'Approve',
        by: 'U1',
        seen: item.updatedAt,
        fields: { note: 'edited' },
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(store.getItem(item.id)).toMatchObject({ status: 'pending', title: 'New and different' });
  });

  it('Revise on a draft keeps it waiting and asks Jarvis in its thread; a paused job continues as the job', async () => {
    const { project, approvals, chats, jobs, store } = setup();
    const draft = await approvals.propose(
      project,
      { kind: 'post', key: 'p1', title: 'Post', queue: 'linkedin', fields: [note('hi')] },
      { channel: 'web-shop', threadTs: '50.1' },
    );
    await expect(approvals.decide(draft.id, { option: 'Revise', by: 'dashboard' })).rejects.toMatchObject({
      status: 400,
    });
    await approvals.decide(draft.id, {
      option: 'Revise',
      by: 'dashboard',
      reply: 'Shorter',
    });
    expect(store.getItem(draft.id)).toMatchObject({ status: 'pending', reply: 'Shorter' });
    expect(chats[0]).toMatchObject({ channel: 'web-shop', threadTs: '50.1', user: 'dashboard' });
    expect(chats[0]?.text).toContain('USER REVISE REQUEST for post "Post" (key p1)');

    const ask = await approvals.requestDecision(
      { project, channel: 'web-shop', threadTs: '60.1', jobId: 'sender' },
      { title: 'Cut bids', details: 'D' },
    );
    await approvals.decide(ask.id, {
      option: 'Approve',
      by: 'dashboard',
      reply: 'only two',
    });
    expect(jobs).toEqual([
      {
        jobId: 'sender',
        text: expect.stringContaining('USER DECISION on "Cut bids": Approve\nNote: only two'),
      },
    ]);
  });

  it('returns once the card is decided, without waiting for the run the decision resumes', async () => {
    const { project, store, chat, approvals } = setup();
    let finish = () => {};
    const run = new Promise<void>((r) => (finish = r));
    approvals.onJob = async () => run;
    const ask = await approvals.requestDecision(
      { project, channel: 'web-shop', threadTs: '90.1', jobId: 'sender' },
      { title: 'Send it', details: 'D' },
    );
    const decided = await approvals.decide(ask.id, { option: 'Approve', by: 'U1' });
    expect(decided.status).toBe('done');
    expect(store.getItem(ask.id)?.status).toBe('done');
    expect(chat.updates.at(-1)?.text).toBe('Send it: Approve');
    let settled = false;
    const waiting = approvals.settled().then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    await waiting;
    expect(settled).toBe(true);
  });

  it('hands a decision to a chat in its thread when the job that asked no longer exists', async () => {
    const { project, approvals, chats } = setup();
    approvals.onJob = async () => 'unknown';
    const ask = await approvals.requestDecision(
      { project, channel: 'web-shop', threadTs: '80.1', jobId: 'merged-away' },
      { title: 'Resolve issue', details: 'D' },
    );
    await approvals.decide(ask.id, { option: 'Approve', by: 'U1' });
    await approvals.settled();
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ channel: 'web-shop', threadTs: '80.1' });
    expect(chats[0]?.text).toContain('USER DECISION on "Resolve issue": Approve');
  });

  it('closes a notice on its first option without a run; its other options go to the agent', async () => {
    const { project, store, approvals, jobs } = setup();
    const ask = (key: string) =>
      approvals.requestDecision(
        { project, channel: 'web-shop', threadTs: '70.1', jobId: 'sender' },
        {
          title: 'Applied: Acme',
          details: 'D',
          kind: 'notice',
          key,
          options: ['Seen', 'Something is wrong'],
        },
      );
    const seen = await ask('n1');
    await approvals.decide(seen.id, { option: 'Seen', by: 'U1' });
    expect(store.getItem(seen.id)).toMatchObject({ status: 'done', decision: 'Seen' });
    expect(jobs).toEqual([]);
    const wrong = await ask('n2');
    await approvals.decide(wrong.id, {
      option: 'Something is wrong',
      by: 'U1',
      reply: 'not remote',
    });
    expect(jobs[0]?.text).toContain('USER DECISION on "Applied: Acme": Something is wrong');
  });
});

describe('auto-approved cards', () => {
  const RULE = [{ project: 'shop', kind: 'application', url: 'http://board/auto' }];
  const answer = (approve: boolean) => {
    const asked: unknown[] = [];
    const fetchFake = (async (url: string, init: RequestInit) => {
      if (url === 'http://board/auto') {
        asked.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ approve, reason: 'every answer is from the profile' }));
      }
      return new Response('{}');
    }) as typeof fetch;
    return { asked, fetchFake };
  };
  const app = (key: string, extra: object = {}) => ({
    kind: 'application',
    key,
    title: 'Acme · Engineer',
    queue: 'replies',
    options: ['Approve', 'Skip'],
    fields: [note('Hi Acme')],
    autoApprove: true,
    ...extra,
  });

  it("approves a key's first card, sealed, when the project's server says yes", async () => {
    const { asked, fetchFake } = answer(true);
    const { project, store, chat, approvals } = setup({ fetch: fetchFake, autoApprove: RULE });
    const item = await approvals.propose(project, app('application:1'));
    expect(item).toMatchObject({ status: 'approved', decision: 'Approve', decidedBy: 'auto' });
    expect(item.reply).toBe('Auto-approved: every answer is from the profile');
    expect(verifySeal(item, KEY)).toBe(true);
    expect(asked).toEqual([{ kind: 'application', key: 'application:1', fields: { note: 'Hi Acme' } }]);
    // No run proposed it: the Approvals page only, nothing posted in a thread.
    expect(chat.posts).toEqual([]);
    expect(chat.blockPosts).toEqual([]);
    // A key that had a decided card before (failed, rejected, done) always waits for a person.
    store.finishItem(item.id, 'failed', 'captcha');
    const retry = await approvals.propose(project, app('application:1'));
    expect(retry.status).toBe('pending');
    expect(asked).toHaveLength(1);
  });

  it('approves a still-pending first card once a refresh or revise leaves nothing for a person', async () => {
    let approve = false;
    const fetchFake = (async () =>
      new Response(JSON.stringify({ approve, reason: 'answered elsewhere' }))) as unknown as typeof fetch;
    const { project, approvals } = setup({ fetch: fetchFake, autoApprove: RULE });
    const first = await approvals.propose(project, app('application:7'));
    expect(first.status).toBe('pending');
    approve = true;
    const refreshed = await approvals.propose(project, app('application:7'));
    expect(refreshed).toMatchObject({ id: first.id, status: 'approved', decidedBy: 'auto' });
  });

  it('approves only one of two proposals of the same key that arrive together', async () => {
    let calls = 0;
    const fetchFake = (async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      return new Response(JSON.stringify({ approve: true, reason: 'fine' }));
    }) as unknown as typeof fetch;
    const { project, store, approvals } = setup({ fetch: fetchFake, autoApprove: RULE });
    const [a, b] = await Promise.all([
      approvals.propose(project, app('application:9')),
      approvals.propose(project, app('application:9')),
    ]);
    expect(calls).toBe(2);
    expect([a.status, b.status].sort()).toEqual(['approved', 'pending']);
    expect(store.items({ project: 'shop', statuses: ['approved'] })).toHaveLength(1);
  });

  it('remembers a decided key after retention deletes its card', async () => {
    let now = Date.parse('2026-10-01T00:00:00Z');
    const yes = answer(true);
    const { project, store, approvals } = setup({ fetch: yes.fetchFake, autoApprove: RULE, now: () => now });
    const item = await approvals.propose(project, app('application:8'));
    store.startItems([item.id]);
    store.finishItem(item.id, 'failed', 'captcha');
    now += 61 * 86_400_000;
    store.expireItems(0);
    expect(store.getItem(item.id)).toBeUndefined();
    expect((await approvals.propose(project, app('application:8'))).status).toBe('pending');
    expect(yes.asked).toHaveLength(1);
  });

  it('leaves the card to a person on a no, without the host rule or the flag, or with any check', async () => {
    const no = answer(false);
    const a = setup({ fetch: no.fetchFake, autoApprove: RULE });
    expect((await a.approvals.propose(a.project, app('application:1'))).status).toBe('pending');

    const yes = answer(true);
    const b = setup({ fetch: yes.fetchFake });
    expect((await b.approvals.propose(b.project, app('application:2'))).status).toBe('pending');
    const c = setup({ fetch: yes.fetchFake, autoApprove: RULE });
    expect((await c.approvals.propose(c.project, app('application:3', { autoApprove: false }))).status).toBe(
      'pending',
    );
    expect((await c.approvals.propose(c.project, app('application:4', { kind: 'email' }))).status).toBe(
      'pending',
    );
    const long = app('application:5', { fields: [note('x'.repeat(30))] });
    expect((await c.approvals.propose(c.project, long)).status).toBe('pending');
    expect(yes.asked).toHaveLength(0);
  });
});

describe('queue worker', () => {
  it('knows when windows are open', () => {
    const eu = QUEUES.linkedin.windows.EU;
    expect(windowOpen(eu, 'UTC', TUE_9_UTC)).toBe(true);
    expect(windowOpen(eu, 'UTC', TUE_9_UTC + 2 * 3_600_000)).toBe(false); // 12:00 Berlin
    expect(windowOpen(eu, 'UTC', Date.parse('2026-10-26T09:00:00Z'))).toBe(false); // Monday
    expect(nextWindowStart(eu, 'UTC', Date.parse('2026-10-26T09:00:00Z'))).toBe(TUE_9_UTC);
  });

  it('runs approved items in their window, in batches, within the daily cap; unreported ones are uncertain', async () => {
    let now = TUE_9_UTC - 3_600_000; // window not open yet
    const { project, store, approvals } = setup({ now: () => now });
    const runs: Item[][] = [];
    const worker = new QueueWorker({
      projects: [project],
      store,
      log: silent,
      timeZone: 'UTC',
      now: () => now,
      jobs: {
        enabled: () => true,
        runQueue: async (_p, _job, _q, items) => {
          runs.push(items);
          store.finishItem(items[0]?.id as string, 'done', 'sent');
          return 'ok';
        },
      },
    });
    for (const n of [1, 2, 3, 4]) {
      const i = await approvals.propose(project, {
        kind: 'note',
        title: `Lead ${n}`,
        queue: 'linkedin',
        window: 'EU',
        fields: [note('hi')],
      });
      await approvals.decide(i.id, { option: 'Approve', by: 'U1' });
    }
    await worker.tick();
    expect(runs).toHaveLength(0);

    now = TUE_9_UTC;
    await worker.tick();
    await worker.idle();
    expect(runs.map((b) => b.map((i) => i.title))).toEqual([['Lead 1', 'Lead 2']]);
    expect(store.items({ statuses: ['done'] }).map((i) => i.title)).toEqual(['Lead 1']);
    // Its run ran but never reported it: maybe sent, so it is never run again on its own.
    expect(store.items({ statuses: ['uncertain'] })[0]).toMatchObject({
      title: 'Lead 2',
      result: expect.stringContaining('without reporting this item: it may or may not have gone out'),
    });

    now += 60_000;
    await worker.tick();
    await worker.idle();
    expect(runs.map((b) => b.length)).toEqual([2, 1]); // cap 3 a day
    now += 60_000;
    await worker.tick();
    expect(runs).toHaveLength(2);
    expect(store.items({ statuses: ['approved'] }).map((i) => i.title)).toEqual(['Lead 4']);
  });

  it('after a restart, puts back items whose run never started and marks the ones it started on uncertain', async () => {
    const { project, store, approvals } = setup();
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const i = await approvals.propose(project, {
        kind: 'note',
        title: `Lead ${n}`,
        queue: 'linkedin',
        fields: [note('hi')],
      });
      await approvals.decide(i.id, { option: 'Approve', by: 'U1' });
      ids.push(i.id);
    }
    store.startItems(ids);
    store.markRunStarted([ids[0] as string]); // its run started; Lead 2 was still waiting for it
    const worker = new QueueWorker({
      projects: [project],
      store,
      log: silent,
      timeZone: 'UTC',
      jobs: { enabled: () => false, runQueue: async () => 'ok' },
    });
    worker.start();
    worker.stop();
    expect(store.getItem(ids[0] as string)?.status).toBe('uncertain');
    expect(store.getItem(ids[1] as string)).toMatchObject({ status: 'approved', startedAt: undefined });
  });

  it('settles an uncertain item: it went out, send it again, or drop it; nothing else can be settled', async () => {
    const { project, store, approvals } = setup();
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      const i = await approvals.propose(project, {
        kind: 'note',
        title: `Lead ${n}`,
        queue: 'linkedin',
        fields: [note('hi')],
      });
      await approvals.decide(i.id, { option: 'Approve', by: 'U1' });
      ids.push(i.id);
    }
    store.startItems(ids);
    store.markRunStarted(ids);
    expect(store.markUncertain('the run stopped').map((i) => i.status)).toEqual([
      'uncertain',
      'uncertain',
      'uncertain',
    ]);
    const [a, b, c] = ids as [string, string, string];
    expect(approvals.resolve(a, 'sent', 'U1')).toMatchObject({
      status: 'done',
      result: 'Marked as sent by U1',
    });
    expect(approvals.resolve(b, 'retry', 'U1')).toMatchObject({ status: 'approved', startedAt: undefined });
    expect(approvals.resolve(c, 'drop', 'U1')).toMatchObject({ status: 'failed' });
    // Settled once; a waiting card is not uncertain.
    expect(() => approvals.resolve(a, 'retry', 'U1')).toThrow(/Only an item marked uncertain/);
  });

  it('gives items back, not failed, when the executor never ran because of a usage limit', async () => {
    const now = TUE_9_UTC;
    const { project, store, approvals } = setup({ now: () => now });
    const worker = new QueueWorker({
      projects: [project],
      store,
      log: silent,
      timeZone: 'UTC',
      now: () => now,
      jobs: { enabled: () => true, runQueue: async () => 'held' },
    });
    const i = await approvals.propose(project, {
      kind: 'note',
      title: 'Lead 1',
      queue: 'linkedin',
      window: 'EU',
      fields: [note('hi')],
    });
    await approvals.decide(i.id, { option: 'Approve', by: 'U1' });
    await worker.tick();
    await worker.idle();
    expect(store.getItem(i.id)).toMatchObject({
      status: 'approved',
      result: 'Waiting for the usage limit to reset',
    });
    expect(store.items({ statuses: ['failed'] })).toEqual([]);
  });

  it('gives items back when the executor was paused before its run started', async () => {
    const now = TUE_9_UTC;
    const { project, store, approvals } = setup({ now: () => now });
    const worker = new QueueWorker({
      projects: [project],
      store,
      log: silent,
      timeZone: 'UTC',
      now: () => now,
      jobs: { enabled: () => true, runQueue: async () => 'not-started' },
    });
    const i = await approvals.propose(project, {
      kind: 'note',
      title: 'Lead 1',
      queue: 'linkedin',
      window: 'EU',
      fields: [note('hi')],
    });
    await approvals.decide(i.id, { option: 'Approve', by: 'U1' });
    await worker.tick();
    await worker.idle();
    expect(store.getItem(i.id)?.status).toBe('approved');
    expect(store.getItem(i.id)?.result).toMatch(/paused/);
  });

  it('runs one item per slot, taking turns between kinds, and posts it sealed to a URL executor', async () => {
    let now = Date.parse('2026-10-26T18:00:00Z'); // Monday before the 18:30 slot
    const posted: Array<{
      item: { title: string; seal: string; fields: Item['fields']; id: string; kind: string };
    }> = [];
    const fetchFake = (async (_url: string, init: RequestInit) => {
      posted.push(JSON.parse(init.body as string));
      return new Response(JSON.stringify({ status: 'done', result: 'https://live' }));
    }) as unknown as typeof fetch;
    const { project, store, approvals } = setup({ now: () => now });
    const worker = new QueueWorker({
      projects: [project],
      store,
      log: silent,
      timeZone: 'UTC',
      now: () => now,
      fetch: fetchFake,
      jobs: { runQueue: async () => 'ok', enabled: () => true },
    });
    for (const [kind, title] of [
      ['image-post', 'Post A'],
      ['image-post', 'Post B'],
      ['reel', 'Reel A'],
    ]) {
      const i = await approvals.propose(project, {
        kind: kind as string,
        title: title as string,
        queue: 'content',
      });
      await approvals.decide(i.id, { option: 'Approve', by: 'U1' });
    }
    await worker.tick(); // first look: Friday's slot is only recorded, nothing runs
    expect(posted).toHaveLength(0);
    now = Date.parse('2026-10-26T18:31:00Z');
    await worker.tick();
    await worker.idle();
    now = Date.parse('2026-10-26T18:40:00Z');
    await worker.tick(); // same slot: nothing more
    await worker.idle();
    now = Date.parse('2026-10-28T18:31:00Z');
    await worker.tick();
    await worker.idle();
    expect(posted.map((p) => p.item.title)).toEqual(['Post A', 'Reel A']);
    expect(store.items({ statuses: ['approved'] }).map((i) => i.title)).toEqual(['Post B']);
    expect(store.items({ statuses: ['done'] })[0]?.result).toBe('https://live');
    for (const p of posted) expect(verifySeal(p.item, KEY)).toBe(true);
  });

  it('hands a slot with nothing due to the queue that fills it, and only then', async () => {
    let now = Date.parse('2026-10-26T18:00:00Z'); // Monday before the 18:30 slot
    const posted: string[] = [];
    const fetchFake = (async (_url: string, init: RequestInit) => {
      posted.push(JSON.parse(init.body as string).item.title);
      return new Response(JSON.stringify({ status: 'done' }));
    }) as unknown as typeof fetch;
    const { project, store, approvals } = setup({ now: () => now });
    const worker = new QueueWorker({
      projects: [project],
      store,
      log: silent,
      timeZone: 'UTC',
      now: () => now,
      fetch: fetchFake,
      jobs: { runQueue: async () => 'ok', enabled: () => true },
    });
    const approve = async (title: string, queue: string) => {
      const i = await approvals.propose(project, { kind: 'reel', title, queue });
      await approvals.decide(i.id, { option: 'Approve', by: 'U1' });
    };
    await approve('Short A', 'channel');
    await approve('Short B', 'channel');
    await approve('Reel A', 'content');
    const at = async (iso: string) => {
      now = Date.parse(iso);
      await worker.tick();
      await worker.idle();
    };
    await at('2026-10-26T18:00:00Z'); // first look: only records the past slot
    await at('2026-10-26T18:10:00Z'); // before the slot: a filler never runs on its own
    expect(posted).toEqual([]);
    await at('2026-10-26T18:31:00Z'); // Monday's slot: the content reel goes first
    await at('2026-10-27T18:31:00Z'); // no slot on Tuesday
    expect(posted).toEqual(['Reel A']);
    await at('2026-10-28T18:31:00Z'); // Wednesday's slot is empty: one Short fills it
    await at('2026-10-28T18:45:00Z'); // same slot: nothing more
    expect(posted).toEqual(['Reel A', 'Short A']);
    await approve('Reel B', 'content');
    await at('2026-10-30T18:31:00Z'); // Friday: content again ahead of the waiting Short
    expect(posted).toEqual(['Reel A', 'Short A', 'Reel B']);
    expect(store.items({ statuses: ['approved'] }).map((i) => i.title)).toEqual(['Short B']);
  });

  it('rejects a queue that fills a queue without slots, or has slots of its own', async () => {
    const { queuesFileSchema } = await import('../src/config/schema.js');
    const exec = { executor: { job: 'sender' } };
    expect(
      queuesFileSchema.safeParse({
        queues: { a: { ...exec, slots: '0 9 * * *' }, b: { ...exec, fills: 'a' } },
      }).success,
    ).toBe(true);
    expect(queuesFileSchema.safeParse({ queues: { a: exec, b: { ...exec, fills: 'a' } } }).success).toBe(
      false,
    );
    expect(
      queuesFileSchema.safeParse({
        queues: { a: { ...exec, slots: '0 9 * * *' }, b: { ...exec, fills: 'a', slots: '0 10 * * *' } },
      }).success,
    ).toBe(false);
  });

  it('puts an item back in the queue when a URL executor answers later', async () => {
    let now = TUE_9_UTC;
    let answer: object = { status: 'later', result: 'daily cap reached', retryAt: TUE_9_UTC + 86_400_000 };
    const fetchFake = (async () => new Response(JSON.stringify(answer))) as unknown as typeof fetch;
    const { project, store, approvals } = setup({ now: () => now });
    const finished: string[] = [];
    const worker = new QueueWorker({
      projects: [project],
      store,
      log: silent,
      timeZone: 'UTC',
      now: () => now,
      fetch: fetchFake,
      onFinished: (i) => finished.push(i.status),
      jobs: { runQueue: async () => 'ok', enabled: () => true },
    });
    const i = await approvals.propose(project, { kind: 'email', title: 'Ann', queue: 'email', window: 'EU' });
    await approvals.decide(i.id, { option: 'Approve', by: 'U1' });
    await worker.tick();
    await worker.idle();
    expect(store.getItem(i.id)).toMatchObject({
      status: 'approved',
      result: 'daily cap reached',
      runAfter: TUE_9_UTC + 86_400_000,
    });
    expect(store.queueStarts(project.config.name, 'email', 0)).toHaveLength(0); // not counted against caps
    expect(finished).toEqual([]);

    now += 60_000;
    await worker.tick();
    await worker.idle();
    expect(store.getItem(i.id)?.status).toBe('approved'); // waits for retryAt

    now = TUE_9_UTC + 86_400_000; // Wednesday, same window
    answer = { status: 'done', result: 'sent' };
    await worker.tick();
    await worker.idle();
    expect(store.getItem(i.id)).toMatchObject({ status: 'done', result: 'sent' });
    expect(finished).toEqual(['done']);
  });
});

describe('decisions over HTTP', () => {
  it('lets a project server ask outside any run: Approvals page only, one card per key; a decision opens a Run thread for Jarvis', async () => {
    const { project, store, chat, approvals, chats } = setup();
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler: { list: () => [] } as unknown as Scheduler,
      store,
      approvals,
      projects: ['shop'],
      log: silent,
      dashboard: { projects: [project], timeZone: 'UTC', agentName: 'Jarvis' },
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ask = (body: object) =>
      fetch(`${base}/items/ask`, { method: 'POST', body: JSON.stringify(body) }).then(
        (r) => r.json() as Promise<{ item: Item; error?: string }>,
      );
    const body = {
      project: 'shop',
      key: 'login:portal',
      title: 'Log in to the portal again',
      details: 'The session expired.',
      options: ['Done', 'Dismiss'],
    };
    const { item } = await ask(body);
    expect(item).toMatchObject({
      mode: 'resume',
      status: 'pending',
      key: 'login:portal',
      options: ['Done', 'Dismiss'],
    });
    // No run asked: the card waits on the Approvals page, with nothing posted in a thread.
    expect(chat.posts).toEqual([]);
    expect(chat.blockPosts).toEqual([]);
    expect((await ask(body)).item.id).toBe(item.id);
    // A changed card with the same key updates it, still on the page only.
    const changed = await ask({ ...body, details: 'The session expired again.' });
    expect(changed.item).toMatchObject({ id: item.id, body: 'The session expired again.' });
    await ask({ ...body, key: 'login:other', title: 'Log in to the other portal' });
    expect(chat.posts).toEqual([]);
    expect((await ask({ project: 'shop' })).error).toMatch(/title/);

    // The decision is something for Jarvis to act on: a `Run <Kind>` thread opens for it, with the card's
    // title and details as its first reply, and the card keeps that thread.
    await approvals.decide(item.id, { option: 'Done', by: 'U1' });
    await approvals.settled();
    expect(chat.posts[0]).toMatchObject({ thread: '', text: 'Run Decision' });
    expect(chat.posts[1]).toMatchObject({
      thread: chat.posts[0]?.ts,
      text: '📝 *Log in to the portal again*\n\nThe session expired again.',
    });
    expect(chat.posts.filter((p) => p.thread === '')).toHaveLength(1);
    expect(store.getItem(item.id)).toMatchObject({ channel: 'web-shop', threadTs: chat.posts[0]?.ts });
    expect(chats[0]).toMatchObject({ channel: 'web-shop', threadTs: chat.posts[0]?.ts });
    expect(chats[0]?.text).toContain('USER DECISION on "Log in to the portal again": Done');
    server.close();
  });

  it("puts a project server's card in the run's thread when it passes the run's TARA_THREAD", async () => {
    const { project, store, chat, approvals } = setup();
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler: { list: () => [] } as unknown as Scheduler,
      store,
      approvals,
      projects: ['shop'],
      log: silent,
      dashboard: { projects: [project], timeZone: 'UTC', agentName: 'Jarvis' },
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (p: string, body: object) =>
      fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body) }).then(
        (r) => r.json() as Promise<{ item: Item; error?: string }>,
      );
    store.saveSession({
      threadKey: 'web-shop:run.1',
      project: 'shop',
      sessionId: 's1',
      model: 'm',
      started: true,
    });

    const asked = await post('/items/ask', {
      project: 'shop',
      title: 'Applied today',
      options: ['Seen', 'Open'],
      kind: 'notice',
      thread: 'web-shop:run.1',
    });
    expect(asked.item).toMatchObject({ channel: 'web-shop', threadTs: 'run.1' });
    const proposed = await post('/items', {
      project: 'shop',
      kind: 'reply',
      title: 'Short draft',
      queue: 'replies',
      thread: 'web-shop:run.1',
    });
    expect(proposed.item).toMatchObject({ channel: 'web-shop', threadTs: 'run.1' });
    // The question and the draft both went in the run's thread. No day thread.
    expect(chat.posts).toEqual([]);
    expect(chat.blockPosts.map((p) => p.thread)).toEqual(['run.1', 'run.1']);

    // A thread tara has no session for (or another channel) leaves the card on the Approvals page only.
    const stray = await post('/items', {
      project: 'shop',
      kind: 'reply',
      title: 'Other draft',
      queue: 'replies',
      thread: 'C9:nope',
    });
    expect(stray.item.threadTs).toBeFalsy();
    expect(chat.posts).toEqual([]);
    expect(chat.blockPosts).toHaveLength(2);
    server.close();
  });

  it('refuses a question with fewer than 2 options', async () => {
    const { project, chat, approvals } = setup();
    await expect(
      approvals.ask(project, { title: 'Jarvis restarted', details: '', options: ['Seen'], kind: 'notice' }),
    ).rejects.toMatchObject({ status: 400 });
    expect(chat.posts).toEqual([]);
  });

  it('updates a waiting card with the same key in place instead of adding another', async () => {
    const { project, store, chat, approvals } = setup();
    const first = await approvals.ask(project, {
      key: 'warmup-reply:2026-11-10',
      kind: 'warmup-reply',
      title: 'Reply to 1 warmup email',
      details: 'A',
      options: ['Replied', 'Skip today'],
    });
    const posted = chat.blockPosts.length;
    const again = await approvals.ask(project, {
      key: 'warmup-reply:2026-11-10',
      kind: 'warmup-reply',
      title: 'Reply to 1 warmup email',
      details: 'A',
      options: ['Replied', 'Skip today'],
    });
    expect(again.updatedAt).toBe(first.updatedAt);
    const second = await approvals.ask(project, {
      key: 'warmup-reply:2026-11-10',
      kind: 'warmup-reply',
      title: 'Reply to 2 warmup emails',
      details: 'A\n\nB',
      options: ['Replied', 'Skip today'],
    });
    expect(second.id).toBe(first.id);
    expect(second).toMatchObject({ title: 'Reply to 2 warmup emails', body: 'A\n\nB', status: 'pending' });
    expect(chat.blockPosts).toHaveLength(posted);
    expect(store.items({ project: 'shop', statuses: ['pending'] })).toHaveLength(1);

    // In a run's thread, the same key edits the card's Slack message instead of posting another.
    const thread = { channel: 'web-shop', threadTs: 'run.1' };
    const inRun = await approvals.ask(
      project,
      {
        key: 'warmup-reply:2026-11-11',
        kind: 'warmup-reply',
        title: 'Reply to 1',
        details: 'A',
        options: ['Replied', 'Skip today'],
      },
      thread,
    );
    const inRunPosts = chat.blockPosts.length;
    await approvals.ask(
      project,
      {
        key: 'warmup-reply:2026-11-11',
        kind: 'warmup-reply',
        title: 'Reply to 2',
        details: 'A\n\nB',
        options: ['Replied', 'Skip today'],
      },
      thread,
    );
    expect(chat.blockPosts).toHaveLength(inRunPosts);
    expect(chat.updates.at(-1)).toMatchObject({ ts: inRun.messageTs });
    expect(JSON.stringify(chat.updates.at(-1)?.blocks)).toContain('Reply to 2');
  });

  it('takes a note on a waiting card without deciding it: shown in its thread, sent to Jarvis there', async () => {
    const { project, store, chat, approvals, chats } = setup();
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler: { list: () => [] } as unknown as Scheduler,
      store,
      approvals,
      projects: ['shop'],
      log: silent,
      adminToken: 'key',
      decisionsFromLocal: true,
      dashboard: { projects: [project], timeZone: 'UTC', agentName: 'Jarvis' },
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const item = await approvals.ask(project, {
      title: 'Log in to the portal',
      details: 'Expired.',
      options: ['Done', 'Dismiss'],
    });
    const send = (text: string, cookie = 'tara_admin=key') =>
      fetch(`${base}/items/${item.id}/note`, {
        method: 'POST',
        headers: { cookie },
        body: JSON.stringify({ text }),
      });

    expect((await send('Which portal?', '')).status).toBe(403);
    expect((await send('  ')).status).toBe(400);
    expect((await send('Which portal?')).status).toBe(200);
    // The card had no thread: the note opened its `Run <Kind>` thread (never a loose 📝 post).
    expect(chat.posts[0]).toMatchObject({ thread: '', text: 'Run Decision' });
    const thread = chat.posts[0]?.ts;
    expect(chat.posts.at(-1)).toMatchObject({
      thread,
      text: '📝 Note from the Approvals page: Which portal?',
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(chats.at(-1)).toMatchObject({ channel: 'web-shop', threadTs: thread, user: 'dashboard' });
    expect(chats.at(-1)?.text).toContain('sent from the Approvals page without a decision');
    expect(chats.at(-1)?.text).toContain('Which portal?');
    expect(store.getItem(item.id)?.status).toBe('pending');

    // The answer comes in the card's session, which the page opens: the note's reply says where.
    const sent = (await send('And the password?').then((r) => r.json())) as { session?: string };
    expect(sent.session).toBe(`/t/web-shop/${encodeURIComponent(thread as string)}`);
    expect((await fetch(`${base}/items/${item.id}/chat`)).status).toBe(404);

    // The card links to its session; it holds no chat of its own.
    const page = await fetch(`${base}/approvals`, {
      headers: { accept: 'text/html', cookie: 'tara_admin=key' },
    }).then((r) => r.text());
    expect(page).toContain('Open session ↗');
    expect(page).toContain('data-note title=');
    expect(page).not.toContain('data-chat');

    await approvals.decide(item.id, { option: 'Done', by: 'U1' });
    expect((await send('Too late')).status).toBe(409);
    server.close();
  });

  it("lists a project's queues with the next slot times and the kind that went last", async () => {
    const { project, store, approvals } = setup({ now: () => Date.parse('2026-10-26T18:00:00Z') });
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler: { list: () => [], plannedRuns: () => [] } as unknown as Scheduler,
      store,
      approvals,
      projects: ['shop'],
      log: silent,
      dashboard: { projects: [project], timeZone: 'UTC', agentName: 'Jarvis' },
    });
    const reel = await approvals.propose(project, { kind: 'reel', title: 'R', queue: 'content' });
    await approvals.decide(reel.id, { option: 'Approve', by: 'U1' });
    store.startItems([reel.id]);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { queues } = (await fetch(`${base}/queues?project=shop&upcoming=3`).then((r) => r.json())) as {
      queues: Array<{ name: string; executor: string; nextSlots: number[]; lastKind: string | null }>;
    };
    const content = queues.find((q) => q.name === 'content');
    expect(content?.executor).toBe('url');
    expect(content?.lastKind).toBe('reel');
    expect(content?.nextSlots).toHaveLength(3);
    expect(queues.find((q) => q.name === 'outreach')?.executor).toBe('external');
    server.close();
  });

  it('needs the unlock cookie (and another device), then decides and renders the card', async () => {
    const { project, store, approvals } = setup();
    const item = await approvals.propose(project, {
      kind: 'note',
      title: 'Jane <CTO>',
      queue: 'linkedin',
      fields: [note('hello')],
    });
    await approvals.propose(project, {
      kind: 'reel',
      title: 'A reel',
      queue: 'content',
      media: [{ type: 'video', url: 'http://board/reel.mp4', poster: 'http://board/cover.jpg' }],
    });
    const start = (decisionsFromLocal: boolean) =>
      startHttpServer({
        bind: '127.0.0.1',
        port: 0,
        scheduler: { list: () => [], plannedRuns: () => [] } as unknown as Scheduler,
        store,
        approvals,
        adminToken: 'open-sesame',
        decisionsFromLocal,
        projects: ['shop'],
        log: silent,
        dashboard: { projects: [project], timeZone: 'UTC', agentName: 'Jarvis' },
      });
    const local = await start(false);
    const localBase = `http://127.0.0.1:${(local.address() as AddressInfo).port}`;
    const refused = await fetch(`${localBase}/items/${item.id}/decide`, {
      method: 'POST',
      headers: { cookie: 'tara_admin=open-sesame' },
      body: JSON.stringify({ option: 'Approve' }),
    });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toMatch(/another device/);
    local.close();

    const server = await start(true);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const noCookie = await fetch(`${base}/items/${item.id}/decide`, {
      method: 'POST',
      body: JSON.stringify({ option: 'Approve' }),
    });
    expect(noCookie.status).toBe(403);

    const wrong = await fetch(`${base}/unlock`, {
      method: 'POST',
      body: 'token=nope',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(wrong.status).toBe(403);
    const unlock = await fetch(`${base}/unlock`, {
      method: 'POST',
      body: 'token=open-sesame',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      redirect: 'manual',
    });
    expect(unlock.status).toBe(303);
    const cookie = (unlock.headers.get('set-cookie') ?? '').split(';')[0] as string;
    // The cookie holds a key derived from the token, never the token (cookies reach every port).
    expect(cookie).toMatch(/^tara_admin=v1\./);
    expect(cookie).not.toContain('open-sesame');
    // A browser unlocked before still holds the token: its next page swaps it for the derived key.
    const old = await fetch(`${base}/approvals`, {
      headers: { accept: 'text/html', cookie: 'tara_admin=open-sesame' },
    });
    expect((old.headers.get('set-cookie') ?? '').split(';')[0]).toBe(cookie);

    const page = await fetch(`${base}/approvals`, { headers: { accept: 'text/html', cookie } }).then((r) =>
      r.text(),
    );
    expect(page).toContain('Jane &lt;CTO&gt;');
    expect(page).toContain(
      '<video src="http://board/reel.mp4" poster="http://board/cover.jpg" controls playsinline preload="none"',
    );
    expect(page).toContain('data-decide="Approve"');
    expect(page).not.toContain('can look but not decide');

    const ok = await fetch(`${base}/items/${item.id}/decide`, {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ option: 'Approve', fields: { note: 'edited' } }),
    });
    expect(ok.status).toBe(200);
    expect(store.getItem(item.id)).toMatchObject({ status: 'approved', decidedBy: 'dashboard' });
    expect(store.getItem(item.id)?.fields[0]?.value).toBe('edited');
    server.close();
  });
});

describe('reordering a queue', () => {
  const titles = (store: Store, queue: string) =>
    store.items({ queue, statuses: ['approved'] }).map((i) => i.title);

  it('moves an approved item up, down or to the top; the worker runs it in that order', async () => {
    let now = TUE_9_UTC - 3_600_000;
    const { project, store, approvals } = setup({ now: () => now });
    const runs: string[][] = [];
    const worker = new QueueWorker({
      projects: [project],
      store,
      log: silent,
      timeZone: 'UTC',
      now: () => now,
      jobs: {
        enabled: () => true,
        runQueue: async (_p, _job, _q, items) => {
          runs.push(items.map((i) => i.title));
          for (const i of items) store.finishItem(i.id, 'done', 'sent');
          return 'ok';
        },
      },
    });
    const ids: string[] = [];
    // Same millisecond for all, as a bulk approval: the order must still be exact after a move.
    for (const n of [1, 2, 3, 4]) {
      const i = await approvals.propose(project, { kind: 'note', title: `Lead ${n}`, queue: 'linkedin' });
      await approvals.decide(i.id, { option: 'Approve', by: 'U1' });
      ids.push(i.id);
    }
    approvals.move(ids[3] as string, 'top');
    expect(titles(store, 'linkedin')).toEqual(['Lead 4', 'Lead 1', 'Lead 2', 'Lead 3']);
    approvals.move(ids[0] as string, 'down');
    approvals.move(ids[2] as string, 'up');
    expect(titles(store, 'linkedin')).toEqual(['Lead 4', 'Lead 2', 'Lead 3', 'Lead 1']);
    approvals.move(ids[3] as string, 'up'); // already first
    expect(titles(store, 'linkedin')[0]).toBe('Lead 4');
    approvals.move(ids[3] as string, 'bottom');
    expect(titles(store, 'linkedin')).toEqual(['Lead 2', 'Lead 3', 'Lead 1', 'Lead 4']);
    approvals.move(ids[3] as string, 0); // dragged to a place
    approvals.move(ids[0] as string, 1);
    approvals.move(ids[2] as string, 99); // past the end: last
    expect(titles(store, 'linkedin')).toEqual(['Lead 4', 'Lead 1', 'Lead 2', 'Lead 3']);
    approvals.move(ids[0] as string, 3);
    expect(titles(store, 'linkedin')).toEqual(['Lead 4', 'Lead 2', 'Lead 3', 'Lead 1']);

    // Approved later: still goes after every moved item.
    now += 1000;
    const late = await approvals.propose(project, { kind: 'note', title: 'Lead 5', queue: 'linkedin' });
    await approvals.decide(late.id, { option: 'Approve', by: 'U1' });
    expect(titles(store, 'linkedin').at(-1)).toBe('Lead 5');

    now = TUE_9_UTC;
    await worker.tick();
    await worker.idle();
    expect(runs).toEqual([['Lead 4', 'Lead 2']]);
    expect(() => approvals.move(ids[3] as string, 'down')).toThrow(/Only approved items/);
    const pending = await approvals.propose(project, { kind: 'note', title: 'Lead 6', queue: 'linkedin' });
    expect(() => approvals.move(pending.id, 'top')).toThrow(/Only approved items/);
  });

  it('moves among the same kind in a queue that alternates kinds', async () => {
    let now = TUE_9_UTC;
    const { project, store, approvals } = setup({ now: () => now });
    const ids: Record<string, string> = {};
    for (const [kind, title] of [
      ['image-post', 'Post A'],
      ['reel', 'Reel A'],
      ['image-post', 'Post B'],
      ['reel', 'Reel B'],
    ] as const) {
      now += 1000;
      const i = await approvals.propose(project, { kind, title, queue: 'content' });
      await approvals.decide(i.id, { option: 'Approve', by: 'U1' });
      ids[title] = i.id;
    }
    // Reel A is the first reel, so "up" has nothing of its kind to pass: it stays.
    approvals.move(ids['Reel A'] as string, 'up');
    expect(titles(store, 'content')).toEqual(['Post A', 'Reel A', 'Post B', 'Reel B']);
    approvals.move(ids['Post B'] as string, 'top');
    expect(titles(store, 'content')).toEqual(['Post B', 'Reel A', 'Post A', 'Reel B']);
  });

  it('needs the unlock cookie; the Queue page shows each queue in order, with the buttons', async () => {
    let now = TUE_9_UTC;
    const { project, store, approvals } = setup({ now: () => now });
    const ids: string[] = [];
    for (const title of ['First', 'Second']) {
      now += 1000;
      const i = await approvals.propose(project, { kind: 'note', title, queue: 'linkedin' });
      await approvals.decide(i.id, { option: 'Approve', by: 'U1' });
      ids.push(i.id);
    }
    const alone = await approvals.propose(project, { kind: 'email', title: 'Alone', queue: 'email' });
    await approvals.decide(alone.id, { option: 'Approve', by: 'U1' });
    // A queue without "reorder" runs in approval order.
    expect(() => approvals.move(alone.id, 'top')).toThrow(/runs in approval order/);
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler: { list: () => [], plannedRuns: () => [] } as unknown as Scheduler,
      store,
      approvals,
      adminToken: 'open-sesame',
      decisionsFromLocal: true,
      projects: ['shop'],
      log: silent,
      dashboard: { projects: [project], timeZone: 'UTC', agentName: 'Jarvis' },
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const move = (id: string, to: string | number, cookie?: string) =>
      fetch(`${base}/items/${id}/move`, {
        method: 'POST',
        headers: cookie ? { cookie } : {},
        body: JSON.stringify({ to }),
      });
    expect((await move(ids[1] as string, 'top')).status).toBe(403);
    expect((await move(ids[1] as string, 'sideways', 'tara_admin=open-sesame')).status).toBe(400);
    expect((await move(ids[1] as string, -1, 'tara_admin=open-sesame')).status).toBe(400);
    expect((await move(ids[1] as string, 'top', 'tara_admin=open-sesame')).status).toBe(200);
    expect(titles(store, 'linkedin')).toEqual(['Second', 'First']);
    expect((await move(ids[1] as string, 1, 'tara_admin=open-sesame')).status).toBe(200);
    expect(titles(store, 'linkedin')).toEqual(['First', 'Second']);
    await move(ids[1] as string, 0, 'tara_admin=open-sesame');

    const old = await fetch(`${base}/approvals?tab=scheduled`, {
      headers: { accept: 'text/html' },
      redirect: 'manual',
    });
    expect(old.status).toBe(301);
    expect(old.headers.get('location')).toBe('/queue');
    const page = await fetch(`${base}/queue`, {
      headers: { accept: 'text/html', cookie: 'tara_admin=open-sesame' },
    }).then((r) => r.text());
    expect(page).toContain('<h2>Linkedin</h2>');
    expect(page).toContain('<h2>Content</h2>'); // reorderable: shown while empty
    // Not reorderable: read-only, under "Other queues".
    expect(page.indexOf('<details class="others"')).toBeLessThan(page.indexOf('<h2>Email</h2>'));
    expect(page.indexOf('<h2>Linkedin</h2>')).toBeLessThan(page.indexOf('<details class="others"'));
    expect(page.indexOf('Second')).toBeLessThan(page.indexOf('First'));
    expect(page).toContain(`data-qitem="${ids[1]}"`);
    expect(page).toContain(
      `data-move="${ids[1]}" data-to="top" title="Run first in its queue" aria-label="Run first in its queue" disabled`,
    );
    expect(page).toContain(
      `data-move="${ids[0]}" data-to="down" title="Move down" aria-label="Move down" disabled`,
    );
    expect(page).toContain(
      `data-move="${ids[0]}" data-to="bottom" title="Run last in its queue" aria-label="Run last in its queue" disabled`,
    );
    expect(page).not.toContain(`data-move="${alone.id}"`); // alone in its queue
    expect(page).toContain(`data-cancel="${alone.id}"`);
    server.close();
  });
});

describe('a decision continues the job as the job', () => {
  it('resumes the same session with the job lock held and the decision as the prompt', async () => {
    const project = makeProject();
    const store = new Store(':memory:');
    const chat = new FakeChat('ts');
    const calls: RunOptions[] = [];
    const ok = (text: string): RunOutcome => ({
      status: 'ok',
      text,
      sessionId: 'sid',
      durationMs: 1,
      toolCalls: 0,
      permissionDenials: [],
    });
    const scheduler = new Scheduler({
      projects: [project],
      host: testHost(),
      store,
      chat,
      log: silent,
      env: {},
      newSessionId: () => 'sid',
      run: async (o) => {
        calls.push(o);
        o.onEvent?.({ kind: 'init', sessionId: 'sid', model: 'm' });
        return ok(calls.length === 1 ? 'Asked for approval.' : 'Done after approval.');
      },
    });
    scheduler.start();
    scheduler.trigger('shop', 'sender', 'api');
    await scheduler.idle();
    const root = chat.posts[0]?.ts as string;
    const status = await scheduler.resume('shop', 'sender', {
      threadTs: root,
      text: 'USER DECISION on "X": Approve',
      by: 'U1',
    });
    await scheduler.stop();
    expect(status).toBe('ok');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args).toEqual(expect.arrayContaining(['--resume', 'sid']));
    expect(calls[1]?.prompt).toBe('USER DECISION on "X": Approve');
    // The resumed run's status line says why, in the same thread; Claude's reply streams there as written.
    expect(chat.posts.at(-1)).toMatchObject({
      thread: root,
      text: expect.stringContaining('continuing after your decision'),
    });
    expect(chat.stream.calls).toContain(`start ${root} → s2`);
    expect(chat.stream.text()).toContain('Done after approval.');
  });
});

describe('queue executors', () => {
  it('a job without cron is never scheduled, and a paused executor holds its queue', async () => {
    const project = makeProject();
    writeFileSync(
      path.join(project.dir, '.tara', 'jobs.json'),
      JSON.stringify({ jobs: [{ id: 'sender', name: 'Sender', skills: ['sender'], enabled: false }] }),
    );
    const store = new Store(':memory:');
    const scheduler = new Scheduler({
      projects: [project],
      host: testHost(),
      store,
      chat: new FakeChat('ts'),
      log: silent,
      env: {},
      run: async () => ({ status: 'ok', text: 'x', durationMs: 1, toolCalls: 0, permissionDenials: [] }),
    });
    scheduler.start();
    expect(scheduler.list('shop')[0]).toMatchObject({ id: 'sender', cron: undefined, nextRun: undefined });
    expect(scheduler.plannedRuns('shop', 0, Date.now() + 86_400_000, 10)).toEqual([]);
    expect(scheduler.enabled('shop', 'sender')).toBe(false);

    const now = TUE_9_UTC;
    const approvals = new Approvals({
      store,
      chat: new FakeChat('ts'),
      log: silent,
      projects: [project],
      timeZone: 'UTC',
      now: () => now,
    });
    const item = await approvals.propose(project, {
      kind: 'note',
      title: 'Lead',
      queue: 'linkedin',
      window: 'EU',
    });
    await approvals.decide(item.id, { option: 'Approve', by: 'U1' });
    const worker = new QueueWorker({
      projects: [project],
      store,
      log: silent,
      timeZone: 'UTC',
      now: () => now,
      jobs: scheduler,
    });
    await worker.tick();
    expect(store.getItem(item.id)?.status).toBe('approved');
    await scheduler.stop();
  });
});

describe('closing options and the project hook', () => {
  it('never runs an external queue: its project reports each item, and hears about a cancel', async () => {
    const hooks: string[] = [];
    const fetchFake = (async (_url: string, init: RequestInit) => {
      const { event, item } = JSON.parse(init.body as string);
      hooks.push(`${event}:${item.status}`);
      return new Response('{}');
    }) as unknown as typeof fetch;
    const { project, store, approvals } = setup({
      now: () => TUE_9_UTC,
      fetch: fetchFake,
      project: makeProject({ approvals: { hookUrl: 'http://board/hook' } }),
    });
    const worker = new QueueWorker({
      projects: [project],
      store,
      log: silent,
      timeZone: 'UTC',
      now: () => TUE_9_UTC,
      jobs: { runQueue: async () => 'ok', enabled: () => true },
    });
    const a = await approvals.propose(project, {
      kind: 'linkedin-outreach',
      title: 'Ann',
      queue: 'outreach',
      window: 'EU',
    });
    const b = await approvals.propose(project, {
      kind: 'linkedin-outreach',
      title: 'Bo',
      queue: 'outreach',
      window: 'EU',
    });
    for (const i of [a, b]) await approvals.decide(i.id, { option: 'Approve', by: 'U1' });
    await worker.tick();
    await worker.idle();
    expect(store.getItem(a.id)?.status).toBe('approved'); // the window is open, but tara-agent never starts it

    expect(approvals.report(a.id, 'waiting', 'comment posted').result).toBe('comment posted');
    expect(approvals.report(a.id, 'done', 'note sent')).toMatchObject({
      status: 'done',
      result: 'note sent',
    });
    expect(() => approvals.report(a.id, 'done')).toThrow(/Already done/);
    approvals.cancel(b.id, 'U1');
    await new Promise((r) => setTimeout(r, 10));
    expect(hooks).toEqual(['decided:approved', 'decided:approved', 'finished:done', 'decided:cancelled']);

    const pending = await approvals.propose(project, {
      kind: 'linkedin-outreach',
      title: 'Di',
      queue: 'outreach',
    });
    expect(approvals.withdraw(pending.id, 'sent by hand')).toMatchObject({
      status: 'cancelled',
      result: 'sent by hand',
    });
    expect(() => approvals.withdraw(pending.id)).toThrow(/Already cancelled/);

    const other = await approvals.propose(project, { kind: 'note', title: 'Cy', queue: 'linkedin' });
    await approvals.decide(other.id, { option: 'Approve', by: 'U1' });
    expect(() => approvals.report(other.id, 'done')).toThrow(/external queue/);
  });

  it('only the first option runs a draft; the project server gets signed decided and finished notes', async () => {
    const hooks: Array<{ event: string; item: Item; signature: string; body: string }> = [];
    const fetchFake = (async (_url: string, init: RequestInit) => {
      const body = init.body as string;
      hooks.push({
        ...JSON.parse(body),
        signature: (init.headers as Record<string, string>)['x-tara-signature'],
        body,
      });
      return new Response('{}');
    }) as unknown as typeof fetch;
    const { project, approvals, store } = setup({
      fetch: fetchFake,
      project: makeProject({ approvals: { hookUrl: 'http://board/hook' } }),
    });
    const opts = { kind: 'application', queue: 'linkedin', options: ['Approve', 'Skip', 'Applied by hand'] };
    const byHand = await approvals.propose(project, { ...opts, title: 'Acme' });
    const decided = await approvals.decide(byHand.id, {
      option: 'Applied by hand',
      by: 'U1',
    });
    expect(decided).toMatchObject({
      status: 'done',
      decision: 'Applied by hand',
      seal: undefined,
      runNow: false,
    });
    const skip = await approvals.propose(project, { ...opts, title: 'Beta' });
    expect((await approvals.decide(skip.id, { option: 'Skip', by: 'U1' })).status).toBe('rejected');
    const go = await approvals.propose(project, { ...opts, title: 'Gamma' });
    expect((await approvals.decide(go.id, { option: 'Approve', by: 'U1', runNow: true })).status).toBe(
      'approved',
    );
    store.startItems([go.id]);
    approvals.notify(store.finishItem(go.id, 'done', 'applied') as Item, 'finished');
    await new Promise((r) => setTimeout(r, 10));

    expect(hooks.map((h) => `${h.event}:${h.item.title}:${h.item.status}`)).toEqual([
      'decided:Acme:done',
      'decided:Beta:rejected',
      'decided:Gamma:approved',
      'finished:Gamma:done',
    ]);
    const { createHmac } = await import('node:crypto');
    for (const h of hooks) expect(h.signature).toBe(createHmac('sha256', KEY).update(h.body).digest('hex'));
  });
});

describe('a decision on a card with handoff notes acts in a new session', () => {
  it('hands a job card to a fresh run of the job with the notes, never resuming; a plain no runs nothing', async () => {
    const { project, store, approvals, jobs } = setup();
    const fresh: Array<{ jobId: string; text: string; handoff?: string; from: object; declined: boolean }> =
      [];
    approvals.onJobDecision = async (_p, jobId, r) =>
      void fresh.push({
        jobId,
        text: r.text,
        handoff: r.card.handoff,
        from: r.from,
        declined: r.card.declined,
      });
    const ask = (title: string) =>
      approvals.requestDecision(
        { project, channel: 'web-shop', threadTs: '90.1', jobId: 'sender' },
        { title, details: 'Cut bids', handoff: 'Campaign 123: set bids to 0.40 with scripts/bids.sh' },
      );
    const a = await ask('Cut bids');
    expect(store.getItem(a.id)?.handoff).toContain('Campaign 123');
    await approvals.decide(a.id, { option: 'Approve', by: 'U1' });
    const b = await ask('Pause ads');
    await approvals.decide(b.id, { option: 'Reject', by: 'U1' });
    const c = await ask('Stop campaign');
    await approvals.decide(c.id, {
      option: 'Reject',
      by: 'U1',
      reply: 'Lower it to 0.30 instead',
    });
    await approvals.settled();
    expect(jobs).toHaveLength(0);
    expect(fresh).toEqual([
      expect.objectContaining({
        jobId: 'sender',
        handoff: expect.stringContaining('Campaign 123'),
        from: { channel: 'web-shop', threadTs: '90.1' },
        declined: false,
      }),
      expect.objectContaining({ declined: true, text: expect.stringContaining('Lower it to 0.30') }),
    ]);
  });

  it('says on the Slack card that the decision continues in a new session', async () => {
    const { project, chat, approvals } = setup();
    await approvals.requestDecision(
      { project, channel: 'web-shop', threadTs: '91.1' },
      { title: 'T', details: 'D', handoff: 'notes' },
    );
    // No session in that thread to continue: a new one is the only way, and the card says why.
    const text = JSON.stringify(chat.blockPosts[0]?.blocks);
    expect(text).toContain('Upon approval, a new session will be created');
    expect(text).toContain('no session to continue');
    expect(text).toContain('tara:approval:0:new');
    expect(text).not.toContain('same session');
  });

  it('acts on a chat card (or one whose job is gone) as a chat in a new Run thread, linking both threads', async () => {
    const { project, store, chat, approvals, chats } = setup();
    store.saveSession({
      threadKey: 'web-shop:92.1',
      project: 'shop',
      sessionId: 'old-sid',
      model: 'opus',
      started: true,
    });
    const ask = await approvals.requestDecision(
      { project, channel: 'web-shop', threadTs: '92.1' },
      {
        title: 'Send the invoice',
        details: 'Invoice #7 to Acme',
        handoff: 'PDF at .scratch/inv7.pdf, email ap@acme.test',
      },
    );
    // A small session would continue; the person picked a new one instead.
    expect(store.getItem(ask.id)?.session).toBe('continue');
    await approvals.decide(ask.id, { option: 'Approve', by: 'U1', session: 'new' });
    await approvals.settled();
    expect(store.getItem(ask.id)?.session).toBe('new');
    const run = chat.posts.find((p) => p.thread === '' && p.text === 'Run Decision');
    expect(run).toBeDefined();
    // The new thread shows the card's question and the choice, so it reads without the earlier one.
    expect(chat.posts).toContainEqual(
      expect.objectContaining({
        thread: run?.ts,
        text: '📝 *Send the invoice*\n\nInvoice #7 to Acme\n\n✅ You chose *Approve*',
      }),
    );
    expect(chat.posts).toContainEqual(
      expect.objectContaining({
        thread: '92.1',
        text: expect.stringContaining('continues in a new session'),
      }),
    );
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ channel: 'web-shop', threadTs: run?.ts });
    expect(chats[0]?.text).toContain('PDF at .scratch/inv7.pdf');
    expect(chats[0]?.text).toContain('USER DECISION on "Send the invoice": Approve');
    expect(chats[0]?.text).toContain('old-sid');
  });

  it('ends the earlier thread with what the new chat session did', async () => {
    const { project, store, chat, approvals } = setup();
    // The chat turn in the new thread: its session and its run, as the session manager records them.
    approvals.onChat = async (m) => {
      const threadKey = `${m.channel}:${m.threadTs}`;
      store.saveSession({ threadKey, project: 'shop', sessionId: 'new-sid', model: 'opus', started: true });
      store.recordRun({
        kind: 'chat',
        project: 'shop',
        threadKey,
        sessionId: 'new-sid',
        startedAt: 1,
        endedAt: 2,
        status: 'ok',
        output: '✅ Invoice #7 sent to Acme\n\n---\n- details',
      });
    };
    const ask = await approvals.requestDecision(
      { project, channel: 'web-shop', threadTs: '94.1' },
      { title: 'Send the invoice', details: 'D', handoff: 'notes' },
    );
    await approvals.decide(ask.id, { option: 'Approve', by: 'U1', session: 'new' });
    await approvals.settled();
    expect(chat.posts.filter((p) => p.thread === '94.1').at(-1)?.text).toBe(
      '🏁 "Send the invoice" in the new session: ✅ Invoice #7 sent to Acme',
    );
  });

  it('keeps a card without notes on its run, as before', async () => {
    const { project, approvals, jobs } = setup();
    approvals.onJobDecision = async () => {
      throw new Error('not for cards without notes');
    };
    const ask = await approvals.requestDecision(
      { project, channel: 'web-shop', threadTs: '93.1', jobId: 'sender' },
      { title: 'Enter the OTP', details: 'D', options: ['Done, I entered it', 'Skip'] },
    );
    await approvals.decide(ask.id, { option: 'Done, I entered it', by: 'U1' });
    await approvals.settled();
    expect(jobs).toEqual([{ jobId: 'sender', text: expect.stringContaining('Done, I entered it') }]);
  });
});

describe('acting on a decision as the job', () => {
  it('starts a fresh session in a new Run thread with the memory, the card and its notes, keeping the scratch folder', async () => {
    const project = makeProject();
    writeFileSync(path.join(project.dir, '.tara', 'memory.md'), '## Ads\n- Bids never above 0.50 (10 Nov)');
    const store = new Store(':memory:');
    const chat = new FakeChat('ts');
    const calls: RunOptions[] = [];
    let id = 0;
    const scheduler = new Scheduler({
      projects: [project],
      host: testHost(),
      store,
      chat,
      log: silent,
      env: {},
      newSessionId: () => `sid${++id}`,
      threadUrl: (c, ts) => `https://desk.example.ts.net/t/${c}/${ts}`,
      run: async (o) => {
        calls.push(o);
        const sid = o.args[o.args.indexOf('--session-id') + 1] ?? 'x';
        o.onEvent?.({ kind: 'init', sessionId: sid, model: 'm' });
        return {
          status: 'ok',
          text: 'Done.',
          sessionId: sid,
          durationMs: 1,
          toolCalls: 0,
          permissionDenials: [],
        };
      },
    });
    scheduler.start();
    scheduler.trigger('shop', 'sender', 'api');
    await scheduler.idle();
    const first = chat.posts[0]?.ts as string;
    const status = await scheduler.decided('shop', 'sender', {
      by: 'U1',
      text: 'USER DECISION on "Cut bids": Approve',
      card: { title: 'Cut bids', body: 'Cut 4 bids', declined: false, handoff: 'Campaign 123 → 0.40' },
      from: { channel: 'web-shop', threadTs: first },
    });
    await scheduler.stop();
    expect(status).toBe('ok');
    expect(calls).toHaveLength(2);
    const second = calls[1] as RunOptions;
    expect(second.args).not.toContain('--resume');
    expect(second.args).toEqual(expect.arrayContaining(['--session-id', 'sid2']));
    expect(second.prompt).toContain('Bids never above 0.50');
    expect(second.prompt).toContain('Campaign 123 → 0.40');
    expect(second.prompt).toContain('USER DECISION on "Cut bids": Approve');
    expect(second.prompt).toContain(`https://desk.example.ts.net/t/web-shop/${first}`);
    expect(second.prompt).toContain('`sid1`');
    // The earlier run's scratch folder (named after its first session id) carries over.
    expect(second.env?.TARA_SCRATCH).toBe(calls[0]?.env?.TARA_SCRATCH);
    const runs = chat.posts.filter((p) => p.thread === '' && p.text === 'Run Sender');
    expect(runs).toHaveLength(2);
    const newThread = runs[1]?.ts as string;
    expect(store.getSession(`web-shop:${newThread}`)).toMatchObject({ sessionId: 'sid2', started: true });
    expect(chat.posts).toContainEqual(
      expect.objectContaining({
        thread: first,
        text: expect.stringContaining(`/${newThread}|a new session`),
      }),
    );
    expect(chat.posts).toContainEqual(
      expect.objectContaining({ thread: newThread, text: expect.stringContaining('*Cut bids*') }),
    );
    // Once the new run ends, the earlier thread says what happened there.
    expect(chat.posts.at(-1)).toMatchObject({
      thread: first,
      text: `🏁 "Cut bids" in <https://desk.example.ts.net/t/web-shop/${newThread}|the new session>: Done.`,
    });
  });
});

describe('a run acting on an approved card that does not finish', () => {
  it('turns the card failed and raises a "Not finished" card in the run thread with the handoff', async () => {
    const { project, store, approvals } = setup();
    const cards: Array<{ itemId?: string; kind?: string }> = [];
    approvals.onJobDecision = async (_p, _j, r) => void cards.push(r.card);
    approvals.onJob = async (_p, _j, r) => void cards.push(r.card ?? {});
    const { id } = await approvals.requestDecision(
      { project, channel: 'web-shop', threadTs: '90.1', jobId: 'sender' },
      {
        title: 'Swap offers',
        details: 'Opt in to A, opt out of B',
        kind: 'offers',
        handoff: 'Steps: A then B',
        options: ['Apply all', 'Skip'],
      },
    );
    await approvals.decide(id, { option: 'Apply all', by: 'U1' });
    await approvals.settled();
    expect(store.getItem(id)?.status).toBe('done');
    expect(cards[0]).toMatchObject({ itemId: id, kind: 'offers' });

    await approvals.unfinished({
      project: 'shop',
      jobId: 'sender',
      card: {
        title: 'Swap offers',
        body: 'Opt in to A, opt out of B',
        declined: false,
        itemId: id,
        kind: 'offers',
      },
      reason: 'timed out after 40m',
      thread: { channel: 'web-shop', threadTs: '95.1' },
      link: 'https://dash/t/95.1',
    });
    expect(store.getItem(id)).toMatchObject({
      status: 'failed',
      result: 'Not finished: timed out after 40m',
    });
    const next = store.items({ project: 'shop', statuses: ['pending'] }).find((i) => i.id !== id);
    expect(next).toMatchObject({
      title: 'Not finished: Swap offers',
      kind: 'offers',
      jobId: 'sender',
      threadTs: '95.1',
      mode: 'resume',
      options: ['Continue it', 'Skip'],
    });
    expect(next?.body).toContain('timed out after 40m');
    expect(next?.handoff).toContain('do only what is not done yet');
    expect(next?.handoff).toContain('Steps: A then B');

    // Stopping again does not stack the prefix.
    store.decideItem(next?.id as string, { status: 'done', decision: 'Continue it', by: 'U1' });
    await approvals.unfinished({
      project: 'shop',
      jobId: 'sender',
      card: { title: 'Not finished: Swap offers', body: '', declined: false, itemId: next?.id },
      reason: 'timed out after 40m',
      thread: { channel: 'web-shop', threadTs: '96.1' },
    });
    expect(store.getItem(next?.id as string)?.status).toBe('failed');
    expect(store.items({ project: 'shop', statuses: ['pending'] }).map((i) => i.title)).toEqual([
      'Not finished: Swap offers',
    ]);
  });
});
