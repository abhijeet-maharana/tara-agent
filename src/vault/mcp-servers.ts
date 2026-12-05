import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { RemoteMcpServer } from '../config/schema.js';
import type { Logger } from '../sessions/manager.js';
import type { McpServerRow, Store } from '../store/store.js';
import { type Vault, VaultError } from './vault.js';

/**
 * Remote MCP servers added on the Vault page: per project, a name, an address and an optional bearer
 * token (sealed with TARA_VAULT_KEY). Every run of the project (chat turns, job runs and their steps,
 * learning turns) gets the enabled ones next to tara's own server and the job's. Only HTTP and SSE
 * servers: a form that saved a command to start would let anyone with the dashboard run code, so stdio
 * servers stay in the reviewed `.mcp.json` and jobs files. No OAuth: a headless run can't finish one.
 */

/** A server as the dashboard sees it: never the token. */
export interface McpServerView {
  project: string;
  name: string;
  url: string;
  transport: 'http' | 'sse';
  hasToken: boolean;
  enabled: boolean;
  note?: string;
  createdAt: number;
  updatedAt: number;
  /** Set when the current key can't open its token. */
  unreadable?: boolean;
}

export interface McpServerInput {
  project: string;
  name: string;
  url: string;
  transport?: 'http' | 'sse';
  /** Empty when editing = keep the saved one. */
  token?: string;
  clearToken?: boolean;
  enabled?: boolean;
  note?: string;
}

export interface McpTestResult {
  ok: boolean;
  tools?: string[];
  error?: string;
}

/** Connects to a server and lists its tools (tests pass a fake). */
export type McpConnect = (server: RemoteMcpServer, timeoutMs: number) => Promise<string[]>;

export interface McpServersDeps {
  store: Store;
  vault: Vault;
  log: Logger;
  /** The projects a server may belong to, with their repo dir (for `.mcp.json` names) and their jobs' own server names. */
  projects: () => { name: string; dir: string; jobServers: string[] }[];
  now?: () => number;
  connect?: McpConnect;
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const TEST_TIMEOUT_MS = 10_000;
/** Hosts a token may go to over plain http: this machine, private networks and the tailnet. */
const PLAIN_HTTP_OK =
  /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|[a-z0-9-]+(\.[a-z0-9-]+)*\.(ts\.net|local))$/i;

/** The names in a repo's `.mcp.json` (Claude loads those itself; a second server of that name would clash). */
function repoServerNames(dir: string): string[] {
  try {
    return Object.keys(JSON.parse(readFileSync(path.join(dir, '.mcp.json'), 'utf8')).mcpServers ?? {});
  } catch {
    return [];
  }
}

export const connectAndList: McpConnect = async (server, timeoutMs) => {
  const url = new URL(server.url);
  const requestInit = { headers: server.headers ?? {} };
  const transport =
    server.type === 'sse'
      ? new SSEClientTransport(url, { requestInit })
      : new StreamableHTTPClientTransport(url, { requestInit });
  const client = new Client({ name: 'tara-agent', version: '1' });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs / 1000} s`)), timeoutMs);
  });
  try {
    await Promise.race([client.connect(transport), timeout]);
    const { tools } = await Promise.race([client.listTools(), timeout]);
    return tools.map((t) => t.name);
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => undefined);
  }
};

export class McpServers {
  private readonly now: () => number;

  constructor(private readonly deps: McpServersDeps) {
    this.now = deps.now ?? Date.now;
  }

  private purpose(project: string, name: string): string {
    return `mcp:${project}/${name}`;
  }

  private token(row: McpServerRow): string | undefined {
    return row.token ? this.deps.vault.openValue(this.purpose(row.project, row.name), row.token) : undefined;
  }

  private view(row: McpServerRow): McpServerView {
    let unreadable: boolean | undefined;
    if (row.token)
      try {
        this.token(row);
      } catch {
        unreadable = true;
      }
    const { token, ...rest } = row;
    return { ...rest, hasToken: Boolean(token), ...(unreadable && { unreadable }) };
  }

  list(project?: string): McpServerView[] {
    return this.deps.store.mcpServerRows(project).map((r) => this.view(r));
  }

  private config(row: McpServerRow): RemoteMcpServer {
    const token = this.token(row);
    return {
      type: row.transport,
      url: row.url,
      ...(token && { headers: { Authorization: `Bearer ${token}` } }),
    };
  }

  /**
   * The enabled servers a run of this project gets, in `--mcp-config` shape. A server whose token can't
   * be opened (wrong key) is left out with a warning rather than failing the run.
   */
  forRun(project: string): Record<string, RemoteMcpServer> {
    if (!this.deps.vault.on) return {};
    const out: Record<string, RemoteMcpServer> = {};
    for (const row of this.deps.store.mcpServerRows(project)) {
      if (!row.enabled) continue;
      try {
        out[row.name] = this.config(row);
      } catch (err) {
        this.deps.log.warn(`mcp server ${project}/${row.name} left out: ${(err as Error).message}`);
      }
    }
    return out;
  }

  /** Adds or changes a server (a person, from the dashboard). */
  save(input: McpServerInput, by: string): McpServerView {
    const vault = this.deps.vault;
    if (!vault.on) throw new VaultError(503, vault.problem ?? 'The vault is off');
    const project = this.deps.projects().find((p) => p.name === input.project);
    if (!project) throw new VaultError(400, `Unknown project "${input.project}"`);
    const name = input.name.trim().toLowerCase();
    if (!NAME.test(name))
      throw new VaultError(400, 'Name: 1–40 lowercase letters, digits, _ and -, e.g. "linear"');
    if (name === 'tara') throw new VaultError(400, '"tara" is tara-agent\'s own server');
    if (repoServerNames(project.dir).includes(name))
      throw new VaultError(400, `The project's .mcp.json already has a server "${name}": pick another name`);
    if (project.jobServers.includes(name))
      throw new VaultError(400, `A job of this project has its own server "${name}": pick another name`);
    let url: URL;
    try {
      url = new URL(input.url.trim());
    } catch {
      throw new VaultError(400, 'Address: the full URL, e.g. https://mcp.example.com/mcp');
    }
    if (url.username || url.password)
      throw new VaultError(400, 'Put the token in the token field, not in the address');
    if (!(url.protocol === 'https:' || (url.protocol === 'http:' && PLAIN_HTTP_OK.test(url.hostname))))
      throw new VaultError(
        400,
        'The address must be https (plain http only on this machine, a private network or the tailnet)',
      );
    const old = this.deps.store.mcpServerRow(project.name, name);
    const purpose = this.purpose(project.name, name);
    let token = input.clearToken ? undefined : old?.token;
    if (input.token?.trim()) token = vault.sealValue(purpose, input.token.trim());
    const at = this.now();
    this.deps.store.saveMcpServerRow({
      project: project.name,
      name,
      url: url.href,
      transport: input.transport === 'sse' ? 'sse' : 'http',
      token,
      enabled: input.enabled ?? true,
      note: input.note?.trim().slice(0, 300) || undefined,
      createdAt: old?.createdAt ?? at,
      updatedAt: at,
    });
    const changed = [
      old ? 'changed' : 'added',
      input.token?.trim() && 'new token',
      input.clearToken && 'token removed',
      input.enabled === false && 'off',
    ]
      .filter(Boolean)
      .join(', ');
    vault.log({
      loginId: purpose,
      project: project.name,
      action: 'saved',
      status: 'ok',
      detail: changed,
      by,
    });
    this.deps.log.info(`mcp server ${project.name}/${name} ${changed} by ${by}`);
    return this.view(this.deps.store.mcpServerRow(project.name, name) as McpServerRow);
  }

  delete(project: string, name: string, by: string): void {
    if (!this.deps.store.deleteMcpServerRow(project, name))
      throw new VaultError(404, `No MCP server "${name}" in ${project}`);
    this.deps.vault.log({
      loginId: this.purpose(project, name),
      project,
      action: 'deleted',
      status: 'ok',
      by,
    });
    this.deps.log.info(`mcp server ${project}/${name} deleted by ${by}`);
  }

  /** Connects with the saved address and token and lists the tools; never throws. */
  async test(project: string, name: string): Promise<McpTestResult> {
    const row = this.deps.store.mcpServerRow(project, name);
    if (!row) throw new VaultError(404, `No MCP server "${name}" in ${project}`);
    let server: RemoteMcpServer;
    try {
      server = this.config(row);
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
    try {
      const tools = await (this.deps.connect ?? connectAndList)(server, TEST_TIMEOUT_MS);
      return { ok: true, tools };
    } catch (err) {
      return { ok: false, error: (err as Error).message.slice(0, 300) };
    }
  }
}
