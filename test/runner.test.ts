import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildClaudeArgs, rewindFilesArgs } from '../src/runner/args.js';
import { asUser, readableBy, resolveRunAs } from '../src/runner/as-user.js';
import { buildChildEnv } from '../src/runner/env.js';
import { type RunOptions, runClaude } from '../src/runner/run.js';
import { describeTool, parseStreamLine, type StreamEvent } from '../src/runner/stream.js';

const fixture = fileURLToPath(new URL('./fixtures/turn-with-tool.jsonl', import.meta.url));
const fakeClaude = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

describe('parseStreamLine', () => {
  const events = readFileSync(fixture, 'utf8').split('\n').flatMap(parseStreamLine);

  it('extracts init, tool, rate limit and result events', () => {
    expect(events.map((e) => e.kind)).toEqual([
      'init',
      'tool',
      'context',
      'rate_limit',
      'tool_result',
      'context',
      'result',
    ]);
    expect(events[0]).toEqual({
      kind: 'init',
      sessionId: '11111111-2222-4333-8444-555555555555',
      model: 'claude-haiku-5-5',
    });
    expect(events[1]).toEqual({
      kind: 'tool',
      id: 'toolu_1',
      name: 'Bash',
      status: 'Bash: List files in current directory',
    });
    expect(events[4]).toEqual({ kind: 'tool_result', id: 'toolu_1', isError: false });
    expect(events[3]).toMatchObject({
      rateLimit: { status: 'allowed', window: 'five_hour', utilization: 0.02 },
    });
  });

  it("reports the context size of each main-conversation model call, not a sub-agent's", () => {
    const call = (parent: string | null) =>
      JSON.stringify({
        type: 'assistant',
        parent_tool_use_id: parent,
        message: {
          content: [{ type: 'text', text: 'hi' }],
          usage: { input_tokens: 5, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 1_000 },
        },
      });
    expect(parseStreamLine(call(null))).toEqual([{ kind: 'context', tokens: 41_005 }]);
    expect(parseStreamLine(call('toolu_9'))).toEqual([]);
  });

  it('keeps every usage window the CLI reports, the weekly one too', () => {
    const line = JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        resetsAt: 1795284600,
        rateLimitType: 'five_hour',
        unifiedWindows: {
          five_hour: { utilization: 0.87, resetsAt: 1795284600, status: 'allowed' },
          seven_day: { utilization: 0.12, resetsAt: 1795341600, status: 'allowed' },
        },
      },
    });
    expect(parseStreamLine(line)).toEqual([
      {
        kind: 'rate_limit',
        rateLimit: {
          status: 'allowed',
          window: 'five_hour',
          utilization: 0.87,
          resetsAt: 1795284600,
          windows: {
            five_hour: { utilization: 0.87, resetsAt: 1795284600, status: 'allowed' },
            seven_day: { utilization: 0.12, resetsAt: 1795341600, status: 'allowed' },
          },
        },
      },
    ]);
  });

  it('reads the result with usage and cost', () => {
    const result = events[6] as Extract<StreamEvent, { kind: 'result' }>;
    expect(result).toMatchObject({ isError: false, text: 'done', numTurns: 2, permissionDenials: [] });
    expect(result.usage).toEqual({ input: 4, output: 77, cacheRead: 37611, cacheCreation: 14122 });
    expect(result.costUsd).toBeCloseTo(0.0032, 4);
  });

  it('reads text deltas and text block starts, tagged with their sub-agent parent', () => {
    const delta = (text: string, parent: string | null) =>
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        parent_tool_use_id: parent,
      });
    expect(parseStreamLine(delta('Hel', null))).toEqual([{ kind: 'text', text: 'Hel' }]);
    expect(parseStreamLine(delta('sub', 'toolu_9'))).toEqual([
      { kind: 'text', text: 'sub', parent: 'toolu_9' },
    ]);
    const start = JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      parent_tool_use_id: null,
    });
    expect(parseStreamLine(start)).toEqual([{ kind: 'text_start' }]);
    const toolStart = JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_start', content_block: { type: 'tool_use' } },
    });
    expect(parseStreamLine(toolStart)).toEqual([]);
  });

  it('ignores junk and unknown events', () => {
    expect(parseStreamLine('not json')).toEqual([]);
    expect(parseStreamLine('{"type":"stream_event"}')).toEqual([]);
    expect(parseStreamLine('[]')).toEqual([]);
  });
});

describe('describeTool', () => {
  it.each([
    ['Read', { file_path: '/repo/src/index.ts' }, 'Read: index.ts'],
    ['Bash', { command: 'npm test' }, 'Bash: npm test'],
    ['WebFetch', { url: 'https://example.com/a/b' }, 'WebFetch: example.com'],
    ['WebFetch', { url: 'not a url' }, 'WebFetch'],
    ['mcp__chrome__navigate_page', {}, 'chrome: navigate_page'],
    ['Skill', { skill: 'sla-report' }, 'Skill: sla-report'],
    ['TodoWrite', {}, 'TodoWrite'],
  ])('%s', (name, input, expected) => {
    expect(describeTool(name, input)).toBe(expected);
  });

  it('truncates long commands to one line', () => {
    const status = describeTool('Bash', { command: `echo ${'x'.repeat(200)}\nmore` });
    expect(status.length).toBeLessThanOrEqual(86);
    expect(status).not.toContain('\n');
  });
});

describe('buildClaudeArgs', () => {
  it('resumes after a given reply for an edited message, and rewinds files on its own', () => {
    const args = buildClaudeArgs({
      sessionId: 's1',
      resume: true,
      resumeAt: 'a1',
      permissionMode: 'default',
    });
    expect(args.join(' ')).toContain('--resume s1 --resume-session-at a1');
    expect(
      buildClaudeArgs({ sessionId: 's1', resume: false, resumeAt: 'a1', permissionMode: 'default' }),
    ).not.toContain('--resume-session-at');
    expect(rewindFilesArgs('s1', 'u2')).toEqual(['-p', '--resume', 's1', '--rewind-files', 'u2']);
  });

  it('starts a new session with --session-id and puts variadic tools last', () => {
    const args = buildClaudeArgs({
      sessionId: 'abc',
      resume: false,
      permissionMode: 'default',
      model: 'opus',
      allowedTools: ['Read', 'Bash(npm test:*)'],
    });
    expect(args).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'default',
      '--model',
      'opus',
      '--session-id',
      'abc',
      '--allowedTools',
      'Read',
      'Bash(npm test:*)',
    ]);
  });

  it('resumes an existing session', () => {
    const args = buildClaudeArgs({ sessionId: 'abc', resume: true, permissionMode: 'bypassPermissions' });
    expect(args).toContain('--resume');
    expect(args).not.toContain('--session-id');
    expect(args).not.toContain('--allowedTools');
  });

  it('passes an effort level only when one is set', () => {
    const args = buildClaudeArgs({
      sessionId: 'abc',
      resume: true,
      permissionMode: 'default',
      effort: 'high',
    });
    expect(args.join(' ')).toContain('--effort high');
    expect(buildClaudeArgs({ sessionId: 'abc', resume: true, permissionMode: 'default' })).not.toContain(
      '--effort',
    );
  });
});

describe('resolveRunAs', () => {
  it("finds a user's home and primary group (getent on Linux, dscl on macOS)", () => {
    const me = userInfo();
    expect(resolveRunAs(me.username)).toEqual({ user: me.username, home: me.homedir, gid: me.gid });
    expect(() => resolveRunAs('no-such-user-tara-test')).toThrow();
  });
});

describe('buildChildEnv', () => {
  const parent = {
    PATH: '/bin',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
    ANTHROPIC_API_KEY: 'key',
    ANTHROPIC_AUTH_TOKEN: 'auth',
    TARA_HTTP_TOKEN: 'http',
    TARA_ADMIN_TOKEN: 'admin',
    CLAUDECODE: '1',
  };

  it('never forwards credentials on subscription billing', () => {
    expect(buildChildEnv(parent, 'subscription')).toEqual({ PATH: '/bin' });
  });

  it('passes only the API key on api billing', () => {
    expect(buildChildEnv(parent, 'api')).toEqual({ PATH: '/bin', ANTHROPIC_API_KEY: 'key' });
  });

  it('passes only the path of a setup-token token file, on subscription billing', () => {
    const withToken = { ...parent, TARA_CLAUDE_OAUTH_TOKEN_FILE: '/etc/token' };
    expect(buildChildEnv(withToken, 'subscription')).toEqual({
      PATH: '/bin',
      TARA_CLAUDE_OAUTH_TOKEN_FILE: '/etc/token',
    });
    expect(buildChildEnv(withToken, 'api')).toEqual({ PATH: '/bin', ANTHROPIC_API_KEY: 'key' });
  });

  it('drops every key and token, also ones not on the list', () => {
    const more = { ...parent, TARA_PICKER_API_KEY: 'p', SOME_NEW_TOKEN: 't', DB_PASSWORD: 'pw', HOME: '/h' };
    expect(buildChildEnv(more, 'subscription')).toEqual({ PATH: '/bin', HOME: '/h' });
  });

  it('fails clearly when api billing has no key', () => {
    expect(() => buildChildEnv({ PATH: '/bin' }, 'api')).toThrow(/ANTHROPIC_API_KEY/);
  });
});

describe('readableBy', () => {
  it('gives a run file to one user only: mode 600 and an ACL entry, never the shared group', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tara-acl-'));
    const file = path.join(dir, 'mcp.json');
    writeFileSync(file, '{}', { mode: 0o600 });
    const me = resolveRunAs(userInfo().username);
    readableBy(dir, me, true);
    readableBy(file, me);
    const acl = execFileSync('ls', ['-le', file], { encoding: 'utf8' });
    if (process.platform === 'darwin') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(acl).toContain(`user:${me.user} allow read`);
    } else {
      // setfacl, or the group when ACLs aren't there.
      expect([0o600, 0o640]).toContain(statSync(file).mode & 0o777);
    }
  });
});

describe('runClaude', () => {
  const run = (mode: string, extra: Partial<RunOptions> = {}) => {
    const events: StreamEvent[] = [];
    const outcome = runClaude({
      bin: process.execPath,
      args: [fakeClaude, '-p'],
      cwd: process.cwd(),
      env: { ...process.env, FAKE_CLAUDE_MODE: mode },
      prompt: 'hello',
      timeoutMs: 10_000,
      onEvent: (e) => events.push(e),
      ...extra,
    });
    return { outcome, events };
  };

  it("stops a run at once when tara's MCP server failed to start, and says why", async () => {
    const started = Date.now();
    const { outcome, events } = run('mcp-failed');
    const o = await outcome;
    expect(o.status).toBe('error');
    expect(o.error).toMatch(/tara's MCP server failed to start/);
    expect(o.toolCalls).toBe(0);
    // Stopped at the init event, not at the 10 s timeout.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(events[0]).toMatchObject({ kind: 'init', failedMcp: ['tara'] });
  });

  it("goes on when only a project's own MCP server failed", async () => {
    const { outcome, events } = run('other-mcp-failed');
    expect(await outcome).toMatchObject({ status: 'ok', text: 'done' });
    expect(events[0]).toMatchObject({ kind: 'init', failedMcp: ['shop'] });
  });

  it('returns the final text, session and usage on success', async () => {
    const { outcome, events } = run('ok');
    const o = await outcome;
    expect(o).toMatchObject({
      status: 'ok',
      text: 'done',
      sessionId: '11111111-2222-4333-8444-555555555555',
      model: 'claude-haiku-5-5',
      toolCalls: 1,
    });
    expect(o.rateLimit?.utilization).toBe(0.02);
    expect(o.contextTokens).toBeGreaterThan(0);
    expect(events.map((e) => e.kind)).toEqual([
      'init',
      'tool',
      'context',
      'rate_limit',
      'tool_result',
      'context',
      'result',
    ]);
  });

  it('hands the token file to the CLI on fd 3, never as a value in its environment', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'token-'));
    const file = path.join(dir, 'token');
    writeFileSync(file, 'sk-ant-oat-secret');
    const o = await run('echo', {
      env: { ...process.env, FAKE_CLAUDE_MODE: 'echo', TARA_CLAUDE_OAUTH_TOKEN_FILE: file },
    }).outcome;
    expect(JSON.parse(o.text)).toMatchObject({
      tokenFromFd: 'sk-ant-oat-secret',
      oauth: null,
      tokenFileEnv: null,
    });
  });

  it('keeps fd 3 open through sudo only when a token is passed', () => {
    const runAs = { user: 'tara', home: '/Users/tara', gid: 20 };
    expect(asUser('claude', ['-p'], {}, runAs).args.slice(0, 3)).toEqual(['-n', '-u', 'tara']);
    expect(asUser('claude', ['-p'], {}, runAs, true).args.slice(0, 5)).toEqual([
      '-n',
      '-C',
      '4',
      '-u',
      'tara',
    ]);
  });

  it('sends the prompt on stdin', async () => {
    const o = await run('echo').outcome;
    expect(JSON.parse(o.text)).toMatchObject({ prompt: 'hello', args: ['-p'] });
  });

  it('passes the system prompt in a file, before the variadic tools, and removes it after', async () => {
    const o = await run('echo', {
      args: [fakeClaude, '-p', '--allowedTools', 'Read'],
      systemPrompt: 'be brief',
    }).outcome;
    const { args } = JSON.parse(o.text) as { args: string[] };
    const at = args.indexOf('--append-system-prompt-file');
    expect(args.slice(0, at)).toEqual(['-p']);
    expect(args.slice(at + 2)).toEqual(['--allowedTools', 'Read']);
    expect(args.join(' ')).not.toContain('be brief');
    expect(existsSync(args[at + 1] as string)).toBe(false);
  });

  it("adds the job's MCP servers as another --mcp-config file, after tara's, and removes it after", async () => {
    const withTara = await run('echo', {
      args: [fakeClaude, '-p', '--mcp-config', '/tmp/tara.json', '--allowedTools', 'Read'],
      mcpServers: { browser: { command: 'npx', args: ['mcp'], env: {} } },
    }).outcome;
    const a = (JSON.parse(withTara.text) as { args: string[] }).args;
    const at = a.indexOf('--mcp-config');
    expect(a.slice(at, at + 2)).toEqual(['--mcp-config', '/tmp/tara.json']);
    expect(a[at + 2]).toMatch(/tara-mcp-job-.*mcp\.json$/);
    expect(a.slice(at + 3)).toEqual(['--allowedTools', 'Read']);
    expect(existsSync(a[at + 2] as string)).toBe(false);

    const alone = await run('echo', { mcpServers: { browser: { command: 'npx', args: [], env: {} } } })
      .outcome;
    expect((JSON.parse(alone.text) as { args: string[] }).args.slice(0, 2)).toEqual(['-p', '--mcp-config']);
  });

  it('reports a crash with the stderr tail', async () => {
    const o = await run('crash').outcome;
    expect(o.status).toBe('error');
    expect(o.error).toContain('something broke');
  });

  it('detects usage limits', async () => {
    const o = await run('limit').outcome;
    expect(o.status).toBe('limit');
    expect(o.rateLimit?.resetsAt).toBe(1792924200);
  });

  it('counts a turn that finished as ok, even when the limit event said rejected', async () => {
    const o = await run('limit-finished').outcome;
    expect(o).toMatchObject({ status: 'ok', text: 'Done' });
  });

  it('reports a run stopped at its budget as over-budget', async () => {
    const o = await run('budget').outcome;
    expect(o).toMatchObject({ status: 'over-budget', error: 'Stopped at its budget: $2.31 spent' });
  });

  it('collects unique permission denials', async () => {
    const o = await run('denied').outcome;
    expect(o).toMatchObject({ status: 'ok', permissionDenials: ['Bash'] });
  });

  it('kills a run that exceeds its timeout', async () => {
    const o = await run('hang', { timeoutMs: 300 }).outcome;
    expect(o.status).toBe('timeout');
  });

  it('ends a run whose CLI exited but left a process holding its output, and kills that process', async () => {
    const started = Date.now();
    const o = await run('orphan', { exitGraceMs: 300 }).outcome;
    expect(o.status).toBe('ok');
    expect(o.text).toBeTruthy();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('stops when aborted', async () => {
    const controller = new AbortController();
    const { outcome } = run('hang', { signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    expect((await outcome).status).toBe('aborted');
  });

  it('explains a missing CLI', async () => {
    const o = await run('ok', { bin: '/nonexistent/claude', args: [] }).outcome;
    expect(o.status).toBe('error');
    expect(o.error).toMatch(/CLI not found/);
  });
});
