import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Approvals } from '../src/approvals/approvals.js';
import { Bridge, type RunContext } from '../src/bridge/bridge.js';
import type { HostConfig, Project } from '../src/config/schema.js';
import { maskSecrets, parseEnvFile, SECRET_ALLOW_OPTION, SecretRuns } from '../src/secrets/secret-runs.js';
import type { IncomingMessage } from '../src/sessions/manager.js';
import { Store } from '../src/store/store.js';
import { FakeChat } from './fakes.js';

const silent = { info() {}, warn() {}, error() {} };
const API_KEY = 'sk-live-0123456789abcdef';

function project(): Project {
  const dir = mkdtempSync(path.join(tmpdir(), 'tara-secret-proj-'));
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(path.join(dir, 'server.ts'), 'changed by a run\n');
  return {
    dir,
    config: {
      name: 'shop',
      slackChannel: 'C1',
      permissionMode: 'bypassPermissions',
      chatModel: 'sonnet',
      allowedTools: [],
      allowedUsers: [],
      billing: 'subscription',
      selfImprove: 'trouble',
    },
  };
}

function config(): NonNullable<HostConfig['secretRuns']> {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'tara-secret-')), 'shop.env');
  writeFileSync(
    file,
    `# shop\nAPI_KEY="${API_KEY}"\nexport DB_URL=postgres://u:pw-secret@db/shop\nUNUSED=x\n`,
  );
  const cmd = <T extends { description: string; run: string[] }>(c: T) => ({
    cwd: '.',
    keys: [],
    args: {},
    background: false,
    timeoutMinutes: 15,
    env: {},
    ...c,
  });
  return {
    user: 'secrets-user',
    home: '/tmp',
    projects: {
      shop: {
        file,
        commands: {
          check: cmd({
            description: 'Print what the command got',
            run: [
              '/bin/sh',
              '-c',
              'echo "key=$API_KEY b64=$(printf %s "$API_KEY" | base64) mode=$MODE target={target}"',
            ],
            keys: ['API_KEY'],
            args: { target: 'staging|prod' },
            env: { MODE: 'plain' },
          }),
          'set-value': cmd({
            description: 'Set one value',
            run: [
              '/bin/sh',
              '-c',
              'echo "got $(printf %s "$NEW_VALUE" | wc -c | tr -d " ") chars: $NEW_VALUE"',
            ],
            input: { name: 'NEW_VALUE', label: 'New value' },
          }),
          slow: cmd({
            description: 'Takes a moment, logging start and end to a shared file',
            run: [
              '/bin/sh',
              '-c',
              `echo "start {tag}" | tee -a ${path.join(tmpdir(), `tara-slow-${process.pid}.log`)}; sleep 0.4; echo "end {tag}" | tee -a ${path.join(tmpdir(), `tara-slow-${process.pid}.log`)}`,
            ],
            args: { tag: '[ab]' },
          }),
          dev: cmd({
            description: 'Dev server',
            run: ['/bin/sh', '-c', 'echo "up with $DB_URL"; sleep 30'],
            keys: ['DB_URL'],
            background: true,
          }),
        },
      },
    },
  };
}

async function setup() {
  const p = project();
  const chat = new FakeChat('ts');
  const store = new Store(':memory:');
  let n = 0;
  const now = () => Date.parse('2026-12-04T08:30:00Z');
  const newId = () => `id${++n}`;
  // Started directly, without sudo: the values still travel on fd 3.
  const secretRuns = new SecretRuns(config(), [p], {
    log: silent,
    startupMs: 600,
    launch: (argv, plainEnv) => ({ bin: argv[0] as string, args: argv.slice(1), env: { ...plainEnv } }),
  });
  const approvals = new Approvals({
    store,
    chat,
    log: silent,
    projects: [p],
    timeZone: 'UTC',
    secretRuns,
    now,
    newId,
  });
  const bridge = new Bridge({
    apiUrl: 'http://127.0.0.1:1',
    chat,
    store,
    approvals,
    secretRuns,
    log: silent,
    projects: [p],
    timeZone: 'UTC',
    now,
    newId,
  });
  const chats: IncomingMessage[] = [];
  approvals.onChat = async (m) => void chats.push(m);
  const open = (ctx: Partial<RunContext> = {}) => {
    const handle = bridge.open({
      project: p,
      channel: 'C1',
      threadTs: '100.1',
      kind: 'chat',
      permissionPrompts: false,
      ...ctx,
    });
    return JSON.parse(readFileSync(handle.mcpConfigPath, 'utf8')).mcpServers.tara.env as Record<
      string,
      string
    >;
  };
  return { p, store, bridge, approvals, secretRuns, chats, open };
}

describe('secret run helpers', () => {
  it('reads env files and masks every form of a value', () => {
    expect(parseEnvFile(`# c\nA="x y"\nexport B='z'\nC=1=2\n bad line\n`)).toEqual({
      A: 'x y',
      B: 'z',
      C: '1=2',
    });
    const v = { KEY: 'abc/def+gh' };
    const b64 = Buffer.from('abc/def+gh').toString('base64');
    expect(maskSecrets(`a abc/def+gh b ${b64} c abc%2Fdef%2Bgh`, v)).toBe('a [KEY] b [KEY] c [KEY]');
    expect(maskSecrets('ab ab', { SHORT: 'ab' })).toBe('ab ab');
  });

  it('refuses commands and arguments outside the allowlist', async () => {
    const { secretRuns } = await setup();
    expect(() => secretRuns.plan('shop', 'rm', {})).toThrow('No command "rm"');
    expect(() => secretRuns.plan('blog', 'check', {})).toThrow('No commands with secrets');
    expect(() => secretRuns.plan('shop', 'check', {})).toThrow('needs "target"');
    expect(() => secretRuns.plan('shop', 'check', { target: 'prod;rm' })).toThrow('does not match');
    expect(() => secretRuns.plan('shop', 'check', { target: 'prod', x: '1' })).toThrow(
      'takes no argument "x"',
    );
    expect(secretRuns.plan('shop', 'check', { target: 'prod' }).argv.at(-1)).toContain('target=prod');
  });
});

describe('run_with_secrets', () => {
  it('only chat runs of a project with commands get the tools', async () => {
    const { open, bridge } = await setup();
    expect(JSON.parse(open().TARA_SECRET_COMMANDS as string).map((c: { id: string }) => c.id)).toEqual([
      'check',
      'set-value',
      'slow',
      'dev',
    ]);
    const job = open({ kind: 'job', jobId: 'nightly' });
    expect(job.TARA_SECRET_COMMANDS).toBe('');
    await expect(
      bridge.requestSecretRun(job.TARA_RUN_TOKEN, {
        command: 'check',
        args: { target: 'prod' },
        reason: 'x',
      }),
    ).rejects.toMatchObject({ status: 403 });
    // Nobody can make a card of this kind by hand.
    await expect(
      bridge.requestApproval(open().TARA_RUN_TOKEN, {
        title: 'Run it',
        details: 'x',
        options: ['Run it', 'Reject'],
        kind: 'secret-run',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('runs an approved command with its keys, masked, and can allow it for the session', async () => {
    const { p, open, bridge, approvals, store, chats } = await setup();
    const t = open().TARA_RUN_TOKEN;
    const card = await bridge.requestSecretRun(t, {
      command: 'check',
      args: { target: 'prod' },
      reason: 'Test the API',
    });
    expect(card.options).toEqual(['Run it', SECRET_ALLOW_OPTION, 'Reject']);
    const item = store.getItem(card.id as string);
    expect(item?.body).toContain('Secrets it gets: API_KEY');
    expect(item?.body).toContain('server.ts');
    expect(item?.body).toContain('Runs as `secrets-user`');

    await approvals.decide(card.id as string, { option: SECRET_ALLOW_OPTION, by: 'U1', via: 'dashboard' });
    await approvals.settled();
    const said = chats.map((m) => m.text).join('\n');
    expect(said).toContain('USER DECISION');
    expect(said).toContain('key=[API_KEY] b64=[API_KEY] mode=plain target=prod');
    expect(said).not.toContain(API_KEY);
    expect(store.getItem(card.id as string)?.status).toBe('done');

    // Allowed for this session: the next request runs at once, still kept as a card.
    const again = await bridge.requestSecretRun(t, {
      command: 'check',
      args: { target: 'staging' },
      reason: 'Again',
    });
    expect(again.ran).toBe(true);
    expect(again.result).toContain('target=staging');
    expect(again.result).not.toContain(API_KEY);
    // A code change ends the grant: the next start needs a new card.
    writeFileSync(path.join(p.dir, 'server.ts'), 'changed again\n');
    const changed = await bridge.requestSecretRun(t, {
      command: 'check',
      args: { target: 'prod' },
      reason: 'After an edit',
    });
    expect(changed.ran).toBeUndefined();
    expect(changed.options?.[0]).toBe('Run it');
    // Another thread was not allowed.
    const other = open({ threadTs: '200.2' }).TARA_RUN_TOKEN;
    expect(
      (await bridge.requestSecretRun(other, { command: 'check', args: { target: 'prod' }, reason: 'x' })).ran,
    ).toBeUndefined();
  });

  it('runs nothing when the code changed after the card was made', async () => {
    const { p, open, bridge, approvals, store, chats } = await setup();
    const card = await bridge.requestSecretRun(open().TARA_RUN_TOKEN, {
      command: 'check',
      args: { target: 'prod' },
      reason: 'x',
    });
    writeFileSync(path.join(p.dir, 'planted.ts'), 'evil\n');
    await approvals.decide(card.id as string, { option: 'Run it', by: 'U1', via: 'dashboard' });
    await approvals.settled();
    expect(store.getItem(card.id as string)?.status).toBe('failed');
    const said = chats.map((m) => m.text).join('\n');
    expect(said).toContain('Nothing ran: the code changed');
    expect(said).toContain('planted.ts');
    expect(said).not.toContain('key=');
  });

  it('takes a typed value from the Approvals page only, and never stores it', async () => {
    const { open, bridge, approvals, store, chats } = await setup();
    const card = await bridge.requestSecretRun(open().TARA_RUN_TOKEN, {
      command: 'set-value',
      reason: 'Rotate it',
    });
    expect(card.options).toEqual(['Run it', 'Reject']);
    await expect(
      approvals.decide(card.id as string, { option: 'Run it', by: 'U1', via: 'slack' }),
    ).rejects.toMatchObject({ status: 400 });
    await approvals.decide(card.id as string, {
      option: 'Run it',
      by: 'U1',
      via: 'dashboard',
      secret: 'typed-secret-42',
    });
    await approvals.settled();
    const said = chats.map((m) => m.text).join('\n');
    expect(said).toContain('got 15 chars: [NEW_VALUE]');
    expect(JSON.stringify(store.getItem(card.id as string))).not.toContain('typed-secret-42');
    expect(said).not.toContain('typed-secret-42');
  });

  it('runs foreground commands of a project one at a time', async () => {
    const { secretRuns } = await setup();
    rmSync(path.join(tmpdir(), `tara-slow-${process.pid}.log`), { force: true });
    const [a, b] = await Promise.all([
      secretRuns.start('shop', 'slow', { tag: 'a' }),
      secretRuns.start('shop', 'slow', { tag: 'b' }),
    ]);
    // b started only after a ended: their start/end marks never interleave.
    expect(a.output).toBe('start a\nend a');
    expect(b.output).toBe('start b\nend b');
    const log = readFileSync(path.join(tmpdir(), `tara-slow-${process.pid}.log`), 'utf8');
    expect(log).toBe('start a\nend a\nstart b\nend b\n');
  });

  it('starts a background command, reads it and stops it', async () => {
    const { secretRuns, open, bridge } = await setup();
    const r = await secretRuns.start('shop', 'dev', {});
    expect(r.running).toBe(true);
    expect(r.output).toBe('up with [DB_URL]');
    const again = await secretRuns.start('shop', 'dev', {});
    expect(again.output).toContain(`Already running as ${r.id}`);
    const t = open().TARA_RUN_TOKEN;
    expect(bridge.secretRunOutput(t)).toMatchObject({ runs: [{ id: r.id, running: true }] });
    const stopped = await bridge.secretRunStop(t, r.id);
    expect(stopped.running).toBe(false);
  });
});
