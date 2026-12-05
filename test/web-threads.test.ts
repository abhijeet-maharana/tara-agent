import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Project } from '../src/config/schema.js';
import type { RunOptions, RunOutcome } from '../src/runner/run.js';
import { Scheduler } from '../src/scheduler/scheduler.js';
import { SessionManager } from '../src/sessions/manager.js';
import { Threads } from '../src/sessions/threads.js';
import { Store } from '../src/store/store.js';
import { WebChat, webChannel } from '../src/web/chat.js';
import { testHost } from './fakes.js';

const quiet = { info() {}, warn() {}, error() {} };
/** A fresh state folder, so the day's quiet-runs file never carries over between tests. */
const tmpState = () => mkdtempSync(path.join(tmpdir(), 'tara-state-'));

function makeProject(jobs: object[], extra: object = {}): Project {
  const dir = mkdtempSync(path.join(tmpdir(), 'tara-web-'));
  mkdirSync(path.join(dir, '.tara'));
  writeFileSync(path.join(dir, '.tara', 'jobs.json'), JSON.stringify({ jobs }));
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
    systemPrompt: '',
  };
}

const ok = (text: string): RunOutcome => ({
  status: 'ok',
  text,
  sessionId: 'sid',
  model: 'claude-haiku-5-5',
  durationMs: 2000,
  toolCalls: 1,
  permissionDenials: [],
});

const job = {
  id: 'prime',
  name: 'Prime Check',
  cron: '0 * * * *',
  tz: 'UTC',
  skills: ['prime'],
  model: 'haiku',
};

const webChat = (store: Store) => new WebChat(store, mkdtempSync(path.join(tmpdir(), 'tara-webstate-')));

function setup(opts: {
  jobs?: object[];
  replies?: string[];
  project?: Project;
  status?: RunOutcome['status'];
  store?: Store;
  now?: () => number;
  stateDir?: string;
  unfinished?: (u: { reason: string; card: object; thread: object }) => Promise<void>;
}) {
  const store = opts.store ?? new Store(':memory:');
  const web = webChat(store);
  const chat = web;
  const calls: RunOptions[] = [];
  const replies = [...(opts.replies ?? [])];
  const scheduler = new Scheduler({
    projects: [opts.project ?? makeProject(opts.jobs ?? [job])],
    host: testHost({ stateDir: opts.stateDir ?? tmpState() }),
    store,
    chat,
    threads: new Threads(),
    log: quiet,
    env: { PATH: '/bin' },
    newSessionId: () => 'sid',
    now: opts.now,
    threadUrl: (channel, ts) => `https://dash.example/t/${channel}/${ts}`,
    unfinished: opts.unfinished,
    run: async (o) => {
      calls.push(o);
      o.onEvent?.({ kind: 'init', sessionId: 'sid', model: 'claude-haiku-5-5' });
      o.onEvent?.({ kind: 'tool', id: 't1', name: 'Bash', status: 'Bash: curl' });
      o.onEvent?.({ kind: 'tool_result', id: 't1', isError: false });
      const reply = replies.shift() ?? '✅ Amazon Prime is on again\n---\nChecked the account page.';
      o.onEvent?.({ kind: 'text_start' });
      o.onEvent?.({ kind: 'text', text: reply });
      return opts.status ? { ...ok(''), status: opts.status } : ok(reply);
    },
  });
  return { store, web, chat, calls, scheduler };
}

describe('dashboard threads', () => {
  it('runs a job in a dashboard thread: its session, its env and its whole reply', async () => {
    const { store, web, calls, scheduler } = setup({});
    scheduler.start();
    expect(scheduler.trigger('shop', 'prime', 'dashboard')).toBe('started');
    await scheduler.idle();

    const key = calls[0]?.env.TARA_THREAD as string;
    expect(key.startsWith('web-shop:')).toBe(true);
    const [channel, ts] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    expect(store.getSession(key)?.sessionId).toBe('sid');
    expect(web.files(channel, ts)).toEqual([]);
    const texts = store.webThread(channel, ts).map((m) => m.text);
    expect(texts[0]).toBe('Run Prime Check');
    expect(texts.join('\n')).toContain('Checked the account page.');
    await scheduler.stop();
  });

  it('raises "Not finished" when a run acting on an approved card times out or fails', async () => {
    const stopped: Array<{ reason: string; card: object; thread: object }> = [];
    const unfinished = async (u: { reason: string; card: object; thread: object }) => void stopped.push(u);
    const card = { title: 'Swap offers', body: 'A then B', declined: false, itemId: 'i1', handoff: 'A, B' };
    const from = { channel: webChannel('shop'), threadTs: '1.0' };

    const late = setup({ status: 'timeout', unfinished });
    late.scheduler.start();
    await late.scheduler.decided('shop', 'prime', { by: 'U1', text: 'USER DECISION', card, from });
    expect(stopped).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/^timed out after/), card }),
    ]);
    await late.scheduler.stop();

    const failed = setup({ replies: ['❌ Seller Hub asked for a login'], unfinished });
    failed.scheduler.start();
    await failed.scheduler.decided('shop', 'prime', { by: 'U1', text: 'USER DECISION', card, from });
    expect(stopped[1]).toMatchObject({ reason: 'it reported a failure: Seller Hub asked for a login' });
    await failed.scheduler.stop();

    // A declined card, or a run that finished, raises nothing.
    const fine = setup({ unfinished });
    fine.scheduler.start();
    await fine.scheduler.decided('shop', 'prime', { by: 'U1', text: 'USER DECISION', card, from });
    const no = setup({ status: 'timeout', unfinished });
    no.scheduler.start();
    await no.scheduler.decided('shop', 'prime', {
      by: 'U1',
      text: 'USER DECISION',
      card: { ...card, declined: true },
      from,
    });
    expect(stopped).toHaveLength(2);
    await fine.scheduler.stop();
    await no.scheduler.stop();
  });

  it('streams into a dashboard message', async () => {
    const store = new Store(':memory:');
    const port = webChat(store).stream;
    const ts = await port.start('web-shop', '1.0');
    await port.append('web-shop', ts, [
      { type: 'plan_update', title: '⏳ Working…' },
      { type: 'task_update', id: 't1', title: 'Bash: curl', status: 'in_progress' },
      { type: 'markdown_text', text: 'Hello ' },
    ]);
    await port.append('web-shop', ts, [
      { type: 'task_update', id: 't1', title: 'Bash: curl', status: 'complete' },
      { type: 'markdown_text', text: 'world' },
    ]);
    await port.stop('web-shop', ts);
    const m = store.getWebMessage('web-shop', ts);
    expect(m?.text).toBe('Hello world');
    expect(m?.data).toMatchObject({ done: true, tasks: [{ id: 't1', status: 'complete' }] });
  });
});

describe('SessionManager with dashboard threads', () => {
  it('takes a message typed on the dashboard and answers there', async () => {
    const store = new Store(':memory:');
    const manager = new SessionManager({
      projects: [makeProject([])],
      host: testHost({ stateDir: tmpState() }),
      store,
      chat: webChat(store),
      log: quiet,
      env: { PATH: '/bin' },
      newSessionId: () => 'fresh',
      run: async () => ok('✅ Reminder set\n---\nfor 5pm'),
    });
    await manager.handle({ channel: 'web-shop', threadTs: '1.0', ts: '1.1', user: 'U1', text: 'remind me' });
    expect(
      store
        .webThread('web-shop', '1.0')
        .map((m) => m.text)
        .join('\n'),
    ).toContain('Reminder set');
  });
});

describe('session page', () => {
  it("shows the run's own reply as its result, never a learning turn's notes", async () => {
    const { sessionPage } = await import('../src/http/dashboard.js');
    const store = new Store(':memory:');
    const base = { project: 'shop', sessionId: 's1', status: 'ok' as const };
    store.recordRun({
      ...base,
      kind: 'job',
      jobId: 'prime',
      startedAt: 1,
      endedAt: 2,
      output: '✅ Prime is on',
    });
    store.recordRun({ ...base, kind: 'learn', startedAt: 3, endedAt: 4, output: 'SKILL.md: added a trap' });
    const run = store.latestSessionRun('s1');
    expect(run?.output).toBe('✅ Prime is on');
    const ctx = { projects: [], timeZone: 'UTC', agentName: 'Agent' };
    const html = sessionPage(
      ctx,
      undefined,
      's1',
      [{ kind: 'user', text: `Run the job\n${'x\n'.repeat(400)}` }],
      {
        run,
      },
    );
    expect(html).toContain('Result');
    expect(html).toContain('Prime is on');
    expect(html).not.toContain('added a trap');
    expect(html).toContain('The job’s instructions (');
  });
});

describe('dashboard markdown', () => {
  it('draws tables (short rules too) and the details rule', async () => {
    const { md } = await import('../src/http/dashboard.js');
    const html = md('✅ Done\n| # | Co |\n| :-- | --: |\n| 1 | **A** |\n---\nmore');
    expect(html).toContain('<table class="md"><thead><tr><th>#</th><th>Co</th></tr></thead>');
    expect(html).toContain('<td><b>A</b></td>');
    expect(html).toContain('<hr class="md">');
  });
});

describe('sessions list pages', () => {
  it('pages sessions newest first and filters jobs and chats in the query', () => {
    let t = 0;
    const store = new Store(':memory:', () => ++t);
    for (let i = 1; i <= 5; i++) {
      store.saveSession({
        threadKey: `C1:${i}`,
        project: 'shop',
        sessionId: `s${i}`,
        model: 'm',
        started: true,
      });
      store.recordRun({
        kind: i % 2 ? 'job' : 'chat',
        project: 'shop',
        jobId: i % 2 ? 'prime' : undefined,
        threadKey: `C1:${i}`,
        sessionId: `s${i}`,
        startedAt: i * 100,
        endedAt: i * 100 + 1,
        status: 'ok',
      });
    }
    expect(store.sessionsCount()).toBe(5);
    expect(store.sessionsOverview({ limit: 2 }).map((s) => s.sessionId)).toEqual(['s5', 's4']);
    expect(store.sessionsOverview({ limit: 2, offset: 4 }).map((s) => s.sessionId)).toEqual(['s1']);
    expect(store.sessionsCount({ kind: 'job' })).toBe(3);
    expect(store.sessionsOverview({ kind: 'chat' }).map((s) => s.sessionId)).toEqual(['s4', 's2']);
  });
});
