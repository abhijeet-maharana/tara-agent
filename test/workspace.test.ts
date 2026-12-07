import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Project } from '../src/config/schema.js';
import {
  jobDataDir,
  ownTempDir,
  scratchRoot,
  sessionScratch,
  sweepScratch,
  sweepTemp,
} from '../src/runner/workspace.js';

function project(overrides: Partial<Project['config']> = {}): Project {
  return {
    dir: mkdtempSync(path.join(tmpdir(), 'tara-ws-repo-')),
    config: {
      name: 'shop',
      permissionMode: 'default',
      chatModel: 'sonnet',
      allowedTools: [],
      billing: 'subscription',
      selfImprove: 'trouble',
      ...overrides,
    },
  };
}

const DAY = 86_400_000;

describe('workspace', () => {
  it('gives each session its own scratch folder and reuses it on later turns', () => {
    const state = mkdtempSync(path.join(tmpdir(), 'tara-ws-state-'));
    const p = project();
    const dir = sessionScratch(p, state, 'chat', '1234567890abcdef');
    expect(dir).toBe(path.join(state, 'scratch', 'shop', 'chat-12345678'));
    expect(existsSync(path.join(dir, '.tara-scratch'))).toBe(true);
    expect(sessionScratch(p, state, 'chat', '1234567890abcdef')).toBe(dir);
    expect(sessionScratch(p, state, 'sla', 'abcdef1234567890')).not.toBe(dir);
  });

  it('puts folders inside the repo when scratchDir and jobDataDir are set', () => {
    const p = project({ scratchDir: '.scratch', jobDataDir: '.agents/state/jobs' });
    expect(scratchRoot(p, '/state')).toBe(path.join(p.dir, '.scratch'));
    expect(jobDataDir(p, '/state', 'sla')).toBe(path.join(p.dir, '.agents/state/jobs/sla'));
    expect(existsSync(path.join(p.dir, '.agents/state/jobs/sla'))).toBe(true);
  });

  it('deletes only its own folders, and only after they went unused for scratchDays', () => {
    const state = mkdtempSync(path.join(tmpdir(), 'tara-ws-state-'));
    const p = project({ scratchDir: '.scratch' });
    const now = Date.now();
    const old = sessionScratch(p, state, 'sla', 'old00000');
    const fresh = sessionScratch(p, state, 'chat', 'fresh000');
    const then = new Date(now - 4 * DAY);
    utimesSync(path.join(old, '.tara-scratch'), then, then);
    // Not made by tara-agent: no marker.
    const mine = path.join(p.dir, '.scratch', 'my-notes');
    mkdirSync(mine);
    writeFileSync(path.join(p.dir, '.scratch', 'loose.txt'), 'x');

    expect(sweepScratch([p], state, 3, now)).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(mine)).toBe(true);
    expect(existsSync(path.join(p.dir, '.scratch', 'loose.txt'))).toBe(true);
    // A project without a scratch folder yet is fine.
    expect(sweepScratch([project()], state, 3, now)).toBe(0);
  });
});

describe('temp sweep', () => {
  const old = (p: string) => utimesSync(p, new Date(Date.now() - 4 * DAY), new Date(Date.now() - 4 * DAY));

  it('deletes old leftovers in its own temp folder, and only tara- ones elsewhere', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tara-tmp-'));
    for (const name of ['tara-mcp-a', 'board-db-b', 'tara-prompt-new']) mkdirSync(path.join(dir, name));
    writeFileSync(path.join(dir, 'tara-mcp-a', 'x.json'), '{}');
    old(path.join(dir, 'tara-mcp-a'));
    old(path.join(dir, 'board-db-b'));
    const warn: string[] = [];
    const sweep = (all: boolean) => sweepTemp({ dir, days: 3, users: [], all, warn: (m) => warn.push(m) });

    expect(ownTempDir(dir)).toBe(false); // not sticky
    expect(await sweep(false)).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(['board-db-b', 'tara-prompt-new']);
    chmodSync(dir, 0o1770);
    expect(ownTempDir(dir)).toBe(true);
    expect(await sweep(true)).toBe(1);
    expect(readdirSync(dir)).toEqual(['tara-prompt-new']); // still in use
    expect(warn).toEqual([]);
  });

  it("deletes each run user's entries as that user, and goes on when one fails", async () => {
    const calls: string[][] = [];
    const warn: string[] = [];
    const removed = await sweepTemp({
      dir: '/var/tmp/agent',
      days: 3,
      users: ['runner', 'owner', 'runner'],
      all: true,
      warn: (m) => warn.push(m),
      exec: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (args.includes('owner')) throw new Error('sudo: a password is required\nmore');
        return '/var/tmp/agent/a\n/var/tmp/agent/b\n';
      },
    });
    expect(calls.map((c) => c.slice(0, 5).join(' '))).toEqual([
      '/usr/bin/find /var/tmp/agent -mindepth 1 -maxdepth',
      '/usr/bin/sudo -n -u runner --',
      '/usr/bin/sudo -n -u owner --',
    ]);
    expect(calls[1]).toContain('-mmin');
    expect(calls[1]).toContain('+4320');
    expect(calls[0]).toContain(userInfo().username);
    expect(removed).toBe(4);
    expect(warn).toEqual(['Temp sweep as owner: sudo: a password is required']);
  });
});
