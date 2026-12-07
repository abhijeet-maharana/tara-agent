import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HostConfig, Project, RemoteMcpServer, SelfImprove } from '../src/config/schema.js';
import { startHttpServer } from '../src/http/server.js';
import type { RunOptions, RunOutcome } from '../src/runner/run.js';
import type { GateRunner } from '../src/scheduler/gate.js';
import { Scheduler } from '../src/scheduler/scheduler.js';
import { troubleReasons } from '../src/sessions/learn.js';
import { Threads } from '../src/sessions/threads.js';
import { type Item, Store } from '../src/store/store.js';
import { FakeChat, FakeStream, fakeChrome, TEST_STATE_DIR, testHost } from './fakes.js';

const host = testHost({ concurrency: 2, catchUpHours: 6, claude: { bin: 'claude', chatTimeoutMinutes: 20 } });

function makeProject(jobs: object[], env: object = {}, selfImprove: SelfImprove = 'off'): Project {
  const dir = mkdtempSync(path.join(tmpdir(), 'tara-sched-'));
  mkdirSync(path.join(dir, '.tara'));
  writeFileSync(path.join(dir, '.tara', 'jobs.json'), JSON.stringify({ env, jobs }));
  return {
    dir,
    config: {
      name: 'shop',
      permissionMode: 'bypassPermissions',
      chatModel: 'opus',
      allowedTools: [],
      billing: 'subscription',
      // Off by default here so run counts stay exact; the selfImprove tests turn it on.
      selfImprove,
    },
    systemPrompt: 'Project rules.',
  };
}

const ok = (text: string): RunOutcome => ({
  status: 'ok',
  text,
  sessionId: 'sid',
  model: 'claude-haiku-5-5',
  durationMs: 2000,
  toolCalls: 2,
  permissionDenials: [],
});

function setup(opts: {
  jobs: object[];
  env?: object;
  replies?: string[];
  now?: () => number;
  store?: Store;
  stream?: FakeStream;
  selfImprove?: SelfImprove;
  /** Tool calls that fail in the first run. */
  toolErrors?: number;
  /** How the first run ends, e.g. `aborted` for a run a person stopped. */
  firstStatus?: RunOutcome['status'];
  /** The session id the CLI reports (agy picks its own conversation id). */
  initSessionId?: string;
  chatSetup?: (chat: FakeChat) => void;
  /** The shared browser's DevTools address: tabs are closed after runs that hold its lock. */
  browserUrl?: string;
  /** Several browsers, each with its own lock (instead of `browserUrl`). */
  browsers?: HostConfig['browsers'];
  /** Called inside each model run, e.g. to open a browser tab. */
  during?: () => Promise<void>;
  /** The cost each model run reports, in call order (the session's running total, as the CLI does). */
  costs?: number[];
  /** How each model run ends, in call order, where it isn't a plain success (e.g. agy out of quota). */
  outcomes?: Array<Partial<RunOutcome> | undefined>;
  /** Runs job gates (default: the real one, `sh -c` here). */
  gate?: GateRunner;
  /** Whether a `requires` URL answers. */
  probe?: (url: string) => Promise<boolean>;
  /** The project's remote MCP servers (the Vault page's). */
  remoteMcpServers?: (project: string) => Record<string, RemoteMcpServer>;
}) {
  const chat = new FakeChat('ts');
  if (opts.stream) chat.stream = opts.stream;
  opts.chatSetup?.(chat);
  const store = opts.store ?? new Store(':memory:', opts.now);
  const calls: RunOptions[] = [];
  const callTimes: number[] = [];
  const replies = [...(opts.replies ?? [])];
  const project = makeProject(opts.jobs, opts.env, opts.selfImprove);
  const scheduler = new Scheduler({
    projects: [project],
    host: opts.browsers
      ? { ...host, browsers: opts.browsers }
      : opts.browserUrl
        ? {
            ...host,
            browsers: [{ cdpUrl: opts.browserUrl, lock: 'chrome', closeTabs: true, staleMinutes: 30 }],
          }
        : host,
    store,
    chat,
    log: { info() {}, warn() {}, error() {} },
    env: { PATH: '/bin', TARA_ADMIN_TOKEN: 'secret' },
    now: opts.now,
    newSessionId: () => 'sid',
    gate: opts.gate,
    probe: opts.probe,
    remoteMcpServers: opts.remoteMcpServers,
    run: async (o) => {
      calls.push(o);
      await opts.during?.();
      callTimes.push(Date.now());
      o.onEvent?.({ kind: 'init', sessionId: opts.initSessionId ?? 'sid', model: 'claude-haiku-5-5' });
      if (!o.prompt.includes('Reply with exactly NONE')) {
        o.onEvent?.({ kind: 'tool', id: 't1', name: 'Bash', status: 'Bash: curl' });
        o.onEvent?.({ kind: 'tool_result', id: 't1', isError: false });
      }
      if (calls.length === 1) {
        for (let i = 0; i < (opts.toolErrors ?? 0); i++) {
          o.onEvent?.({ kind: 'tool', id: `e${i}`, name: 'Bash', status: 'Bash: click' });
          o.onEvent?.({ kind: 'tool_result', id: `e${i}`, isError: true });
        }
      }
      const reply = replies.shift() ?? 'Headline\n---\nDetails here';
      o.onEvent?.({ kind: 'text_start' });
      o.onEvent?.({ kind: 'text', text: reply });
      if (calls.length === 1 && opts.firstStatus) return { ...ok(''), status: opts.firstStatus };
      const outcome = opts.outcomes?.[calls.length - 1];
      if (outcome) return { ...ok(''), ...outcome };
      const costUsd = opts.costs?.[calls.length - 1];
      return costUsd === undefined ? ok(reply) : { ...ok(reply), costUsd };
    },
  });
  return { chat, store, calls, callTimes, scheduler, project };
}

/** Lets the scheduled runs started so far (a slot fires on a timer) finish. */
async function pickUp(scheduler: Scheduler): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await scheduler.idle();
}

/** Everything a run showed: posts and edits, and its streamed reply and card titles. */
const shown = (chat: FakeChat) => [...chat.log, chat.stream.text(), ...chat.stream.titles()].join('\n');

const baseJob = {
  id: 'sla',
  name: 'SLA Report',
  cron: '0 * * * *',
  tz: 'UTC',
  skills: ['sla-report'],
  model: 'haiku',
};

describe('Scheduler', () => {
  it('says in the thread when a run crashes, instead of leaving ⏳ for good', async () => {
    const { chat, scheduler, store } = setup({
      jobs: [baseJob],
      during: async () => {
        throw new Error('EACCES: permission denied, mkdir /x');
      },
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    const last = chat.updates.at(-1)?.text ?? '';
    expect(last).toBe('*SLA Report* (run by U1) · ❌ crashed: EACCES: permission denied, mkdir /x');
    expect(chat.stream.titles().join('\n')).toContain('❌ crashed: EACCES');
    expect(store.lastJobRun('shop', 'sla')?.status).toBe('error');
    await scheduler.stop();
  });

  it('runs a job on demand: its skill section, a Run message, status and details in its thread', async () => {
    const { chat, calls, scheduler, store } = setup({
      jobs: [{ ...baseJob, timeoutMinutes: 20 }],
      env: { ROOT: '~/repo' },
    });
    scheduler.start();
    expect(scheduler.trigger('shop', 'sla', 'U1')).toBe('started');
    expect(scheduler.trigger('shop', 'sla', 'U1')).toBe('running');
    await scheduler.idle();

    const call = calls[0] as RunOptions;
    expect(call.prompt).toMatch(
      /^Run the job "SLA Report" \(`sla`\): do what the "## Job" section of the `sla-report` skill says/,
    );
    // The job's env (no tara-agent secret), and Bash may take as long as the job: the skill runs its scripts.
    expect(call.env.ROOT).toMatch(/\/repo$/);
    expect(call.env.TARA_ADMIN_TOKEN).toBeUndefined();
    expect(call.env.BASH_MAX_TIMEOUT_MS).toBe(String(20 * 60_000));
    expect(call.env.BASH_DEFAULT_TIMEOUT_MS).toBe(String(20 * 60_000));
    expect(call.args).toEqual(expect.arrayContaining(['--model', 'haiku', '--session-id', 'sid']));
    // No host effort set: the model's default applies.
    expect(call.args).not.toContain('--effort');
    expect(call.systemPrompt).toContain('unattended');
    expect(call.systemPrompt).toContain('Project rules.');
    // Its own scratch folder and the job's data folder, as env and as absolute paths in the prompt.
    expect(call.env.TARA_SCRATCH).toBe(`${TEST_STATE_DIR}/scratch/shop/sla-sid`);
    expect(call.env.TARA_JOB_DATA).toBe(`${TEST_STATE_DIR}/job-data/shop/sla`);
    // The run's thread, for a project server that makes a card for this run.
    expect(call.env.TARA_THREAD).toMatch(/^web-shop:.+/);
    expect(call.prompt).toContain(
      `- Scratch folder (\`$TARA_SCRATCH\`): ${TEST_STATE_DIR}/scratch/shop/sla-sid.`,
    );
    expect(call.prompt).toContain(
      `- Job data folder (\`$TARA_JOB_DATA\`): ${TEST_STATE_DIR}/job-data/shop/sla.`,
    );

    // The project gets only "Run SLA Report"; the status line and Claude's whole reply are in its thread.
    expect(chat.log[0]).toBe('post top ts1: Run SLA Report');
    expect(chat.log[1]).toBe('post ts1 ts2: ⏳ *SLA Report* (run by U1)');
    expect(chat.log.at(-1)).toMatch(/^update ts2: ✅ \*SLA Report\* \(run by U1\)/);
    expect(chat.stream.calls[0]).toBe('start ts1 → s1');
    expect(chat.stream.text()).toBe('Headline\n---\nDetails here');
    // Replies in the job thread resume the job's session.
    expect(store.getSession('web-shop:ts1')).toMatchObject({
      sessionId: 'sid',
      model: 'haiku',
      started: true,
    });
    expect(scheduler.list('shop')[0]).toMatchObject({ id: 'sla', lastStatus: 'ok', running: false });
    await scheduler.stop();
  });

  it('runs an agy job through agy and continues its conversation after a decision', async () => {
    const { calls, scheduler, store } = setup({
      jobs: [{ ...baseJob, harness: 'agy', model: 'gemini-x' }],
      initSessionId: 'conv-1',
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    const first = calls[0] as RunOptions;
    expect(first.harness).toBe('agy');
    expect(first.bin).toBe('agy');
    expect(first.args).toEqual(
      expect.arrayContaining(['--input-format', 'stream-json', '--model', 'gemini-x']),
    );
    // The project runs in bypassPermissions and the job has no rules of its own.
    expect(first.args).toContain('--dangerously-skip-permissions');
    expect(first.args).not.toContain('--session-id');
    expect(store.getSession('web-shop:ts1')).toMatchObject({
      sessionId: 'conv-1',
      harness: 'agy',
      started: true,
    });

    await scheduler.resume('shop', 'sla', { threadTs: 'ts1', text: 'USER DECISION: Fix it', by: 'U1' });
    const second = calls[1] as RunOptions;
    expect(second.harness).toBe('agy');
    expect(second.args).toEqual(expect.arrayContaining(['--conversation', 'conv-1']));
    expect(second.prompt).toBe('USER DECISION: Fix it');
    await scheduler.stop();
  });

  it('hands an approved card over to a fresh session on the handoff harness, and runs nothing for a decline', async () => {
    const { calls, scheduler, store } = setup({
      jobs: [
        {
          ...baseJob,
          harness: 'agy',
          model: 'gemini-x',
          handoff: { harness: 'claude', model: 'claude-opus-5-5' },
        },
      ],
      initSessionId: 'conv-1',
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    const scratch = (calls[0] as RunOptions).env.TARA_SCRATCH;

    // A declined card runs no model at all.
    const skip = {
      threadTs: 'ts1',
      text: 'USER DECISION on "Overflow": Skip',
      by: 'U1',
      card: { title: 'Overflow', body: 'Menu overflows.', declined: true },
    };
    expect(await scheduler.resume('shop', 'sla', skip)).toBe('silent');
    expect(calls).toHaveLength(1);

    // An approved one starts Claude with the card, the decision and the job's prompt, in the same scratch folder.
    await scheduler.resume('shop', 'sla', {
      threadTs: 'ts1',
      text: 'USER DECISION on "Footer": Fix it',
      by: 'U1',
      card: {
        title: 'Footer',
        body: 'WhatsApp button covers the footer.\nScreenshot: /s/ui-1.png',
        declined: false,
      },
    });
    const fix = calls[1] as RunOptions;
    expect(fix.harness).toBe('claude');
    expect(fix.bin).toBe('claude');
    expect(fix.args).toEqual(expect.arrayContaining(['--model', 'claude-opus-5-5', '--session-id', 'sid']));
    expect(fix.args).not.toContain('--resume');
    expect(fix.env.TARA_SCRATCH).toBe(scratch);
    expect(fix.prompt).toContain('ran on agy');
    expect(fix.prompt).toContain('### Footer\nWhatsApp button covers the footer.');
    expect(fix.prompt).toContain('## The decision\nUSER DECISION on "Footer": Fix it');
    expect(fix.prompt).toContain(
      '## The job\'s instructions\nRun the job "SLA Report" (`sla`): do what the "## Job" section of the `sla-report` skill says (in an older skill: "## Job: `sla`")',
    );
    expect(store.getSession('web-shop:ts1')).toMatchObject({
      harness: 'claude',
      model: 'claude-opus-5-5',
      started: true,
    });

    // The next approval resumes that Claude session, with its card since that session never saw it.
    await scheduler.resume('shop', 'sla', {
      threadTs: 'ts1',
      text: 'USER DECISION on "Menu": Fix it',
      by: 'U1',
      card: { title: 'Menu', body: 'Search overlaps the menu.', declined: false },
    });
    const next = calls[2] as RunOptions;
    expect(next.harness).toBe('claude');
    expect(next.args).toEqual(expect.arrayContaining(['--resume', 'conv-1']));
    expect(next.prompt).toBe(
      '## The card\n### Menu\nSearch overlaps the menu.\n\nUSER DECISION on "Menu": Fix it',
    );
    await scheduler.stop();
  });

  it('reruns a step on the fallback when agy is out of quota, and keeps the rest of the run there', async () => {
    const { calls, chat, scheduler, store } = setup({
      jobs: [
        {
          ...baseJob,
          harness: 'agy',
          model: 'gemini-x',
          fallback: { harness: 'claude', model: 'claude-opus-5-5' },
          handoff: { harness: 'claude', model: 'claude-opus-5-5' },
          steps: [{ name: 'Capture' }, { name: 'Review', model: 'gemini-y' }],
        },
      ],
      outcomes: [{ status: 'limit', error: 'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted' }],
      replies: ['', 'captured 40 pages', 'review: 2 findings', 'Headline\n---\nAll done'],
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    expect(calls.map((c) => c.harness)).toEqual(['agy', 'claude', 'claude', 'claude']);
    const [, capture, review, main] = calls as [RunOptions, RunOptions, RunOptions, RunOptions];
    // The rerun does the same step; a step's own model is for agy, so the fallback's model runs it.
    expect(capture.prompt).toContain('"### Step: Capture"');
    expect(capture.args).toEqual(expect.arrayContaining(['--model', 'claude-opus-5-5']));
    expect(review.args).toEqual(expect.arrayContaining(['--model', 'claude-opus-5-5']));
    expect(main.args).toEqual(expect.arrayContaining(['--model', 'claude-opus-5-5', '--session-id', 'sid']));
    expect(main.prompt).toContain('### Capture\ncaptured 40 pages');
    // Replies and approved cards continue that Claude session.
    expect(store.getSession('web-shop:ts1')).toMatchObject({ harness: 'claude', model: 'claude-opus-5-5' });
    expect(shown(chat)).toContain(
      '↪️ Step "Capture" ran on claude (claude-opus-5-5): agy was unavailable (RESOURCE_EXHAUSTED (code 429)',
    );
    expect(scheduler.list('shop')[0]).toMatchObject({ lastStatus: 'ok' });
    await scheduler.stop();
  });

  it('reruns the main session on the fallback when agy has no capacity, but not for its own errors', async () => {
    const job = {
      ...baseJob,
      harness: 'agy',
      model: 'gemini-x',
      fallback: { harness: 'claude', model: 'claude-opus-5-5' },
    };
    const busy = setup({
      jobs: [job],
      initSessionId: 'conv-1',
      outcomes: [{ status: 'error', error: '503 UNAVAILABLE: The model is overloaded' }],
    });
    busy.scheduler.start();
    busy.scheduler.trigger('shop', 'sla', 'U1');
    await busy.scheduler.idle();
    expect(busy.calls.map((c) => c.harness)).toEqual(['agy', 'claude']);
    // The rerun is a fresh session in the same scratch folder.
    expect(busy.calls[1]?.env.TARA_SCRATCH).toBe(busy.calls[0]?.env.TARA_SCRATCH);
    expect(busy.calls[1]?.args).not.toContain('--resume');
    expect(busy.store.getSession('web-shop:ts1')).toMatchObject({
      harness: 'claude',
      model: 'claude-opus-5-5',
    });
    expect(shown(busy.chat)).toContain('↪️ The run ran on claude (claude-opus-5-5): agy was unavailable');
    expect(busy.scheduler.list('shop')[0]).toMatchObject({ lastStatus: 'ok' });
    await busy.scheduler.stop();

    const broken = setup({
      jobs: [job],
      outcomes: [{ status: 'error', error: 'page.goto: net::ERR_NAME_NOT_RESOLVED' }],
    });
    broken.scheduler.start();
    broken.scheduler.trigger('shop', 'sla', 'U1');
    await broken.scheduler.idle();
    expect(broken.calls).toHaveLength(1);
    expect(broken.scheduler.list('shop')[0]).toMatchObject({ lastStatus: 'error' });
    await broken.scheduler.stop();
  });

  it('runs steps in their own sessions before the main prompt, with the job MCP servers', async () => {
    const { calls, scheduler } = setup({
      jobs: [
        {
          ...baseJob,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal ${VAR} placeholder, expanded by tara-agent
          mcpServers: { browser: { command: 'npx', args: ['mcp', '--workspace=${TARA_SCRATCH}/shots'] } },
          steps: [{ name: 'Home' }, { name: 'Cart', skill: 'cart-test', timeoutMinutes: 5, model: 'sonnet' }],
        },
      ],
      replies: ['home: 1 finding', 'cart: fine', 'Headline\n---\nAll steps done'],
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    expect(calls).toHaveLength(3);
    const [home, cart, main] = calls as [RunOptions, RunOptions, RunOptions];
    expect(home.prompt).toMatch(
      /^This is the step "Home" of the job "SLA Report" \(`sla`\)\. Load the `sla-report` skill[\s\S]*do only the "### Step: Home" part[\s\S]*\n\nYour folders:/,
    );
    expect(cart.prompt).toContain('Load the `cart-test` skill');
    expect(home.systemPrompt).toContain('one step of a scheduled job');
    expect(home.mcpServers).toEqual({
      browser: {
        command: 'npx',
        args: ['mcp', `--workspace=${TEST_STATE_DIR}/scratch/shop/sla-sid/shots`],
        env: {},
      },
    });
    expect(cart.timeoutMs).toBe(5 * 60_000);
    expect(home.args).toEqual(expect.arrayContaining(['--model', 'haiku']));
    expect(cart.args).toEqual(expect.arrayContaining(['--model', 'sonnet']));
    expect(main.prompt).toMatch(
      /## Step Output[\s\S]*### Home\nhome: 1 finding[\s\S]*### Cart\ncart: fine[\s\S]*Its "### Step" parts were done by the sessions before you/,
    );
    expect(main.mcpServers).toEqual(home.mcpServers);
    await scheduler.stop();
  });

  it("gives every session the project's remote MCP servers; the job's own server wins a name clash", async () => {
    const { calls, scheduler } = setup({
      jobs: [
        {
          ...baseJob,
          mcpServers: { browser: { command: 'npx', args: ['mcp'] } },
          steps: [{ name: 'Home' }],
        },
      ],
      replies: ['home: fine', 'Headline\n---\nDone'],
      remoteMcpServers: (project): Record<string, RemoteMcpServer> =>
        project === 'shop'
          ? {
              tracker: { type: 'http', url: 'https://mcp.example.com/mcp' },
              browser: { type: 'http', url: 'https://other.example.com/' },
            }
          : {},
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    const [step, main] = calls as [RunOptions, RunOptions];
    const want = {
      tracker: { type: 'http', url: 'https://mcp.example.com/mcp' },
      browser: { command: 'npx', args: ['mcp'], env: {} },
    };
    expect(step.mcpServers).toEqual(want);
    expect(main.mcpServers).toEqual(want);
    await scheduler.stop();
  });

  it("runs a job, its steps and its learning turn at the job's own effort", async () => {
    const { calls, scheduler } = setup({
      jobs: [{ ...baseJob, effort: 'max', steps: [{ name: 'Home' }, { name: 'Cart', effort: 'low' }] }],
      // A failed run gets a learning turn.
      replies: ['home: fine', 'cart: fine', '❌ Broken', 'No lesson'],
      selfImprove: 'trouble',
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    const effortOf = (c?: RunOptions) => c?.args[c.args.indexOf('--effort') + 1];
    expect(calls.map(effortOf)).toEqual(['max', 'low', 'max', 'max']);
    expect(scheduler.effort('shop', 'sla')).toBe('max');
    await scheduler.stop();
  });

  it('keeps its own Run thread and session when the model replies nothing', async () => {
    const { chat, scheduler, store } = setup({ jobs: [baseJob], replies: [''] });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    expect(chat.deleted).toEqual([]);
    expect(
      chat.log.some((l) => l.startsWith('update ts2: 🔇 *SLA Report*') && l.endsWith('· nothing to report')),
    ).toBe(true);
    // The thread says so in words: it is never left without a reply.
    expect(chat.stream.text()).toMatch(/🔇 Claude finished without a written reply · /);
    expect(store.getSession('web-shop:ts1')).toBeDefined();
    await scheduler.stop();
  });

  it('marks replies that start with ❌ as failed', async () => {
    const { chat, scheduler } = setup({ jobs: [baseJob], replies: ['❌ Portal login expired'] });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    expect(chat.log.some((l) => /^update ts2: ❌ \*SLA Report\*/.test(l))).toBe(true);
    // The reason is in Claude's reply, streamed once in the thread (not repeated on the status line).
    expect(chat.log.filter((l) => l.includes('Portal login expired'))).toEqual([]);
    expect(chat.stream.text()).toMatch(/^❌ Portal login expired\n/);
    expect(scheduler.list('shop')[0]?.lastStatus).toBe('failed');
    await scheduler.stop();
  });

  describe('selfImprove', () => {
    it('resumes a failed run once to fix its skill, reports the change, and keeps it out of job history', async () => {
      const { chat, calls, scheduler, store } = setup({
        jobs: [baseJob],
        selfImprove: 'trouble',
        replies: ['❌ Save button not found', '.claude/skills/sla/SKILL.md: new Save selector'],
      });
      scheduler.start();
      scheduler.trigger('shop', 'sla', 'U1');
      await scheduler.idle();

      expect(calls).toHaveLength(2);
      const [job, learn] = calls as [RunOptions, RunOptions];
      expect(learn.args).toEqual(expect.arrayContaining(['--resume', 'sid', '--model', 'haiku']));
      expect(learn.args).not.toContain('--mcp-config');
      // Same system prompt as the job, so the cached prompt is reused.
      const sys = (o: RunOptions) => o.systemPrompt;
      expect(sys(learn)).toBe(sys(job));
      expect(learn.prompt).toContain('it reported a failure: Save button not found');
      expect(learn.prompt).toContain('Reply with exactly NONE');
      expect(chat.log.at(-1)).toBe(
        'post ts1 ts3: 🔧 *SLA Report* learned from this run (it reported a failure: Save button not found):\n.claude/skills/sla/SKILL.md: new Save selector',
      );
      expect(store.jobRuns('shop', 'sla', 10).map((r) => r.status)).toEqual(['failed']);
      expect(store.runsSince(0).map((r) => r.kind)).toEqual(['job', 'learn']);
      expect(scheduler.list('shop')[0]?.lastStatus).toBe('failed');
      await scheduler.stop();
    });

    it('looks back after a clean run in always mode, and reports a change without reasons', async () => {
      const { chat, calls, scheduler, store } = setup({
        jobs: [baseJob],
        selfImprove: 'always',
        replies: ['Headline\n---\nDetails', '.claude/skills/sla/SKILL.md: export button moved to the menu'],
      });
      scheduler.start();
      scheduler.trigger('shop', 'sla', 'U1');
      await scheduler.idle();
      expect(calls).toHaveLength(2);
      expect(calls[1]?.prompt).toContain('This run is done. Before you stop, look back');
      expect(calls[1]?.prompt).toContain('Reply with exactly NONE');
      expect(chat.log.at(-1)).toMatch(/🔧 \*SLA Report\* learned from this run:\n\.claude/);
      expect(store.jobRuns('shop', 'sla', 10).map((r) => r.status)).toEqual(['ok']);
      await scheduler.stop();
    });

    it('lets a job override the project mode', async () => {
      const { calls, scheduler } = setup({
        jobs: [{ ...baseJob, selfImprove: 'trouble' }],
        selfImprove: 'always',
      });
      scheduler.start();
      scheduler.trigger('shop', 'sla', 'U1');
      await scheduler.idle();
      expect(calls).toHaveLength(1);
      await scheduler.stop();
    });

    it('costs nothing extra for a clean run in trouble mode, and posts nothing when there is nothing to change', async () => {
      const clean = setup({ jobs: [baseJob], selfImprove: 'trouble' });
      clean.scheduler.start();
      clean.scheduler.trigger('shop', 'sla', 'U1');
      await clean.scheduler.idle();
      expect(clean.calls).toHaveLength(1);
      await clean.scheduler.stop();

      const none = setup({
        jobs: [baseJob],
        selfImprove: 'trouble',
        replies: ['❌ Portal down', 'NONE'],
      });
      none.scheduler.start();
      none.scheduler.trigger('shop', 'sla', 'U1');
      await none.scheduler.idle();
      expect(none.calls).toHaveLength(2);
      expect(none.chat.log.some((l) => l.includes('🔧'))).toBe(false);
      await none.scheduler.stop();
    });

    it('counts tool errors as trouble only when there are many, and a good share of the calls', () => {
      const run = (toolCalls: number) => ({ ...ok('done'), toolCalls });
      expect(troubleReasons(run(10), 2)).toEqual([]); // a grep that found nothing, twice: normal work
      expect(troubleReasons(run(40), 6)).toEqual([]); // 15% of a long run
      expect(troubleReasons(run(12), 5)).toEqual(['5 of 12 tool calls returned errors']);
      expect(troubleReasons({ ...run(40), status: 'timeout' }, 0)[0]).toMatch(/timed out/);
    });

    it('learns from tool errors in a silent run, with the note in its kept thread', async () => {
      const { chat, calls, scheduler } = setup({
        jobs: [baseJob],
        selfImprove: 'trouble',
        toolErrors: 5,
        replies: ['', 'SKILL.md: dismiss the cookie banner first'],
      });
      scheduler.start();
      scheduler.trigger('shop', 'sla', 'U1');
      await scheduler.idle();
      expect(calls[1]?.prompt).toContain('5 of 5 tool calls returned errors');
      expect(calls).toHaveLength(2);
      // Stopped like the run: "stop" in its thread, or tara-agent stopping.
      expect(calls[1]?.signal).toBe(calls[0]?.signal);
      // A silent run keeps its thread, so the lesson's note goes there.
      expect(chat.log.some((l) => l.startsWith('post ts1') && l.includes('🔧'))).toBe(true);
      await scheduler.stop();
    });

    it("gives each step's session its own learning turn, scoped to that step", async () => {
      const { chat, calls, scheduler } = setup({
        jobs: [{ ...baseJob, steps: [{ name: 'Home' }, { name: 'Cart' }] }],
        selfImprove: 'always',
        replies: [
          'home: fine',
          'cart: fine',
          'Headline\n---\nDone',
          'NONE',
          'SKILL.md: read the shots 6 at a time',
          'NONE',
        ],
      });
      scheduler.start();
      scheduler.trigger('shop', 'sla', 'U1');
      await scheduler.idle();
      expect(calls).toHaveLength(6);
      const [home, , main, mainLearn, homeLearn, cartLearn] = calls as RunOptions[];
      expect(mainLearn?.prompt).toContain('This run is done.');
      expect(mainLearn?.systemPrompt).toBe(main?.systemPrompt);
      expect(homeLearn?.prompt).toContain('This step is done.');
      expect(homeLearn?.prompt).toContain('only this step\'s part of the skill (its "### Step: Home" part');
      expect(homeLearn?.args).toEqual(expect.arrayContaining(['--resume', 'sid']));
      // Same system prompt as the step, so its cached prompt is reused.
      expect(homeLearn?.systemPrompt).toBe(home?.systemPrompt);
      expect(cartLearn?.prompt).toContain('"### Step: Cart"');
      expect(chat.log.at(-1)).toBe(
        'post ts1 ts3: 🔧 *SLA Report* · step "Home" learned from this run:\nSKILL.md: read the shots 6 at a time',
      );
      await scheduler.stop();
    });

    it("counts the steps' cost in the job's run and shows the run's numbers to the learning turn", async () => {
      const { calls, scheduler, store } = setup({
        jobs: [{ ...baseJob, steps: [{ name: 'Home' }, { name: 'Cart' }] }],
        selfImprove: 'trouble',
        // Home, Cart, the main session, then the main session's learning turn.
        costs: [0.5, 0.25, 1, 1.1],
        replies: ['home: fine', 'cart: fine', '❌ Broken', 'NONE'],
      });
      scheduler.start();
      scheduler.trigger('shop', 'sla', 'U1');
      await scheduler.idle();
      expect(store.jobRuns('shop', 'sla', 10).map((r) => r.costUsd)).toEqual([1.75]);
      const learn = calls[3] as RunOptions;
      expect(learn.prompt).toContain('What this session used: $1.00 at API prices');
      expect(learn.prompt).toContain('The whole job run (all its steps and the report): $1.75 at API prices');
      expect(learn.prompt).toContain('Never save cost by checking less');
      // The learning turn is stored with its own share, not the session's running total.
      expect(store.runsSince(0).find((r) => r.kind === 'learn')?.costUsd).toBeCloseTo(0.1);
      await scheduler.stop();
    });

    it("calls out a run that cost well over the job's usual", async () => {
      const store = new Store(':memory:');
      const now = Date.now();
      for (const [i, cost] of [0.5, 0.4, 0.6].entries())
        store.recordRun({
          kind: 'job',
          project: 'shop',
          jobId: 'sla',
          threadKey: `web-shop:old${i}`,
          startedAt: now - (i + 1) * 86_400_000,
          endedAt: now - (i + 1) * 86_400_000 + 600_000,
          status: 'ok',
          costUsd: cost,
        });
      const { calls, scheduler } = setup({
        jobs: [baseJob],
        store,
        selfImprove: 'always',
        costs: [2],
        replies: ['Headline\n---\nDone', 'NONE'],
      });
      scheduler.start();
      scheduler.trigger('shop', 'sla', 'U1');
      await scheduler.idle();
      const learn = calls[1] as RunOptions;
      expect(learn.prompt).toContain("This job's usual run: $0.50 and 10 min (median of the last 3 runs).");
      expect(learn.prompt).toContain('This run cost 4.0× the usual. Find what made it expensive');
      await scheduler.stop();
    });

    it('stays off when the project turns it off', async () => {
      const { calls, scheduler } = setup({ jobs: [baseJob], replies: ['❌ Broken'] });
      scheduler.start();
      scheduler.trigger('shop', 'sla', 'U1');
      await scheduler.idle();
      expect(calls).toHaveLength(1);
      await scheduler.stop();
    });
  });

  it('catches up a missed slot once, but never for a job first seen after that slot', async () => {
    let now = Date.parse('2026-10-25T10:20:00Z');
    const store = new Store(':memory:', () => now);
    const job = { ...baseJob, cron: '0 * * * *' };

    // First start at 10:20: job is new, so the 10:00 slot is not caught up.
    const first = setup({ jobs: [job], store, now: () => now });
    first.scheduler.start();
    await first.scheduler.idle();
    expect(first.calls).toHaveLength(0);
    await first.scheduler.stop();

    // Down until 12:30: the 12:00 slot is missed and caught up once.
    now = Date.parse('2026-10-25T12:30:00Z');
    const second = setup({ jobs: [job], store, now: () => now });
    second.scheduler.start();
    await pickUp(second.scheduler);
    expect(second.calls).toHaveLength(1);
    expect(second.chat.log[0]).toBe('post top ts1: Run SLA Report');
    // The trigger message is the run's status line; the run itself is in its thread.
    expect(second.chat.log[1]).toBe('post ts1 ts2: ⏳ *SLA Report* (catch-up)');
    await second.scheduler.stop();

    // A restart in the same hour doesn't run it again: the slot is claimed.
    const third = setup({ jobs: [job], store, now: () => now });
    third.scheduler.start();
    await pickUp(third.scheduler);
    expect(third.calls).toHaveLength(0);
    expect(third.chat.posts).toHaveLength(0);
    await third.scheduler.stop();
  });

  it('skips catch-up when disabled for the job', async () => {
    let now = Date.parse('2026-10-25T10:20:00Z');
    const store = new Store(':memory:', () => now);
    const job = { ...baseJob, catchUp: false };
    const a = setup({ jobs: [job], store, now: () => now });
    a.scheduler.start();
    await a.scheduler.stop();
    now = Date.parse('2026-10-25T12:30:00Z');
    const b = setup({ jobs: [job], store, now: () => now });
    b.scheduler.start();
    await b.scheduler.idle();
    expect(b.calls).toHaveLength(0);
    await b.scheduler.stop();
  });

  it('fires on the real clock and claims each slot once', async () => {
    const { calls, callTimes, scheduler, store } = setup({
      jobs: [{ ...baseJob, cron: '*/2 * * * * *' }],
    });
    scheduler.start();
    await new Promise((r) => setTimeout(r, 2_600));
    await pickUp(scheduler);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const slot = Math.floor((callTimes[0] as number) / 2_000) * 2_000;
    expect(store.claimSlot('shop:sla', slot)).toBe(false);
    await scheduler.stop();
  });

  it('lists jobs by next run and does not schedule disabled ones', async () => {
    const { scheduler } = setup({
      jobs: [
        { ...baseJob, id: 'later', cron: '0 0 1 1 *' },
        { ...baseJob, id: 'soon', cron: '* * * * *' },
        { ...baseJob, id: 'off', enabled: false },
      ],
    });
    scheduler.start();
    const list = scheduler.list('shop');
    expect(list.map((j) => j.id)).toEqual(['soon', 'later', 'off']);
    expect(list[2]).toMatchObject({ enabled: false, nextRun: undefined });
    expect(scheduler.trigger('shop', 'nope', 'U1')).toBe('unknown');
    await scheduler.stop();
  });

  it('pauses and resumes a job by flipping enabled in the jobs file, effective at once', async () => {
    const { scheduler, project } = setup({ jobs: [baseJob, { ...baseJob, id: 'other' }] });
    const file = path.join(project.dir, '.tara', 'jobs.json');
    const original = `${JSON.stringify({ tz: 'UTC', jobs: [baseJob, { ...baseJob, id: 'other' }] }, null, 2)}\n`;
    writeFileSync(file, original);
    scheduler.start();

    expect(scheduler.setEnabled('shop', 'sla', false)).toBe('ok');
    expect(scheduler.list('shop').find((j) => j.id === 'sla')).toMatchObject({
      enabled: false,
      nextRun: undefined,
    });
    const paused = readFileSync(file, 'utf8');
    expect(JSON.parse(paused).jobs[0].enabled).toBe(false);
    expect(JSON.parse(paused).jobs[1].enabled).toBeUndefined();
    expect(paused.replace(/,\n {6}"enabled": false/, '')).toBe(original);

    expect(scheduler.setEnabled('shop', 'sla', true)).toBe('ok');
    expect(scheduler.list('shop').find((j) => j.id === 'sla')?.nextRun).toBeInstanceOf(Date);
    // Resuming drops the key again, so a pause + resume leaves the file exactly as it was.
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(scheduler.setEnabled('shop', 'nope', false)).toBe('unknown');
    expect(scheduler.setEnabled('elsewhere', 'sla', false)).toBe('unknown');
    await scheduler.stop();
  });

  it('pauses and resumes a job written in the skill form, which has no id key', async () => {
    const skillJob = { skill: 'sla-report', cron: '0 * * * *', tz: 'UTC', model: 'haiku' };
    const { scheduler, project } = setup({ jobs: [skillJob] });
    const file = path.join(project.dir, '.tara', 'jobs.json');
    scheduler.start();
    expect(scheduler.setEnabled('shop', 'sla-report', false)).toBe('ok');
    expect(JSON.parse(readFileSync(file, 'utf8')).jobs[0]).toEqual({ ...skillJob, enabled: false });
    expect(scheduler.list('shop')[0]).toMatchObject({ id: 'sla-report', enabled: false });
    expect(scheduler.setDuration('shop', 'sla-report', 7)).toBe('ok');
    expect(scheduler.setEnabled('shop', 'sla-report', true)).toBe('ok');
    expect(JSON.parse(readFileSync(file, 'utf8')).jobs[0]).toEqual({ ...skillJob, durationMinutes: 7 });
    await scheduler.stop();
  });

  it('closes a slot when its run is recorded, before the learning turn', async () => {
    let now = Date.parse('2026-10-25T10:20:00Z');
    const store = new Store(':memory:', () => now);
    const a = setup({ jobs: [baseJob], store, now: () => now });
    a.scheduler.start();
    await a.scheduler.stop();
    now = Date.parse('2026-10-25T11:30:00Z');
    const claim = () => store.slotClaim('shop:sla', Date.parse('2026-10-25T11:00:00Z'))?.status ?? 'none';
    const seen: string[] = [];
    const b = setup({
      jobs: [baseJob],
      store,
      now: () => now,
      selfImprove: 'trouble',
      replies: ['❌ Broken', 'No lesson'],
      during: async () => {
        seen.push(claim());
      },
    });
    b.scheduler.start();
    await pickUp(b.scheduler);
    expect(b.calls).toHaveLength(2);
    // A crash during the learning turn would otherwise leave the slot `running`, and run the job again.
    expect(seen).toEqual(['running', 'failed']);
    await b.scheduler.stop();
  });

  it('holds scheduled runs while the usage limit is reached, then runs the latest held slot once', async () => {
    let now = Date.parse('2026-10-25T10:20:00Z');
    const store = new Store(':memory:', () => now);
    const a = setup({ jobs: [baseJob], store, now: () => now });
    a.scheduler.start();
    await a.scheduler.stop();
    now = Date.parse('2026-10-25T11:30:00Z');
    const b = setup({
      jobs: [baseJob],
      store,
      now: () => now,
      outcomes: [{ status: 'limit', error: "You've hit your limit · resets 2pm (UTC)" }],
    });
    b.scheduler.start();
    await pickUp(b.scheduler);
    expect(b.calls).toHaveLength(1);
    expect(b.scheduler.holds.heldUntil('claude')).toBe(Date.parse('2026-10-25T14:00:00Z'));

    // The 12:00 slot comes while the limit holds: kept, no run that would only fail.
    now = Date.parse('2026-10-25T12:00:00Z');
    // biome-ignore lint/suspicious/noExplicitAny: firing one slot directly
    const sched = b.scheduler as any;
    const entry = sched.entries.get('shop:sla');
    expect(sched.fire(entry.scheduled, now, 'schedule')).toBe(false);
    expect(store.slotClaim('shop:sla', now)?.status).toBe('held');
    expect(b.calls).toHaveLength(1);
    expect(b.scheduler.enabled('shop', 'sla')).toBe(false); // queue items wait too

    // After the reset, only the latest held slot runs.
    now = Date.parse('2026-10-25T14:01:00Z');
    expect(sched.holds.ended()).toEqual(['claude']);
    b.scheduler.retryHeld('claude');
    await pickUp(b.scheduler);
    expect(b.calls).toHaveLength(2);
    expect(store.slotClaim('shop:sla', Date.parse('2026-10-25T12:00:00Z'))?.status).not.toBe('held');
    expect(store.slotClaim('shop:sla', Date.parse('2026-10-25T11:00:00Z'))?.status).toBe('limit');
    await b.scheduler.stop();
  });

  it('continues a slot the usage limit cut short after it did some work, in its own session', async () => {
    let now = Date.parse('2026-10-25T10:20:00Z');
    const store = new Store(':memory:', () => now);
    const a = setup({ jobs: [baseJob], store, now: () => now });
    a.scheduler.start();
    await a.scheduler.stop();
    now = Date.parse('2026-10-25T11:30:00Z');
    const b = setup({
      jobs: [baseJob],
      store,
      now: () => now,
      outcomes: [{ status: 'limit', error: "You've hit your limit · resets 2pm (UTC)" }],
    });
    b.scheduler.start();
    await pickUp(b.scheduler);
    const slot = Date.parse('2026-10-25T11:00:00Z');
    // It ran a tool call before the limit: maybe sent something, so not run again from scratch.
    expect(store.slotClaim('shop:sla', slot)).toMatchObject({
      status: 'limit',
      worked: true,
      threadKey: expect.stringMatching(/^web-shop:/),
    });

    now = Date.parse('2026-10-25T14:01:00Z');
    b.scheduler.retryHeld('claude');
    await pickUp(b.scheduler);
    expect(b.calls).toHaveLength(2);
    const next = b.calls[1] as RunOptions;
    expect(next.args).toEqual(expect.arrayContaining(['--resume', 'sid']));
    expect(next.prompt).toContain('Your run was stopped partway: the usage limit stopped it.');
    expect(next.prompt).toContain(
      "check what is already done (sent, posted, saved, changed) and don't do it again",
    );
    expect(next.label?.thread).toEqual(b.calls[0]?.label?.thread);
    expect(shown(b.chat)).toContain('(continuing where it stopped)');
    expect(store.slotClaim('shop:sla', slot)?.status).toBe('ok');
    await b.scheduler.stop();
  });

  it("after a restart, continues a run its process left mid-work, or says why it can't", async () => {
    let now = Date.parse('2026-10-25T10:20:00Z');
    const store = new Store(':memory:', () => now);
    const a = setup({ jobs: [baseJob], store, now: () => now });
    a.scheduler.start();
    await a.scheduler.stop();
    // The 11:00 run started work, then its process died: the claim is left `running`.
    const slot = Date.parse('2026-10-25T11:00:00Z');
    now = slot + 60_000;
    store.claimSlot('shop:sla', slot);
    store.noteSlot('shop:sla', slot, { threadKey: 'web-shop:t9' });
    store.noteSlot('shop:sla', slot, { worked: true });
    store.saveSession({
      threadKey: 'web-shop:t9',
      project: 'shop',
      sessionId: 'old',
      model: 'haiku',
      started: true,
    });

    now = Date.parse('2026-10-25T11:30:00Z');
    const b = setup({ jobs: [baseJob], store, now: () => now });
    b.scheduler.start();
    await pickUp(b.scheduler);
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0]?.args).toEqual(expect.arrayContaining(['--resume', 'old']));
    expect(b.calls[0]?.prompt).toContain('tara-agent stopped (a crash or a restart)');
    expect(store.slotClaim('shop:sla', slot)?.status).toBe('ok');
    await b.scheduler.stop();

    // No session to continue (it died before the CLI started one): not run again, and its thread says so.
    store.claimSlot('shop:sla', slot + 3_600_000, 0);
    store.noteSlot('shop:sla', slot + 3_600_000, { threadKey: 'web-shop:t10', worked: true });
    now = Date.parse('2026-10-25T12:30:00Z');
    const c = setup({ jobs: [baseJob], store, now: () => now });
    c.scheduler.start();
    await pickUp(c.scheduler);
    expect(c.calls).toHaveLength(0);
    expect(store.slotClaim('shop:sla', slot + 3_600_000)?.status).toBe('interrupted');
    expect(c.chat.posts.map((p) => p.text).join('\n')).toContain(
      "*SLA Report* stopped partway (tara-agent stopped (a crash or a restart)) and can't continue its session",
    );
    await c.scheduler.stop();
  });

  it('keeps a decision for a job in the store until acted on, and acts on one a restart left', async () => {
    const { chat, calls, scheduler, store } = setup({ jobs: [baseJob] });
    scheduler.start();
    store.saveSession({
      threadKey: 'web-shop:t5',
      project: 'shop',
      sessionId: 'old',
      model: 'haiku',
      started: true,
    });
    const send = { threadTs: 't5', text: 'USER DECISION on "Send": Approve', by: 'U1' };
    // Waiting: in the store, and the drain waits for it.
    const waiting = scheduler.resume('shop', 'sla', send);
    expect(scheduler.decisionsPending).toBe(1);
    expect(store.jobDecisions()).toHaveLength(1);
    await waiting;
    expect(scheduler.decisionsPending).toBe(0);
    expect(store.jobDecisions()).toEqual([]);

    // Left by a restart: one still waiting is acted on; one whose run had started is not run again.
    store.addJobDecision('shop', 'sla', send);
    const post = store.addJobDecision('shop', 'sla', {
      threadTs: 't6',
      text: 'USER DECISION on "Post": Approve',
      by: 'U1',
    });
    store.startJobDecision(post);
    await scheduler.recoverDecisions();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args).toEqual(expect.arrayContaining(['--resume', 'old']));
    expect(calls[1]?.prompt).toBe('USER DECISION on "Send": Approve');
    expect(chat.posts.map((p) => p.text).join('\n')).toContain(
      'tara-agent restarted while this run was acting on your decision (USER DECISION on "Post": Approve)',
    );
    expect(store.jobDecisions()).toEqual([]);
    await scheduler.stop();
  });

  it('runs no model when the gate finds nothing to do: scheduled quietly, Run now says so', async () => {
    // A missed slot, caught up through its Slack trigger: a scheduled run.
    const { chat, calls, scheduler, store } = missedSlot({}, { gate: 'true' });
    await pickUp(scheduler);
    expect(calls).toHaveLength(0);
    expect(chat.posts.filter((p) => p.text.includes('Nothing to do'))).toHaveLength(0);
    expect(store.lastJobRun('shop', 'sla')).toMatchObject({ status: 'skipped', costUsd: 0 });
    expect(scheduler.list('shop')[0]).toMatchObject({ lastStatus: 'skipped' });

    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    expect(calls).toHaveLength(0);
    expect(chat.posts.at(-1)?.text).toContain('✅ Nothing to do: the gate found no work');
    await scheduler.stop();
  });

  it('takes one `Skipping` line from the gate as nothing to do, with that line as the reason', async () => {
    const { calls, scheduler, store } = setup({
      jobs: [{ ...baseJob, gate: 'echo "Skipping: no new mail since 08:58"' }],
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    expect(calls).toHaveLength(0);
    expect(store.lastJobRun('shop', 'sla')).toMatchObject({
      status: 'skipped',
      output: '✅ Skipping: no new mail since 08:58',
    });
    // A Skipping line followed by more is work: the model runs.
    const more = setup({ jobs: [{ ...baseJob, gate: 'echo "Skipping one"; echo "but 2 new leads"' }] });
    more.scheduler.start();
    more.scheduler.trigger('shop', 'sla', 'U1');
    await more.scheduler.idle();
    expect(more.calls).toHaveLength(1);
    await scheduler.stop();
    await more.scheduler.stop();
  });

  it("gives the model the gate's output, and a failing gate's error to fix or report", async () => {
    const { calls, scheduler, store } = setup({
      jobs: [{ ...baseJob, gate: 'echo "2 new leads"; echo "lead-a"' }],
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    expect(calls).toHaveLength(1);
    const prompt = calls[0]?.prompt ?? '';
    expect(prompt).toContain('## Gate output');
    expect(prompt).toContain("don't run the gate again");
    expect(prompt).toContain('2 new leads\nlead-a');
    // Before the job's own instructions.
    expect(prompt.indexOf('## Gate output')).toBeLessThan(prompt.indexOf('Run the job'));
    // Kept on the run, for the dashboard.
    expect(store.lastJobRun('shop', 'sla')?.scriptOutput).toBe('2 new leads\nlead-a');

    const broken = setup({ jobs: [{ ...baseJob, gate: 'echo nope >&2; exit 3' }] });
    broken.scheduler.start();
    broken.scheduler.trigger('shop', 'sla', 'U1');
    await broken.scheduler.idle();
    expect(broken.calls[0]?.prompt).toContain('exited with code 3');
    expect(broken.calls[0]?.prompt).toContain('nope');
    expect(broken.store.lastJobRun('shop', 'sla')?.scriptOutput).toBe(
      '[the gate exited with code 3]\n\nnope',
    );
    await scheduler.stop();
    await broken.scheduler.stop();
  });

  it('blocks a run whose required service is down: no model, one notice per streak, queue items wait', async () => {
    let up = false;
    const { chat, calls, scheduler, store } = missedSlot(
      { probe: async () => up },
      { requires: ['http://127.0.0.1:9/health'] },
    );
    await pickUp(scheduler);
    expect(calls).toHaveLength(0);
    expect(store.lastJobRun('shop', 'sla')).toMatchObject({
      status: 'blocked',
      error: 'Blocked, not answering: http://127.0.0.1:9/health',
    });
    const notices = () => chat.posts.filter((p) => p.text.includes('⛔ Blocked')).length;
    expect(notices()).toBe(1);

    // Blocked again: no second notice. A queue's item goes back to wait, not failed.
    const item = store.proposeItem({
      project: 'shop',
      kind: 'post',
      mode: 'queue',
      title: 'A post',
      queue: 'q',
      options: ['Approve'],
    });
    store.decideItem(item.id, { status: 'approved', decision: 'Approve', by: 'U1' });
    store.startItems([item.id]);
    await scheduler.runQueue('shop', 'sla', 'q', [store.getItem(item.id) as Item]);
    expect(notices()).toBe(1);
    expect(store.getItem(item.id)).toMatchObject({ status: 'approved' });
    expect(store.getItem(item.id)?.result).toContain('Waiting: not answering');

    up = true;
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    expect(calls).toHaveLength(1);
    await scheduler.stop();
  });

  it("passes the job's budget to the CLI and reports a run stopped at it", async () => {
    const { calls, scheduler, store } = setup({
      jobs: [{ ...baseJob, budgetUsd: 2 }],
      outcomes: [{ status: 'over-budget', error: 'Stopped at its budget: $2.31 spent', costUsd: 2.31 }],
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    expect(calls[0]?.args).toEqual(expect.arrayContaining(['--max-budget-usd', '2']));
    expect(store.lastJobRun('shop', 'sla')).toMatchObject({ status: 'over-budget' });
    await scheduler.stop();
  });

  it('gives queue items back when the executor is at the usage limit', async () => {
    const { scheduler, store } = setup({ jobs: [baseJob] });
    scheduler.start();
    scheduler.noteLimit('claude', Date.now() + 3_600_000);
    const item = store.proposeItem({
      project: 'shop',
      kind: 'post',
      mode: 'queue',
      title: 'A post',
      queue: 'q',
      options: ['Approve'],
    });
    expect(await scheduler.runQueue('shop', 'sla', 'q', [item])).toBe('held');
    await scheduler.stop();
  });

  it('waits for its lock without a job slot, and a pause while it waits means it never starts', async () => {
    const { calls, scheduler } = setup({
      jobs: [
        { ...baseJob, locks: ['chrome'] },
        { ...baseJob, id: 'other', name: 'Other' },
      ],
    });
    scheduler.start();
    // biome-ignore lint/suspicious/noExplicitAny: holding the shared browser lock from outside
    const sched = scheduler as any;
    const browser = await sched.locks.acquire(['chrome']);
    scheduler.trigger('shop', 'sla', 'U1');
    await new Promise((r) => setTimeout(r, 20));
    expect(sched.slots.busy).toBe(false); // jobConcurrency 1, still free
    scheduler.trigger('shop', 'other', 'U1');
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toHaveLength(1); // Other ran while SLA waited for the browser
    expect(scheduler.setEnabled('shop', 'sla', false)).toBe('ok');
    browser();
    await scheduler.idle();
    expect(calls).toHaveLength(1); // paused while waiting: never started
    await scheduler.stop();
  });

  it('skips a scheduled run that waited longer than its maxWaitMinutes', async () => {
    let now = Date.parse('2026-10-25T10:00:00Z');
    const { calls, scheduler } = setup({
      jobs: [{ ...baseJob, locks: ['chrome'], maxWaitMinutes: 30 }],
      now: () => now,
    });
    scheduler.start();
    // biome-ignore lint/suspicious/noExplicitAny: holding the lock and launching one scheduled run
    const sched = scheduler as any;
    const browser = await sched.locks.acquire(['chrome']);
    const run = sched.launch(sched.entries.get('shop:sla').scheduled, { kind: 'schedule' });
    now += 45 * 60_000;
    browser();
    expect(await run).toBe('aborted');
    expect(calls).toHaveLength(0);
    await scheduler.stop();
  });

  it("keeps a job's steps and report within its run time, with 5 minutes left to report", async () => {
    const { calls, scheduler } = setup({
      jobs: [{ ...baseJob, runTimeoutMinutes: 0.0001, steps: [{ name: 'Home' }, { name: 'Cart' }] }],
      during: () => new Promise((r) => setTimeout(r, 20)),
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    const [home, main] = calls as [RunOptions, RunOptions];
    expect(calls).toHaveLength(2); // Cart had no time left
    expect(home.timeoutMs).toBeLessThanOrEqual(6);
    expect(main.timeoutMs).toBe(5 * 60_000);
    expect(main.prompt).toContain("### Cart (skipped)\nNot run: the job's run time");
    await scheduler.stop();
  });

  it('frees the job slot before its learning turn', async () => {
    const busy: boolean[] = [];
    let sched: { slots: { busy: boolean } } | undefined;
    const ctx = setup({
      jobs: [baseJob],
      selfImprove: 'trouble',
      replies: ['❌ Broken', 'No lesson'],
      during: async () => {
        busy.push(sched?.slots.busy ?? true);
      },
    });
    sched = ctx.scheduler as unknown as { slots: { busy: boolean } };
    ctx.scheduler.start();
    ctx.scheduler.trigger('shop', 'sla', 'U1');
    await ctx.scheduler.idle();
    expect(busy).toEqual([true, false]); // the job held it; its learning turn didn't
    await ctx.scheduler.stop();
  });

  it('keeps the old schedule and reports an invalid jobs file', async () => {
    const { chat, scheduler, project } = setup({ jobs: [baseJob] });
    scheduler.start();
    writeFileSync(path.join(project.dir, '.tara', 'jobs.json'), '{"jobs":[{"id":"Bad Id"}]}');
    // biome-ignore lint/suspicious/noExplicitAny: reaching into the private poller for a deterministic test
    (scheduler as any).checkFiles();
    await new Promise((r) => setImmediate(r));
    // Logs and the dashboard only: nothing goes to Slack for a reload.
    expect(chat.log).toEqual([]);
    expect(scheduler.jobFileErrors().get('shop')?.message).toBeTruthy();
    expect(scheduler.list('shop').map((j) => j.id)).toEqual(['sla']);
    await scheduler.stop();
  });
});

describe('HTTP API', () => {
  async function api(token?: string) {
    const ctx = setup({
      jobs: [{ ...baseJob, skills: ['sla-report'] }],
      replies: ['Done\n---\nAll details'],
    });
    ctx.scheduler.start();
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      token,
      scheduler: ctx.scheduler,
      store: ctx.store,
      projects: ['shop'],
      log: { info() {}, warn() {}, error() {} },
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (path: string, init?: RequestInit) => {
      const res = await fetch(base + path, init);
      // biome-ignore lint/suspicious/noExplicitAny: JSON bodies of several shapes, checked by the assertions
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    const close = async () => {
      server.close();
      await ctx.scheduler.stop();
    };
    return { ...ctx, call, close };
  }

  it('drains for a restart: no new scheduled runs, slots left for after it, idle once nothing runs', async () => {
    const ctx = setup({ jobs: [baseJob] });
    ctx.scheduler.start();
    let draining = false;
    let liveRuns = 1;
    let handing = 0;
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler: ctx.scheduler,
      store: ctx.store,
      projects: ['shop'],
      adminToken: 'key',
      log: { info() {}, warn() {}, error() {} },
      drain: {
        set: (on) => {
          draining = on;
          ctx.scheduler.draining = on;
        },
        state: () => ({ draining, liveRuns, queueBatches: 0, handing }),
      },
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const health = async () =>
      (await fetch(`${base}/health`).then((r) => r.json())) as Record<string, unknown>;
    expect(await health()).toMatchObject({ idle: false, draining: false, liveRuns: 1 });
    expect((await fetch(`${base}/drain`, { method: 'POST' })).status).toBe(403);
    const drained = await fetch(`${base}/drain`, { method: 'POST', headers: { 'x-tara-admin': 'key' } });
    expect(await drained.json()).toMatchObject({ draining: true });

    // biome-ignore lint/suspicious/noExplicitAny: firing one slot directly
    const sched = ctx.scheduler as any;
    const slot = Date.now() - 1_000;
    expect(sched.fire(sched.entries.get('shop:sla').scheduled, slot, 'schedule')).toBe(false);
    expect(ctx.store.slotClaim('shop:sla', slot)?.status).toBe('aborted'); // the restarted process takes it
    expect(ctx.calls).toHaveLength(0);
    liveRuns = 0;
    // A card's command running, or a decision waiting for its job: not idle yet.
    handing = 1;
    expect(await health()).toMatchObject({ idle: false, draining: true });
    handing = 0;
    expect(await health()).toMatchObject({ idle: true, draining: true });
    server.close();
    await ctx.scheduler.stop();
  });

  it('lists jobs, runs one and returns its history and output', async () => {
    const { call, close, scheduler } = await api();
    expect((await call('/health')).body).toMatchObject({ ok: true, projects: ['shop'], jobs: { total: 1 } });

    const jobs = await call('/jobs?project=shop');
    expect(jobs.body.jobs[0]).toMatchObject({
      id: 'sla',
      skills: ['sla-report'],
      enabled: true,
      lastRunAt: null,
    });

    const run = await call('/jobs/shop/sla/run', {
      method: 'POST',
      body: JSON.stringify({ by: 'job-board' }),
    });
    expect(run.body).toEqual({ result: 'started' });
    await scheduler.idle();

    const runs = await call('/jobs/shop/sla/runs?limit=5');
    expect(runs.body.runs).toHaveLength(1);
    expect(runs.body.runs[0]).toMatchObject({ status: 'ok', jobId: 'sla', hasOutput: true });
    expect(runs.body.runs[0].output).toBeUndefined();

    const detail = await call(`/runs/${runs.body.runs[0].id}`);
    expect(detail.body.run).toMatchObject({ output: 'Done\n---\nAll details' });
    expect(detail.body.run.scriptOutput).toBeUndefined();
    expect((await call('/jobs?project=shop')).body.jobs[0].lastStatus).toBe('ok');
    await close();
  });

  it('reads what needs you again after Run now, Pause and Resume, so Approvals shows the change at once', async () => {
    const ctx = setup({ jobs: [{ ...baseJob, skills: ['sla-report'] }], replies: ['Done'] });
    ctx.scheduler.start();
    let reads = 0;
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler: ctx.scheduler,
      store: ctx.store,
      projects: ['shop'],
      log: { info() {}, warn() {}, error() {} },
      attention: async () => {
        reads++;
        return { items: [], notes: [] };
      },
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (path: string) => fetch(base + path, { method: 'POST', body: '{"by":"dashboard"}' });
    await post('/jobs/shop/sla/run');
    expect(reads).toBe(1);
    await ctx.scheduler.idle();
    await post('/jobs/shop/sla/pause');
    await post('/jobs/shop/sla/resume');
    expect(reads).toBe(3);
    server.close();
    await ctx.scheduler.stop();
  });

  it("gives an API run's note to the run", async () => {
    const { call, close, scheduler, calls } = await api();
    await call('/jobs/shop/sla/run', {
      method: 'POST',
      body: JSON.stringify({ by: 'Ravi', note: 'Order 123: wrong item' }),
    });
    await scheduler.idle();
    expect((calls[0] as RunOptions).prompt).toContain(
      'The person who started this run asked:\n\nOrder 123: wrong item',
    );
    await close();
  });

  it('labels API runs with the caller', async () => {
    const { call, close, scheduler, chat } = await api();
    await call('/jobs/shop/sla/run', { method: 'POST', body: '{"by":"job-board"}' });
    await scheduler.idle();
    expect(chat.log.slice(0, 2)).toEqual([
      'post top ts1: Run SLA Report',
      'post ts1 ts2: ⏳ *SLA Report* (run by job-board)',
    ]);
    await close();
  });

  it('returns clear errors', async () => {
    const { call, close } = await api();
    expect((await call('/jobs?project=nope')).status).toBe(404);
    expect((await call('/jobs/shop/nope/run', { method: 'POST' })).status).toBe(404);
    expect((await call('/jobs/shop/sla/run', { method: 'POST', body: 'not json' })).status).toBe(400);
    expect((await call('/runs/999')).status).toBe(404);
    expect((await call('/reload', { method: 'POST' })).body).toEqual({ ok: true });
    await close();
  });

  it('pauses and resumes over the API', async () => {
    const { call, close, scheduler } = await api();
    expect((await call('/jobs/shop/sla/pause', { method: 'POST' })).body).toEqual({
      ok: true,
      enabled: false,
    });
    expect(scheduler.list('shop')[0]?.enabled).toBe(false);
    expect((await call('/jobs/shop/sla/resume', { method: 'POST' })).body).toEqual({
      ok: true,
      enabled: true,
    });
    expect(scheduler.list('shop')[0]?.enabled).toBe(true);
    expect((await call('/jobs/shop/nope/pause', { method: 'POST' })).status).toBe(404);
    expect((await call('/jobs/nope/sla/resume', { method: 'POST' })).status).toBe(404);
    await close();
  });

  it('requires the bearer token when one is set', async () => {
    const { call, close } = await api('s3cret');
    expect((await call('/health')).status).toBe(401);
    expect((await call('/health', { headers: { authorization: 'Bearer s3cret' } })).status).toBe(200);
    await close();
  });
});

describe('job threads', () => {
  it('holds its thread while it runs, and a stop there ends the run', async () => {
    const threads = new Threads();
    const store = new Store(':memory:');
    const scheduler = new Scheduler({
      projects: [makeProject([baseJob])],
      host,
      store,
      chat: new FakeChat('ts'),
      threads,
      log: { info() {}, warn() {}, error() {} },
      env: { PATH: '/bin' },
      newSessionId: () => 'sid',
      run: (o) =>
        new Promise((resolve) =>
          o.signal?.addEventListener('abort', () => resolve({ ...ok(''), status: 'aborted' })),
        ),
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    while (!threads.busy('web-shop:ts1')) await new Promise((r) => setTimeout(r, 5));

    expect(threads.stop('web-shop:ts1')).toBe(true);
    await scheduler.idle();
    expect(store.lastJobRun('shop', 'sla')?.status).toBe('aborted');
    expect(threads.busy('web-shop:ts1')).toBe(false);
    await scheduler.stop();
  });

  it('lists a busy job that has no free slot yet as waiting, not started', async () => {
    const releases: Array<() => void> = [];
    const scheduler = new Scheduler({
      projects: [makeProject([baseJob, { ...baseJob, id: 'audit', name: 'Audit' }])],
      host: { ...host, jobConcurrency: 1 },
      store: new Store(':memory:'),
      chat: new FakeChat('ts'),
      log: { info() {}, warn() {}, error() {} },
      env: { PATH: '/bin' },
      newSessionId: () => 'sid',
      run: () => new Promise((resolve) => releases.push(() => resolve(ok('Done')))),
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    scheduler.trigger('shop', 'audit', 'U1');
    while (!releases.length) await new Promise((r) => setTimeout(r, 5));

    const jobs = new Map(scheduler.list('shop').map((j) => [j.id, j]));
    expect(jobs.get('sla')).toMatchObject({ running: true, startedAt: expect.any(Date) });
    expect(jobs.get('sla')?.waitingFor).toBeUndefined();
    expect(jobs.get('audit')).toMatchObject({ running: true, waitingFor: 'slot' });
    expect(jobs.get('audit')?.startedAt).toBeUndefined();

    releases.shift()?.();
    while (!releases.length) await new Promise((r) => setTimeout(r, 5));
    expect(scheduler.list('shop').find((j) => j.id === 'audit')?.waitingFor).toBeUndefined();
    releases.shift()?.();
    await scheduler.idle();
    expect(scheduler.list('shop').every((j) => !j.running && !j.startedAt)).toBe(true);
    await scheduler.stop();
  });
});

describe('job streaming', () => {
  it('streams a run someone started into the job thread and does not repost the details', async () => {
    const stream = new FakeStream();
    const { chat, calls, scheduler } = setup({ jobs: [baseJob], stream });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    expect(calls[0]?.args).toContain('--include-partial-messages');
    expect(stream.calls[0]).toBe('start ts1 → s1');
    expect(stream.text()).toBe('Headline\n---\nDetails here');
    expect(stream.state()).toEqual({
      title: '✅ Done · 2s · 2 steps · claude-haiku-5-5',
      tasks: { 'Bash: curl': 'complete' },
    });
    // The headline updates the status line; the details are not posted a second time.
    expect(chat.log.some((l) => l.startsWith('update ts2: ✅ *SLA Report* (run by U1)'))).toBe(true);
    expect(chat.posts.filter((p) => p.thread === 'ts1').map((p) => p.text)).toEqual([
      '⏳ *SLA Report* (run by U1)',
    ]);
    await scheduler.stop();
  });

  it('puts a one-line reply in the thread once: the status line keeps only the outcome, the step list the numbers', async () => {
    const stream = new FakeStream();
    const { chat, scheduler } = setup({
      jobs: [baseJob],
      stream,
      replies: ['All 12 orders shipped on time.'],
    });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    // Streamed: just "✅ <job>" on the status line; the time, steps and model are on the step list.
    expect(chat.updates.at(-1)?.text).toBe('✅ *SLA Report* (run by U1)');
    expect(chat.log.some((l) => l.includes('All 12 orders shipped on time.'))).toBe(false);
    // The thread has Claude's exact reply once, so a run can be checked from Slack.
    expect(stream.text()).toBe('All 12 orders shipped on time.');
    expect(stream.state()).toEqual({
      title: '✅ Done · 2s · 2 steps · claude-haiku-5-5',
      tasks: { 'Bash: curl': 'complete' },
    });
    expect(chat.posts.filter((p) => p.thread === 'ts1').map((p) => p.text)).toEqual([
      '⏳ *SLA Report* (run by U1)',
    ]);
    expect(stream.calls.at(-1)).toMatch(/^stop s1/);
    await scheduler.stop();
  });

  it('keeps the streamed steps when the job had nothing to report', async () => {
    const stream = new FakeStream();
    const { chat, scheduler } = setup({ jobs: [baseJob], stream, replies: [''] });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1');
    await scheduler.idle();
    // The stream (its steps) is finished, not removed, so the thread shows what the run checked.
    expect(chat.deleted).toEqual([]);
    expect(stream.appended.flat()).toContainEqual({
      type: 'plan_update',
      title: expect.stringMatching(/^🔇 Nothing to report/),
    });
    expect(stream.text()).toMatch(/🔇 Claude finished without a written reply · /);
    expect(stream.calls.at(-1)).toMatch(/^stop s1/);
    await scheduler.stop();
  });
});

describe('a job run asked for in chat', () => {
  it("runs inside the requester's thread, with the status as its first reply", async () => {
    const stream = new FakeStream();
    const { chat, scheduler, store } = setup({ jobs: [baseJob], stream });
    scheduler.start();
    scheduler.trigger('shop', 'sla', 'U1', { channel: 'web-shop', ts: '500.1' });
    await scheduler.idle();
    expect(chat.log[0]).toBe('post 500.1 ts1: ⏳ *SLA Report* (run by U1)');
    expect(stream.calls[0]).toBe('start 500.1 → s1');
    expect(chat.log.some((l) => l.startsWith('update ts1: ✅ *SLA Report*'))).toBe(true);
    // Replies in the requester's thread continue the job's session.
    expect(store.getSession('web-shop:500.1')).toMatchObject({ model: 'haiku', started: true });
    await scheduler.stop();
  });
});

/** A job whose 12:00 slot was missed while tara was down: started at 12:30, its trigger is posted. */
function missedSlot(
  opts: Omit<Parameters<typeof setup>[0], 'jobs' | 'store' | 'now'> = {},
  job: object = {},
) {
  let now = Date.parse('2026-10-25T10:20:00Z');
  const store = new Store(':memory:', () => now);
  const jobs = [{ ...baseJob, ...job }];
  const first = setup({ jobs, store, now: () => now });
  first.scheduler.start(); // first seen 10:20
  void first.scheduler.stop();
  now = Date.parse('2026-10-25T12:30:00Z');
  const run = setup({ ...opts, jobs, store, now: () => now });
  run.scheduler.start();
  return { ...run, setNow: (t: string) => (now = Date.parse(t)), jobs };
}

describe('the shared browser', () => {
  it('leaves tabs alone when a job ends: runs close their own, the tab sweeper the rest', async () => {
    const chrome = await fakeChrome({ a: 'chrome://new-tab-page/' });
    try {
      const { scheduler } = setup({
        jobs: [{ ...baseJob, locks: ['chrome'] }],
        browserUrl: chrome.url,
        during: async () => {
          await fetch(`${chrome.url}/json/new?https://seller.example/`, { method: 'PUT' });
        },
      });
      scheduler.start();
      scheduler.trigger('shop', 'sla', 'U1');
      await scheduler.idle();
      expect(chrome.pages()).toHaveLength(2);
      expect(chrome.calls.some((c) => c.startsWith('GET /json/close'))).toBe(false);
      await scheduler.stop();
    } finally {
      chrome.server.close();
    }
  });
});

describe('runs cut short by a restart', () => {
  it('re-runs a slot that a shutdown aborted, once, on the next start', async () => {
    let now = Date.parse('2026-10-25T09:00:00Z');
    const store = new Store(':memory:', () => now);
    const job = { ...baseJob, cron: '0 * * * *' };
    const first = setup({ jobs: [job], store, now: () => now });
    first.scheduler.start(); // first seen 09:00:00, so the 09:00 slot counts
    await first.scheduler.stop();
    now = Date.parse('2026-10-25T10:00:30Z');
    store.claimSlot('shop:sla', Date.parse('2026-10-25T10:00:00Z'));
    store.finishSlot('shop:sla', Date.parse('2026-10-25T10:00:00Z'), 'aborted'); // the restart killed it

    now = Date.parse('2026-10-25T10:02:00Z');
    const second = setup({ jobs: [job], store, now: () => now });
    second.scheduler.start();
    await pickUp(second.scheduler);
    expect(second.calls).toHaveLength(1);
    expect(second.chat.log[0]).toBe('post top ts1: Run SLA Report');
    await second.scheduler.stop();

    const third = setup({ jobs: [job], store, now: () => now });
    third.scheduler.start();
    await pickUp(third.scheduler);
    expect(third.calls).toHaveLength(0); // done now: not again
    await third.scheduler.stop();
  });

  it('never re-runs a slot a person stopped', async () => {
    let now = Date.parse('2026-10-25T09:00:00Z');
    const store = new Store(':memory:', () => now);
    const job = { ...baseJob, cron: '0 * * * *' };
    const first = setup({ jobs: [job], store, now: () => now });
    first.scheduler.start();
    await first.scheduler.stop();

    // The 10:00 slot is caught up and stopped in its thread (the scheduler itself keeps running).
    now = Date.parse('2026-10-25T10:02:00Z');
    const second = setup({ jobs: [job], store, now: () => now, firstStatus: 'aborted' });
    second.scheduler.start();
    await pickUp(second.scheduler);
    expect(second.calls).toHaveLength(1);
    await second.scheduler.stop();

    const third = setup({ jobs: [job], store, now: () => now });
    third.scheduler.start();
    await pickUp(third.scheduler);
    expect(third.calls).toHaveLength(0);
    await third.scheduler.stop();
  });

  it('retakes a claim left running by a process that died, but never one from the current process', () => {
    let now = 1_000;
    const store = new Store(':memory:', () => now);
    expect(store.claimSlot('k', 1)).toBe(true);
    now = 2_000;
    expect(store.claimSlot('k', 1, 1_500)).toBe(true); // claimed at 1000 < 1500: stale
    expect(store.claimSlot('k', 1, 1_500)).toBe(false); // claimed at 2000: ours, still running
    store.finishSlot('k', 1, 'ok');
    expect(store.claimSlot('k', 1, 9_999)).toBe(false);
  });
});
