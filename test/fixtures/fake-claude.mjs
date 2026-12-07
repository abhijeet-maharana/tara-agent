// Stands in for the `claude` CLI in tests. Behaviour is picked with FAKE_CLAUDE_MODE.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const mode = process.env.FAKE_CLAUDE_MODE ?? 'ok';
const fixture = new URL('./turn-with-tool.jsonl', import.meta.url);
const sid = '11111111-2222-4333-8444-555555555555';
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

let prompt = '';
process.stdin.on('data', (c) => (prompt += c));
process.stdin.on('end', () => {
  switch (mode) {
    case 'ok':
      process.stdout.write(readFileSync(fixture, 'utf8'));
      break;
    case 'echo':
      out({ type: 'system', subtype: 'init', session_id: sid, model: 'm' });
      out({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: JSON.stringify({
          prompt,
          args: process.argv.slice(2),
          oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
          // What the real CLI does with CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: reads the token from that fd.
          tokenFromFd: process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
            ? readFileSync(Number(process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR), 'utf8')
            : null,
          tokenFileEnv: process.env.TARA_CLAUDE_OAUTH_TOKEN_FILE ?? null,
        }),
        session_id: sid,
        permission_denials: [],
      });
      break;
    case 'hang':
      setInterval(() => {}, 1000);
      return;
    case 'mcp-failed':
      // tara's MCP server failed to start (another one did); then it would work for a while.
      out({
        type: 'system',
        subtype: 'init',
        session_id: sid,
        model: 'm',
        mcp_servers: [
          { name: 'tara', status: 'failed' },
          { name: 'shop', status: 'connected' },
        ],
      });
      setInterval(() => {}, 1000);
      return;
    case 'other-mcp-failed':
      out({
        type: 'system',
        subtype: 'init',
        session_id: sid,
        model: 'm',
        mcp_servers: [
          { name: 'tara', status: 'connected' },
          { name: 'shop', status: 'failed' },
        ],
      });
      process.stdout.write(readFileSync(fixture, 'utf8').split('\n').slice(1).join('\n'));
      break;
    case 'orphan': {
      // Finishes its turn but leaves a child (like a browser or an MCP server) holding stdout open.
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      process.stderr.write(`orphan ${child.pid}\n`);
      process.stdout.write(readFileSync(fixture, 'utf8'));
      child.unref();
      process.exit(0);
      return;
    }
    case 'crash':
      process.stderr.write('Error: something broke\n');
      process.exitCode = 2;
      break;
    case 'limit':
      out({ type: 'system', subtype: 'init', session_id: sid, model: 'm' });
      out({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', resetsAt: 1792924200, rateLimitType: 'five_hour' },
      });
      out({
        type: 'result',
        subtype: 'success',
        is_error: true,
        result: 'Claude usage limit reached',
        session_id: sid,
        permission_denials: [],
      });
      process.exitCode = 1;
      break;
    case 'limit-finished':
      // Over the limit with extra usage on: the CLI reports `rejected` and still finishes the turn.
      out({ type: 'system', subtype: 'init', session_id: sid, model: 'm' });
      out({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', resetsAt: 1792924200, rateLimitType: 'five_hour' },
      });
      out({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Done',
        session_id: sid,
        permission_denials: [],
      });
      break;
    case 'budget':
      // What the real CLI prints when --max-budget-usd stops a run (claude 2.1.331).
      out({ type: 'system', subtype: 'init', session_id: sid, model: 'm' });
      out({
        type: 'result',
        subtype: 'error_max_budget_usd',
        is_error: true,
        total_cost_usd: 2.31,
        session_id: sid,
        errors: ['Reached maximum budget ($2)'],
        permission_denials: [],
      });
      process.exitCode = 1;
      break;
    case 'denied':
      out({ type: 'system', subtype: 'init', session_id: sid, model: 'm' });
      out({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'could not run it',
        session_id: sid,
        permission_denials: [
          { tool_name: 'Bash', tool_use_id: 't1', tool_input: {} },
          { tool_name: 'Bash', tool_use_id: 't2', tool_input: {} },
        ],
      });
      break;
  }
});
