import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BACKGROUND_DIR, readBackground } from '../src/runner/background.js';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

function scratch(tasks: Record<string, unknown>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'tara-bg-'));
  mkdirSync(path.join(dir, BACKGROUND_DIR));
  for (const [name, task] of Object.entries(tasks))
    writeFileSync(path.join(dir, BACKGROUND_DIR, `${name}.json`), JSON.stringify(task));
  return dir;
}

describe('readBackground', () => {
  it('reads running tasks with their log, and ended ones with how they ended', () => {
    const dir = scratch({});
    const log = path.join(dir, 'deploy.log');
    writeFileSync(log, `${Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n')}\n`);
    writeFileSync(
      path.join(dir, BACKGROUND_DIR, 'deploy.json'),
      JSON.stringify({ label: 'deploy', pid: process.pid, startedAt: ago(5), log }),
    );
    writeFileSync(
      path.join(dir, BACKGROUND_DIR, 'build.json'),
      JSON.stringify({ label: 'build', pid: 1, startedAt: ago(20), endedAt: ago(10), exitCode: 2 }),
    );
    writeFileSync(
      path.join(dir, BACKGROUND_DIR, 'old.json'),
      JSON.stringify({ label: 'old', startedAt: ago(90), endedAt: ago(60), exitCode: 0 }),
    );
    const tasks = readBackground(dir);
    expect(tasks.map((t) => [t.label, t.state])).toEqual([
      ['deploy', 'running'],
      ['build', 'failed'],
      ['old', 'done'],
    ]);
    expect(tasks[0]?.logTail?.split('\n')).toHaveLength(12);
    expect(tasks[0]?.logTail).toMatch(/line 19$/);
    expect(tasks[1]).toMatchObject({ exitCode: 2, endedAt: NOW - 10 * 60_000 });
  });

  it('marks a task whose process is gone without an end as stopped', () => {
    const dir = scratch({ lost: { label: 'lost', pid: 2 ** 22 + 12345, startedAt: ago(1) } });
    expect(readBackground(dir).map((t) => t.state)).toEqual(['gone']);
  });

  it('is empty without the folder, and skips broken files', () => {
    expect(readBackground(path.join(tmpdir(), 'tara-bg-missing'))).toEqual([]);
    const dir = scratch({});
    writeFileSync(path.join(dir, BACKGROUND_DIR, 'bad.json'), '{');
    expect(readBackground(dir)).toEqual([]);
  });
});
