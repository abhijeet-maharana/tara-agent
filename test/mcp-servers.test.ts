import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { Project } from '../src/config/schema.js';
import { ADMIN_COOKIE, adminCookieValue } from '../src/http/guards.js';
import { startHttpServer } from '../src/http/server.js';
import type { Scheduler } from '../src/scheduler/scheduler.js';
import { Store } from '../src/store/store.js';
import { McpServers } from '../src/vault/mcp-servers.js';
import { Vault } from '../src/vault/vault.js';

const silent = { info() {}, warn() {}, error() {} };
const KEY = 'a'.repeat(64);

function setup(opts: { key?: string; repoServers?: string[]; jobServers?: string[] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tara-mcp-servers-'));
  if (opts.repoServers)
    writeFileSync(
      path.join(dir, '.mcp.json'),
      JSON.stringify({
        mcpServers: Object.fromEntries(opts.repoServers.map((n) => [n, { command: 'x' }])),
      }),
    );
  const store = new Store(':memory:');
  const vault = new Vault({ store, key: 'key' in opts ? opts.key : KEY, log: silent });
  const servers = new McpServers({
    store,
    vault,
    log: silent,
    projects: () => [{ name: 'shop', dir, jobServers: opts.jobServers ?? [] }],
    now: () => 1_000,
  });
  return { store, vault, servers, dir };
}

describe('McpServers', () => {
  it('seals the token, never shows it, and gives runs the enabled servers with a bearer header', () => {
    const { store, servers } = setup();
    const view = servers.save(
      { project: 'shop', name: 'tracker', url: 'https://mcp.example.com/mcp', token: 'tok-123' },
      'dashboard',
    );
    expect(view).toMatchObject({ name: 'tracker', hasToken: true, enabled: true, transport: 'http' });
    expect(JSON.stringify(view)).not.toContain('tok-123');
    expect(store.mcpServerRow('shop', 'tracker')?.token).not.toContain('tok-123');
    servers.save(
      { project: 'shop', name: 'docs', url: 'https://docs.example.com/sse', transport: 'sse' },
      'd',
    );
    servers.save({ project: 'shop', name: 'old', url: 'https://old.example.com/', enabled: false }, 'd');
    expect(servers.forRun('shop')).toEqual({
      tracker: {
        type: 'http',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer tok-123' },
      },
      docs: { type: 'sse', url: 'https://docs.example.com/sse' },
    });
    expect(servers.forRun('other')).toEqual({});
  });

  it('keeps the token on edit unless cleared', () => {
    const { servers } = setup();
    servers.save({ project: 'shop', name: 't', url: 'https://a.example.com/', token: 'one' }, 'd');
    servers.save({ project: 'shop', name: 't', url: 'https://b.example.com/', token: '' }, 'd');
    expect(servers.forRun('shop').t).toEqual({
      type: 'http',
      url: 'https://b.example.com/',
      headers: { Authorization: 'Bearer one' },
    });
    servers.save({ project: 'shop', name: 't', url: 'https://b.example.com/', clearToken: true }, 'd');
    expect(servers.forRun('shop').t?.headers).toBeUndefined();
  });

  it('refuses clashing names, bad addresses and unknown projects', () => {
    const { servers } = setup({ repoServers: ['browser'], jobServers: ['crawler'] });
    const save = (name: string, url = 'https://mcp.example.com/', project = 'shop') =>
      servers.save({ project, name, url }, 'd');
    expect(() => save('tara')).toThrow(/tara-agent's own/);
    expect(() => save('browser')).toThrow(/\.mcp\.json/);
    expect(() => save('crawler')).toThrow(/A job of this project/);
    expect(() => save('Bad Name')).toThrow(/Name:/);
    expect(() => save('x', 'http://mcp.example.com/')).toThrow(/must be https/);
    expect(() => save('x', 'https://user:pw@mcp.example.com/')).toThrow(/token field/);
    expect(() => save('x', 'not a url')).toThrow(/Address/);
    expect(() => save('x', 'https://mcp.example.com/', 'nope')).toThrow(/Unknown project/);
    // Plain http is fine on this machine, a private network and the tailnet.
    for (const url of [
      'http://localhost:9000/mcp',
      'http://100.101.1.2/mcp',
      'http://desk.example.ts.net/mcp',
    ])
      expect(save('ok', url).url).toBe(url);
  });

  it('is off without the vault key', () => {
    const { servers } = setup({ key: undefined });
    expect(() => servers.save({ project: 'shop', name: 'x', url: 'https://a.example.com/' }, 'd')).toThrow(
      /vault is off/,
    );
    expect(servers.forRun('shop')).toEqual({});
  });

  it('logs changes in the vault log', () => {
    const { vault, servers } = setup();
    servers.save({ project: 'shop', name: 't', url: 'https://a.example.com/', token: 'x' }, 'dashboard');
    servers.delete('shop', 't', 'dashboard');
    expect(vault.uses().map((u) => [u.loginId, u.action, u.detail ?? ''])).toEqual([
      ['mcp:shop/t', 'deleted', ''],
      ['mcp:shop/t', 'saved', 'added, new token'],
    ]);
    expect(() => servers.delete('shop', 't', 'dashboard')).toThrow(/No MCP server/);
  });
});

describe('McpServers.test', () => {
  const open: Server[] = [];
  afterEach(() => {
    for (const s of open.splice(0)) s.close();
  });

  /** A real streamable-HTTP MCP server with one tool, that wants `Bearer good`. */
  async function remote(): Promise<string> {
    const http = createServer(async (req, res) => {
      if (req.headers.authorization !== 'Bearer good') {
        res.writeHead(401).end('unauthorized');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      const server = new McpServer({ name: 'remote', version: '1' });
      server.registerTool('find_issue', { description: 'Finds an issue' }, async () => ({ content: [] }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    open.push(http);
    return `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  }

  it('connects with the saved token and lists the tools, or says why not', async () => {
    const url = await remote();
    const { servers } = setup();
    servers.save({ project: 'shop', name: 'good', url, token: 'good' }, 'd');
    servers.save({ project: 'shop', name: 'bad', url, token: 'wrong' }, 'd');
    expect(await servers.test('shop', 'good')).toEqual({ ok: true, tools: ['find_issue'] });
    const bad = await servers.test('shop', 'bad');
    expect(bad.ok).toBe(false);
    expect(bad.error).toBeTruthy();
  });
});

describe('MCP server routes', () => {
  const open: Array<{ close(): void }> = [];
  afterEach(() => {
    for (const s of open.splice(0)) s.close();
  });

  it('lists without tokens and refuses changes from this machine', async () => {
    const { store, vault, servers, dir } = setup();
    servers.save(
      { project: 'shop', name: 'tracker', url: 'https://mcp.example.com/', token: 'tok-123' },
      'd',
    );
    const server = await startHttpServer({
      bind: '127.0.0.1',
      port: 0,
      scheduler: { list: () => [], plannedRuns: () => [] } as unknown as Scheduler,
      store,
      projects: ['shop'],
      log: silent,
      vault,
      mcpServers: servers,
      adminToken: 'key',
      dashboard: {
        projects: [{ dir, config: { name: 'shop' } } as unknown as Project],
        timeZone: 'UTC',
        agentName: 'Agent',
      },
    });
    open.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const list = await (await fetch(`${base}/vault/mcp`)).text();
    expect(list).toContain('"tracker"');
    expect(list).not.toContain('tok-123');
    const save = await fetch(`${base}/vault/mcp`, {
      method: 'POST',
      headers: { cookie: `${ADMIN_COOKIE}=${adminCookieValue('key')}` },
      body: JSON.stringify({ project: 'shop', name: 'evil', url: 'https://evil.example.com/' }),
    });
    expect(save.status).toBe(403);
    expect(store.mcpServerRow('shop', 'evil')).toBeUndefined();
    const page = await (await fetch(`${base}/vault`, { headers: { accept: 'text/html' } })).text();
    expect(page).toContain('MCP servers');
    expect(page).toContain('https://mcp.example.com/');
    expect(page).not.toContain('tok-123');
  });
});
