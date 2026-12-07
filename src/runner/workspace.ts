import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Project } from '../config/schema.js';

/**
 * Where Claude keeps files, given to each run as environment variables:
 *   - `TARA_SCRATCH`: a scratch folder per session (job run or chat thread) for temporary files.
 *     It is deleted `scratchDays` after the session last used it, so temporary files never pile up.
 *   - `TARA_JOB_DATA`: a folder per scheduled job that is never deleted, for data the job keeps
 *     between runs. Pre-run scripts get it too.
 * Only folders tara-agent created (they hold a marker file) are ever deleted.
 */

const MARKER = '.tara-scratch';
const DAY_MS = 86_400_000;

/** Parent of the project's session folders: `scratchDir` (relative to the repo) or the state dir. */
export function scratchRoot(project: Project, stateDir: string): string {
  const dir = project.config.scratchDir;
  return dir ? path.resolve(project.dir, dir) : path.join(stateDir, 'scratch', project.config.name);
}

function jobDataRoot(project: Project, stateDir: string): string {
  const dir = project.config.jobDataDir;
  return dir ? path.resolve(project.dir, dir) : path.join(stateDir, 'job-data', project.config.name);
}

/** Where `sessionScratch` keeps a session's folder (without creating it). */
export function scratchPath(project: Project, stateDir: string, label: string, sessionId: string): string {
  return path.join(scratchRoot(project, stateDir), `${label}-${sessionId.slice(0, 8)}`);
}

/**
 * One session's scratch folder, `<root>/<label>-<first 8 of the session id>`: created on first use,
 * and its marker touched on every use, which is what the sweep goes by.
 */
export function sessionScratch(project: Project, stateDir: string, label: string, sessionId: string): string {
  const dir = scratchPath(project, stateDir, label, sessionId);
  mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, MARKER);
  if (existsSync(marker)) {
    const now = new Date();
    utimesSync(marker, now, now);
  } else {
    writeFileSync(
      marker,
      'Scratch folder of one tara-agent session; deleted a few days after its last use.\n',
    );
  }
  return dir;
}

/** A scheduled job's persistent data folder, `<root>/<job id>` (created on first use). */
export function jobDataDir(project: Project, stateDir: string, jobId: string): string {
  const dir = path.join(jobDataRoot(project, stateDir), jobId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Deletes session folders not used for `days`; returns how many. Never throws. */
export function sweepScratch(projects: Project[], stateDir: string, days: number, now = Date.now()): number {
  let removed = 0;
  for (const project of projects) {
    const root = scratchRoot(project, stateDir);
    let entries: string[];
    try {
      entries = readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const name of entries) {
      const dir = path.join(root, name);
      try {
        // No marker: not ours, leave it alone.
        if (now - statSync(path.join(dir, MARKER)).mtimeMs < days * DAY_MS) continue;
        rmSync(dir, { recursive: true, force: true });
        removed++;
      } catch {
        // missing marker or a file that couldn't be removed: try again next sweep
      }
    }
  }
  return removed;
}

/** Runs a command and gives its stdout. */
export type Exec = (cmd: string, args: string[]) => Promise<string>;

const execText: Exec = async (cmd, args) =>
  (await promisify(execFile)(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })).stdout;

/**
 * Whether tara-agent's temp folder is its own (owned by this user, sticky like /tmp so each user deletes
 * only its own entries): the folder deploy/split-users.sh makes for the service and its runs. There every
 * leftover is swept; in any other temp folder (a laptop's, or /tmp) only the `tara-` ones.
 */
export function ownTempDir(dir: string): boolean {
  try {
    const st = statSync(dir);
    return st.uid === process.getuid?.() && (st.mode & 0o1000) !== 0;
  } catch {
    return false;
  }
}

/**
 * Deletes what sits in the temp folder (TMPDIR, which runs inherit) untouched for `days`: folders a run
 * that crashed, a restart or a repo's tests left there. Only top-level entries, by their own time. Each
 * user deletes its own entries, the run users through sudo (`users`, as for runs). Returns how many it
 * deleted. Never throws: a user it can't act as is logged and tried again next sweep.
 */
export async function sweepTemp(opts: {
  dir: string;
  days: number;
  /** Run users besides this one (`claude.runAs`, `claude.chatRunAs`). */
  users: string[];
  /** Sweep everything there, not only `tara-` entries (see `ownTempDir`). */
  all: boolean;
  warn: (message: string) => void;
  exec?: Exec;
}): Promise<number> {
  const exec = opts.exec ?? execText;
  const self = userInfo().username;
  let removed = 0;
  for (const user of new Set([self, ...opts.users])) {
    const find = [
      '/usr/bin/find',
      opts.dir,
      '-mindepth',
      '1',
      '-maxdepth',
      '1',
      '-user',
      user,
      ...(opts.all ? [] : ['-name', 'tara-*']),
      '-mmin',
      `+${Math.round(opts.days * 1440)}`,
      '-print',
      '-exec',
      '/bin/rm',
      '-rf',
      '{}',
      '+',
    ];
    const [cmd, ...args] = user === self ? find : ['/usr/bin/sudo', '-n', '-u', user, '--', ...find];
    try {
      removed += (await exec(cmd as string, args)).split('\n').filter(Boolean).length;
    } catch (err) {
      opts.warn(`Temp sweep as ${user}: ${(err as Error).message.split('\n')[0]}`);
    }
  }
  return removed;
}
