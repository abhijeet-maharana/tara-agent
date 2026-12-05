import type { McpServers } from '../../vault/mcp-servers.js';
import type { Vault } from '../../vault/vault.js';
import type { ServerContext } from '../context.js';
import { readJson, str } from '../io.js';
import { type Route, route } from '../router.js';

/**
 *   GET  /vault                  {on, problem?, logins, uses}: never a secret
 *   POST /vault                  {id, service, account?, loginUrl, sites?, projects, password?, totp?, clearTotp?, openWith?, note?}
 *   POST /vault/<id>/delete
 *   POST /vault/<id>/reveal      → {account?, password, code?} (logged)
 *   GET  /vault/mcp              remote MCP servers (never a token)
 *   POST /vault/mcp              {project, name, url, transport?, token?, clearToken?, enabled?, note?}
 *   POST /vault/mcp/<project>/<name>/delete
 *   POST /vault/mcp/<project>/<name>/test   → {ok, tools?, error?}
 * Every POST needs a person: an unlocked browser on another device (`c.human`), like decisions.
 */
export function vaultRoutes(c: ServerContext, vault: Vault, mcp?: McpServers): Route<unknown>[] {
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return [
    route('GET /vault', () => ({
      on: vault.on,
      ...(vault.problem && { problem: vault.problem }),
      logins: vault.list(),
      uses: vault.uses({ limit: 100 }),
    })),
    route('POST /vault', async ({ req }) => {
      const by = c.human(req);
      const body = await readJson(req);
      return vault.save(
        {
          id: str(body.id) ?? '',
          service: str(body.service) ?? '',
          account: str(body.account),
          loginUrl: str(body.loginUrl) ?? '',
          sites: list(body.sites),
          projects: list(body.projects).filter((p) => c.options.projects.includes(p)),
          password: typeof body.password === 'string' ? body.password : undefined,
          totp: str(body.totp),
          clearTotp: body.clearTotp === true,
          openWith: str(body.openWith),
          note: str(body.note)?.slice(0, 300),
        },
        by,
      );
    }),
    route('POST /vault/:id/delete', ({ req, params }) => {
      vault.delete(params.id ?? '', c.human(req));
      return { ok: true };
    }),
    route('POST /vault/:id/reveal', ({ req, params }) => vault.reveal(params.id ?? '', c.human(req))),
    ...(mcp
      ? [
          route('GET /vault/mcp', () => ({ servers: mcp.list() })),
          route('POST /vault/mcp', async ({ req }) => {
            const by = c.human(req);
            const body = await readJson(req);
            return mcp.save(
              {
                project: str(body.project) ?? '',
                name: str(body.name) ?? '',
                url: str(body.url) ?? '',
                transport: body.transport === 'sse' ? 'sse' : 'http',
                token: typeof body.token === 'string' ? body.token : undefined,
                clearToken: body.clearToken === true,
                enabled: body.enabled !== false,
                note: str(body.note),
              },
              by,
            );
          }),
          route('POST /vault/mcp/:project/:name/delete', ({ req, params }) => {
            mcp.delete(params.project ?? '', params.name ?? '', c.human(req));
            return { ok: true };
          }),
          route('POST /vault/mcp/:project/:name/test', ({ req, params }) => {
            c.human(req);
            return mcp.test(params.project ?? '', params.name ?? '');
          }),
        ]
      : []),
  ];
}
