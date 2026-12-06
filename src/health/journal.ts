import { execFile } from 'node:child_process';
import { open, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { redact } from '../runner/activity.js';
import { type LogLine, looksLikeProblem } from './trends.js';

const run = promisify(execFile);

export interface ServiceLogs {
  lines: Array<LogLine & { unit: string }>;
  /** Why they couldn't be read (no permission, no journalctl). */
  error?: string;
  /** A note for one service only (no log file, lines without a time), by unit. */
  unitErrors?: Record<string, string>;
}

type Exec = (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

const defaultExec: Exec = (cmd, args) =>
  run(cmd, args, { timeout: 15_000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' });

/** A warning or error line (by priority, else by its words) with secrets blanked; undefined for others. */
function problemLine(
  unit: string,
  at: number,
  message: string,
  priority = 6,
): ServiceLogs['lines'][number] | undefined {
  if (priority > 4 && !looksLikeProblem(message)) return undefined;
  const error =
    priority <= 3 ||
    /\b(error|failed|uncaught|unhandled|fatal|crash)/i.test(message) ||
    message.includes('❌');
  return {
    unit,
    at,
    level: error ? 'error' : 'warn',
    message: redact(message).replace(
      /([?&](?:X-Goog-Signature|X-Goog-Credential|X-Amz-Signature|X-Amz-Credential|Signature|sig|token|key|access_token|api_key)=)[^&\s"']+/gi,
      '$1…',
    ),
  };
}

/**
 * Warnings and errors of other services (host `health.logUnits`) from the systemd journal. Services
 * log everything at one level, so lines are picked by priority or by their words. Secrets are
 * blanked like on a running session's page.
 */
export async function readJournal(
  units: string[],
  since: number,
  exec: Exec = defaultExec,
): Promise<ServiceLogs> {
  if (!units.length) return { lines: [] };
  let out: { stdout: string; stderr: string };
  try {
    out = await exec('journalctl', [
      '--no-pager',
      '--quiet',
      '--output=json',
      `--since=@${Math.floor(since / 1000)}`,
      '--lines=20000',
      ...units.flatMap((u) => ['--unit', u]),
    ]);
  } catch (err) {
    return { lines: [], error: (err as Error).message.split('\n')[0] };
  }
  const lines: ServiceLogs['lines'] = [];
  for (const raw of out.stdout.split('\n')) {
    if (!raw.trim()) continue;
    let e: { MESSAGE?: unknown; PRIORITY?: string; __REALTIME_TIMESTAMP?: string; _SYSTEMD_UNIT?: string };
    try {
      e = JSON.parse(raw);
    } catch {
      continue;
    }
    if (typeof e.MESSAGE !== 'string') continue;
    const line = problemLine(
      (e._SYSTEMD_UNIT ?? '').replace(/\.service$/, ''),
      Math.floor(Number(e.__REALTIME_TIMESTAMP ?? 0) / 1000),
      e.MESSAGE,
      Number(e.PRIORITY ?? 6),
    );
    if (line) lines.push(line);
  }
  // journalctl says so on stderr (and exits 0) when it may not read the system journal.
  const denied = /insufficient permissions|no journal files were opened/i.test(out.stderr);
  return {
    lines,
    ...(denied &&
      !lines.length && {
        error: `tara-agent may not read the system journal. Allow it once on the host: sudo usermod -aG systemd-journal ${userInfo().username}, then restart tara-agent.`,
      }),
  };
}

/** At most this much of the end of each log file is read. */
const LOG_TAIL_BYTES = 4 * 1024 * 1024;
const LEADING_TIME = /^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\]?\s/;

/**
 * The same for hosts without a journal (macOS, launchd): each unit's `<dir>/<unit>.log`, as its plist's
 * StandardOutPath/StandardErrorPath writes it, plus `<unit>.log.0`, which newsyslog rotated and a
 * still-running service keeps writing until its next restart. A line that starts with an ISO time gets
 * that time and any other line the time of the timed line before it (a stack trace, say). Untimed lines
 * before a file's first timed one are older than it and skipped; a file with no timed line at all gets
 * the file's own time and a note, since that time is only when it last changed.
 */
export async function readLogFiles(units: string[], since: number, dir: string): Promise<ServiceLogs> {
  const lines: ServiceLogs['lines'] = [];
  const unitErrors: Record<string, string> = {};
  const timeOf = (raw: string) => Date.parse(LEADING_TIME.exec(raw)?.[1] ?? '');
  for (const u of units) {
    const unit = u.replace(/\.service$/, '');
    let found = false;
    // Oldest first: the rotated copy, then the live file.
    const files: Array<{ rows: string[]; mtime: number }> = [];
    for (const file of [`${unit}.log.0`, `${unit}.log`].map((f) => path.join(dir, f))) {
      try {
        const st = await stat(file);
        found = true;
        if (st.mtimeMs < since) continue;
        const handle = await open(file, 'r');
        try {
          const length = Math.min(st.size, LOG_TAIL_BYTES);
          const buf = Buffer.alloc(length);
          await handle.read(buf, 0, length, st.size - length);
          files.push({ rows: buf.toString('utf8').split('\n'), mtime: st.mtimeMs });
        } finally {
          await handle.close();
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') return { lines, error: `${file}: ${(err as Error).message}` };
      }
    }
    if (!found)
      unitErrors[unit] =
        `No log file in ${dir}: point the service's StandardOutPath and StandardErrorPath at ${dir}/${unit}.log`;
    const timed = files.some((f) => f.rows.some((raw) => Number.isFinite(timeOf(raw))));
    if (files.length && !timed)
      unitErrors[unit] =
        "Its lines have no time, so each shows when its file last changed: start the service's entry file with import '@tara-agent/kit/log-time'";
    let at: number | undefined;
    for (const f of files) {
      if (!timed) at = f.mtime;
      for (const raw of f.rows) {
        const parsed = timeOf(raw);
        if (Number.isFinite(parsed)) at = parsed;
        if (at === undefined || !raw.trim() || at < since) continue;
        const line = problemLine(unit, at, raw);
        if (line) lines.push(line);
      }
    }
  }
  return { lines, ...(Object.keys(unitErrors).length && { unitErrors }) };
}
