import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HostConfig, Project, ProjectConfig } from '../src/config/schema.js';
import type { RunOptions, RunOutcome } from '../src/runner/run.js';
import type { StreamEvent } from '../src/runner/stream.js';
import type { JobControl } from '../src/scheduler/scheduler.js';
import { learnOverreach } from '../src/sessions/learn.js';
import { type IncomingMessage, isStopRequest, SessionManager } from '../src/sessions/manager.js';
import { Threads } from '../src/sessions/threads.js';
import { Store } from '../src/store/store.js';
import { FakeChat, TEST_STATE_DIR, testHost } from './fakes.js';

const host = testHost({ concurrency: 2, catchUpHours: 6, claude: { bin: 'claude', chatTimeoutMinutes: 20 } });

function project(overrides: Partial<ProjectConfig> = {}): Project {
  return {
    dir: '/repo',
    config: {
      name: 'shop',
      permissionMode: 'default',
      chatModel: 'sonnet',
      allowedTools: [],
      billing: 'subscription',
      selfImprove: 'trouble',
      ...overrides,
    },
    systemPrompt: 'Project rules.',
  };
}

const ok = (o: Partial<RunOutcome> = {}): RunOutcome => ({
  status: 'ok',
  text: '**Answer**',
  sessionId: 'sid-1',
  model: 'claude-sonnet-5-5',
  durationMs: 3000,
  toolCalls: 1,
  permissionDenials: [],
  ...o,
});

function setup(
  opts: {
    project?: Project;
    /** More projects after the first. */
    others?: Project[];
    outcomes?: RunOutcome[];
    env?: NodeJS.ProcessEnv;
    host?: HostConfig;
    jobs?: JobControl;
    /** Tool calls the learning turn makes. */
    learnEvents?: StreamEvent[];
    chatUser?: { user: string; move: (cwd: string, sessionId: string) => Promise<void> };
  } = {},
) {
  const learnEvents = [...(opts.learnEvents ?? [])];
  const chat = new FakeChat('bot.');
  const store = new Store(':memory:');
  const calls: RunOptions[] = [];
  const outcomes = [...(opts.outcomes ?? [])];
  let ids = 0;
  const manager = new SessionManager({
    projects: [opts.project ?? project(), ...(opts.others ?? [])],
    host: opts.host ?? host,
    store,
    chat,
    env: opts.env ?? { PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'secret' },
    log: { info() {}, warn() {}, error() {} },
    newSessionId: () => `sid-${++ids}`,
    jobs: opts.jobs,
    chatUser: opts.chatUser,
    run: async (options) => {
      calls.push(options);
      options.onEvent?.({ kind: 'init', sessionId: 'sid-1', model: 'claude-sonnet-5-5' });
      const learning = options.prompt.includes('Reply with exactly NONE');
      if (!learning) options.onEvent?.({ kind: 'tool', id: 't1', name: 'Bash', status: 'Bash: npm test' });
      for (const e of learnEvents.splice(0, learning ? learnEvents.length : 0)) options.onEvent?.(e);
      return outcomes.shift() ?? ok();
    },
  });
  return { chat, store, calls, manager };
}

const msg = (text: string, o: Partial<IncomingMessage> = {}): IncomingMessage => ({
  channel: 'web-shop',
  threadTs: '100.1',
  ts: '100.1',
  user: 'U1',
  text,
  ...o,
});

describe('SessionManager', () => {
  it("continues an agy job's session under the job's rules, never skipping agy's checks", async () => {
    const rules = { allow: ['command(grep)'], deny: ['write_file(*)'], ask: [] };
    const jobs: JobControl = {
      list: () => [],
      trigger: () => 'unknown',
      agyPermissions: (_p, id) => (id === 'ui-test' ? rules : undefined),
    };
    const { store, calls, manager } = setup({
      project: project({ permissionMode: 'bypassPermissions' }),
      jobs,
    });
    const now = Date.now();
    for (const [ts, jobId] of [
      ['100.1', 'ui-test'],
      ['200.1', 'gone'],
    ] as const) {
      store.saveSession({
        threadKey: `web-shop:${ts}`,
        project: 'shop',
        sessionId: `conv-${ts}`,
        model: 'gemini-x',
        started: true,
        harness: 'agy',
      });
      store.recordRun({
        kind: 'job',
        project: 'shop',
        jobId,
        threadKey: `web-shop:${ts}`,
        startedAt: now,
        endedAt: now,
        status: 'error',
      });
    }

    await manager.handle(msg('raise the cards', { ts: '100.2' }));
    expect(calls[0]?.harness).toBe('agy');
    expect(calls[0]?.args).toEqual(expect.arrayContaining(['--conversation', 'conv-100.1']));
    expect(calls[0]?.args).not.toContain('--dangerously-skip-permissions');
    expect(calls[0]?.agy?.settings).toEqual({
      permissions: { allow: ['command(grep)', 'mcp(tara_tara/*)'], deny: ['write_file(*)'], ask: [] },
    });

    // A job that's gone (or has no rules): only tara's tools.
    await manager.handle(msg('and this one?', { threadTs: '200.1', ts: '200.2' }));
    expect(calls[1]?.args).not.toContain('--dangerously-skip-permissions');
    expect(calls[1]?.agy?.settings).toEqual({
      permissions: { allow: ['mcp(tara_tara/*)'], deny: [], ask: [] },
    });
  });

  it('gives a new conversation the project memory, and a continued one nothing more', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tara-mgr-mem-'));
    mkdirSync(path.join(dir, '.tara'));
    writeFileSync(path.join(dir, '.tara', 'memory.md'), '## Shop\n- Prices change only on Mondays');
    const { calls, manager } = setup({ project: { ...project(), dir } });
    await manager.handle(msg('hello'));
    await manager.handle(msg('and then?', { ts: '100.2' }));
    expect(calls[0]?.prompt).toMatch(
      /^## Project memory\n[\s\S]*- Prices change only on Mondays\n\n## Message\n\nhello/,
    );
    expect(calls[1]?.prompt).toBe('## Message\n\nand then?');
  });

  it('hands a thread to the chat user once a person writes, copying a started session', async () => {
    const moved: string[] = [];
    const { calls, store, manager } = setup({
      chatUser: { user: 'owner', move: async (_cwd, id) => void moved.push(id) },
    });
    // A scheduled task (not a person) starts the thread: it runs as the run user.
    await manager.handle(msg('check the PR', { user: 'scheduled-task' }));
    expect(calls[0]?.user).toBeUndefined();
    expect(calls[0]?.systemPrompt).not.toContain('runs as the OS user');
    // The owner replies: the started session is copied over and every later turn runs as them.
    await manager.handle(msg('deploy it', { user: 'dashboard', ts: '100.2' }));
    expect(moved).toEqual(['sid-1']);
    expect(calls[1]).toMatchObject({ user: 'owner' });
    expect(calls[1]?.systemPrompt).toContain('This conversation runs as the OS user `owner`');
    expect(store.getSession('web-shop:100.1')?.runAs).toBe('owner');
    await manager.handle(msg('thanks', { user: 'dashboard', ts: '100.3' }));
    expect(moved).toHaveLength(1);
    expect(calls[2]).toMatchObject({ user: 'owner' });
  });

  it("keeps a job's thread with the run user when a person replies, until they choose full access", async () => {
    const moved: string[] = [];
    const { calls, store, manager } = setup({
      chatUser: { user: 'owner', move: async (_cwd, id) => void moved.push(id) },
    });
    // A job ran in this thread: its session may hold text from pages anyone could write.
    store.saveSession({
      threadKey: 'web-shop:100.1',
      project: 'shop',
      sessionId: 'job-sid',
      model: 'opus',
      started: true,
    });
    const now = Date.now();
    store.recordRun({
      kind: 'job',
      project: 'shop',
      jobId: 'scout',
      threadKey: 'web-shop:100.1',
      startedAt: now,
      endedAt: now,
      status: 'ok',
    });
    await manager.handle(msg('why did you skip X?', { user: 'dashboard', ts: '100.2' }));
    expect(moved).toEqual([]);
    expect(calls[0]?.user).toBeUndefined();
    expect(calls[0]?.systemPrompt).not.toContain('runs as the OS user');
    // "Do it with full access" on a card in it: now it moves.
    await manager.handle(
      msg('USER DECISION …: Do it with full access', { user: 'dashboard', ts: '100.3', fullAccess: true }),
    );
    expect(moved).toEqual(['job-sid']);
    expect(calls[1]).toMatchObject({ user: 'owner' });
    expect(store.getSession('web-shop:100.1')?.runAs).toBe('owner');
  });

  it('keeps the session with the run user when it could not be copied', async () => {
    const { calls, manager } = setup({
      chatUser: {
        user: 'owner',
        move: async () => {
          throw new Error('no sudo');
        },
      },
    });
    await manager.handle(msg('check', { user: 'scheduled-task' }));
    await manager.handle(msg('go on', { user: 'dashboard', ts: '100.2' }));
    expect(calls[1]?.user).toBeUndefined();
  });

  it('starts a session, then resumes it on a thread reply', async () => {
    const { chat, calls, manager } = setup();
    await manager.handle(msg('hello'));
    await manager.handle(msg('and then?', { ts: '100.2' }));

    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).toEqual(expect.arrayContaining(['--session-id', 'sid-1', '--model', 'sonnet']));
    expect(calls[1]?.args).toEqual(expect.arrayContaining(['--resume', 'sid-1']));
    // The first message of a session names its scratch folder; replies don't repeat it.
    expect(calls[0]?.prompt).toMatch(/^## Message\n\nhello\n\nYour folders:\n/);
    expect(calls[0]?.prompt).toContain(
      `- Scratch folder (\`$TARA_SCRATCH\`): ${TEST_STATE_DIR}/scratch/shop/chat-sid-1.`,
    );
    expect(calls[1]?.prompt).toBe('## Message\n\nand then?');
    expect(calls[0]?.cwd).toBe('/repo');
    expect(calls[0]?.systemPrompt).toContain('Project rules.');
    expect(calls[0]?.systemPrompt).toContain('Your name is tara.');
    expect(calls[0]?.env).toEqual({
      PATH: '/bin',
      TARA_SCRATCH: `${TEST_STATE_DIR}/scratch/shop/chat-sid-1`,
      TARA_THREAD: expect.stringMatching(/^web-shop:.+/),
    });

    expect(chat.stream.text()).toContain('**Answer**');
    expect(chat.stream.titles().at(-1)).toMatch(/^✅ Done · 3s · 1 step · claude-sonnet-5-5$/);
  });

  it('sends an edited message after the reply before it, putting files back first when asked', async () => {
    const { calls, manager, store } = setup();
    await manager.handle(msg('hello'));
    const rewind = { sessionId: 'sid-1', message: 'u2', at: 'a1', files: true };
    await manager.handle(msg('hello again', { ts: '100.3', rewind }));
    expect(calls).toHaveLength(3);
    expect(calls[1]).toMatchObject({
      args: ['-p', '--resume', 'sid-1', '--rewind-files', 'u2'],
      standalone: true,
    });
    expect(calls[2]?.args.join(' ')).toContain('--resume sid-1 --resume-session-at a1');
    expect(calls[2]?.prompt).toBe('## Message\n\nhello again');
    // An edit is never kept for crash recovery: replayed plainly it would land after what it replaced.
    expect(store.inbox()).toHaveLength(0);
  });

  it('refuses an edit made on a session the thread has left, and one whose files could not be put back', async () => {
    const { calls, manager, chat } = setup({
      outcomes: [ok(), { ...ok(), status: 'error', error: 'not a user message' }],
    });
    await manager.handle(msg('hello'));
    await manager.handle(msg('x', { ts: '100.3', rewind: { sessionId: 'old', message: 'u2', at: 'a1' } }));
    await manager.handle(
      msg('y', { ts: '100.4', rewind: { sessionId: 'sid-1', message: 'u2', at: 'a1', files: true } }),
    );
    // Neither edit reached Claude: only the first turn and the failed file rewind ran.
    const turns = calls.filter((c) => !c.prompt.includes('Reply with exactly NONE'));
    expect(turns.map((c) => c.args.includes('--rewind-files'))).toEqual([false, true]);
    expect(chat.stream.text()).toContain('not a user message');
  });

  it('runs every turn at the host effort level when one is set', async () => {
    const { calls, manager } = setup({
      host: testHost({ claude: { bin: 'claude', chatTimeoutMinutes: 20, effort: 'high' } }),
    });
    await manager.handle(msg('hello'));
    expect(calls[0]?.args.join(' ')).toContain('--effort high');
  });

  it("runs a reply in a job's thread at the job's own effort, else the host's", async () => {
    const jobs: JobControl = {
      list: () => [],
      trigger: () => 'unknown',
      effort: (_p, id) => (id === 'gst' ? 'max' : undefined),
    };
    const { store, calls, manager } = setup({
      host: testHost({ claude: { bin: 'claude', chatTimeoutMinutes: 20, effort: 'high' } }),
      jobs,
    });
    const now = Date.now();
    store.recordRun({
      kind: 'job',
      project: 'shop',
      jobId: 'gst',
      threadKey: 'web-shop:100.1',
      startedAt: now,
      endedAt: now,
      status: 'ok',
    });
    await manager.handle(msg('file it', { ts: '100.2', threadTs: '100.1' }));
    await manager.handle(msg('hello', { ts: '300.1', threadTs: '300.1' }));
    expect(calls[0]?.args.join(' ')).toContain('--effort max');
    expect(calls[1]?.args.join(' ')).toContain('--effort high');
  });

  it('keeps separate sessions per thread', async () => {
    const { calls, manager } = setup();
    await manager.handle(msg('a'));
    await manager.handle(msg('b', { threadTs: '200.1', ts: '200.1' }));
    expect(calls[1]?.args).toEqual(expect.arrayContaining(['--session-id', 'sid-2']));
  });

  it("ignores a channel that is no project's dashboard channel", async () => {
    const { calls, manager } = setup();
    await manager.handle(msg('hi', { channel: 'web-other' }));
    await manager.handle(msg('hi', { channel: 'C2' }));
    expect(calls).toHaveLength(0);
  });

  it('sends "!" messages to Claude like any other message', async () => {
    const { calls, manager } = setup();
    await manager.handle(msg('!status'));
    expect(calls[0]?.prompt).toMatch(/^## Message\n\n!status/);
  });

  it('keeps a message in the store until its turn ends, marked once the turn starts', async () => {
    const { store, manager } = setup();
    let seen: ReturnType<Store['inbox']> = [];
    const original = store.startInbox.bind(store);
    store.startInbox = (id) => {
      original(id);
      seen = store.inbox();
    };
    await manager.handle(msg('hello'));
    expect(seen).toEqual([
      expect.objectContaining({
        channel: 'web-shop',
        threadTs: '100.1',
        text: 'hello',
      }),
    ]);
    expect(seen[0]?.startedAt).toBeDefined();
    expect(store.inbox()).toEqual([]);
  });

  it('after a crash, answers what was waiting and says what was interrupted or is too old', async () => {
    const { chat, store, calls, manager } = setup();
    const add = (text: string, ts: string) =>
      store.addInbox({ channel: 'web-shop', threadTs: ts, ts, user: 'U1', text });
    add('plan next week', '300.1');
    store.startInbox(add('send the report\nwith details', '301.1'));
    await manager.recover();
    // The waiting one ran, once.
    expect(calls.map((c) => c.prompt)).toEqual([expect.stringContaining('## Message\n\nplan next week')]);
    expect(chat.posts).toContainEqual(
      expect.objectContaining({
        thread: '300.1',
        text: expect.stringContaining('↩️ Picking up your message “plan next week”'),
      }),
    );
    // The interrupted one is not run again.
    expect(chat.posts).toContainEqual(
      expect.objectContaining({
        thread: '301.1',
        text: expect.stringContaining('restarted while I was working on “send the report”'),
      }),
    );
    expect(store.inbox()).toEqual([]);
    // Nothing left: a second start does nothing.
    await manager.recover();
    expect(calls).toHaveLength(1);
  });

  it('holds new messages while draining for a restart, kept in the store; a drain that ends lets them go', async () => {
    const { chat, store, calls, manager } = setup();
    manager.draining = true;
    await manager.handle(msg('deploy notes'));
    expect(calls).toHaveLength(0);
    expect(chat.posts.at(-1)?.text).toContain('restarting for an update');
    // Still in the store, not started: the next process answers it (`recover`).
    expect(store.inbox()).toEqual([expect.objectContaining({ text: 'deploy notes', startedAt: undefined })]);
    // "stop" still works while draining.
    await manager.handle(msg('stop', { ts: '100.2' }));
    expect(chat.posts.at(-1)?.text).toBe('Nothing is running in this session.');

    // The drain ended without a restart: answered now, once.
    manager.draining = false;
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.map((c) => c.prompt)).toEqual([expect.stringContaining('deploy notes')]);
    expect(store.inbox()).toEqual([]);
  });

  it('explains permission denials', async () => {
    const { chat, manager } = setup({ outcomes: [ok({ permissionDenials: ['Bash', 'WebFetch'] })] });
    await manager.handle(msg('run tests'));
    expect(chat.stream.text()).toMatch(/Blocked by permission mode `default`: Bash, WebFetch/);
  });

  it('posts no allowedTools advice in bypassPermissions, where only hooks refuse tools', async () => {
    const { chat, manager } = setup({
      project: project({ permissionMode: 'bypassPermissions' }),
      outcomes: [ok({ permissionDenials: ['mcp__chrome__navigate_page'] })],
    });
    await manager.handle(msg('open the site'));
    expect(chat.stream.text()).not.toMatch(/Blocked by permission mode/);
  });

  it('reports limits and failures without posting an answer', async () => {
    const { chat, manager } = setup({
      outcomes: [
        ok({ status: 'limit', text: '', rateLimit: { status: 'rejected' } }),
        ok({ status: 'error', text: '', error: 'boom' }),
      ],
    });
    await manager.handle(msg('one'));
    await manager.handle(msg('two', { ts: '100.3' }));
    const finals = chat.stream.titles().filter((t) => !t.startsWith('⏳'));
    expect(finals[0]).toMatch(/usage limit/);
    expect(finals[1]).toBe('❌ Failed: boom');
    expect(chat.stream.text()).not.toContain('**Answer**');
  });

  it('answers with the reason when the turn fails to set up, before the CLI starts', async () => {
    const { chat, store, calls, manager } = setup();
    store.saveSession = () => {
      throw new Error('database is locked');
    };
    await manager.handle(msg('hello'));
    expect(calls).toHaveLength(0);
    expect(chat.stream.titles().at(-1)).toBe('❌ Failed: database is locked');
    expect(store.runsSince(0)[0]).toMatchObject({
      kind: 'chat',
      status: 'error',
      error: 'database is locked',
    });
  });

  describe('selfImprove', () => {
    it('learns after a turn with trouble, before the next message resumes the session', async () => {
      const { chat, calls, manager } = setup({
        outcomes: [
          ok({ status: 'error', text: '', error: 'boom' }),
          ok({ text: '.claude/skills/x/SKILL.md: new login step' }),
          ok(),
        ],
      });
      await manager.handle(msg('one'));
      await manager.handle(msg('next', { ts: '100.2' }));

      expect(calls).toHaveLength(3);
      const [turn, learn, next] = calls as [RunOptions, RunOptions, RunOptions];
      expect(learn.args).toEqual(expect.arrayContaining(['--resume', 'sid-1', '--model', 'sonnet']));
      // Same system prompt as the turn, so the cached prompt is reused.
      const sys = (o: RunOptions) => o.systemPrompt;
      expect(sys(learn)).toBe(sys(turn));
      expect(learn.prompt).toContain('it ended with an error: boom');
      expect(learn.env).toEqual(turn.env);
      // Labelled, so it shows as running (Home, the session page) in the thread it learns from.
      expect(learn.label).toEqual({
        project: 'shop',
        kind: 'learn',
        title: 'Learning from This conversation',
        thread: turn.label?.thread,
      });
      expect(next.prompt).toBe('## Message\n\nnext');
      // "stop" in the thread (or tara-agent stopping) stops the learning turn too.
      expect(learn.signal).toBe(turn.signal);
      expect(chat.texts()).toContain(
        '🔧 This conversation learned from this run (it ended with an error: boom):\n.claude/skills/x/SKILL.md: new login step',
      );
    });

    it('looks back after every clean turn that used a tool in always mode', async () => {
      const { chat, calls, manager } = setup({
        project: project({ selfImprove: 'always' }),
        outcomes: [ok(), ok({ text: 'NONE' }), ok({ toolCalls: 0 })],
      });
      await manager.handle(msg('one'));
      expect(calls).toHaveLength(2);
      expect(calls[1]?.prompt).toContain('This run is done. Before you stop, look back');
      expect(chat.texts().some((t) => t.includes('🔧'))).toBe(false);

      // A reply with no tool calls followed no procedure: nothing to look back at.
      await manager.handle(msg('two', { ts: '100.2' }));
      expect(calls).toHaveLength(3);

      const limited = setup({
        project: project({ selfImprove: 'always' }),
        outcomes: [ok({ status: 'limit', text: '', rateLimit: { status: 'rejected' } })],
      });
      await limited.manager.handle(msg('hi'));
      expect(limited.calls).toHaveLength(1);
    });

    it('warns when the learning turn edits more than instruction files', async () => {
      const { chat, manager } = setup({
        outcomes: [ok({ status: 'error', text: '', error: 'boom' }), ok({ text: 'SKILL.md: new step' })],
        learnEvents: [
          {
            kind: 'tool',
            id: 'l1',
            name: 'Edit',
            status: 'Edit: SKILL.md',
            file: '/repo/.claude/skills/x/SKILL.md',
          },
          { kind: 'tool', id: 'l2', name: 'Write', status: 'Write: app.ts', file: '/repo/src/app.ts' },
        ],
      });
      await manager.handle(msg('one'));
      const note = chat.texts().find((t) => t.startsWith('🔧'));
      expect(note).toContain(
        '⚠️ It also did more than edit instruction files, please check: edited /repo/src/app.ts',
      );
      expect(note).not.toContain('SKILL.md, ');
    });

    it('skips clean turns, usage limits, stops, setup errors and projects that turn it off', async () => {
      const clean = setup({ outcomes: [ok()] });
      await clean.manager.handle(msg('hi'));
      expect(clean.calls).toHaveLength(1);

      const limited = setup({
        outcomes: [ok({ status: 'limit', text: '', rateLimit: { status: 'rejected' } })],
      });
      await limited.manager.handle(msg('hi'));
      expect(limited.calls).toHaveLength(1);

      const stopped = setup({ outcomes: [ok({ status: 'aborted', text: '' })] });
      await stopped.manager.handle(msg('hi'));
      expect(stopped.calls).toHaveLength(1);

      const off = setup({
        project: project({ selfImprove: 'off' }),
        outcomes: [ok({ status: 'error', text: '', error: 'boom' })],
      });
      await off.manager.handle(msg('hi'));
      expect(off.calls).toHaveLength(1);
    });
  });

  it('drops a session the CLI no longer knows', async () => {
    const { manager, store } = setup({
      outcomes: [ok(), ok({ status: 'error', error: 'No conversation found with session ID: sid-1' })],
    });
    await manager.handle(msg('one'));
    await manager.handle(msg('two', { ts: '100.2' }));
    expect(store.getSession('web-shop:100.1')).toBeUndefined();
  });

  it('reports a setup error for api billing without a key', async () => {
    const { chat, calls, manager } = setup({ project: project({ billing: 'api' }), env: { PATH: '/bin' } });
    await manager.handle(msg('hi'));
    expect(calls).toHaveLength(0);
    expect(chat.stream.titles().at(-1)).toMatch(/ANTHROPIC_API_KEY/);
  });

  /** A manager whose turns run until stopped. */
  function blocking() {
    const chat = new FakeChat('bot.');
    const calls: RunOptions[] = [];
    const manager = new SessionManager({
      projects: [project({ selfImprove: 'off' })],
      host,
      store: new Store(':memory:'),
      chat,
      env: {},
      log: { info() {}, warn() {}, error() {} },
      run: (options) => {
        calls.push(options);
        return new Promise((resolve) => {
          const stop = () => resolve(ok({ status: 'aborted', text: '', durationMs: 1000 }));
          if (options.signal?.aborted) stop();
          options.signal?.addEventListener('abort', stop);
        });
      },
    });
    return { chat, calls, manager };
  }

  it.each(['stop', 'Stop!', '!stop', 'please stop it', 'cancel', 'abort now'])(
    'stops a running turn on "%s"',
    async (word) => {
      const { chat, calls, manager } = blocking();
      const turn = manager.handle(msg('long job'));
      await new Promise((r) => setTimeout(r, 10));
      await manager.handle(msg(word, { ts: '100.2' }));
      await turn;
      expect(chat.stream.titles().at(-1)).toBe('⏹ Stopped after 1s.');
      expect(calls).toHaveLength(1);
    },
  );

  it('treats "stop" inside a longer message as a normal message', async () => {
    const { calls, manager } = setup();
    expect(isStopRequest('stop the meesho ads')).toBe(false);
    await manager.handle(msg('stop the meesho ads'));
    expect(calls[0]?.prompt).toMatch(/^## Message\n\nstop the meesho ads/);
  });

  it('says so when "stop" finds nothing running', async () => {
    const { chat, calls, manager } = setup();
    await manager.handle(msg('stop'));
    expect(calls).toHaveLength(0);
    expect(chat.texts()).toEqual(['Nothing is running in this session.']);
  });

  it('tells you a message waits for the running turn, then runs it next', async () => {
    const { chat, calls, manager } = blocking();
    const first = manager.handle(msg('long job'));
    await new Promise((r) => setTimeout(r, 10));
    const second = manager.handle(msg('also include X', { ts: '100.2' }));
    await new Promise((r) => setTimeout(r, 10));
    expect(chat.texts().some((t) => t.startsWith('⏳ Noted.'))).toBe(true);
    expect(calls).toHaveLength(1);

    await manager.handle(msg('stop', { ts: '100.3' }));
    await first;
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(2);
    expect(calls[1]?.prompt).toMatch(/^## Message\n\nalso include X/);
    await manager.handle(msg('stop', { ts: '100.4' }));
    await second;
  });

  it('"Send now" stops the running turn and runs the message next, without the waiting note', async () => {
    const { chat, calls, manager } = blocking();
    const first = manager.handle(msg('long job'));
    await new Promise((r) => setTimeout(r, 10));
    const second = manager.handle({ ...msg('do this instead', { ts: '100.2' }), now: true });
    await first;
    await new Promise((r) => setTimeout(r, 10));
    expect(chat.texts().some((t) => t.startsWith('⏳ Noted.'))).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.prompt).toMatch(/^## Message\n\ndo this instead/);
    await manager.handle(msg('stop', { ts: '100.3' }));
    await second;
  });

  it('makes a reply wait for a job holding the thread, and stops the job on "stop"', async () => {
    const threads = new Threads();
    const chat = new FakeChat('bot.');
    const calls: RunOptions[] = [];
    const manager = new SessionManager({
      projects: [project({ selfImprove: 'off' })],
      host,
      store: new Store(':memory:'),
      chat,
      threads,
      log: { info() {}, warn() {}, error() {} },
      run: async (options) => {
        calls.push(options);
        return ok();
      },
    });
    const job = await threads.enter('web-shop:100.1');
    const reply = manager.handle(msg('also include X', { ts: '100.2' }));
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(0);

    await manager.handle(msg('stop', { ts: '100.3' }));
    expect(job.signal.aborted).toBe(true);
    job.release();
    await reply;
    expect(calls).toHaveLength(1);
  });
});

describe('"Run <id>"', () => {
  it('starts the job when a person types it, in a conversation of its own', async () => {
    const started: unknown[][] = [];
    const jobs: JobControl = {
      list: () => [
        {
          id: 'find-jobs',
          name: 'Find jobs',
          enabled: true,
          running: false,
          tz: 'UTC',
          skills: [],
          model: 'opus',
        },
      ],
      trigger: (...args) => {
        started.push(args);
        return 'started';
      },
    };
    const { chat, calls, manager } = setup({ jobs });
    await manager.handle(msg('Run find-jobs', { user: 'U1' }));
    expect(started).toEqual([['shop', 'find-jobs', 'U1', { channel: 'web-shop', ts: '100.1' }]]);
    expect(calls).toHaveLength(0);
    expect(chat.texts()).toEqual([]);
  });

  it('offers "Run in <project>" when only another project has the job, and else asks Claude', async () => {
    const job = {
      id: 'review-next',
      name: 'Review Next',
      enabled: true,
      running: false,
      tz: 'UTC',
      skills: [],
      model: 'opus',
    };
    const started: unknown[][] = [];
    const jobs: JobControl = {
      list: (p) => (p === 'ops' ? [job] : []),
      trigger: (...args) => {
        started.push(args);
        return 'started';
      },
    };
    const ops = { ...project({ name: 'ops', title: 'Ops' }), dir: '/ops' };
    const { chat, calls, manager } = setup({ jobs, others: [ops] });
    await manager.handle(msg('Run Review Next'));
    expect(started).toEqual([]);
    expect(calls).toHaveLength(0);
    expect(chat.blockPosts).toHaveLength(1);
    expect(chat.blockPosts[0]?.text).toBe('🧭 *Review Next* is a job of *Ops*, not shop.');
    expect(chat.blockPosts[0]?.blocks[1]?.elements).toEqual([
      expect.objectContaining({
        action_id: 'tara:move:ops',
        value: 'ops',
        text: { type: 'plain_text', text: 'Run in Ops' },
      }),
    ]);

    // Inside a conversation it stays a normal message.
    await manager.handle(msg('run review next', { ts: '100.2' }));
    expect(chat.blockPosts).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });
});

describe('learnOverreach', () => {
  it('allows reads and .md edits, and names everything else', () => {
    expect(
      learnOverreach([
        { name: 'Read', file: '/r/src/a.ts' },
        { name: 'Grep' },
        { name: 'Edit', file: '/r/.claude/skills/x/SKILL.md' },
        { name: 'Edit', file: '/r/src/a.ts' },
      ]),
    ).toEqual(['edited /r/src/a.ts']);
    expect(learnOverreach([{ name: 'Read', file: '/r/src/a.ts' }])).toEqual([]);
    expect(learnOverreach([{ name: 'Glob' }, { name: 'Edit', file: '/r/CLAUDE.md' }])).toEqual([]);
    // A skill's own scripts, and the job scripts skills run, may be fixed too.
    expect(
      learnOverreach([
        { name: 'Write', file: '/r/.agents/skills/x/scripts/fetch.py' },
        { name: 'Edit', file: '/r/.tara/scripts/gate.sh' },
      ]),
    ).toEqual([]);
    expect(
      learnOverreach([
        { name: 'Bash' },
        { name: 'Bash' },
        { name: 'mcp__tara__send_file' },
        { name: 'Write', file: '/r/x.json' },
      ]),
    ).toEqual(['used Bash', 'used mcp__tara__send_file', 'edited /r/x.json']);
  });
});
