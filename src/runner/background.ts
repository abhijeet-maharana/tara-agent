import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import path from 'node:path';

/**
 * Work a session started that runs on after its turn (a deploy that restarts tara-agent, a long build).
 * The process (or the wrapper that starts it) writes one JSON file per task in the session's scratch
 * folder, `$TARA_SCRATCH/background/<name>.json`:
 *   {"label": "what it does", "pid": 123, "startedAt": "<ISO time>", "log": "/path/to/its/log"}
 * and when it ends adds `"endedAt"` and `"exitCode"`. The session page shows each in its conversation,
 * by time ("Started in the background", then "finished" or "failed" with the end of its log), and the
 * running ones in a status line above the reply box. The files go with the scratch folder.
 */
export const BACKGROUND_DIR = 'background';

const LOG_TAIL_BYTES = 4_000;
const LOG_TAIL_LINES = 12;

export type BackgroundTask = {
  label: string;
  /** running; done (exit 0); failed (another exit code); gone (its process ended without saying how). */
  state: 'running' | 'done' | 'failed' | 'gone';
  startedAt?: number;
  endedAt?: number;
  exitCode?: number;
  log?: string;
  /** The last lines of its log, when it can be read. */
  logTail?: string;
};

/** The process is there (EPERM: it is, but another user's). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The end of a task's log, only when the task file's own user owns it: tara-agent reads it with its own
 * rights, so a `log` (or a link or hard link) naming its env file, database or a secrets file would put
 * on the page what the run can't read. Never waits on a pipe.
 */
function tail(file: string, owner: number): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== owner) return undefined;
    const size = st.size;
    const buf = Buffer.alloc(Math.min(size, LOG_TAIL_BYTES));
    readSync(fd, buf, 0, buf.length, size - buf.length);
    const lines = buf.toString('utf8').trimEnd().split('\n');
    return lines.slice(-LOG_TAIL_LINES).join('\n') || undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const time = (v: unknown) =>
  typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : undefined;

/** The tasks in a session's scratch folder worth showing, running ones first, newest first. */
export function readBackground(scratch: string): BackgroundTask[] {
  const dir = path.join(scratch, BACKGROUND_DIR);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const tasks: BackgroundTask[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    let r: Record<string, unknown>;
    let owner: number;
    try {
      // The task file itself, never a link or a root-owned file: its owner is whose logs may be shown.
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.uid === 0) continue;
        owner = st.uid;
        r = JSON.parse(readFileSync(fd, 'utf8')) as Record<string, unknown>;
      } finally {
        closeSync(fd);
      }
    } catch {
      continue;
    }
    const pid = typeof r.pid === 'number' ? r.pid : undefined;
    const exitCode = typeof r.exitCode === 'number' ? r.exitCode : undefined;
    let endedAt = time(r.endedAt);
    let state: BackgroundTask['state'];
    if (endedAt !== undefined) state = exitCode === 0 ? 'done' : 'failed';
    else if (pid !== undefined && alive(pid)) state = 'running';
    else {
      state = 'gone';
      endedAt = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    }
    const log = typeof r.log === 'string' && r.log ? r.log : undefined;
    tasks.push({
      label: typeof r.label === 'string' && r.label.trim() ? r.label.trim() : name.slice(0, -5),
      state,
      startedAt: time(r.startedAt),
      ...(endedAt !== undefined && state !== 'running' && { endedAt }),
      ...(exitCode !== undefined && { exitCode }),
      ...(log && { log, logTail: tail(log, owner) }),
    });
  }
  return tasks.sort(
    (a, b) =>
      Number(b.state === 'running') - Number(a.state === 'running') ||
      (b.startedAt ?? 0) - (a.startedAt ?? 0),
  );
}
