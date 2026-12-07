import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Project, QueueConfig } from '../src/config/schema.js';
import { allowList } from '../src/http/access.js';
import { approvalsPage, kindLabel, mediaHtml, safeMediaUrl } from '../src/http/approvals.js';
import { gatherAttention } from '../src/http/attention.js';
import { cronText } from '../src/http/cron-text.js';
import {
  type DashboardContext,
  esc,
  headline,
  homeParts,
  type JobView,
  jobsPage,
  jobWeeks,
  type LiveCard,
  lastLine,
  lengthOff,
  md,
  modelUses,
  sessionPage,
  sessionsPage,
} from '../src/http/dashboard.js';
import { inboxPage } from '../src/http/inbox.js';
import { queuePage } from '../src/http/queue.js';
import { crossSite, startHttpServer } from '../src/http/server.js';
import {
  findTranscript,
  firstPrompt,
  openBackgroundTools,
  parseTranscript,
  promptTitle,
  transcriptPath,
} from '../src/http/transcript.js';
import type { Scheduler } from '../src/scheduler/scheduler.js';
import { type Item, Store, type StoredRun } from '../src/store/store.js';

const SID = '11111111-2222-4333-8444-555555555555';
/** A session from a project that was removed later: its folder is no longer in the config. */
const OLD_SID = '22222222-2222-4333-8444-555555555555';
const lines = [
  { type: 'queue-operation', operation: 'enqueue' },
  {
    type: 'user',
    timestamp: '2026-10-25T08:00:00Z',
    message: { role: 'user', content: '<@U1>: check the <b>redis</b> health' },
  },
  { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hmm' }] } },
  {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'curl /health' } }] },
  },
  {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok: true', is_error: false }] },
  },
  { type: 'user', isMeta: true, message: { content: [{ type: 'text', text: 'meta noise' }] } },
  {
    type: 'assistant',
    isSidechain: true,
    message: { content: [{ type: 'text', text: 'sub-agent chatter' }] },
  },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'Redis is **healthy**.' }] } },
];
const jsonl = `${lines.map((l) => JSON.stringify(l)).join('\n')}\nnot json\n`;

describe('transcripts', () => {
  it('keeps prompts, replies and tool calls with their results, and nothing else', () => {
    const entries = parseTranscript(jsonl);
    expect(entries.map((e) => e.kind)).toEqual(['user', 'tool', 'assistant']);
    expect(entries[1]).toMatchObject({ summary: 'Bash: curl /health', result: 'ok: true', isError: false });
    expect(promptTitle(firstPrompt(entries))).toBe('check the <b>redis</b> health');
  });

  it('shows only the live branch after an edit, with where each prompt would resume', () => {
    const rec = (type: string, uuid: string, parentUuid: string | null, content: unknown) =>
      JSON.stringify({ type, uuid, parentUuid, message: { content } });
    const tree = [
      rec('user', 'u1', null, '## Message\n\nfirst'),
      rec('assistant', 'a1', 'u1', [{ type: 'text', text: 'one' }]),
      rec('user', 'u2', 'a1', '## Message\n\nsecond'),
      rec('assistant', 'a2', 'u2', [{ type: 'text', text: 'two' }]),
      // The edit of "second": a new branch from a1, written after the old one.
      rec('user', 'u3', 'a1', '## Message\n\nsecond, edited'),
      rec('attachment', 'x3', 'u3', undefined),
      rec('assistant', 'a3', 'x3', [{ type: 'text', text: 'three' }]),
    ].join('\n');
    const entries = parseTranscript(tree);
    expect(entries.map((e) => (e.kind === 'tool' ? e.name : e.text))).toEqual([
      '## Message\n\nfirst',
      'one',
      '## Message\n\nsecond, edited',
      'three',
    ]);
    expect(entries[0]).toMatchObject({ uuid: 'u1' });
    expect(entries[0]).not.toHaveProperty('resumeAt');
    expect(entries[2]).toMatchObject({ uuid: 'u3', resumeAt: 'a1' });
  });

  it('shows a background task notification as its summary, not raw XML', () => {
    const note = (status: string) =>
      JSON.stringify({
        type: 'user',
        message: {
          content: `<task-notification>\n<task-id>t1</task-id>\n<output-file>/tmp/t1.output</output-file>\n<status>${status}</status>\n<summary>Background command "Wait for login" ${status} (exit code 0)</summary>\n</task-notification>`,
        },
      });
    const entries = parseTranscript([note('completed'), note('failed')].join('\n'));
    expect(entries).toEqual([
      { kind: 'notice', text: 'Background command "Wait for login" completed (exit code 0)' },
      { kind: 'notice', text: 'Background command "Wait for login" failed (exit code 0)', failed: true },
    ]);
  });

  it('lists background tasks Claude started until a notice says they ended', () => {
    const call = (id: string, background: boolean) =>
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id,
              name: 'Bash',
              input: { command: `sleep ${id}`, run_in_background: background },
            },
          ],
        },
      });
    const ended = JSON.stringify({
      type: 'user',
      message: {
        content:
          '<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>t1</tool-use-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>',
      },
    });
    const entries = parseTranscript(
      [call('t1', true), call('t2', true), call('t3', false), ended].join('\n'),
    );
    expect(entries.at(-1)).toMatchObject({ kind: 'notice', toolUseId: 't1' });
    expect(openBackgroundTools(entries).map((t) => t.id)).toEqual(['t2']);
  });

  it('finds the file the way Claude Code names it', () => {
    expect(transcriptPath('/home/me/Projects/my.repo', SID, '/cfg')).toBe(
      `/cfg/projects/-home-me-Projects-my-repo/${SID}.jsonl`,
    );
  });

  it('finds a session by its id in any project folder', () => {
    const cfg = mkdtempSync(path.join(tmpdir(), 'tara-find-'));
    mkdirSync(path.join(cfg, 'projects', '-a'), { recursive: true });
    mkdirSync(path.join(cfg, 'projects', '-b'), { recursive: true });
    writeFileSync(path.join(cfg, 'projects', '-b', `${SID}.jsonl`), jsonl);
    expect(findTranscript(SID, cfg)).toBe(path.join(cfg, 'projects', '-b', `${SID}.jsonl`));
    expect(findTranscript(OLD_SID, cfg)).toBeUndefined();
    expect(findTranscript('../etc/passwd', cfg)).toBeUndefined();
    expect(findTranscript(SID, path.join(cfg, 'missing'))).toBeUndefined();
  });
});

describe('access and rendering', () => {
  it('allows only the listed networks, including IPv4-mapped addresses', () => {
    const ok = allowList(['127.0.0.0/8', '100.64.0.0/10', 'fd7a:115c:a1e0::/48']);
    expect(ok('127.0.0.1')).toBe(true);
    expect(ok('::ffff:100.100.1.2')).toBe(true);
    expect(ok('fd7a:115c:a1e0::1')).toBe(true);
    expect(ok('192.168.0.50')).toBe(false);
    expect(ok(undefined)).toBe(false);
    expect(() => allowList(['nope/8'])).toThrow(/Not an IP range/);
  });

  it('reads common cron expressions as plain English', () => {
    expect(cronText('0 18 * * *', 'UTC', 'UTC')).toBe('Daily 6:00 PM');
    expect(cronText('50 12,19 * * *')).toBe('Daily 12:50 PM & 7:50 PM');
    expect(cronText('5 15 * * 1-5')).toBe('Mon–Fri 3:05 PM');
    expect(cronText('30 18 * * 1,3,5')).toBe('Mon, Wed, Fri 6:30 PM');
    expect(cronText('0 9 * * 1')).toBe('Every Mon 9:00 AM');
    expect(cronText('0 0 * * 0')).toBe('Every Sun 12:00 AM');
    expect(cronText('30 5 1 * *')).toBe('1st of the month, 5:30 AM');
    expect(cronText('0 22 8-10 * *')).toBe('8th–10th of the month, 10:00 PM');
    expect(cronText('0 9 * * *', 'Asia/Kolkata', 'UTC')).toBe('Daily 9:00 AM (Asia/Kolkata)');
    expect(cronText('0 9 * * *', 'Asia/Kolkata', 'Asia/Calcutta')).toBe('Daily 9:00 AM');
    expect(cronText('0 9 * * *', 'Europe/London', 'UTC')).toBe('Daily 9:00 AM (Europe/London)');
    expect(cronText('*/10 * * * *')).toBe('Every 10 min');
    expect(cronText('0 * * * *')).toBe('Hourly');
    expect(cronText('5 * * * *')).toBe('Hourly at :05');
    expect(cronText('15 */2 * * *')).toBe('Every 2 hours at :15');
    expect(cronText('*/5 9-18 * * 1-5')).toBe('*/5 9-18 * * 1-5');
  });

  it('escapes everything and renders a little Markdown', () => {
    expect(esc('<script>"x"</script>')).toBe('&lt;script&gt;&quot;x&quot;&lt;/script&gt;');
    expect(md('**b** `c` <i>\n```\n<x>\n```')).toBe(
      '<b>b</b> <code>c</code> &lt;i&gt;<br><pre>&lt;x&gt;\n</pre>',
    );
  });

  it('renders card Markdown: lists, quotes, headings, links, Slack-style bold', () => {
    expect(md('Intro:\n- one\n- **two**\n\nAfter')).toBe(
      'Intro:<ul class="md"><li>one</li><li><b>two</b></li></ul>After',
    );
    expect(md('> Hi,\n>\n> Thanks')).toBe('<blockquote class="md">Hi,<br><br>Thanks</blockquote>');
    expect(md('## Plan\n*Proposal:* _soon_')).toBe('<b>Plan</b><br><b>Proposal:</b> <i>soon</i>');
    expect(md('[Docs](https://x.dev/a_b_c) <https://y.dev/q?a=1&b=2|Y>')).toBe(
      '<a href="https://x.dev/a_b_c">Docs</a> <a href="https://y.dev/q?a=1&amp;b=2">Y</a>',
    );
    // Not formatting: cron text, snake_case, code spans.
    expect(md('*/5 * * * * my_var_name `*x* _y_`')).toBe('*/5 * * * * my_var_name <code>*x* _y_</code>');
  });
});

describe('dashboard pages', () => {
  const config = mkdtempSync(path.join(tmpdir(), 'tara-claude-'));
  const repo = '/srv/repos/shop';
  const project: Project = {
    dir: repo,
    config: {
      name: 'shop',
      permissionMode: 'default',
      chatModel: 'opus',
      allowedTools: [],
      billing: 'subscription',
      selfImprove: 'trouble',
      title: 'Shop',
      dashboardUrl: 'https://shop.example/board',
    },
  };
  const store = new Store(':memory:');
  let base = '';
  let close = () => {};

  beforeAll(async () => {
    process.env.CLAUDE_CONFIG_DIR = config;
    const file = transcriptPath(repo, SID);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, jsonl);
    const old = transcriptPath('/srv/repos/retired', OLD_SID);
    mkdirSync(path.dirname(old), { recursive: true });
    writeFileSync(old, jsonl);
    store.saveSession({
      threadKey: 'C1:200.1',
      project: 'retired',
      sessionId: OLD_SID,
      model: 'opus',
      started: true,
    });
    store.saveSession({
      threadKey: 'C1:100.1',
      project: 'shop',
      sessionId: SID,
      model: 'opus',
      started: true,
    });
    store.recordRun({
      kind: 'chat',
      project: 'shop',
      threadKey: 'C1:100.1',
      sessionId: SID,
      startedAt: 1,
      endedAt: 3001,
      status: 'ok',
    });
    const runId = store.recordRun({
      kind: 'job',
      project: 'shop',
      jobId: 'sla',
      startedAt: 5,
      endedAt: 9,
      status: 'failed',
      error: 'login expired',
      output: 'Portal **down**',
    });
    expect(runId).toBe(2);
    const scheduler = {
      list: () => [
        {
          id: 'sla',
          name: 'SLA Report',
          enabled: true,
          running: false,
          cron: '0 5 * * *',
          tz: 'UTC',
          skills: [],
          model: 'haiku',
          lastStatus: 'failed',
        },
      ],
      plannedRuns: (_p: string, _from: number, to: number) =>
        to > Date.parse('2026-10-26T05:00:00Z')
          ? [{ id: 'sla', starts: [Date.parse('2026-10-26T05:00:00Z')] }]
          : [],
    } as unknown as Scheduler;
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler,
      store,
      projects: ['shop'],
      log: { info() {}, warn() {}, error() {} },
      allowFrom: ['127.0.0.0/8'],
      dashboard: {
        projects: [project],
        timeZone: 'UTC',
        agentName: 'Tara',
      },
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => {
    close();
    delete process.env.CLAUDE_CONFIG_DIR;
  });

  const html = (p: string) =>
    fetch(base + p, { headers: { accept: 'text/html' } }).then(async (r) => ({
      status: r.status,
      type: r.headers.get('content-type'),
      body: await r.text(),
    }));

  it('lists sessions with their first prompt, escaped, and keeps the old /?project= links', async () => {
    // Its runs are long past (1970), so it is on the Done tab.
    const r = await html('/sessions?state=done');
    expect(r.type).toContain('text/html');
    expect(r.body).toContain('check the &lt;b&gt;redis&lt;/b&gt; health');
    expect(r.body).toContain(`href="/sessions/${SID}"`);
    expect(r.body).not.toContain('<b>redis</b>');
    expect(r.body).toContain('<span>Tara</span>');
    expect((await html('/?project=shop&state=done')).body).toContain(`href="/sessions/${SID}"`);
  });

  it('serves the Inbox as the start page, with the dashboard switcher and a short sidebar', async () => {
    const r = await html('/');
    expect(r.body).toContain('<title>Inbox · Tara</title>');
    expect(r.body).toContain('href="/" class="nav-item on"');
    expect(r.body).toContain('<h2>Coming up</h2>');
    expect(r.body).toContain('class="switch" href="https://shop.example/board"');
    expect(r.body).toContain('<span>Shop</span>'); // project title, not its name
    expect(r.body).not.toContain('href="/queue" class="nav-item'); // the Queue is a tab of Approvals
    expect(r.body).not.toContain('prefers-color-scheme');
    expect((await html('/inbox')).body).toContain('<title>Inbox · Tara</title>'); // the installed app's start
  });

  it('shows the schedule and an HTML 404 for unknown pages', async () => {
    const r = await html('/schedule');
    expect(r.body).toContain('Timeline');
    expect(r.body).toContain('href="/schedule?day=');
    const missing = await html('/nope');
    expect(missing.status).toBe(404);
    expect(missing.type).toContain('text/html');
    expect(missing.body).toContain('Not found');
  });

  it('shows a transcript with tool calls folded', async () => {
    const r = await html(`/sessions/${SID}`);
    expect(r.body).toContain('🔧 Bash: curl /health');
    expect(r.body).toContain('Redis is <b>healthy</b>.');
    expect(r.body).not.toContain('sub-agent chatter');
  });

  it('shows the transcript of a session whose project was removed', async () => {
    const r = await html(`/sessions/${OLD_SID}`);
    expect(r.body).toContain('🔧 Bash: curl /health');
    expect(r.body).not.toContain('No transcript for this session');
  });

  it('lists jobs with Run now, Pause and a plain-English schedule, and shows a run', async () => {
    const jobs = (await html('/jobs')).body;
    expect(jobs).toContain('data-action="run" data-job="shop/sla"');
    expect(jobs).toContain('data-action="pause" data-job="shop/sla"');
    expect(jobs).toContain('Daily 5:00 AM');
    expect(jobs).toContain('href="/runs/2"');
    const run = await html('/runs/2');
    expect(run.body).toContain('login expired');
    expect(run.body).toContain('Portal <b>down</b>');
  });

  it('still answers JSON to tools on the same paths', async () => {
    const r = await fetch(`${base}/jobs?project=shop`);
    expect(r.headers.get('content-type')).toContain('application/json');
    const { jobs } = (await r.json()) as { jobs: Array<{ id: string; upcoming?: string[] }> };
    expect(jobs[0]?.id).toBe('sla');
    expect(jobs[0]?.upcoming).toBeUndefined();
    const planned = (await fetch(`${base}/jobs?project=shop&upcoming=7`).then((x) => x.json())) as {
      jobs: Array<{ upcoming?: string[] }>;
    };
    expect(planned.jobs[0]?.upcoming).toEqual(['2026-10-26T05:00:00.000Z']);
  });

  it('refuses clients outside allowFrom', async () => {
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler: {} as Scheduler,
      store,
      projects: [],
      log: { info() {}, warn() {}, error() {} },
      allowFrom: ['10.0.0.0/8'],
    });
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/health`);
    expect(r.status).toBe(403);
    server.close();
  });
});

describe('crossSite', () => {
  const req = (method: string, headers: Record<string, string>) => ({ method, headers }) as never;
  it('refuses writes from other sites and rebound Host names on a loopback server', () => {
    expect(crossSite(req('POST', { host: '127.0.0.1:4100' }), '127.0.0.1')).toBeUndefined(); // curl
    expect(
      crossSite(req('POST', { host: '127.0.0.1:4100', origin: 'http://127.0.0.1:4100' }), '127.0.0.1'),
    ).toBeUndefined();
    expect(
      crossSite(req('POST', { host: '127.0.0.1:4100', origin: 'https://evil.example' }), '127.0.0.1'),
    ).toMatch(/cross-site POST/);
    expect(crossSite(req('POST', { host: 'x:1', origin: 'null' }), '0.0.0.0')).toMatch(/cross-site/);
    expect(crossSite(req('GET', { host: 'evil.example:4100' }), '127.0.0.1')).toMatch(/unexpected Host/);
    expect(crossSite(req('GET', { host: 'localhost:4100' }), '127.0.0.1')).toBeUndefined();
    // Bound to every address: names a website can't take over pass, a rebinding page's own domain doesn't.
    for (const host of [
      'desk:4000',
      '100.101.102.103:4000',
      '[fd7a::1]:4443',
      'desk.example.ts.net',
      'localhost',
    ])
      expect(crossSite(req('POST', { host }), '0.0.0.0')).toBeUndefined();
    expect(crossSite(req('POST', { host: 'evil.example:4000' }), '0.0.0.0')).toMatch(/unexpected Host/);
    expect(crossSite(req('GET', { host: 'rebind.attacker.com:4000' }), '0.0.0.0')).toMatch(/unexpected Host/);
    expect(
      crossSite(req('GET', { host: 'desk.home.lan:4000' }), '0.0.0.0', ['desk.home.lan']),
    ).toBeUndefined();
    // Any other dotted name must be listed in `http.hosts`.
    expect(crossSite(req('GET', { host: 'box.tailnet:4100' }), '0.0.0.0')).toMatch(/unexpected Host/);
    expect(crossSite(req('GET', { host: 'box.tailnet:4100' }), '0.0.0.0', ['box.tailnet'])).toBeUndefined();
  });
});

describe('card media', () => {
  it('links only web and same-site URLs', () => {
    expect(safeMediaUrl('https://cdn.example/a.png')).toBe(true);
    expect(safeMediaUrl('/files/a.pdf')).toBe(true);
    for (const bad of [
      'javascript:alert(1)',
      ' JavaScript:alert(1)',
      'data:text/html,x',
      '//evil.example/a',
      '/\\evil',
    ])
      expect(safeMediaUrl(bad)).toBe(false);
    const html = mediaHtml({
      media: [
        { type: 'file', url: 'javascript:fetch("/items/x/decide")' },
        { type: 'image', url: 'https://cdn.example/a.png' },
      ],
    } as Item);
    expect(html).not.toContain('javascript:');
    expect(html).toContain('https://cdn.example/a.png');
  });
});

describe('fallback pass-through', () => {
  it("serves tara's own paths and passes everything else (method, body, headers) to the fallback", async () => {
    const { createServer } = await import('node:http');
    const seen: string[] = [];
    const upstream = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push(`${req.method} ${req.url} ${body} xff=${req.headers['x-forwarded-for']}`);
        res.writeHead(201, { 'content-type': 'application/json', 'x-up': '1' });
        res.end('{"booked":true}');
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const upPort = (upstream.address() as AddressInfo).port;
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler: { list: () => [] } as unknown as Scheduler,
      store: new Store(':memory:'),
      projects: ['shop'],
      log: { info() {}, warn() {}, error() {} },
      fallback: `http://127.0.0.1:${upPort}`,
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const booked = await fetch(`${base}/api/amazon-shipping/book?x=1`, {
      method: 'POST',
      body: '{"order":7}',
    });
    expect(booked.status).toBe(201);
    expect(booked.headers.get('x-up')).toBe('1');
    expect(await booked.json()).toEqual({ booked: true });
    expect(seen).toEqual(['POST /api/amazon-shipping/book?x=1 {"order":7} xff=127.0.0.1']);

    expect((await fetch(`${base}/tasks`)).status).toBe(201); // old dashboard pages too
    expect((await fetch(`${base}/health`)).headers.get('content-type')).toContain('application/json');
    expect(seen).toHaveLength(2); // /health stayed with tara

    upstream.close();
    const down = await fetch(`${base}/api/indiapost/book`, { method: 'POST' });
    expect(down.status).toBe(502);
    server.close();
  });
});

describe('project tabs', () => {
  it('serves project apps on their own port, so their pages cannot decide cards with your cookie', async () => {
    const { createServer } = await import('node:http');
    const seen: { url?: string; cookie?: string }[] = [];
    const upstream = createServer((req, res) => {
      seen.push({ url: req.url, cookie: req.headers.cookie });
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': '40' });
      res.end('<html><head><title>Posted</title></head>');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, '127.0.0.1', r));
    const appPort = (free.address() as AddressInfo).port;
    await new Promise((r) => free.close(r));
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      appPort,
      adminToken: 'key',
      decisionsFromLocal: true,
      scheduler: { list: () => [] } as unknown as Scheduler,
      store: new Store(':memory:'),
      projects: ['shop'],
      log: { info() {}, warn() {}, error() {} },
      dashboard: {
        projects: [
          {
            dir: '/srv/shop',
            config: {
              name: 'shop',
              permissionMode: 'default',
              chatModel: 'opus',
              allowedTools: [],
              billing: 'subscription',
              selfImprove: 'trouble',
              dashboardUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
              tabs: [{ path: '/posted', label: 'Posted' }],
            },
          },
        ],
        timeZone: 'UTC',
        agentName: 'Tara',
      },
    });
    const mainPort = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${mainPort}`;
    const apps = `http://127.0.0.1:${appPort}`;

    const page = await fetch(`${base}/p/shop/posted`, { headers: { accept: 'text/html' } }).then((r) =>
      r.text(),
    );
    expect(page).toContain(`src="${apps}/app/shop/posted"`);
    expect(page).toContain(`data-origin="${apps}"`);
    // Old links to the app on the dashboard's port go on to the app port.
    const old = await fetch(`${base}/app/shop/posted?x=1`, { redirect: 'manual' });
    expect(old.headers.get('location')).toBe(`${apps}/app/shop/posted?x=1`);

    // The app port proxies the app, without tara's cookies, and adds the location reporter to pages.
    const app = await fetch(`${apps}/app/shop/posted`, { headers: { cookie: 'tara_admin=v1.x; board=1' } });
    const body = await app.text();
    expect(body).toContain('<head><script>');
    expect(body).toContain(`tara:location`);
    expect(body).toContain(JSON.stringify(base));
    expect(body).toContain('<title>Posted</title>');
    expect(seen.at(-1)).toEqual({ url: '/posted', cookie: 'board=1' });
    // Nothing of tara itself is served there.
    const api = await fetch(`${apps}/items/abc/decide`, { method: 'POST', redirect: 'manual' });
    expect(api.status).toBe(302);
    expect(api.headers.get('location')).toBe(`${base}/items/abc/decide`);
    // A page on the app port calling the dashboard is another origin: refused before any decision.
    const forged = await fetch(`${base}/items/abc/decide`, {
      method: 'POST',
      headers: { origin: apps, cookie: 'tara_admin=key' },
      body: '{}',
    });
    expect(forged.status).toBe(403);
    expect(await forged.text()).toMatch(/cross-site/);
    server.close();
    upstream.close();
  });

  it('lists project pages in the sidebar, frames them on /p/ and proxies /app/ to the project app', async () => {
    const { createServer } = await import('node:http');
    const seen: { url?: string; prefix?: string; cookie?: string; body: string }[] = [];
    const upstream = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (req.headers['x-tara-admin']) throw new Error('admin header leaked to the app');
        seen.push({
          url: req.url,
          prefix: req.headers['x-tara-prefix'] as string | undefined,
          cookie: req.headers.cookie,
          body,
        });
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'board=1; Path=/' });
        res.end('<title>Posted</title>app page');
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const upPort = (upstream.address() as AddressInfo).port;
    const project = (name: string, extra: Partial<Project['config']>): Project => ({
      dir: `/srv/${name}`,
      config: {
        name,
        permissionMode: 'default',
        chatModel: 'opus',
        allowedTools: [],
        billing: 'subscription',
        selfImprove: 'trouble',
        ...extra,
      },
    });
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler: { list: () => [] } as unknown as Scheduler,
      store: new Store(':memory:'),
      projects: ['shop', 'blog'],
      log: { info() {}, warn() {}, error() {} },
      dashboard: {
        projects: [
          project('shop', {
            title: 'Shop',
            dashboardUrl: `http://127.0.0.1:${upPort}`,
            tabs: [
              { path: '/posted', label: 'Posted', icon: '📣' },
              { path: '/media', label: 'Media' },
            ],
          }),
          project('blog', { title: 'Blog', dashboardUrl: 'https://blog.example/' }),
        ],
        timeZone: 'UTC',
        agentName: 'Tara',
      },
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const html = { accept: 'text/html' };

    const landing = await fetch(`${base}/p/shop`, { headers: html, redirect: 'manual' });
    expect(landing.status).toBe(302);
    expect(landing.headers.get('location')).toBe('/p/shop/posted');

    const page = await (await fetch(`${base}/p/shop/media/b-roll?q=1`, { headers: html })).text();
    expect(page).toContain('<iframe class="app-frame" src="/app/shop/media/b-roll?q=1"');
    expect(page).toContain('<div class="nav-group">Shop</div>');
    expect(page).toContain('href="/p/shop/posted" class="nav-item" data-app="shop" data-tab="/posted"');
    // The switcher keeps only dashboards that aren't tabs.
    expect(page).toContain('href="https://blog.example/"');
    expect(page).not.toContain(`127.0.0.1:${upPort}`);

    const proxied = await fetch(`${base}/app/shop/api/media?folder=x`, {
      method: 'POST',
      body: 'hello',
      headers: { cookie: 'tara_token=secret; board=1; tara_admin=key' },
    });
    expect(proxied.status).toBe(200);
    expect(proxied.headers.get('set-cookie')).toBe('board=1; Path=/');
    expect(seen.at(-1)).toEqual({
      url: '/api/media?folder=x',
      prefix: '/app/shop',
      cookie: 'board=1',
      body: 'hello',
    });
    await fetch(`${base}/app/shop`);
    expect(seen.at(-1)?.url).toBe('/');

    // A path that would resolve to another host stays on the app's own origin.
    await fetch(`${base}/app/shop//evil.example/x`, { headers: { 'x-tara-admin': 'key' } });
    expect(seen.at(-1)?.url).toBe('//evil.example/x');

    // Unknown projects and projects without tabs aren't proxied.
    expect((await fetch(`${base}/app/blog/x`)).status).toBe(404);
    expect((await fetch(`${base}/app/nope/x`)).status).toBe(404);

    upstream.close();
    server.close();
  });
});

describe('start page status', () => {
  const NOW = Date.parse('2026-11-10T05:00:00Z');
  const ctx: DashboardContext = {
    projects: [
      { dir: '/r/shop', config: { name: 'shop', title: 'Shop' } },
      { dir: '/r/jobs', config: { name: 'jobs', title: 'Support' } },
    ] as unknown as Project[],
    timeZone: 'UTC',
    agentName: 'Tara',
  };
  const run = (id: number, jobId: string, status: string, extra: Partial<StoredRun> = {}): StoredRun => ({
    id,
    kind: 'job',
    project: 'shop',
    jobId,
    startedAt: NOW - id * 60_000,
    endedAt: NOW - id * 60_000 + 5000,
    status,
    ...extra,
  });
  const job = (id: string, extra: Partial<JobView> = {}): JobView => ({
    id,
    name: id.toUpperCase(),
    enabled: true,
    running: false,
    tz: 'UTC',
    skills: [],
    model: 'opus',
    project: 'shop',
    recent: [],
    nextRun: new Date(NOW + 10 * 60_000),
    ...extra,
  });
  const item = (id: string, project: string, kind: string, mode: 'queue' | 'resume', age: number): Item =>
    ({ id, project, kind, mode, title: `Card ${id}`, createdAt: NOW - age * 60_000 }) as Item;

  const parts = (extra: Partial<Parameters<typeof homeParts>[1]> = {}) =>
    homeParts(ctx, { jobs: [], uptimeSeconds: 600, now: NOW, ...extra });
  const page = Object.values(
    parts({
      jobs: [
        job('ga4', { running: true, liveSessionId: 'live-1' }),
        job('blog', { running: true, waitingFor: 'slot' }),
        job('watch', { everyMs: 10 * 60_000 }),
        job('daily'),
      ],
      usage: { share: 0.22, window: 'five_hour' },
    }),
  ).join('');

  it('says what runs now and what waits to start', () => {
    expect(page).toContain('● Running now: <a href="/sessions/live-1">GA4</a></b>');
    expect(page).toContain(
      '⏳ Waiting to start: <a href="/jobs#job-shop-blog" title="waiting for a free job slot">BLOG</a>',
    );
  });

  it('lists every run working now in "Running now": jobs, chats, learning turns', () => {
    const jobs = [job('ga4', { running: true, liveSessionId: 'live-1' }), job('daily', { running: true })];
    const live = parts({
      jobs,
      live: [
        { kind: 'job', project: 'shop', title: 'GA4', jobId: 'ga4', href: '/t/web-shop/1.1' },
        {
          kind: 'chat',
          project: 'shop',
          title: 'let’s plan next week linkedin & x post\nmore',
          href: '/t/C1/2.2',
        },
        { kind: 'learn', project: 'shop', title: 'Learning from This conversation', href: '/t/C1/3.3' },
      ],
    }).nowbar;
    expect(live).toContain(
      '● Running now: <a href="/t/web-shop/1.1">⏱ GA4</a>, <a href="/t/C1/2.2">💬 let’s plan next week linkedin &amp; x post</a>, <a href="/t/C1/3.3">📝 Learning from This conversation</a>, <a href="/jobs#job-shop-daily">⏱ DAILY</a></b>',
    );
    // A reply being answered while no job runs: not "Nothing running".
    expect(parts({ live: [{ kind: 'chat', project: 'shop', title: 'hello' }] }).nowbar).toContain(
      '● Running now: <span>💬 hello</span>',
    );
    expect(parts({ live: [] }).nowbar).toContain('○ Nothing running');
  });

  it('keeps frequent jobs out of "Coming up" and shows usage', () => {
    expect(page).toContain('Also every 10m</span><span><a href="/jobs#job-shop-watch">WATCH</a>');
    expect(page).toContain('<a href="/jobs#job-shop-daily">DAILY</a><span class="tag dim">Shop</span></li>');
    expect(page).not.toMatch(/<a href="\/jobs#job-shop-watch">WATCH<\/a><span class="tag/);
    expect(page).toContain('Claude usage 22% (5h window)');
  });

  it('sends approvals, failing jobs and health problems to the Approvals page, as one line here', () => {
    const page = inboxPage(ctx, {
      runs: [],
      projects: [],
      canSay: true,
      chat: false,
      voice: false,
      alerts: false,
      now: NOW,
      waiting: { cards: 3, notices: 2 },
      attention: {
        notes: [],
        items: [
          {
            key: 'job-failing:shop/sla:3',
            tier: 'urgent',
            kind: 'job-failing',
            project: 'shop',
            title: 'SLA failed',
          },
          { key: 'health:disk:1', tier: 'urgent', kind: 'health', title: 'Disk has a problem' },
          {
            key: 'approval:q',
            tier: 'waiting',
            kind: 'approval',
            project: 'shop',
            title: 'Approval waiting: Card q',
          },
          {
            key: 'permission:1',
            tier: 'urgent',
            kind: 'permission',
            project: 'shop',
            title: 'A run asks to use Bash',
            url: '/t/web-shop/1',
          },
        ],
      },
    });
    expect(page).toContain('3 to decide · 1 failing job · 1 health problem · 2 notices');
    expect(page).toContain('href="/approvals"');
    expect(page).not.toContain('SLA failed');
    expect(page).not.toContain('Approval waiting: Card q');
    expect(page).toContain('A run asks to use Bash'); // a permission prompt is answered on its session page
    expect(page).toContain('6 need you');
  });

  it('keeps notices out of attention: they wait on the Approvals page', async () => {
    const { items } = await gatherAttention({
      approvals: () => [item('a', 'shop', 'email', 'queue', 5), item('n', 'shop', 'notice', 'resume', 2)],
      jobs: () => [],
    });
    expect(items.map((i) => i.key)).toEqual(['approval:a']);
  });

  it('leaves out skipped problems until their key changes (failing again)', async () => {
    const store = new Store(':memory:');
    store.skipAttention('health:disk:100', 'owner', NOW);
    const health = (since: number) => [{ key: 'disk', name: 'Disk', detail: '95%', since }];
    const read = (since: number) =>
      gatherAttention({
        approvals: () => [],
        jobs: () => [],
        skipped: () => store.skippedAttention(),
        health: () => health(since),
      });
    expect((await read(100)).items).toEqual([]);
    expect((await read(200)).items.map((i) => i.key)).toEqual(['health:disk:200']); // red again: back
  });

  it('reads a headline out of Slack-style Markdown', () => {
    expect(
      headline(run(3, 'x', 'ok', { output: '\n## *Done* with <https://a.b|the page> and _all_ of `it`' })),
    ).toBe('Done with the page and all of it');
    expect(headline(run(3, 'x', 'silent'))).toBe('');
  });

  it('shows a session without a transcript as its run, and a running one live', () => {
    const r = run(4, 'ga4', 'failed', { sessionId: 's', error: 'timed out', output: 'Half **done**' });
    const old = sessionPage(ctx, undefined, 's', undefined, { jobName: 'GA4', run: r });
    expect(old).toContain('<a href="/runs/4">Run details</a>');
    expect(old).toContain('<pre>timed out</pre>');
    expect(old).toContain('Half <b>done</b>');
    const live = sessionPage(ctx, undefined, 's', undefined, { run: { ...r, status: 'ok' }, running: true });
    expect(live).toContain('● running');
    expect(live).toContain('id="live" data-session="s"');
    expect(live).not.toContain('data-refresh="1"'); // the live card polls instead
  });

  it('puts background work in the conversation by time, and what still runs in one line', () => {
    const at = (m: number) => Date.parse('2026-12-06T10:00:00Z') + m * 60_000;
    const iso = (m: number) => new Date(at(m)).toISOString();
    const html = sessionPage(
      ctx,
      undefined,
      's',
      [
        { kind: 'user', time: iso(0), text: 'deploy it' },
        { kind: 'assistant', time: iso(10), text: 'Deploy is **live**.' },
      ],
      {
        background: {
          tasks: [
            {
              label: 'Deploy app',
              state: 'failed',
              startedAt: at(2),
              endedAt: at(5),
              exitCode: 1,
              log: '/l',
              logTail: 'boom',
            },
            { label: 'Watch logs', state: 'running', startedAt: at(12) },
          ],
          tools: [],
          now: at(15),
        },
      },
    );
    const order = [
      'deploy it',
      'Started in the background: <b>Deploy app</b>',
      'Background task failed: <b>Deploy app</b> · exit 1',
      'Deploy is <b>live</b>',
      'Started in the background: <b>Watch logs</b>',
    ];
    const spots = order.map((t) => html.indexOf(t));
    expect(spots.every((n) => n > 0)).toBe(true);
    expect([...spots].sort((a, b) => a - b)).toEqual(spots);
    expect(html).toContain('<pre>boom</pre>');
    expect(html).toContain('● 1 running in the background:</span><b>Watch logs</b>');
    expect(html).toContain('id="bg" data-poll="1"');
    expect(html).not.toContain('In the background</div>');
  });

  it("shows a job's reply once: in Result, with a pointer where it sits in the conversation", () => {
    const r = run(5, 'review', 'ok', { sessionId: 's', output: 'Brief **here**' });
    const html = sessionPage(
      ctx,
      undefined,
      's',
      [
        { kind: 'user', text: 'Run review' },
        { kind: 'assistant', text: 'Reading the files.' },
        { kind: 'assistant', text: 'Brief **here**\n' },
      ],
      { jobName: 'Review', run: r },
    );
    expect(html.match(/Brief <b>here<\/b>/g)).toHaveLength(1);
    expect(html).toContain('Reading the files.');
    expect(html).toContain("Claude's reply is in <b>Result</b> above.");
  });

  it("keeps a job's name after a reply in its thread, and shows that reply as a chat", () => {
    const r = run(6, 'review', 'ok', {
      kind: 'chat',
      jobId: undefined,
      sessionId: 's',
      output: 'It is **fine**',
    });
    const html = sessionPage(
      ctx,
      undefined,
      's',
      [
        { kind: 'user', text: 'why no name?' },
        { kind: 'assistant', text: 'It is **fine**' },
      ],
      { jobName: 'Review', run: r },
    );
    expect(html).toContain('<h1 id="session-title">Review</h1>');
    expect(html).not.toContain('<div class="title">Result');
    expect(html).toContain('data-end="1"');
  });
});

describe('models section', () => {
  const projects = [
    { dir: '/r/shop', config: { name: 'shop', title: 'Shop', chatModel: 'sonnet', selfImprove: 'always' } },
    { dir: '/r/blog', config: { name: 'blog', chatModel: 'sonnet', selfImprove: 'off' } },
  ] as unknown as Project[];
  const job = (name: string, extra: Partial<JobView> = {}) =>
    ({
      id: name,
      name,
      enabled: true,
      running: false,
      tz: 'UTC',
      skills: [],
      model: 'sonnet',
      ...extra,
    }) as JobView;
  const jobs = [
    job('SLA', { stepModels: ['haiku'] }),
    job('Audit', { harness: 'agy', model: 'gemini-3-pro', handoff: { harness: 'claude', model: 'opus' } }),
    job('GA4'),
    job('GST', { effort: 'max' }),
  ];

  it('lists each purpose with its model, most-used first', () => {
    const uses = modelUses(projects, jobs, {
      voice: ['gemini-a', 'gemini-b'],
    });
    expect(uses).toEqual([
      { purpose: 'Chat', model: 'sonnet', used: 'Shop, blog' },
      { purpose: 'Jobs', model: 'sonnet', used: '2 jobs: SLA, GA4' },
      { purpose: 'Jobs', model: 'agy · gemini-3-pro', used: '1 job: Audit' },
      // A job with its own effort is listed apart from those at the host's.
      { purpose: 'Jobs', model: 'sonnet · max', used: '1 job: GST' },
      { purpose: 'Job steps', model: 'haiku', used: '1 job: SLA' },
      { purpose: 'After approval', model: 'opus', used: '1 job: Audit' },
      {
        purpose: 'Learning',
        model: 'same as the run',
        used: 'a turn after a chat or job run, in its session',
      },
      {
        purpose: 'Voice notes',
        model: 'gemini-a → gemini-b',
        used: 'speech-to-text for voice notes, tried in order',
      },
    ]);
  });

  it('shows on the start page with the effort, folded', () => {
    const page = homeParts(
      { projects, timeZone: 'UTC', agentName: 'Tara' },
      { jobs: [], uptimeSeconds: 1, now: 0, models: modelUses(projects, jobs), effort: 'high' },
    ).models;
    expect(page).toContain(
      '<summary>Models <span class="dim">· effort high unless a job sets its own</span>',
    );
    expect(page).toContain('<code>sonnet · max</code>');
    expect(page).toContain('<span class="when">Job steps</span>');
    expect(page).toContain('<code>agy · gemini-3-pro</code>');
    expect(page).not.toContain('Voice notes');
  });
});

describe('a running session', () => {
  const store = new Store(':memory:');
  const SESSION = '22222222-2222-4333-8444-555555555555';
  const task = {
    id: 't1',
    project: 'shop',
    kind: 'job' as const,
    title: 'SLA Report',
    thread: { channel: 'C1', ts: '200.1' },
    jobId: 'sla',
    startedAt: Date.now() - 65_000,
    status: 'running' as 'running' | 'aborted',
    steps: [
      {
        id: 's1',
        text: 'Reading <b>notes</b>',
        state: 'ok' as const,
        depth: 0 as const,
        at: Date.now() - 60_000,
      },
    ],
    stepCount: 1,
    text: 'Checking the portal',
  };
  // A reply in a dashboard thread: its task names that thread.
  const WEB_SESSION = '33333333-3333-4333-8444-555555555555';
  const reply = { ...task, id: 't2', kind: 'chat' as const, thread: { channel: 'web-shop', ts: '300.1' } };
  const stopped: string[] = [];
  let base = '';
  let close = () => {};

  beforeAll(async () => {
    store.saveSession({
      threadKey: 'web-shop:300.1',
      project: 'shop',
      sessionId: WEB_SESSION,
      model: 'opus',
      started: true,
    });
    store.saveSession({
      threadKey: 'C1:200.1',
      project: 'shop',
      sessionId: SESSION,
      model: 'opus',
      started: true,
    });
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler: { list: () => [], plannedRuns: () => [] } as unknown as Scheduler,
      store,
      projects: ['shop'],
      log: { info() {}, warn() {}, error() {} },
      adminToken: 'key',
      decisionsFromLocal: true,
      activity: {
        tasks: () => [task, reply],
        usage: () => undefined,
        stop: (id: string) => {
          stopped.push(id);
          return true;
        },
      },
      dashboard: {
        projects: [{ dir: '/srv/repos/shop', config: { name: 'shop', title: 'Shop' } } as unknown as Project],
        timeZone: 'UTC',
        agentName: 'Tara',
      },
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  });
  afterAll(() => close());

  it('shows its steps live, and only an unlocked browser can stop it', async () => {
    const page = await fetch(`${base}/sessions/${SESSION}`, { headers: { accept: 'text/html' } }).then((r) =>
      r.text(),
    );
    expect(page).toContain(`id="live" data-session="${SESSION}"`);
    expect(page).not.toContain('data-stop="1"');
    const unlocked = await fetch(`${base}/sessions/${SESSION}`, {
      headers: { accept: 'text/html', cookie: 'tara_admin=key' },
    }).then((r) => r.text());
    expect(unlocked).toContain('data-stop="1"');

    const live = (await fetch(`${base}/sessions/${SESSION}/live`).then((r) => r.json())) as {
      running: boolean;
      task: { steps: { text: string }[] };
    };
    expect(live.running).toBe(true);
    expect(live.task.steps[0]?.text).toBe('Reading <b>notes</b>');

    expect((await fetch(`${base}/sessions/${SESSION}/stop`, { method: 'POST' })).status).toBe(403);
    const ok = await fetch(`${base}/sessions/${SESSION}/stop`, {
      method: 'POST',
      headers: { cookie: 'tara_admin=key' },
    });
    expect(ok.status).toBe(200);
    expect(stopped).toEqual(['t1']);

    task.status = 'aborted';
    const ended = (await fetch(`${base}/sessions/${SESSION}/live`).then((r) => r.json())) as {
      running: boolean;
    };
    expect(ended.running).toBe(false);
    const after = await fetch(`${base}/sessions/${SESSION}/stop`, {
      method: 'POST',
      headers: { cookie: 'tara_admin=key' },
    });
    expect(after.status).toBe(409);

    // Idle now: the page watches for the next turn instead of staying still.
    const idle = await fetch(`${base}/sessions/${SESSION}`, { headers: { accept: 'text/html' } }).then((r) =>
      r.text(),
    );
    expect(idle).not.toContain('id="live"');
    expect(idle).toContain("'/live'");
  });

  it('shows a reply in a dashboard thread as running on its session', async () => {
    const live = (await fetch(`${base}/sessions/${WEB_SESSION}/live`).then((r) => r.json())) as {
      running: boolean;
      task: { id: string };
    };
    expect(live.running).toBe(true);
    expect(live.task.id).toBe('t2');
    const page = await fetch(`${base}/t/web-shop/300.1`, { headers: { accept: 'text/html' } }).then((r) =>
      r.text(),
    );
    expect(page).toContain(`id="live" data-session="${WEB_SESSION}"`);
  });
});

describe('approvals page', () => {
  const NOW = Date.parse('2026-11-10T05:00:00Z');
  const ctx: DashboardContext = {
    projects: [
      { dir: '/r/shop', config: { name: 'shop', title: 'Shop', approvals: { expireDays: 7 } } },
      { dir: '/r/jobs', config: { name: 'jobs', title: 'Support' } },
    ] as unknown as Project[],
    timeZone: 'UTC',
    agentName: 'Tara',
  };
  const card = (
    id: string,
    kind: string,
    mode: 'queue' | 'resume',
    hours: number,
    extra: Partial<Item> = {},
  ): Item =>
    ({
      id,
      project: 'shop',
      kind,
      mode,
      title: `Card ${id}`,
      body: 'Details',
      media: [],
      fields: [],
      checks: [],
      options: kind === 'notice' ? ['Seen', 'Something is wrong'] : ['Approve', 'Skip'],
      runNow: false,
      status: 'pending',
      createdAt: NOW - hours * 3_600_000,
      updatedAt: NOW,
      ...extra,
    }) as Item;
  const items = [
    card('q-new', 'decision', 'resume', 1),
    card('q-run', 'login', 'resume', 2, { jobId: 'scout', source: 'scout' }),
    card('q-old', 'decision', 'resume', 150),
    card('d1', 'ticket', 'queue', 5),
    card('d2', 'ticket', 'queue', 6),
    card('d3', 'seo-code-change', 'queue', 7),
    card('n1', 'notice', 'resume', 3),
    card('n2', 'notice', 'resume', 4),
    ...['a', 'b', 'c', 'd', 'e', 'f'].map((k, i) => card(`k${i}`, `kind-${k}`, 'queue', 8)),
  ];
  const page = approvalsPage(ctx, {
    tab: 'waiting',
    items,
    counts: { waiting: 14, done: 500 },
    queues: () => ({}),
    canDecide: true,
    now: NOW,
    jobNames: new Map([['shop:scout', 'Morning Scout']]),
  });
  const at = (text: string) => page.indexOf(text);

  it('shows failing jobs and health problems first, as cards with what can be done', () => {
    const withProblems = approvalsPage(ctx, {
      tab: 'waiting',
      items: [card('q1', 'decision', 'resume', 1)],
      counts: { waiting: 1, done: 0 },
      queues: () => ({}),
      canDecide: true,
      now: NOW,
      problems: [
        {
          key: 'health:disk:1',
          tier: 'urgent',
          kind: 'health',
          title: 'Disk has a problem',
          detail: '95% used',
        },
        {
          key: 'job-failing:shop/sla:2',
          tier: 'urgent',
          kind: 'job-failing',
          project: 'shop',
          title: 'SLA failed 2 times in a row',
          detail: 'login <expired>',
        },
      ],
    });
    const p = (t: string) => withProblems.indexOf(t);
    expect(p('id="problems"')).toBeLessThan(p('Needs your answer'));
    expect(p('SLA failed 2 times')).toBeLessThan(p('Disk has a problem')); // jobs first
    expect(withProblems).toContain('data-action="run" data-job="shop/sla" data-name="SLA">Run now');
    expect(withProblems).toContain('<pre>login &lt;expired&gt;</pre>');
    expect(withProblems).toContain('data-recheck>Check again');
    expect(withProblems).toContain('href="/health">Open Health');
    expect(withProblems).toContain('data-skip="job-failing:shop/sla:2"');
    const locked = approvalsPage(ctx, {
      tab: 'waiting',
      items: [],
      counts: { waiting: 0, done: 0 },
      queues: () => ({}),
      canDecide: false,
      now: NOW,
      problems: [{ key: 'health:disk:1', tier: 'urgent', kind: 'health', title: 'Disk has a problem' }],
    });
    expect(locked).not.toContain('data-recheck>');
    expect(locked).not.toContain('data-skip=');
    expect(locked).not.toContain('Nothing waiting for you');
  });

  it('gives health cards their fixes: Open its page, Run a missed job, Fix with Claude; amber ones last', () => {
    const html = approvalsPage(ctx, {
      tab: 'waiting',
      items: [],
      counts: { waiting: 0, done: 0 },
      queues: () => ({}),
      canDecide: true,
      now: NOW,
      problems: [
        {
          key: 'health:jobs:shop:skills:1',
          tier: 'later',
          kind: 'health',
          project: 'shop',
          title: 'Skill size needs a look',
          warn: true,
        },
        {
          key: 'health:project:shop:Logins:Store:1',
          tier: 'urgent',
          kind: 'health',
          project: 'shop',
          title: 'Store has a problem',
          detail: 'Signed out',
          link: 'https://store.example.com/login',
        },
        {
          key: 'health:jobs:shop:slot:scout:1',
          tier: 'later',
          kind: 'health',
          project: 'shop',
          title: 'Morning Scout needs a look',
          warn: true,
        },
        {
          key: 'health:tara:restore-test:1',
          tier: 'urgent',
          kind: 'health',
          title: 'Restore test has a problem',
        },
      ],
    });
    const at = (t: string) => html.indexOf(t);
    expect(at('Store has a problem')).toBeLessThan(at('Skill size needs a look')); // red before amber
    expect(html).toContain('class="card item warn" data-problem="health:jobs:shop:skills:1"');
    expect(html).toContain(
      'href="https://store.example.com/login" target="_blank" rel="noopener">Open store.example.com',
    );
    expect(html).toContain('data-action="run" data-job="shop/scout" data-name="Morning Scout">Run now');
    expect(html).toContain('data-project="shop">Fix with Claude');
    expect(html).toContain('data-project="auto">Fix with Claude'); // no project: Auto picks one
    expect(html).toContain('Store has a problem (project shop), as the Health page says: Signed out');
    const locked = approvalsPage(ctx, {
      tab: 'waiting',
      items: [],
      counts: { waiting: 0, done: 0 },
      queues: () => ({}),
      canDecide: false,
      now: NOW,
      problems: [
        {
          key: 'health:tara:restore-test:1',
          tier: 'urgent',
          kind: 'health',
          title: 'Restore test has a problem',
        },
      ],
    });
    expect(locked).not.toContain('data-fix=');
  });

  it('puts questions first (paused runs, then the oldest), then notices, then drafts by kind', () => {
    expect(at('Needs your answer')).toBeLessThan(at('For your information'));
    expect(at('For your information')).toBeLessThan(at('Drafts to send'));
    expect(at('id="item-q-run"')).toBeLessThan(at('id="item-q-old"'));
    expect(at('id="item-q-old"')).toBeLessThan(at('id="item-q-new"'));
    expect(page).toContain(
      '<h3>Ticket</h3><span>2</span><button type="button" class="btn ghost more" data-bulk="Approve"',
    );
    expect(page).toContain('data-bulk="Seen" data-notice data-label="Mark all seen"');
  });

  it('merges several drafts of one kind into one card, and says why an option is off', () => {
    expect(page).toContain(
      '<div data-group class="card merged"><div class="sec-head sub-head"><h3>Ticket</h3>',
    );
    // One draft of a kind stays a card of its own.
    expect(page).not.toContain('class="card merged"><div class="sec-head sub-head"><h3>SEO code change</h3>');
    const stuck = approvalsPage(ctx, {
      tab: 'waiting',
      items: [
        card('b1', 'ticket', 'queue', 1, {
          checks: [{ text: 'Role closed', blocking: true }],
          reply: 'Use the new link',
        }),
        card('b2', 'ticket', 'queue', 2),
      ],
      counts: { waiting: 2, done: 0 },
      queues: () => ({}),
      canDecide: true,
      now: NOW,
    });
    expect(stuck).toContain('<span>2 · 1 need a fix</span>');
    expect(stuck).toContain('disabled title="Can&#39;t approve yet: Role closed"');
    expect(stuck).toContain('<div class="why">⛔ Approve is off: Role closed.');
    expect(stuck).toContain('data-open-note>Fix it…</button>');
    expect(stuck).toContain('✏️ Revising: Use the new link. Tara is on it');
  });

  it('folds cards, names the job, warns before expiry and caps the Done count', () => {
    expect(page).toContain('class="card item" id="item-q-new"');
    expect(page).toContain('data-fold aria-expanded="false"');
    expect(page).toContain('<span>Morning Scout</span><span class="tag warn">a run is waiting</span>');
    expect(page.slice(at('id="item-q-old"'), at('id="item-q-new"'))).toContain('expires in 18h');
    expect(page.slice(at('id="item-q-new"'), at('id="item-d1"'))).not.toContain('expires'); // 1h old: no warning
    expect(page).toContain('Done<small>500+</small>');
  });

  it('shows the six biggest kinds and folds the rest under More, with readable names', () => {
    expect(kindLabel('seo-code-change')).toBe('SEO code change');
    expect(kindLabel('ga4-admin')).toBe('GA4 admin');
    expect(kindLabel('client-x-reply')).toBe('Client X reply');
    const more = page.slice(at('class="kinds-more"'));
    expect(more).toContain('More<small>');
    expect(page.slice(0, at('class="kinds-more"'))).toContain('Ticket<small>2</small>');
  });
});

describe('queue page', () => {
  const NOW = Date.parse('2026-11-10T05:00:00Z'); // 10:30 IST
  const ctx: DashboardContext = {
    projects: [{ dir: '/r/shop', config: { name: 'shop', title: 'Shop' } }] as unknown as Project[],
    timeZone: 'Asia/Kolkata',
    agentName: 'Tara',
  };
  const QUEUES = {
    content: {
      executor: { job: 'publish' },
      batch: 1,
      slots: '30 18 * * *',
      caps: {},
      gapMinutes: 0,
      reorder: true,
    },
    channel: {
      executor: { job: 'publish' },
      batch: 1,
      fills: 'content',
      caps: {},
      gapMinutes: 0,
      reorder: true,
    },
    linkedin: {
      executor: { external: true },
      batch: 1,
      windows: { EU: { tz: 'Europe/London', days: 'tue-thu', from: '09:00', to: '11:00' } },
      caps: {},
      gapMinutes: 0,
    },
  } as unknown as Record<string, QueueConfig>;
  const draft = (id: string, queue: string, days: number, extra: Partial<Item> = {}): Item =>
    ({
      id,
      project: 'shop',
      kind: 'reel',
      mode: 'queue',
      queue,
      title: `Reel ${id}`,
      body: `Caption of **${id}**`,
      media: [],
      fields: [{ key: 'title', label: 'YouTube title', type: 'text', value: `Title ${id}` }],
      checks: [],
      options: ['Approve'],
      runNow: false,
      status: 'approved',
      decidedAt: NOW - days * 86_400_000,
      createdAt: NOW - days * 86_400_000,
      updatedAt: NOW,
      ...extra,
    }) as Item;
  const data = (approved: Item[], finished: Item[] = []) =>
    queuePage(ctx, {
      approved,
      running: [],
      pending: [],
      finished,
      queues: () => QUEUES,
      canDecide: false,
      now: NOW,
    });

  it('shows no send time on rows, only holds; a filling queue waits for the queue it fills', () => {
    const page = data(
      [
        draft('a', 'content', 7),
        draft('b', 'content', 4),
        draft('h', 'content', 4, { runAfter: NOW + 3 * 86_400_000 }),
        draft('c', 'channel', 10),
      ],
      [draft('old', 'content', 9, { status: 'done', finishedAt: NOW - 16 * 3_600_000 })],
    );
    // The section head has the next slot; rows don't guess theirs.
    expect(page).toContain('next slot Tue 10 Nov, 6:30 pm');
    expect(page).not.toContain('goes out Tue');
    expect(page).not.toContain('~ Wed');
    expect(page.match(/<span class="tag">not before /g)).toHaveLength(1);
    expect(page).toContain("after content's 3 items");
    expect(page).toContain('waits while content has 3');
    expect(page).toContain('<span>last out 16h ago</span>');
    // Waiting more than 3 days: amber.
    expect(page).toContain('<span class="tag warn">approved 7d ago</span>');
  });

  it('opens a row to show the approved draft, and opens "Other queues" when something there is old', () => {
    const page = data([draft('a', 'content', 1), draft('l', 'linkedin', 15)]);
    expect(page).toContain(
      '<button type="button" class="fold-btn" data-fold aria-expanded="false"><span class="title">Reel a</span>',
    );
    expect(page).toContain('<div class="fold">Caption of <b>a</b>');
    expect(page).toContain('<b>YouTube title</b><div>Title a</div>');
    expect(page).toContain('<span>approved 1d ago</span>');
    expect(page).toContain('<details class="others" open>');
    expect(data([draft('a', 'content', 1), draft('l', 'linkedin', 1)])).toContain('<details class="others">');
  });
});

describe('jobs page', () => {
  const NOW = Date.parse('2026-11-10T05:00:00Z');
  const ctx: DashboardContext = {
    projects: [
      { dir: '/r/shop', config: { name: 'shop', title: 'Shop' } },
      { dir: '/r/empty', config: { name: 'empty', title: 'Empty' } },
    ] as unknown as Project[],
    timeZone: 'UTC',
    agentName: 'Tara',
  };
  const run = (jobId: string, minutes: number, cost: number, status = 'ok'): StoredRun => ({
    id: 1,
    kind: 'job',
    project: 'shop',
    jobId,
    startedAt: NOW - 3_600_000,
    endedAt: NOW - 3_600_000 + minutes * 60_000,
    status,
    costUsd: cost,
  });
  const weeks = jobWeeks([
    ...[3, 4, 4, 5].map((m, i) => ({ ...run('review', m, 10), id: i + 1, threadKey: `C1:${i}` })),
    run('review', 0, 0, 'silent'),
    run('watch', 1, 2),
    // A long UI test, continued twice after cards in the same thread: only its first run counts.
    ...[170, 2, 1].map((m, i) => ({
      ...run('ui', m, 1),
      id: 10 + i,
      threadKey: 'C1:ui',
      startedAt: NOW - 9e6 + i * 2e5,
    })),
    ...[160, 180].map((m, i) => ({ ...run('ui', m, 1), id: 20 + i, threadKey: `C1:ui${i}` })),
  ]);
  const job = (id: string, extra: Partial<JobView> = {}): JobView => ({
    id,
    name: id.toUpperCase(),
    enabled: true,
    running: false,
    tz: 'UTC',
    skills: [],
    model: 'opus',
    project: 'shop',
    recent: [],
    cron: '0 10 * * 6',
    week: weeks.get(`shop:${id}`),
    ...extra,
  });
  const page = jobsPage(
    ctx,
    [
      job('review', { durationMinutes: 45, effort: 'max', stepEfforts: ['low'] }),
      job('watch', { cron: '*/10 * * * *' }),
      job('sender', { cron: undefined, queues: ['outbox'] }),
      job('filer', { cron: undefined }),
    ],
    NOW,
  );

  it("works out each job's week: runs, cost and how long a run that worked takes", () => {
    expect(weeks.get('shop:review')).toEqual({ runs: 5, costUsd: 40, typicalMinutes: 4 });
    expect(weeks.get('shop:watch')?.typicalMinutes).toBeUndefined(); // fewer than 3 runs that worked
    expect(weeks.get('shop:ui')?.typicalMinutes).toBe(180); // not 2: continuations don't count
    expect(lengthOff(45, 4)).toBe(true);
    expect(lengthOff(15, 20)).toBe(false);
  });

  it('shows usage, a far-off planned length with its fix, plain schedules, and folds queue jobs', () => {
    expect(page).toContain('≈$42 of usage at API prices; the top 3 jobs used 100%');
    expect(page).toContain('≈95% of job usage · 5 runs · $40 this week');
    expect(page).toContain(
      'takes ~4 min (planned 45)</span><button type="button" class="btn quiet" data-duration="shop/review" data-minutes="4"',
    );
    expect(page).toContain('<span>Every 10 min</span>');
    expect(page).toContain('<details class="queue-jobs" data-group-box><summary>Run by a queue · 1 job');
    expect(page.indexOf('id="job-shop-sender"')).toBeGreaterThan(page.indexOf('class="queue-jobs"'));
    expect(page).toContain('none (executor of the outbox queue)');
  });

  it("shows a job's own effort on its card and in its details", () => {
    const review = page.slice(page.indexOf('id="job-shop-review"'), page.indexOf('id="job-shop-watch"'));
    expect(review).toContain('<span class="tag dim" title="Runs at --effort max">effort max</span>');
    expect(review).toContain('opus · effort max · step effort: low');
    const watch = page.slice(page.indexOf('id="job-shop-watch"'));
    expect(watch).toContain('opus · default effort');
    expect(watch.slice(0, watch.indexOf('</article>'))).not.toContain('>effort ');
  });

  it('shows every job in All, and splits them in the Scheduled and On demand views', () => {
    expect(page).not.toContain('data-value="empty"');
    expect(page).toContain('data-filter="sort" data-value="usage"');
    expect(page).toContain('data-view="timeline">Timeline</a>');
    expect(page).toContain('data-length="shop/review" data-name="REVIEW" data-minutes="45"');
    expect(page).toContain('<a class="chip on" href="/jobs" data-view="all" aria-current="page">All</a>');
    expect(page).toContain('<a class="chip" href="/jobs?view=scheduled" data-view="scheduled">Scheduled</a>');
    expect(page).toContain('<a class="chip" href="/jobs?view=on-demand" data-view="ondemand">On demand</a>');
    const three = [
      job('review'),
      job('sender', { cron: undefined, queues: ['outbox'] }),
      job('filer', { cron: undefined }),
    ];
    const all = jobsPage(ctx, three, NOW);
    expect(all).toContain('id="job-shop-filer"');
    expect(all).toContain('id="job-shop-review"');
    expect(all).toContain('id="job-shop-sender"');
    const filer = all.slice(all.indexOf('id="job-shop-filer"'));
    expect(filer.slice(0, filer.indexOf('</article>'))).toContain('<span>On demand</span>');
    expect(filer.slice(0, filer.indexOf('</article>'))).not.toContain('data-action="pause"');
    const scheduled = jobsPage(ctx, three, NOW, 'scheduled');
    expect(scheduled).not.toContain('id="job-shop-filer"');
    expect(scheduled).toContain('id="job-shop-review"');
    expect(scheduled).toContain('data-view="scheduled" aria-current="page">Scheduled</a>');
    const onDemand = jobsPage(ctx, three, NOW, 'ondemand');
    expect(onDemand).toContain('id="job-shop-filer"');
    expect(onDemand).not.toContain('id="job-shop-review"');
    expect(onDemand).not.toContain('id="job-shop-sender"');
    expect(onDemand).toContain('data-view="ondemand" aria-current="page">On demand</a>');
    expect(onDemand).not.toContain('data-action="pause"');
    expect(onDemand).toContain('class="btn " data-action="run" data-job="shop/filer"');
    expect(onDemand).toContain('none (on demand: Run now, or ask in chat)');
    expect(onDemand).not.toContain('data-filter="sort"');
    expect(onDemand).toContain('id="q"');
  });
});

describe('sessions page', () => {
  const NOW = Date.parse('2026-11-10T05:00:00Z');
  const ctx: DashboardContext = {
    projects: [{ dir: '/r/shop', config: { name: 'shop', title: 'Shop' } }] as unknown as Project[],
    timeZone: 'UTC',
    agentName: 'Tara',
  };
  const session = (id: string, at: number, run?: Partial<StoredRun>) => ({
    threadKey: `C1:${id}`,
    project: 'shop',
    sessionId: id,
    model: 'opus',
    started: true,
    createdAt: at,
    updatedAt: at,
    turns: 1,
    active: true,
    unread: false,
    lastRun: run
      ? ({
          id: 1,
          kind: 'job',
          project: 'shop',
          startedAt: at,
          endedAt: at + 60_000,
          status: 'ok',
          ...run,
        } as StoredRun)
      : undefined,
  });
  const page = sessionsPage(
    ctx,
    [
      session('chat-1', NOW - 3_600_000, { kind: 'chat' }),
      // A job whose last turn was a learning turn: still a job.
      session('job-1', NOW - 7_200_000, {
        kind: 'learn',
        jobId: 'prep',
        output: '🧾 *Prep:* 12 drafts ready\nmore',
      }),
      session('job-2', NOW - 20 * 3_600_000, {
        kind: 'job',
        jobId: 'audit',
        status: 'failed',
        error: 'login expired',
      }),
      // A reply in a job's thread: the last run is a chat turn, the thread is still the job's.
      { ...session('job-3', NOW - 21 * 3_600_000, { kind: 'chat' }), jobId: 'audit' },
      // No run recorded (a restart stopped it), but a job's prompt.
      { ...session('lost', NOW - 22 * 3_600_000), turns: 0 },
      // A job's first run, still going: nothing recorded yet, the prompt starts with the memory.
      { ...session('live-job', NOW - 30 * 60_000), turns: 0 },
    ],
    new Map([['shop:prep', 'Form Prep']]),
    {},
    {
      preview: (_p, id) =>
        id === 'chat-1'
          ? 'check the redis health\n\nYour folders:\n- Scratch'
          : id === 'lost'
            ? '## Script Output\nThe following data'
            : id === 'live-job'
              ? '## Project memory\n- notes'
              : undefined,
      runningThreads: new Map([
        ['C1:chat-1', undefined],
        ['C1:live-job', 'prep'],
      ]),
      now: NOW,
    },
  );

  it('titles chats by their first message and jobs by name, with what happened', () => {
    expect(page).toContain('💬 check the redis health');
    expect(page).toContain('⏱ Form Prep</span><span class="line">🧾 Prep: 12 drafts ready</span>');
    expect(page).toContain('<span class="line">login expired</span>');
    expect(page).toContain('💬 check the redis health</span>');
    expect(page).not.toContain('Your folders');
    expect(page).toContain('⏱ A job run with no record');
    // A running job's session is named after the job, not its prompt's first line.
    expect(page).toContain(
      '⏱ Form Prep</span>\n<span class="meta"><span class="tag dim">Shop</span><span class="tag">● running</span>',
    );
    expect(page).not.toContain('Project memory');
    expect(page).toContain('⏱ audit</span><span class="line">Last: a reply in its session</span>');
  });

  it('groups by day, marks running sessions and can be searched', () => {
    expect(page.indexOf('>Today</h3>')).toBeLessThan(page.indexOf('chat-1'));
    expect(page.indexOf('>Yesterday</h3>')).toBeGreaterThan(page.indexOf('job-1'));
    expect(page).toContain('<span class="tag">● running</span>');
    expect(page).toContain('<form class="sq" method="get" action="/sessions" role="search">');
    expect(page).toContain('name="q" value=""');
  });

  it('shows each running run on the board, the ones that need you first', () => {
    const live = (over: Partial<LiveCard>): LiveCard => ({
      kind: 'chat',
      project: 'shop',
      title: 'resume ads',
      href: '/t/C1/1',
      startedAt: NOW - 14 * 60_000,
      stepCount: 3,
      cards: [],
      ...over,
    });
    const board = sessionsPage(
      ctx,
      [],
      new Map(),
      {},
      {
        now: NOW,
        live: {
          runs: [
            live({
              step: { text: 'Reading src/sync.ts', state: 'running', at: NOW - 5_000 },
              said: 'Ads resumed on 3 of 5',
            }),
            live({
              kind: 'job',
              title: 'Audit',
              step: { text: 'Bash: npm test', state: 'ok', at: NOW - 12 * 60_000 },
            }),
            live({ title: 'post it', cards: ['Publish the post?'] }),
          ],
          needs: { cards: 4, urgent: 2 },
        },
      },
    );
    expect(board).toContain('● Running now (3)');
    expect(board).toContain(
      '<a href="/approvals">4 cards waiting</a> · <a href="/">2 urgent on the Inbox</a>',
    );
    expect(board).toContain('▸ Reading src/sync.ts');
    expect(board).toContain('“Ads resumed on 3 of 5”');
    expect(board).toContain('<span>14m 0s</span><span>3 steps</span>');
    expect(board).toContain('No new step for 12m 0s');
    expect(board).toContain('Card waiting: Publish the post?');
    // Cards that need you come before the ones that are fine.
    expect(board.indexOf('post it')).toBeLessThan(board.indexOf('Reading src/sync.ts'));
    expect(board.indexOf('⏱ Audit')).toBeLessThan(board.indexOf('Reading src/sync.ts'));
    expect(
      sessionsPage(ctx, [], new Map(), {}, { now: NOW, live: { runs: [], needs: { cards: 0, urgent: 0 } } }),
    ).toContain('○ Nothing running');
  });

  it('searches on the server and keeps the search in every link', () => {
    const found = sessionsPage(ctx, [], new Map(), { state: 'done', q: 'redis & co' }, { now: NOW });
    expect(found).toContain('name="q" value="redis &amp; co"');
    expect(found).toContain('<input type="hidden" name="state" value="done">');
    expect(found).toContain('href="/sessions?q=redis+%26+co"'); // the Active tab
    expect(found).toContain('No sessions match.');
  });

  it('keeps a typed reply as a draft until it is sent', () => {
    const page = sessionPage(ctx, undefined, 's', undefined, { running: true });
    expect(page).toContain('const keepDraft = (box, key) =>');
    expect(page).toContain("keepDraft(box2, 'session:' + id)");
  });

  it('takes the last line Claude wrote for a card', () => {
    expect(lastLine('Checking.\n\nAll 5 listings are live.\n')).toBe('All 5 listings are live.');
    expect(lastLine('')).toBeUndefined();
    expect(lastLine('x'.repeat(300))?.length).toBe(200);
  });
});

describe('page scripts', () => {
  // A quote or backslash lost in a page's inline script stops every button on that page.
  const scripts = (html: string) =>
    [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] as string);
  const parses = (html: string) => {
    for (const js of scripts(html)) expect(() => new Function(js)).not.toThrow();
    return scripts(html).length;
  };
  const NOW = Date.parse('2026-11-10T05:00:00Z');
  const ctx = {
    projects: [{ dir: '/r', config: { name: 'shop', title: 'Shop' } }],
    timeZone: 'UTC',
    agentName: 'Tara',
  } as unknown as DashboardContext;
  const item = {
    id: 'i1',
    project: 'shop',
    kind: 'decision',
    mode: 'resume',
    title: "It's a card",
    body: 'x',
    media: [],
    fields: [],
    checks: [],
    options: ['Approve', 'Skip'],
    runNow: false,
    status: 'pending',
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as Item;

  it('every page script is valid JavaScript', () => {
    expect(
      parses(
        approvalsPage(ctx, {
          tab: 'waiting',
          items: [item],
          counts: { waiting: 1, done: 0 },
          queues: () => ({}),
          canDecide: true,
          now: NOW,
          problems: [{ key: 'health:disk:1', tier: 'urgent', kind: 'health', title: 'Disk has a problem' }],
        }),
      ),
    ).toBeGreaterThan(0);
    expect(
      parses(
        queuePage(ctx, {
          approved: [],
          running: [],
          pending: [],
          queues: () => ({}),
          canDecide: true,
          now: NOW,
        }),
      ),
    ).toBeGreaterThan(0);
    expect(parses(jobsPage(ctx, [], NOW))).toBeGreaterThan(0);
    expect(parses(sessionsPage(ctx, [], new Map(), {}, { now: NOW }))).toBeGreaterThan(0);
    expect(parses(sessionPage(ctx, undefined, 's', undefined, { running: true }))).toBeGreaterThan(0);
    // A session the owner can write in: each of their messages has Edit, and its script parses.
    const editable = sessionPage(
      ctx,
      undefined,
      's',
      [{ kind: 'user', uuid: 'u1', text: '## Message\n\nhi <there>\n\n[Attached image: /x/a.png]' }],
      { canSay: true },
    );
    expect(editable).toContain('data-uuid="u1" data-text="hi &lt;there&gt;"');
    expect(editable).toContain('data-images="[Attached image: /x/a.png]"');
    expect(editable).toContain('data-edit');
    // Claude's replies have Copy, with the Markdown as written.
    expect(sessionPage(ctx, undefined, 's', [{ kind: 'assistant', text: '**Done** <ok>' }])).toContain(
      'data-copy="**Done** &lt;ok&gt;"',
    );
    expect(parses(editable)).toBeGreaterThan(0);
    expect(
      sessionPage(ctx, undefined, 's', [{ kind: 'user', uuid: 'u1', text: '## Message\n\nhi' }]),
    ).not.toContain('data-edit');
    const status = homeParts(ctx, { jobs: [], uptimeSeconds: 0, now: NOW });
    expect(
      parses(
        inboxPage(ctx, {
          runs: [],
          projects: [],
          canSay: true,
          chat: true,
          voice: true,
          alerts: true,
          home: status,
          waiting: { cards: 1, notices: 0 },
          now: NOW,
        }),
      ),
    ).toBeGreaterThan(0);
  });
});

describe('session titles', () => {
  it('names a chat after its message, not the project memory or cards tara puts before it', () => {
    const prompt = [
      '## Project memory',
      'From `.tara/memory.md`, kept by earlier runs. Trust it, but check anything that may have changed since:',
      '',
      '## Posting',
      '- LinkedIn on Tuesdays',
      '',
      '### Recent decisions on cards',
      '22 Nov · ticket · "Refund for order 1042": Skip',
      '',
      '## Cards in this thread',
      '- Draft post (item 7, post, pending)',
      '',
      '<@U095Z4AK2TB>: let’s plan next week linkedin & x post',
      '',
      'Your folders:',
      '- Scratch folder: /tmp/x',
    ].join('\n');
    expect(promptTitle(prompt)).toBe('let’s plan next week linkedin & x post');
  });

  it('uses the first line of any other prompt, cut to fit, and gives up on bare context', () => {
    expect(promptTitle('check the redis health\n\nYour folders:\n- Scratch')).toBe('check the redis health');
    expect(promptTitle(`<@U1>: ${'x'.repeat(100)}`)).toBe(`${'x'.repeat(79)}…`);
    expect(promptTitle('## Project memory\n- notes\n\nRun the job')).toBeUndefined();
    expect(promptTitle(undefined)).toBeUndefined();
  });
});
