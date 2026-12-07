import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Harness } from '../config/schema.js';
import type { VmHostSample } from '../health/vmhost.js';

export interface SessionRow {
  /** `<channel>:<thread ts>` */
  threadKey: string;
  project: string;
  sessionId: string;
  model: string;
  /** The CLI has created the session, so the next turn uses `--resume`. */
  started: boolean;
  /** The CLI the session lives in (unset: claude); a later turn must use the same one. */
  harness?: Harness;
  /**
   * The id the job's scratch folder is named after (unset: `sessionId`): the id the run started with,
   * kept when agy reports its own conversation id or a handoff starts a new session.
   */
  scratchId?: string;
  /**
   * The OS user the session runs as when it isn't `claude.runAs`: host `claude.chatRunAs`, set once a
   * person writes in the thread. The session lives in that user's ~/.claude, so every later turn of it
   * (a job continuing after a decision, a learning turn) runs as that user too.
   */
  runAs?: string;
}

export interface RunRecord {
  /** `learn`: the follow-up turn after a job run that had trouble (see `selfImprove`). */
  kind: 'chat' | 'job' | 'learn';
  project: string;
  jobId?: string;
  threadKey?: string;
  sessionId?: string;
  model?: string;
  startedAt: number;
  endedAt: number;
  status: string;
  /** As the CLI reports it: the session's running total (recordRun stores this run's share). */
  costUsd?: number;
  /**
   * Cost of other sessions that belong to this run (a job's steps, each a fresh session), added to the
   * stored cost but not to the session's running total. Only set when recording.
   */
  extraCostUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  /** The session's context size when the run ended (its last model call's input + cache tokens). */
  contextTokens?: number;
  toolCalls?: number;
  rateLimitUtilization?: number;
  error?: string;
  /** Final reply text (jobs only), capped. */
  output?: string;
  /** Pre-run script output (jobs only), capped. */
  scriptOutput?: string;
}

/** A chat message waiting for (or in) its turn (`Store.addInbox`). */
export interface InboxMessage {
  id: number;
  channel: string;
  threadTs: string;
  ts: string;
  user: string;
  text: string;
  receivedAt: number;
  /** When its turn started; unset: it was still waiting. */
  startedAt?: number;
}

export interface StoredRun extends RunRecord {
  id: number;
}

/** A session with when it was used and its latest run, for the dashboard. */
export interface SessionOverview extends SessionRow {
  createdAt: number;
  updatedAt: number;
  turns: number;
  lastRun?: StoredRun;
  /** The job whose thread this is, when any run in it belongs to a job (a reply in a job's thread too). */
  jobId?: string;
  /** Its name (thread_titles), when it has one. */
  title?: string;
  /** On the Sessions page's Active tab: a run ended or a message came in since it was last marked done. */
  active: boolean;
  /** A run ended in its thread since the owner last opened it. */
  unread: boolean;
}

/** Sessions on the Active tab, or on the Done tab. */
export type SessionState = 'active' | 'done';

/** Runs that count as something to read: not learning turns, not checks that found nothing to do. */
const COUNTED = `x.kind != 'learn' AND x.status NOT IN ('silent', 'skipped') AND x.started_at >= ?`;

/** SQL for when session `s` was last marked done (0: never). */
const DONE_AT = 'COALESCE((SELECT d.done_at FROM thread_done d WHERE d.thread_key = s.thread_key), 0)';

/**
 * SQL for "session `s` is on the Active tab": since it was marked done, a counted run in its thread ended,
 * or a message came into its thread (the owner's reply, a run starting to answer, a card, a file), or it
 * has no run yet (a first turn still going, or stopped by a restart) and was used since. Takes
 * `ACTIVE_ARGS` parameters, each the start of the window.
 */
const ACTIVE = `(EXISTS (SELECT 1 FROM runs x WHERE x.thread_key = s.thread_key AND ${COUNTED} AND x.ended_at > ${DONE_AT})
  OR EXISTS (SELECT 1 FROM web_messages w
    WHERE w.channel = substr(s.thread_key, 1, instr(s.thread_key, ':') - 1)
      AND w.thread_ts = substr(s.thread_key, instr(s.thread_key, ':') + 1)
      AND w.created_at >= ? AND w.created_at > ${DONE_AT})
  OR (NOT EXISTS (SELECT 1 FROM runs x WHERE x.thread_key = s.thread_key) AND s.updated_at >= ?
    AND s.updated_at > ${DONE_AT}))`;
const ACTIVE_ARGS = 3;

/** SQL for "a counted run in session `s`'s thread ended after the owner last opened it". */
const UNREAD = `EXISTS (SELECT 1 FROM runs x WHERE x.thread_key = s.thread_key AND ${COUNTED}
  AND x.ended_at > COALESCE((SELECT r.read_at FROM thread_reads r WHERE r.thread_key = s.thread_key), 0))`;

export type HealthStatus = 'ok' | 'warn' | 'bad';

/** A health check's confirmed state, and since when. */
export interface HealthState {
  status: HealthStatus;
  since: number;
  detail?: string;
  /** The check's name and group as last shown ("WhatsApp (Services)"), for a message after it is gone. */
  label?: string;
}

export interface HealthEvent {
  key: string;
  status: HealthStatus;
  detail?: string;
  at: number;
}

/** A run without its texts, for charts and tables over many runs. */
export type RunStat = Pick<
  StoredRun,
  | 'kind'
  | 'project'
  | 'jobId'
  | 'model'
  | 'startedAt'
  | 'endedAt'
  | 'status'
  | 'costUsd'
  | 'inputTokens'
  | 'outputTokens'
  | 'cacheReadTokens'
  | 'toolCalls'
  | 'rateLimitUtilization'
  | 'error'
>;

export interface HostSample {
  at: number;
  /** 1-minute load average. */
  load: number;
  /** 0–1. */
  memUsed: number;
  diskUsed?: number;
  /** Swap in use, 0–1 (Linux; includes zram). */
  swapUsed?: number;
}

export interface LogEvent {
  at: number;
  level: 'warn' | 'error';
  message: string;
}

const OUTPUT_CAP = 20_000;
const LOG_CAP = 2_000;

const MIGRATIONS = [
  `CREATE TABLE sessions (
     thread_key TEXT PRIMARY KEY,
     project    TEXT NOT NULL,
     session_id TEXT NOT NULL,
     model      TEXT NOT NULL,
     started    INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE TABLE runs (
     id                    INTEGER PRIMARY KEY AUTOINCREMENT,
     kind                  TEXT NOT NULL,
     project               TEXT NOT NULL,
     job_id                TEXT,
     thread_key            TEXT,
     session_id            TEXT,
     model                 TEXT,
     started_at            INTEGER NOT NULL,
     ended_at              INTEGER NOT NULL,
     status                TEXT NOT NULL,
     cost_usd              REAL,
     input_tokens          INTEGER,
     output_tokens         INTEGER,
     cache_read_tokens     INTEGER,
     cache_creation_tokens INTEGER,
     tool_calls            INTEGER,
     rate_limit_util       REAL,
     error                 TEXT
   );
   CREATE INDEX runs_started ON runs (started_at);`,
  `CREATE TABLE job_claims (
     job_key    TEXT NOT NULL,
     slot       INTEGER NOT NULL,
     status     TEXT NOT NULL,
     claimed_at INTEGER NOT NULL,
     PRIMARY KEY (job_key, slot)
   );
   CREATE TABLE job_seen (
     job_key    TEXT PRIMARY KEY,
     first_seen INTEGER NOT NULL
   );`,
  `ALTER TABLE runs ADD COLUMN output TEXT;
   ALTER TABLE runs ADD COLUMN script_output TEXT;
   CREATE INDEX runs_job ON runs (project, job_id, started_at);`,
  `CREATE TABLE approvals (
     id          TEXT PRIMARY KEY,
     project     TEXT NOT NULL,
     channel     TEXT NOT NULL,
     thread_ts   TEXT NOT NULL,
     message_ts  TEXT,
     title       TEXT NOT NULL,
     options     TEXT NOT NULL,
     status      TEXT NOT NULL DEFAULT 'pending',
     decided_by  TEXT,
     decision    TEXT,
     created_at  INTEGER NOT NULL,
     decided_at  INTEGER
   );`,
  `CREATE TABLE inbox (
     id         TEXT PRIMARY KEY,
     project    TEXT NOT NULL,
     key        TEXT,
     title      TEXT NOT NULL,
     details    TEXT,
     level      TEXT NOT NULL,
     source     TEXT NOT NULL,
     link       TEXT,
     due_at     INTEGER,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     done_at    INTEGER
   );
   CREATE INDEX inbox_open ON inbox (project, done_at);`,
  // Approval items replace the Slack-only approvals table: one card for a paused run (`resume`) or a
  // draft that runs later through a queue (`queue`). Old approvals are kept as decided items.
  `CREATE TABLE items (
     id          TEXT PRIMARY KEY,
     project     TEXT NOT NULL,
     kind        TEXT NOT NULL,
     key         TEXT,
     mode        TEXT NOT NULL,
     title       TEXT NOT NULL,
     body        TEXT,
     media       TEXT NOT NULL DEFAULT '[]',
     fields      TEXT NOT NULL DEFAULT '[]',
     checks      TEXT NOT NULL DEFAULT '[]',
     options     TEXT NOT NULL,
     source      TEXT,
     job_id      TEXT,
     channel     TEXT,
     thread_ts   TEXT,
     message_ts  TEXT,
     queue       TEXT,
     window      TEXT,
     run_after   INTEGER,
     run_now     INTEGER NOT NULL DEFAULT 0,
     status      TEXT NOT NULL,
     decision    TEXT,
     reply       TEXT,
     decided_by  TEXT,
     decided_at  INTEGER,
     seal        TEXT,
     result      TEXT,
     started_at  INTEGER,
     finished_at INTEGER,
     created_at  INTEGER NOT NULL,
     updated_at  INTEGER NOT NULL
   );
   CREATE INDEX items_status ON items (project, status);
   CREATE INDEX items_queue ON items (project, queue, status);
   CREATE TABLE queue_state (
     project   TEXT NOT NULL,
     queue     TEXT NOT NULL,
     last_slot INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (project, queue)
   );
   INSERT INTO items (id, project, kind, mode, title, options, channel, thread_ts, message_ts, status,
       decision, decided_by, decided_at, created_at, updated_at)
     SELECT id, project, 'decision', 'resume', title, options, channel, thread_ts, message_ts,
       CASE WHEN status = 'pending' THEN 'pending'
            WHEN lower(decision) GLOB 'reject*' OR lower(decision) GLOB 'deny*' OR lower(decision) GLOB 'no*'
              OR lower(decision) GLOB 'cancel*' OR lower(decision) GLOB 'stop*' OR lower(decision) GLOB 'decline*'
            THEN 'rejected' ELSE 'approved' END,
       decision, decided_by, decided_at, created_at, COALESCE(decided_at, created_at)
     FROM approvals;
   DROP TABLE approvals;`,
  // A decided paused-run card is finished (the decision went to the run); only drafts wait in a queue.
  `UPDATE items SET status = 'done', finished_at = decided_at WHERE mode = 'resume' AND status = 'approved';`,
  // The inbox is gone (2026-10-26): everything that needs a person is an approval card.
  `DROP TABLE inbox;`,
  // An approved item's place in its queue once a person moved it (otherwise its approval time).
  `ALTER TABLE items ADD COLUMN queue_rank REAL;`,
  // Sessions of jobs that run on agy (Antigravity CLI) continue on agy.
  `ALTER TABLE sessions ADD COLUMN harness TEXT NOT NULL DEFAULT 'claude';`,
  // A job's scratch folder outlives a change of session id (agy's own id, a handoff).
  `ALTER TABLE sessions ADD COLUMN scratch_id TEXT;`,
  // The Sessions list looks up each thread's runs, and a session page its latest run.
  `CREATE INDEX runs_thread ON runs (thread_key, started_at);
   CREATE INDEX runs_session ON runs (session_id, started_at);`,
  // A draft card with its own channel message keeps its full text in the first reply of its thread.
  `ALTER TABLE items ADD COLUMN detail_ts TEXT;`,
  // The CLI's cost is the session's running total (it carries over --resume), so a thread of turns was
  // counted again on every turn. Keep the total in session_cost_usd and make cost_usd each run's own
  // share. A total lower than the one before (a counter that started over) is left as it is.
  `ALTER TABLE runs ADD COLUMN session_cost_usd REAL;
   UPDATE runs SET session_cost_usd = cost_usd WHERE session_id IS NOT NULL;
   WITH d AS (
     SELECT id, session_cost_usd - LAG(session_cost_usd) OVER (PARTITION BY session_id ORDER BY started_at, id) AS delta
     FROM runs WHERE session_id IS NOT NULL AND session_cost_usd IS NOT NULL
   )
   UPDATE runs SET cost_usd = (SELECT delta FROM d WHERE d.id = runs.id)
   WHERE id IN (SELECT id FROM d WHERE delta IS NOT NULL AND delta >= 0);`,
  // One "Run <name>" thread per project, name and day for cards no run proposed (approvals.dayThread).
  `CREATE TABLE day_threads (
     key        TEXT PRIMARY KEY,
     channel    TEXT NOT NULL,
     ts         TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );`,
  // The Health page: each check's confirmed state (so a restart neither re-alerts nor forgets an
  // outage) and its changes over time (src/health/monitor.ts).
  `CREATE TABLE health_state (
     key        TEXT PRIMARY KEY,
     status     TEXT NOT NULL,
     since      INTEGER NOT NULL,
     detail     TEXT,
     label      TEXT,
     alerted    INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE health_events (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     key        TEXT NOT NULL,
     status     TEXT NOT NULL,
     detail     TEXT,
     at         INTEGER NOT NULL
   );
   CREATE INDEX health_events_at ON health_events (at);`,
  // Observability: the machine every few minutes, and tara-agent's own warnings and errors.
  `CREATE TABLE host_samples (
     at         INTEGER PRIMARY KEY,
     load       REAL NOT NULL,
     mem_used   REAL NOT NULL,
     disk_used  REAL
   );
   CREATE TABLE log_events (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     at         INTEGER NOT NULL,
     level      TEXT NOT NULL,
     message    TEXT NOT NULL
   );
   CREATE INDEX log_events_at ON log_events (at);`,
  // A proposer's ranking (higher first): the Approvals page lists a kind's drafts by it, and an approved
  // item goes into its queue ahead of approved items ranked lower.
  `ALTER TABLE items ADD COLUMN priority REAL;`,
  // Reminders (reminders/reminders.ts): next_at is the next time it is posted, null once done or cancelled.
  `CREATE TABLE reminders (
     id           TEXT PRIMARY KEY,
     project      TEXT NOT NULL,
     text         TEXT NOT NULL,
     cron         TEXT,
     next_at      INTEGER,
     notify       INTEGER NOT NULL DEFAULT 0,
     created_by   TEXT,
     created_at   INTEGER NOT NULL,
     last_at      INTEGER,
     cancelled_at INTEGER
   );
   CREATE INDEX reminders_next ON reminders (next_at);`,
  // Scheduled tasks: a one-time reminder that starts a run with its text as the note of what to do.
  `ALTER TABLE reminders ADD COLUMN task INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE reminders ADD COLUMN title TEXT;`,
  // A paused run's handoff notes: what a fresh session needs to act on the decision in a new thread.
  `ALTER TABLE items ADD COLUMN handoff TEXT;`,
  // Paired desk phones (http/phone.ts): the shell app's key is kept only as its SHA-256.
  `CREATE TABLE phone_devices (
     id           TEXT PRIMARY KEY,
     name         TEXT NOT NULL,
     key_hash     TEXT NOT NULL,
     created_at   INTEGER NOT NULL,
     last_seen_at INTEGER,
     app_version  TEXT
   );`,
  // The desk phone's battery, reported by its shell every 10 min (Health: hot, stuck full, running down).
  `CREATE TABLE phone_battery (
     device_id   TEXT NOT NULL,
     at          INTEGER NOT NULL,
     level       INTEGER NOT NULL,
     charging    INTEGER NOT NULL,
     plugged     INTEGER NOT NULL,
     temperature REAL,
     PRIMARY KEY (device_id, at)
   );`,
  // Dashboard threads (src/web/): runs that live on the dashboard instead of a Slack thread. Each row is
  // one message of such a thread; `web_mirrors` are their Slack copies (cards with buttons), and
  // `thread_aliases` send replies in a Slack thread (a run's summary, a card) to the dashboard thread's session.
  `CREATE TABLE web_messages (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     channel    TEXT NOT NULL,
     thread_ts  TEXT NOT NULL,
     ts         TEXT NOT NULL UNIQUE,
     kind       TEXT NOT NULL,
     user       TEXT,
     text       TEXT NOT NULL DEFAULT '',
     data       TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX web_messages_thread ON web_messages (channel, thread_ts, id);
   CREATE TABLE web_mirrors (
     web_ts        TEXT PRIMARY KEY,
     slack_channel TEXT NOT NULL,
     slack_ts      TEXT NOT NULL,
     created_at    INTEGER NOT NULL
   );
   CREATE TABLE thread_aliases (
     slack_key  TEXT PRIMARY KEY,
     web_key    TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );`,
  // The VM host's own reports (src/health/vmhost.ts): the machine tara-agent's VM runs on.
  `CREATE TABLE vmhost_samples (
     at           INTEGER PRIMARY KEY,
     name         TEXT,
     cpu_temp     REAL,
     thermal      TEXT,
     cpu          REAL,
     mem_used     REAL,
     swap_bytes   REAL,
     pressure     TEXT,
     vm_cpu       REAL,
     vm_mem_bytes REAL,
     power_w      REAL
   );`,
  // The desk phone was retired (2026-11-21): the macOS desk widget reads GET /glance instead.
  `DROP TABLE IF EXISTS phone_battery;
   DROP TABLE IF EXISTS phone_devices;`,
  // Capacity history (e.g. deciding whether the VM host is big enough): the machine's swap, and how
  // long the VM host's keyboard and mouse had been idle, i.e. whether someone was using it.
  `ALTER TABLE host_samples ADD COLUMN swap_used REAL;
   ALTER TABLE vmhost_samples ADD COLUMN idle_sec REAL;`,
  // A waiting card's chat on the Approvals page: the owner's notes and the agent's answers to them.
  `CREATE TABLE item_chat (
     id      INTEGER PRIMARY KEY AUTOINCREMENT,
     item_id TEXT NOT NULL,
     role    TEXT NOT NULL,
     text    TEXT NOT NULL,
     at      INTEGER NOT NULL
   );
   CREATE INDEX item_chat_item ON item_chat (item_id, id);`,
  // Keys that ever had a decided or closed card, kept after the cards themselves are deleted (60 days),
  // so auto-approve never treats an old key as new. Filled by a trigger wherever a card leaves `pending`.
  `CREATE TABLE decided_keys (
     project TEXT NOT NULL,
     key     TEXT NOT NULL,
     at      INTEGER NOT NULL,
     PRIMARY KEY (project, key)
   );
   INSERT OR IGNORE INTO decided_keys (project, key, at)
     SELECT project, key, MIN(updated_at) FROM items WHERE key IS NOT NULL AND status <> 'pending' GROUP BY project, key;
   CREATE TRIGGER items_decided_key AFTER UPDATE OF status ON items
     WHEN NEW.key IS NOT NULL AND NEW.status <> 'pending'
     BEGIN
       INSERT OR IGNORE INTO decided_keys (project, key, at) VALUES (NEW.project, NEW.key, NEW.updated_at);
     END;`,
  // When an item's executor actually started on it (its run past its slot and locks, or the POST to a URL
  // executor). An item still `running` without it at a restart never reached the executor: it goes back.
  `ALTER TABLE items ADD COLUMN run_started_at INTEGER;`,
  // One row the Health page writes on every check: a disk gone read-only or a damaged file shows at once.
  `CREATE TABLE heartbeat (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER NOT NULL);`,
  // A run's context size when it ended (what a card's "new or same session" advice looks at); a card's
  // session choice (shown while it waits, then the one used); the card chat moved to the session page.
  `ALTER TABLE runs ADD COLUMN context_tokens INTEGER;
   ALTER TABLE items ADD COLUMN session_mode TEXT;
   DROP TABLE IF EXISTS item_chat;`,
  // Chat messages not yet answered, so a crash loses none: kept from arrival until their turn ends.
  `CREATE TABLE inbox (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     channel     TEXT NOT NULL,
     thread_ts   TEXT NOT NULL,
     ts          TEXT NOT NULL,
     user        TEXT NOT NULL,
     text        TEXT NOT NULL,
     summary     TEXT,
     mention     TEXT,
     files       INTEGER NOT NULL DEFAULT 0,
     received_at INTEGER NOT NULL,
     started_at  INTEGER
   );`,
  // The vault (src/vault/): website logins whose secrets tara-agent types in itself, encrypted with
  // TARA_VAULT_KEY; every use, reveal and change; and the key's fingerprint, so a wrong key is noticed.
  `CREATE TABLE vault_logins (
     id         TEXT PRIMARY KEY,
     projects   TEXT NOT NULL,
     service    TEXT NOT NULL,
     account    TEXT,
     sites      TEXT NOT NULL,
     login_url  TEXT NOT NULL,
     secret     TEXT NOT NULL,
     has_totp   INTEGER NOT NULL DEFAULT 0,
     note       TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE TABLE vault_uses (
     id       INTEGER PRIMARY KEY AUTOINCREMENT,
     login_id TEXT NOT NULL,
     project  TEXT,
     action   TEXT NOT NULL,
     status   TEXT NOT NULL,
     detail   TEXT,
     by       TEXT,
     at       INTEGER NOT NULL
   );
   CREATE INDEX vault_uses_login ON vault_uses(login_id, at);
   CREATE TABLE vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  // A vault login's sign-in helpers: the button that opens a sign-in dialog, and (dropped in 36) a code address.
  `ALTER TABLE vault_logins ADD COLUMN open_with TEXT;
   ALTER TABLE vault_logins ADD COLUMN code_url TEXT;`,
  // The code address went: the run reads an emailed code itself, in the tab the vault hands it.
  `ALTER TABLE vault_logins DROP COLUMN code_url;`,
  // Web Push (src/web/push.ts): the browsers that asked for notifications, and the urgent items already
  // pushed, so a restart never pushes them again.
  `CREATE TABLE push_subscriptions (
     endpoint   TEXT PRIMARY KEY,
     p256dh     TEXT NOT NULL,
     auth       TEXT NOT NULL,
     user_agent TEXT,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE push_sent (key TEXT PRIMARY KEY, at INTEGER NOT NULL);`,
  // Slack is gone: its copies of dashboard messages, its threads that stood for dashboard ones, the
  // health alert day threads, a Slack card's detail reply, and the chat inbox's Slack-only fields.
  `DROP TABLE web_mirrors;
   DROP TABLE thread_aliases;
   DROP TABLE day_threads;
   ALTER TABLE items DROP COLUMN detail_ts;
   ALTER TABLE inbox DROP COLUMN summary;
   ALTER TABLE inbox DROP COLUMN mention;
   ALTER TABLE inbox DROP COLUMN files;
   ALTER TABLE health_state DROP COLUMN alerted;`,
  // A conversation's name, by thread: given by the namer (`auto`, src/web/namer.ts) or by the owner.
  `CREATE TABLE thread_titles (
     thread_key TEXT PRIMARY KEY,
     title      TEXT NOT NULL,
     by         TEXT NOT NULL,
     at         INTEGER NOT NULL
   );`,
  // Remote MCP servers added on the Vault page (src/vault/mcp-servers.ts), per project; the token is
  // encrypted with TARA_VAULT_KEY like a login's password.
  `CREATE TABLE mcp_servers (
     project    TEXT NOT NULL,
     name       TEXT NOT NULL,
     url        TEXT NOT NULL,
     transport  TEXT NOT NULL,
     token      TEXT,
     enabled    INTEGER NOT NULL DEFAULT 1,
     note       TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (project, name)
   );`,
  // Failing jobs and red health checks the owner skipped (Approvals → Problems), by attention key. The
  // key holds the failure streak or the time it turned red, so failing again shows a new item.
  `CREATE TABLE skipped_attention (key TEXT PRIMARY KEY, by TEXT NOT NULL, at INTEGER NOT NULL);`,
  // The CLI's latest usage report (every window with its share and reset time), so a restart doesn't
  // blank the 7-day window and the reset times on the home page and the glance until the next run.
  `CREATE TABLE claude_usage (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, at INTEGER NOT NULL);`,
  // Unread (the Inbox's Unread list): when the owner last read each thread. A run that ends later makes
  // it unread. Everything that ran before this table existed starts out read.
  `CREATE TABLE thread_reads (thread_key TEXT PRIMARY KEY, read_at INTEGER NOT NULL);
   INSERT INTO thread_reads (thread_key, read_at)
     SELECT thread_key, MAX(ended_at) FROM runs WHERE thread_key IS NOT NULL GROUP BY thread_key;`,
  // Done (the Sessions page's Active and Done tabs): when the owner last marked each thread done. A run that
  // ends later brings it back to Active. What was read when this came in starts out done.
  `CREATE TABLE thread_done (thread_key TEXT PRIMARY KEY, done_at INTEGER NOT NULL);
   INSERT INTO thread_done (thread_key, done_at) SELECT thread_key, read_at FROM thread_reads;`,
  // The user a session runs as once a person writes in it (host `claude.chatRunAs`); unset: `claude.runAs`.
  `ALTER TABLE sessions ADD COLUMN run_as TEXT;`,
  // A decision always continues the session that raised the card: no per-card session choice any more.
  `ALTER TABLE items DROP COLUMN session_mode;`,
  // Alerts go to Slack (src/web/notify.ts): no Web Push browsers any more. push_sent stays: what was sent.
  `DROP TABLE push_subscriptions;`,
  // A slot cut short (usage limit, restart, crash) after it did some work continues its own session instead
  // of running again from scratch; a decision on a running job's card waits here, not only in memory.
  `ALTER TABLE job_claims ADD COLUMN thread_key TEXT;
   ALTER TABLE job_claims ADD COLUMN worked INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE job_decisions (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     project     TEXT NOT NULL,
     job_id      TEXT NOT NULL,
     decision    TEXT NOT NULL,
     received_at INTEGER NOT NULL,
     started_at  INTEGER
   );`,
];

/** A scheduled slot's claim (`Store.slotClaim`). */
export interface SlotClaim {
  status: string;
  claimedAt: number;
  threadKey?: string;
  worked: boolean;
}

/** A decision on a job's card waiting for (or being acted on by) that job's run. */
export interface JobDecisionRow {
  id: number;
  project: string;
  jobId: string;
  decision: unknown;
  receivedAt: number;
  startedAt?: number;
}

/** A thread with a run the owner hasn't read: how many such runs, and the latest. */
export interface UnreadThread {
  threadKey: string;
  /** Runs that ended since the thread was last read. */
  runs: number;
  lastRun: StoredRun;
  /** The job that ran in the thread, if any (a chat-only thread has none). */
  jobId?: string;
  title?: string;
}

/** How far back unread and Active look: older threads drop off both (and are deleted soon after). */
export const UNREAD_DAYS = 30;

/** A saved login as stored (`secret` is sealed; see vault/crypto.ts). */
/** A remote MCP server of a project (`mcp_servers`); `token` is sealed with the vault key. */
export interface McpServerRow {
  project: string;
  name: string;
  url: string;
  transport: 'http' | 'sse';
  token?: string;
  enabled: boolean;
  note?: string;
  createdAt: number;
  updatedAt: number;
}

export interface VaultRow {
  /** Short fixed name, e.g. "meesho"; part of the encryption's bound data, so it never changes. */
  id: string;
  /** Projects whose runs may sign in with it. */
  projects: string[];
  service: string;
  account?: string;
  /** Hosts it may be typed into; `*.example.com` covers example.com and its subdomains. */
  sites: string[];
  /** The sign-in page tara-agent opens. */
  loginUrl: string;
  secret: string;
  hasTotp: boolean;
  /** The button that opens the sign-in form when the page shows only that, e.g. "Login". */
  openWith?: string;
  note?: string;
  createdAt: number;
  updatedAt: number;
}

/** One line of the vault's log. */
export interface VaultUse {
  id: number;
  loginId: string;
  project?: string;
  /** sign-in, reveal, saved, deleted. */
  action: string;
  /** e.g. signed-in, failed, captcha, needs-code, refused, ok. */
  status: string;
  detail?: string;
  /** Who: `<project>/<job>` or `<project>/chat` for runs, `dashboard` for a person. */
  by?: string;
  at: number;
}

/** One message of a dashboard thread (src/web/). */
export interface WebMessage {
  id: number;
  channel: string;
  threadTs: string;
  ts: string;
  /** text: a plain message; blocks: a Block Kit card; file: an uploaded file; stream: a live reply. */
  kind: 'text' | 'blocks' | 'file' | 'stream';
  /** Who wrote it: a person's id for a message from the dashboard; unset for the agent. */
  user?: string;
  text: string;
  /** blocks: the blocks; file: {name, path, comment}; stream: {title, tasks, done}. */
  data?: unknown;
  createdAt: number;
  updatedAt: number;
}

/** A line posted in a project's channel at `nextAt`, then again at each `cron` time (none = once). */
export interface Reminder {
  id: string;
  project: string;
  text: string;
  cron?: string;
  /** Next time it is posted; undefined once it is done or cancelled. */
  nextAt?: number;
  /** Also sent to the project's `reminders.hookUrl`. */
  notify: boolean;
  /** A scheduled task: at `nextAt` it starts a run in a fresh thread, with `text` as the note of what to do. */
  task?: boolean;
  /** A task's short name, for its `Run <title>` message. */
  title?: string;
  createdBy?: string;
  createdAt: number;
  lastAt?: number;
}

export const ITEM_STATUSES = [
  'pending',
  'approved',
  'running',
  // Its run started but never said how it went (a crash, a restart, a run that ended without a
  // report): it may or may not have gone out, so it is never run again on its own. A person says.
  'uncertain',
  'done',
  'failed',
  'rejected',
  'expired',
  'cancelled',
] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

/** An editable value on an approval card (a note, an email body, a caption). */
export interface ItemField {
  key: string;
  label: string;
  type: 'text' | 'textarea' | 'list';
  value: string | string[];
  maxLength?: number;
  required?: boolean;
  readOnly?: boolean;
}

/** A problem with an item; a blocking one stops it from being approved. */
export interface ItemCheck {
  text: string;
  blocking: boolean;
}

export interface ItemMedia {
  /** `file`: a link (e.g. a PDF carousel), shown as a link chip. */
  type: 'image' | 'video' | 'file';
  url: string;
  caption?: string;
  /** Videos: the still shown before play (e.g. a reel's cover). */
  poster?: string;
}

/**
 * An approval card. `resume`: a run stopped for a decision and continues with it. `queue`: a draft
 * that, once approved, runs later through one of the project's queues (`.tara/queues.json`).
 */
export interface Item {
  id: string;
  project: string;
  kind: string;
  /** Proposing the same key again updates the pending item instead of adding one. */
  key?: string;
  mode: 'resume' | 'queue';
  title: string;
  body?: string;
  /**
   * A paused run's notes for acting on the decision (`request_approval` `handoff`): ids, paths and
   * commands, kept with the card in case the run's conversation is compacted or handed to another CLI.
   */
  handoff?: string;
  media: ItemMedia[];
  fields: ItemField[];
  checks: ItemCheck[];
  options: string[];
  /** Job id or skill that proposed it. */
  source?: string;
  /** The job whose run asked (resume mode continues that job). */
  jobId?: string;
  channel?: string;
  threadTs?: string;
  /** The card's message in its thread. */
  messageTs?: string;
  queue?: string;
  /** Window key in the queue's config, e.g. `EU`. */
  window?: string;
  /** Not before this time. */
  runAfter?: number;
  /** Approved with "run now": skips the queue's windows and slots (caps still apply). */
  runNow: boolean;
  /** Place in its queue once moved on the Approvals page; unset = its approval time. */
  queueRank?: number;
  /** The proposer's ranking, higher first (e.g. a lead's match score). */
  priority?: number;
  status: ItemStatus;
  decision?: string;
  reply?: string;
  decidedBy?: string;
  decidedAt?: number;
  seal?: string;
  result?: string;
  startedAt?: number;
  finishedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export type ItemInput = Pick<Item, 'project' | 'kind' | 'mode' | 'title' | 'options'> &
  Partial<
    Pick<
      Item,
      | 'id'
      | 'key'
      | 'body'
      | 'handoff'
      | 'media'
      | 'fields'
      | 'checks'
      | 'source'
      | 'jobId'
      | 'channel'
      | 'threadTs'
      | 'queue'
      | 'window'
      | 'runAfter'
      | 'priority'
    >
  >;

/** Where an approved item sits in its queue: where a person moved it, or its approval time. */
export const queueKey = (i: Item): number => i.queueRank ?? i.decidedAt ?? 0;

/** Done, failed and other finished items are kept this long. */
const ITEM_RETENTION_MS = 60 * 86_400_000;

function toItem(r: Record<string, unknown>): Item {
  const opt = <T>(v: unknown) => (v ?? undefined) as T | undefined;
  return {
    id: r.id as string,
    project: r.project as string,
    kind: r.kind as string,
    key: opt(r.key),
    mode: r.mode as Item['mode'],
    title: r.title as string,
    body: opt(r.body),
    handoff: opt(r.handoff),
    media: JSON.parse(r.media as string) as ItemMedia[],
    fields: JSON.parse(r.fields as string) as ItemField[],
    checks: JSON.parse(r.checks as string) as ItemCheck[],
    options: JSON.parse(r.options as string) as string[],
    source: opt(r.source),
    jobId: opt(r.job_id),
    channel: opt(r.channel),
    threadTs: opt(r.thread_ts),
    messageTs: opt(r.message_ts),
    queue: opt(r.queue),
    window: opt(r.window),
    runAfter: opt(r.run_after),
    runNow: r.run_now === 1,
    queueRank: opt(r.queue_rank),
    priority: opt(r.priority),
    status: r.status as ItemStatus,
    decision: opt(r.decision),
    reply: opt(r.reply),
    decidedBy: opt(r.decided_by),
    decidedAt: opt(r.decided_at),
    seal: opt(r.seal),
    result: opt(r.result),
    startedAt: opt(r.started_at),
    finishedAt: opt(r.finished_at),
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

function toRun(r: Record<string, unknown>): StoredRun {
  const opt = <T>(v: unknown) => (v ?? undefined) as T | undefined;
  return {
    id: r.id as number,
    kind: r.kind as RunRecord['kind'],
    project: r.project as string,
    jobId: opt(r.job_id),
    threadKey: opt(r.thread_key),
    sessionId: opt(r.session_id),
    model: opt(r.model),
    startedAt: r.started_at as number,
    endedAt: r.ended_at as number,
    status: r.status as string,
    costUsd: opt(r.cost_usd),
    inputTokens: opt(r.input_tokens),
    outputTokens: opt(r.output_tokens),
    cacheReadTokens: opt(r.cache_read_tokens),
    cacheCreationTokens: opt(r.cache_creation_tokens),
    contextTokens: opt(r.context_tokens),
    toolCalls: opt(r.tool_calls),
    rateLimitUtilization: opt(r.rate_limit_util),
    error: opt(r.error),
    output: opt(r.output),
    scriptOutput: opt(r.script_output),
  };
}

function toReminder(r: Record<string, unknown>): Reminder {
  const opt = <T>(v: unknown) => (v ?? undefined) as T | undefined;
  return {
    id: r.id as string,
    project: r.project as string,
    text: r.text as string,
    cron: opt(r.cron),
    nextAt: opt(r.next_at),
    notify: r.notify === 1,
    ...(r.task === 1 && { task: true }),
    title: opt(r.title),
    createdBy: opt(r.created_by),
    createdAt: r.created_at as number,
    lastAt: opt(r.last_at),
  };
}

/** SQLite state: sessions and run history. Lives outside every project repo. */
function vmHostRow(r: Record<string, unknown>): VmHostSample {
  const n = (k: string) => (r[k] == null ? undefined : (r[k] as number));
  const t = (k: string) => (r[k] == null ? undefined : (r[k] as string));
  const s: VmHostSample = {
    at: r.at as number,
    name: t('name'),
    cpuTemp: n('cpu_temp'),
    thermal: t('thermal') as VmHostSample['thermal'],
    cpu: n('cpu'),
    memUsed: n('mem_used'),
    swapBytes: n('swap_bytes'),
    pressure: t('pressure') as VmHostSample['pressure'],
    vmCpu: n('vm_cpu'),
    vmMemBytes: n('vm_mem_bytes'),
    powerW: n('power_w'),
    idleSec: n('idle_sec'),
  };
  for (const k of Object.keys(s) as Array<keyof VmHostSample>) if (s[k] === undefined) delete s[k];
  return s;
}

/** Copies of the state database taken right before a migration (`<stateDir>/pre-migration`). */
const PRE_MIGRATION_COPIES = 3;

export class Store {
  private readonly db: DatabaseSync;

  /** `file` is a path, or `:memory:` for tests. */
  constructor(
    file: string,
    private readonly now: () => number = Date.now,
  ) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    // synchronous=FULL: every commit is on disk before the call returns. Sending at most once rests on
    // that: an item marked `running` (or a slot claimed) before a send must still say so after a power
    // cut, or the send happens again. NORMAL would drop the last commits in WAL mode. Writes are a few a
    // minute, so the fsyncs cost little.
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
    this.migrate(file);
  }

  private migrate(file: string): void {
    const { user_version: version } = this.db.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    const copies = file === ':memory:' ? undefined : path.join(path.dirname(file), 'pre-migration');
    // A database from a newer build: its migrations are unknown here, and running on it would quietly
    // use the wrong schema.
    if (version > MIGRATIONS.length)
      throw new Error(
        `The state database is at schema version ${version}, newer than this build knows (${MIGRATIONS.length}). Deploy the newer build, or restore the copy taken before it migrated${copies ? ` (${copies}/tara-v${MIGRATIONS.length}-*.db)` : ''}.`,
      );
    // A rollback switches the code back, not the data, and the older code refuses the newer schema: a
    // copy taken right before migrating is what it can go back to (the daily copy can be a day old).
    if (copies && version > 0 && version < MIGRATIONS.length) this.copyBeforeMigrating(copies, version);
    for (let v = version; v < MIGRATIONS.length; v++) {
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATIONS[v] as string);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  /** `VACUUM INTO <dir>/tara-v<version>-<time>.db`, keeping the newest `PRE_MIGRATION_COPIES`. */
  private copyBeforeMigrating(dir: string, version: number): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date(this.now()).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const target = path.join(dir, `tara-v${version}-${stamp}.db`);
    this.db.prepare('VACUUM INTO ?').run(target);
    const old = readdirSync(dir)
      .map((f) => ({ f, at: /^tara-v\d+-(\d{8}-\d{6})\.db$/.exec(f)?.[1] }))
      .filter((c): c is { f: string; at: string } => c.at !== undefined)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(PRE_MIGRATION_COPIES);
    for (const { f } of old) rmSync(path.join(dir, f), { force: true });
  }

  getSession(threadKey: string): SessionRow | undefined {
    const row = this.db
      .prepare(
        'SELECT thread_key, project, session_id, model, started, harness, scratch_id, run_as FROM sessions WHERE thread_key = ?',
      )
      .get(threadKey) as
      | {
          thread_key: string;
          project: string;
          session_id: string;
          model: string;
          started: number;
          harness: Harness;
          scratch_id: string | null;
          run_as: string | null;
        }
      | undefined;
    return row
      ? {
          threadKey: row.thread_key,
          project: row.project,
          sessionId: row.session_id,
          model: row.model,
          started: row.started === 1,
          harness: row.harness,
          scratchId: row.scratch_id ?? undefined,
          runAs: row.run_as ?? undefined,
        }
      : undefined;
  }

  /** The job that ran in this thread most recently (unset: a chat-only thread). */
  threadJob(threadKey: string): string | undefined {
    const row = this.db
      .prepare(
        "SELECT job_id FROM runs WHERE thread_key = ? AND kind = 'job' AND job_id IS NOT NULL ORDER BY started_at DESC LIMIT 1",
      )
      .get(threadKey) as { job_id: string } | undefined;
    return row?.job_id;
  }

  saveSession(s: SessionRow): void {
    const t = this.now();
    this.db
      .prepare(
        `INSERT INTO sessions (thread_key, project, session_id, model, started, harness, scratch_id, run_as, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (thread_key) DO UPDATE SET
           project = excluded.project, session_id = excluded.session_id, model = excluded.model,
           started = excluded.started, harness = excluded.harness, scratch_id = excluded.scratch_id,
           run_as = excluded.run_as, updated_at = excluded.updated_at`,
      )
      .run(
        s.threadKey,
        s.project,
        s.sessionId,
        s.model,
        s.started ? 1 : 0,
        s.harness ?? 'claude',
        s.scratchId ?? null,
        s.runAs ?? null,
        t,
        t,
      );
  }

  /** Sessions, most recently active first, each with its latest run. */
  sessionsOverview(
    opts: {
      project?: string;
      sessionId?: string;
      kind?: 'job' | 'chat';
      state?: SessionState;
      q?: string;
      limit?: number;
      offset?: number;
    } = {},
  ): SessionOverview[] {
    const { where, args } = this.sessionFilter(opts);
    const since = this.now() - UNREAD_DAYS * 86_400_000;
    const rows = this.db
      .prepare(
        `SELECT s.thread_key, s.project, s.session_id, s.model, s.started, s.harness, s.created_at, s.updated_at,
           (SELECT COUNT(*) FROM runs x WHERE x.thread_key = s.thread_key) AS turns,
           (SELECT id FROM runs x WHERE x.thread_key = s.thread_key AND x.kind != 'learn' ORDER BY x.started_at DESC LIMIT 1) AS last_run_id,
           (SELECT job_id FROM runs x WHERE x.thread_key = s.thread_key AND x.job_id IS NOT NULL ORDER BY x.started_at LIMIT 1) AS job_id,
           (SELECT title FROM thread_titles t WHERE t.thread_key = s.thread_key) AS title,
           ${ACTIVE} AS active,
           ${UNREAD} AS unread
         FROM sessions s ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY MAX(
           COALESCE((SELECT MAX(x.started_at) FROM runs x WHERE x.thread_key = s.thread_key), s.updated_at),
           COALESCE((SELECT MAX(w.created_at) FROM web_messages w
             WHERE w.channel = substr(s.thread_key, 1, instr(s.thread_key, ':') - 1)
               AND w.thread_ts = substr(s.thread_key, instr(s.thread_key, ':') + 1)), 0)) DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...Array(ACTIVE_ARGS + 1).fill(since), ...args, opts.limit ?? 200, opts.offset ?? 0);
    return (rows as Record<string, unknown>[]).map((r) => ({
      threadKey: r.thread_key as string,
      project: r.project as string,
      sessionId: r.session_id as string,
      model: r.model as string,
      started: r.started === 1,
      harness: r.harness as Harness,
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
      turns: r.turns as number,
      lastRun: r.last_run_id ? this.getRun(r.last_run_id as number) : undefined,
      jobId: (r.job_id as string | null) ?? undefined,
      title: (r.title as string | null) ?? undefined,
      active: r.active === 1,
      unread: r.unread === 1,
    }));
  }

  /** A thread's name, and who gave it. */
  threadTitle(threadKey: string): { title: string; by: 'auto' | 'owner' } | undefined {
    const r = this.db.prepare('SELECT title, by FROM thread_titles WHERE thread_key = ?').get(threadKey) as
      | { title: string; by: 'auto' | 'owner' }
      | undefined;
    return r ? { title: r.title, by: r.by } : undefined;
  }

  /**
   * Names a thread. The owner's name replaces any; the namer's (`auto`) never replaces one. No title: the
   * thread goes back to its first message's line.
   */
  setThreadTitle(threadKey: string, title: string | undefined, by: 'auto' | 'owner', at = Date.now()): void {
    if (!title) {
      this.db.prepare('DELETE FROM thread_titles WHERE thread_key = ?').run(threadKey);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO thread_titles (thread_key, title, by, at) VALUES (?, ?, ?, ?)
         ON CONFLICT(thread_key) DO ${by === 'owner' ? 'UPDATE SET title = excluded.title, by = excluded.by, at = excluded.at' : 'NOTHING'}`,
      )
      .run(threadKey, title, by, at);
  }

  /** How many sessions `sessionsOverview` would list without a limit (for its pages). */
  sessionsCount(
    opts: { project?: string; kind?: 'job' | 'chat'; state?: SessionState; q?: string } = {},
  ): number {
    const { where, args } = this.sessionFilter(opts);
    return (
      this.db
        .prepare(`SELECT COUNT(*) n FROM sessions s ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`)
        .get(...args) as { n: number }
    ).n;
  }

  /** A session is a job's when a run of a job happened in its thread; otherwise a chat. */
  private sessionFilter(opts: {
    project?: string;
    sessionId?: string;
    kind?: 'job' | 'chat';
    state?: SessionState;
    /** Words to find (case-insensitive) in the name, its messages and replies, or a job's id. */
    q?: string;
  }) {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.project) {
      where.push('s.project = ?');
      args.push(opts.project);
    }
    if (opts.sessionId) {
      where.push('s.session_id = ?');
      args.push(opts.sessionId);
    }
    if (opts.kind)
      where.push(
        `${opts.kind === 'chat' ? 'NOT ' : ''}EXISTS (SELECT 1 FROM runs x WHERE x.thread_key = s.thread_key AND x.job_id IS NOT NULL)`,
      );
    if (opts.state) {
      where.push(`${opts.state === 'done' ? 'NOT ' : ''}${ACTIVE}`);
      const since = this.now() - UNREAD_DAYS * 86_400_000;
      args.push(...Array(ACTIVE_ARGS).fill(since));
    }
    const q = opts.q?.trim();
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      where.push(
        `(EXISTS (SELECT 1 FROM thread_titles t WHERE t.thread_key = s.thread_key AND t.title LIKE ? ESCAPE '\\')
          OR EXISTS (SELECT 1 FROM runs x WHERE x.thread_key = s.thread_key
            AND (x.output LIKE ? ESCAPE '\\' OR x.job_id LIKE ? ESCAPE '\\'))
          OR EXISTS (SELECT 1 FROM web_messages w
            WHERE w.channel = substr(s.thread_key, 1, instr(s.thread_key, ':') - 1)
              AND w.thread_ts = substr(s.thread_key, instr(s.thread_key, ':') + 1)
              AND w.text LIKE ? ESCAPE '\\'))`,
      );
      args.push(like, like, like, like);
    }
    return { where, args };
  }

  /**
   * Forgets what is older than `before` (host `retentionDays`): runs, slot claims, and sessions not
   * used since (Claude Code deletes its own session files after 30 days by default, so such a thread
   * could not resume anyway; a reply there starts a new session). The latest run of each job is kept
   * whatever its age, so a job that runs rarely still shows its last result. Approval cards stay.
   */
  prune(before: number): { runs: number; claims: number; sessions: number } {
    const runs = this.db
      .prepare(
        `DELETE FROM runs WHERE started_at < ? AND id NOT IN (
           SELECT MAX(id) FROM runs WHERE kind = 'job' AND job_id IS NOT NULL GROUP BY project, job_id
         )`,
      )
      .run(before).changes;
    // Catch-up only ever looks hours back, so no claim this old (even one left `running`) is needed.
    const claims = this.db.prepare('DELETE FROM job_claims WHERE slot < ?').run(before).changes;
    const sessions = this.db.prepare('DELETE FROM sessions WHERE updated_at < ?').run(before).changes;
    // Dashboard threads go with their sessions' history (their files are swept by web/chat.ts).
    this.db.prepare('DELETE FROM web_messages WHERE updated_at < ?').run(before);
    this.db.prepare('DELETE FROM health_events WHERE at < ?').run(before);
    // A read mark from before the Unread list's window covers nothing it shows.
    const marks = Math.min(before, this.now() - UNREAD_DAYS * 86_400_000);
    this.db.prepare('DELETE FROM thread_reads WHERE read_at < ?').run(marks);
    this.db.prepare('DELETE FROM thread_done WHERE done_at < ?').run(marks);
    // Machine samples are small (one row per 5 min) and answer capacity questions over months, so
    // they are kept as long as runs. Log lines are only read for weeks; a month is plenty.
    this.db.prepare('DELETE FROM host_samples WHERE at < ?').run(before);
    this.db.prepare('DELETE FROM vmhost_samples WHERE at < ?').run(before);
    const month = Math.max(before, this.now() - 31 * 86_400_000);
    this.db.prepare('DELETE FROM log_events WHERE at < ?').run(month);
    // The vault's log answers "who used this login": tiny, kept a year.
    this.db
      .prepare('DELETE FROM vault_uses WHERE at < ?')
      .run(Math.min(before, this.now() - 365 * 86_400_000));
    return { runs: Number(runs), claims: Number(claims), sessions: Number(sessions) };
  }

  deleteSession(threadKey: string): void {
    this.db.prepare('DELETE FROM sessions WHERE thread_key = ?').run(threadKey);
  }

  /**
   * Stores a finished run and returns its id. `costUsd` is what the CLI reports: the session's running total, which carries over `--resume`. The
   * run is stored with its own share (the total minus the session's previous total), and the total
   * itself in `session_cost_usd`, so summing runs never counts a turn twice.
   */
  recordRun(r: RunRecord): number {
    let cost = r.costUsd;
    if (cost !== undefined && r.sessionId) {
      const prev = this.db
        .prepare(
          `SELECT session_cost_usd t FROM runs WHERE session_id = ? AND session_cost_usd IS NOT NULL
           ORDER BY started_at DESC, id DESC LIMIT 1`,
        )
        .get(r.sessionId) as { t: number } | undefined;
      if (prev && r.costUsd !== undefined && r.costUsd >= prev.t) cost = r.costUsd - prev.t;
    }
    if (r.extraCostUsd !== undefined) cost = (cost ?? 0) + r.extraCostUsd;
    const result = this.db
      .prepare(
        `INSERT INTO runs (kind, project, job_id, thread_key, session_id, model, started_at, ended_at, status,
           cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, tool_calls,
           rate_limit_util, error, output, script_output, session_cost_usd, context_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.kind,
        r.project,
        r.jobId ?? null,
        r.threadKey ?? null,
        r.sessionId ?? null,
        r.model ?? null,
        r.startedAt,
        r.endedAt,
        r.status,
        cost ?? null,
        r.inputTokens ?? null,
        r.outputTokens ?? null,
        r.cacheReadTokens ?? null,
        r.cacheCreationTokens ?? null,
        r.toolCalls ?? null,
        r.rateLimitUtilization ?? null,
        r.error ?? null,
        r.output?.slice(0, OUTPUT_CAP) ?? null,
        r.scriptOutput?.slice(0, OUTPUT_CAP) ?? null,
        r.sessionId && r.costUsd !== undefined ? r.costUsd : null,
        r.contextTokens ?? null,
      );
    return Number(result.lastInsertRowid);
  }

  /**
   * Threads with a run that ended after the owner last read them, newest first: chats and job runs alike,
   * not learning turns or runs whose check found nothing to do (no model ran, nothing to read).
   */
  unreadThreads(limit = 100): UnreadThread[] {
    const rows = this.db
      .prepare(
        `SELECT r.thread_key, COUNT(*) AS n, MAX(r.id) AS last_id,
           (SELECT job_id FROM runs x WHERE x.thread_key = r.thread_key AND x.job_id IS NOT NULL
             ORDER BY x.started_at DESC LIMIT 1) AS job_id,
           (SELECT title FROM thread_titles t WHERE t.thread_key = r.thread_key) AS title
         FROM runs r LEFT JOIN thread_reads t ON t.thread_key = r.thread_key
         WHERE r.thread_key IS NOT NULL AND r.kind != 'learn' AND r.status NOT IN ('silent', 'skipped')
           AND r.started_at >= ? AND r.ended_at > COALESCE(t.read_at, 0)
         GROUP BY r.thread_key ORDER BY MAX(r.ended_at) DESC LIMIT ?`,
      )
      .all(this.now() - UNREAD_DAYS * 86_400_000, limit) as Array<{
      thread_key: string;
      n: number;
      last_id: number;
      job_id: string | null;
      title: string | null;
    }>;
    return rows.flatMap((r) => {
      const lastRun = this.getRun(r.last_id);
      if (!lastRun) return [];
      return [
        {
          threadKey: r.thread_key,
          runs: r.n,
          lastRun,
          ...(r.job_id && { jobId: r.job_id }),
          ...(r.title && { title: r.title }),
        },
      ];
    });
  }

  /** How many threads `unreadThreads` would list (with none, the unread notification is closed). */
  unreadCount(): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(DISTINCT r.thread_key) AS n
           FROM runs r LEFT JOIN thread_reads t ON t.thread_key = r.thread_key
           WHERE r.thread_key IS NOT NULL AND r.kind != 'learn' AND r.status NOT IN ('silent', 'skipped')
             AND r.started_at >= ? AND r.ended_at > COALESCE(t.read_at, 0)`,
        )
        .get(this.now() - UNREAD_DAYS * 86_400_000) as { n: number }
    ).n;
  }

  /** When the owner last read a thread (opened it, or marked it read). */
  threadReadAt(threadKey: string): number | undefined {
    return (
      this.db.prepare('SELECT read_at FROM thread_reads WHERE thread_key = ?').get(threadKey) as
        | { read_at: number }
        | undefined
    )?.read_at;
  }

  /** How many threads are on the Sessions page's Active tab (its sidebar badge and the app icon's count). */
  activeCount(): number {
    const since = this.now() - UNREAD_DAYS * 86_400_000;
    return (
      this.db
        .prepare(`SELECT COUNT(DISTINCT s.thread_key) AS n FROM sessions s WHERE ${ACTIVE}`)
        .get(...Array(ACTIVE_ARGS).fill(since)) as {
        n: number;
      }
    ).n;
  }

  /** Marks threads done (and read) as of `at`: a later run or message brings them back to Active. */
  markDone(threadKeys: string[], at = this.now()): void {
    const mark = this.db.prepare(
      `INSERT INTO thread_done (thread_key, done_at) VALUES (?, ?)
       ON CONFLICT(thread_key) DO UPDATE SET done_at = MAX(done_at, excluded.done_at)`,
    );
    for (const k of threadKeys) mark.run(k, at);
    this.markRead(threadKeys, at);
  }

  /** Moves threads back to Active (their runs of the last 30 days count again). */
  markNotDone(threadKeys: string[]): void {
    const drop = this.db.prepare('DELETE FROM thread_done WHERE thread_key = ?');
    for (const k of threadKeys) drop.run(k);
  }

  /** Marks threads read as of `at`: what ends later is unread again. */
  markRead(threadKeys: string[], at = this.now()): void {
    const mark = this.db.prepare(
      `INSERT INTO thread_reads (thread_key, read_at) VALUES (?, ?)
       ON CONFLICT(thread_key) DO UPDATE SET read_at = MAX(read_at, excluded.read_at)`,
    );
    for (const k of threadKeys) mark.run(k, at);
  }

  runsSince(since: number): StoredRun[] {
    const rows = this.db.prepare('SELECT * FROM runs WHERE started_at >= ? ORDER BY started_at').all(since);
    return (rows as Record<string, unknown>[]).map(toRun);
  }

  /** Runs started since `since`, oldest first, without their texts (errors cut to one line). */
  runStats(since: number): RunStat[] {
    const rows = this.db
      .prepare(
        `SELECT kind, project, job_id, model, started_at, ended_at, status, cost_usd, input_tokens, output_tokens,
           cache_read_tokens, tool_calls, rate_limit_util, substr(error, 1, 300) AS error
         FROM runs WHERE started_at >= ? ORDER BY started_at`,
      )
      .all(since) as Record<string, unknown>[];
    const opt = <T>(v: unknown) => (v ?? undefined) as T | undefined;
    return rows.map((r) => ({
      kind: r.kind as RunStat['kind'],
      project: r.project as string,
      jobId: opt(r.job_id),
      model: opt(r.model),
      startedAt: r.started_at as number,
      endedAt: r.ended_at as number,
      status: r.status as string,
      costUsd: opt(r.cost_usd),
      inputTokens: opt(r.input_tokens),
      outputTokens: opt(r.output_tokens),
      cacheReadTokens: opt(r.cache_read_tokens),
      toolCalls: opt(r.tool_calls),
      rateLimitUtilization: opt(r.rate_limit_util),
      error: opt(r.error),
    }));
  }

  addReminder(r: Reminder): void {
    this.db
      .prepare(
        `INSERT INTO reminders (id, project, text, cron, next_at, notify, task, title, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id,
        r.project,
        r.text,
        r.cron ?? null,
        r.nextAt ?? null,
        r.notify ? 1 : 0,
        r.task ? 1 : 0,
        r.title ?? null,
        r.createdBy ?? null,
        r.createdAt,
      );
  }

  /** A project's reminders still to come, soonest first. */
  reminders(project: string): Reminder[] {
    return (
      this.db
        .prepare('SELECT * FROM reminders WHERE project = ? AND next_at IS NOT NULL ORDER BY next_at')
        .all(project) as Record<string, unknown>[]
    ).map(toReminder);
  }

  dueReminders(now: number): Reminder[] {
    return (
      this.db
        .prepare('SELECT * FROM reminders WHERE next_at IS NOT NULL AND next_at <= ? ORDER BY next_at')
        .all(now) as Record<string, unknown>[]
    ).map(toReminder);
  }

  /** Moves a due reminder on to `next` (null: done); false when another tick already did. */
  claimReminder(id: string, due: number, next: number | null, now: number): boolean {
    const { changes } = this.db
      .prepare('UPDATE reminders SET next_at = ?, last_at = ? WHERE id = ? AND next_at = ?')
      .run(next, now, id, due);
    return Number(changes) === 1;
  }

  cancelReminder(project: string, id: string, now: number): boolean {
    const { changes } = this.db
      .prepare(
        'UPDATE reminders SET next_at = NULL, cancelled_at = ? WHERE id = ? AND project = ? AND next_at IS NOT NULL',
      )
      .run(now, id, project);
    return Number(changes) === 1;
  }

  addHostSample(s: HostSample): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO host_samples (at, load, mem_used, disk_used, swap_used) VALUES (?, ?, ?, ?, ?)',
      )
      .run(s.at, s.load, s.memUsed, s.diskUsed ?? null, s.swapUsed ?? null);
  }

  hostSamples(since: number): HostSample[] {
    return (
      this.db
        .prepare(
          'SELECT at, load, mem_used, disk_used, swap_used FROM host_samples WHERE at >= ? ORDER BY at',
        )
        .all(since) as Array<{
        at: number;
        load: number;
        mem_used: number;
        disk_used: number | null;
        swap_used: number | null;
      }>
    ).map((r) => ({
      at: r.at,
      load: r.load,
      memUsed: r.mem_used,
      diskUsed: r.disk_used ?? undefined,
      ...(r.swap_used != null && { swapUsed: r.swap_used }),
    }));
  }

  addVmHostSample(s: VmHostSample): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO vmhost_samples (at, name, cpu_temp, thermal, cpu, mem_used, swap_bytes, pressure, vm_cpu, vm_mem_bytes, power_w, idle_sec)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.at,
        s.name ?? null,
        s.cpuTemp ?? null,
        s.thermal ?? null,
        s.cpu ?? null,
        s.memUsed ?? null,
        s.swapBytes ?? null,
        s.pressure ?? null,
        s.vmCpu ?? null,
        s.vmMemBytes ?? null,
        s.powerW ?? null,
        s.idleSec ?? null,
      );
  }

  vmHostSamples(since: number): VmHostSample[] {
    return (
      this.db.prepare('SELECT * FROM vmhost_samples WHERE at >= ? ORDER BY at').all(since) as Record<
        string,
        unknown
      >[]
    ).map(vmHostRow);
  }

  /** The VM host's latest report, however old. */
  lastVmHostSample(): VmHostSample | undefined {
    const r = this.db.prepare('SELECT * FROM vmhost_samples ORDER BY at DESC LIMIT 1').get() as
      | Record<string, unknown>
      | undefined;
    return r ? vmHostRow(r) : undefined;
  }

  addLog(e: LogEvent): void {
    this.db
      .prepare('INSERT INTO log_events (at, level, message) VALUES (?, ?, ?)')
      .run(e.at, e.level, e.message.slice(0, LOG_CAP));
  }

  /** tara-agent's own warnings and errors since `since`, newest first. */
  logs(since: number, limit = 5_000): LogEvent[] {
    return this.db
      .prepare('SELECT at, level, message FROM log_events WHERE at >= ? ORDER BY at DESC, id DESC LIMIT ?')
      .all(since, limit) as unknown as LogEvent[];
  }

  /** A job's runs, newest first. */
  jobRuns(project: string, jobId: string, limit: number): StoredRun[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM runs WHERE kind = 'job' AND project = ? AND job_id = ? ORDER BY started_at DESC LIMIT ?",
      )
      .all(project, jobId, limit);
    return (rows as Record<string, unknown>[]).map(toRun);
  }

  /** The latest job runs of every project, newest first. */
  recentJobRuns(limit: number): StoredRun[] {
    const rows = this.db
      .prepare("SELECT * FROM runs WHERE kind = 'job' ORDER BY started_at DESC LIMIT ?")
      .all(limit);
    return (rows as Record<string, unknown>[]).map(toRun);
  }

  /** The latest run of a Claude (or agy) session, whatever thread it ran in. */
  /** A session's latest run, not counting learning turns (their reply is notes, not the run's result). */
  latestSessionRun(sessionId: string): StoredRun | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM runs WHERE session_id = ?
         ORDER BY kind = 'learn', started_at DESC LIMIT 1`,
      )
      .get(sessionId);
    return row ? toRun(row as Record<string, unknown>) : undefined;
  }

  /** Session id → the job it ran, for sessions with a job run started since `since`. */
  sessionJobs(since: number): Map<string, string> {
    const rows = this.db
      .prepare(
        `SELECT session_id, MIN(job_id) AS job_id FROM runs
         WHERE session_id IS NOT NULL AND job_id IS NOT NULL AND started_at >= ? GROUP BY session_id`,
      )
      .all(since) as { session_id: string; job_id: string }[];
    return new Map(rows.map((r) => [r.session_id, r.job_id]));
  }

  getRun(id: number): StoredRun | undefined {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
    return row ? toRun(row as Record<string, unknown>) : undefined;
  }

  /**
   * Claims one scheduled slot of a job. Returns false when it was already claimed, so every slot runs
   * at most once. Two exceptions may be claimed again: a run stopped by a shutdown (`aborted`), and a
   * claim still `running` from before `retakeBefore` (its process died without finishing it).
   */
  claimSlot(jobKey: string, slot: number, retakeBefore = 0, alsoRetake: string[] = []): boolean {
    // `alsoRetake`: other finished statuses that may be claimed again, e.g. `held` after a usage limit reset.
    const extra = alsoRetake.length
      ? ` OR job_claims.status IN (${alsoRetake.map(() => '?').join(', ')})`
      : '';
    const result = this.db
      .prepare(
        `INSERT INTO job_claims (job_key, slot, status, claimed_at) VALUES (?, ?, 'running', ?)
         ON CONFLICT (job_key, slot) DO UPDATE SET status = 'running', claimed_at = excluded.claimed_at
         WHERE job_claims.status = 'aborted' OR (job_claims.status = 'running' AND job_claims.claimed_at < ?)${extra}`,
      )
      .run(jobKey, slot, this.now(), retakeBefore, ...alsoRetake);
    return result.changes > 0;
  }

  /** A job's latest claimed slot, whatever its status. */
  latestClaim(jobKey: string): { slot: number; status: string } | undefined {
    return this.db
      .prepare('SELECT slot, status FROM job_claims WHERE job_key = ? ORDER BY slot DESC LIMIT 1')
      .get(jobKey) as { slot: number; status: string } | undefined;
  }

  finishSlot(jobKey: string, slot: number, status: string): void {
    this.db
      .prepare('UPDATE job_claims SET status = ? WHERE job_key = ? AND slot = ?')
      .run(status, jobKey, slot);
  }

  /** When this job was first scheduled on this host. Recorded on the first call. */
  firstSeen(jobKey: string): number {
    this.db
      .prepare('INSERT INTO job_seen (job_key, first_seen) VALUES (?, ?) ON CONFLICT (job_key) DO NOTHING')
      .run(jobKey, this.now());
    const row = this.db.prepare('SELECT first_seen FROM job_seen WHERE job_key = ?').get(jobKey) as {
      first_seen: number;
    };
    return row.first_seen;
  }

  /**
   * A scheduled slot's claim (`running`, `ok`, `skipped`, `aborted`…), or undefined if never claimed.
   * `threadKey`: the thread its run posts in; `worked`: the run started work (a tool call or a step).
   */
  slotClaim(jobKey: string, slot: number): SlotClaim | undefined {
    const row = this.db
      .prepare('SELECT status, claimed_at, thread_key, worked FROM job_claims WHERE job_key = ? AND slot = ?')
      .get(jobKey, slot) as
      | { status: string; claimed_at: number; thread_key: string | null; worked: number }
      | undefined;
    return (
      row && {
        status: row.status,
        claimedAt: row.claimed_at,
        threadKey: row.thread_key ?? undefined,
        worked: row.worked === 1,
      }
    );
  }

  /** How far a slot's run got: its thread, and whether it started work. */
  noteSlot(jobKey: string, slot: number, p: { threadKey?: string; worked?: boolean }): void {
    if (p.threadKey)
      this.db
        .prepare('UPDATE job_claims SET thread_key = ? WHERE job_key = ? AND slot = ?')
        .run(p.threadKey, jobKey, slot);
    if (p.worked)
      this.db.prepare('UPDATE job_claims SET worked = 1 WHERE job_key = ? AND slot = ?').run(jobKey, slot);
  }

  /** Keeps a decision for a job's run until that run has started on it, so a restart doesn't lose it. */
  addJobDecision(project: string, jobId: string, decision: object): number {
    const r = this.db
      .prepare('INSERT INTO job_decisions (project, job_id, decision, received_at) VALUES (?, ?, ?, ?)')
      .run(project, jobId, JSON.stringify(decision), this.now());
    return Number(r.lastInsertRowid);
  }

  /** Its run has started (a restart now interrupts it, rather than leaving it undelivered). */
  startJobDecision(id: number): void {
    this.db.prepare('UPDATE job_decisions SET started_at = ? WHERE id = ?').run(this.now(), id);
  }

  removeJobDecision(id: number): void {
    this.db.prepare('DELETE FROM job_decisions WHERE id = ?').run(id);
  }

  /** Decisions left from before a restart, oldest first. */
  jobDecisions(): JobDecisionRow[] {
    const rows = this.db.prepare('SELECT * FROM job_decisions ORDER BY id').all() as Array<{
      id: number;
      project: string;
      job_id: string;
      decision: string;
      received_at: number;
      started_at: number | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      project: r.project,
      jobId: r.job_id,
      decision: JSON.parse(r.decision) as unknown,
      receivedAt: r.received_at,
      startedAt: r.started_at ?? undefined,
    }));
  }

  /** Every health check's confirmed state, by key. */
  healthStates(): Map<string, HealthState> {
    const rows = this.db
      .prepare('SELECT key, status, since, detail, label FROM health_state')
      .all() as Array<{
      key: string;
      status: string;
      since: number;
      detail: string | null;
      label: string | null;
    }>;
    return new Map(
      rows.map((r) => [
        r.key,
        {
          status: r.status as HealthStatus,
          since: r.since,
          detail: r.detail ?? undefined,
          label: r.label ?? undefined,
        },
      ]),
    );
  }

  /** Saves a check's confirmed state; a change of status is also kept as an event. */
  saveHealthState(key: string, state: HealthState, changed: boolean): void {
    this.db
      .prepare(
        `INSERT INTO health_state (key, status, since, detail, label) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET status = excluded.status, since = excluded.since,
           detail = excluded.detail, label = excluded.label`,
      )
      .run(key, state.status, state.since, state.detail ?? null, state.label ?? null);
    if (changed)
      this.db
        .prepare('INSERT INTO health_events (key, status, detail, at) VALUES (?, ?, ?, ?)')
        .run(key, state.status, state.detail ?? null, state.since);
  }

  /** Forgets a check's state (it is no longer reported). */
  dropHealthState(key: string): void {
    this.db.prepare('DELETE FROM health_state WHERE key = ?').run(key);
  }

  /** Health status changes since `since`, oldest first. */
  healthEvents(since: number): HealthEvent[] {
    return (
      this.db
        .prepare('SELECT key, status, detail, at FROM health_events WHERE at >= ? ORDER BY at, id')
        .all(since) as Array<{ key: string; status: string; detail: string | null; at: number }>
    ).map((r) => ({ key: r.key, status: r.status as HealthStatus, detail: r.detail ?? undefined, at: r.at }));
  }

  /** Most recent run of a job, if any. */
  lastJobRun(project: string, jobId: string): StoredRun | undefined {
    return this.jobRuns(project, jobId, 1)[0];
  }

  /** Adds an approval item, or updates the pending item of the same project with the same `key`. */
  proposeItem(input: ItemInput): Item {
    const t = this.now();
    const existing = input.key
      ? (this.db
          .prepare("SELECT id FROM items WHERE project = ? AND key = ? AND status = 'pending'")
          .get(input.project, input.key) as { id: string } | undefined)
      : undefined;
    const values = {
      kind: input.kind,
      mode: input.mode,
      title: input.title.trim(),
      body: input.body?.trim() || null,
      handoff: input.handoff?.trim() || null,
      media: JSON.stringify(input.media ?? []),
      fields: JSON.stringify(input.fields ?? []),
      checks: JSON.stringify(input.checks ?? []),
      options: JSON.stringify(input.options),
      source: input.source ?? null,
      job_id: input.jobId ?? null,
      channel: input.channel ?? null,
      thread_ts: input.threadTs ?? null,
      queue: input.queue ?? null,
      window: input.window ?? null,
      run_after: input.runAfter ?? null,
      priority: input.priority ?? null,
    };
    const cols = Object.keys(values);
    if (existing) {
      // A refresh keeps the card's thread unless the new proposal names a thread itself.
      const set = (c: string) =>
        c === 'channel' || c === 'thread_ts' ? `${c} = COALESCE(?, ${c})` : `${c} = ?`;
      this.db
        .prepare(`UPDATE items SET ${cols.map(set).join(', ')}, reply = NULL, updated_at = ? WHERE id = ?`)
        .run(...(Object.values(values) as (string | number | null)[]), t, existing.id);
      return this.getItem(existing.id) as Item;
    }
    const id = input.id ?? randomBytes(6).toString('hex');
    this.db
      .prepare(
        `INSERT INTO items (id, project, key, status, created_at, updated_at, ${cols.join(', ')})
         VALUES (?, ?, ?, 'pending', ?, ?, ${cols.map(() => '?').join(', ')})`,
      )
      .run(
        id,
        input.project,
        input.key ?? null,
        t,
        t,
        ...(Object.values(values) as (string | number | null)[]),
      );
    return this.getItem(id) as Item;
  }

  getItem(id: string): Item | undefined {
    const row = this.db.prepare('SELECT * FROM items WHERE id = ?').get(id);
    return row ? toItem(row as Record<string, unknown>) : undefined;
  }

  /**
   * Moves a project's job ids to new ones (`old → new`), e.g. after jobs were renamed to their skill:
   * run history, cards (so a waiting one still resumes its job) and slot claims. Returns rows changed.
   */
  renameJobs(project: string, renames: Record<string, string>): number {
    let changed = 0;
    this.db.exec('BEGIN');
    try {
      for (const [from, to] of Object.entries(renames)) {
        if (from === to) continue;
        const run = (sql: string, ...args: string[]) => {
          changed += Number(this.db.prepare(sql).run(...args).changes);
        };
        run('UPDATE runs SET job_id = ? WHERE project = ? AND job_id = ?', to, project, from);
        run('UPDATE items SET job_id = ? WHERE project = ? AND job_id = ?', to, project, from);
        run('UPDATE items SET source = ? WHERE project = ? AND source = ?', to, project, from);
        run(
          'UPDATE OR REPLACE job_claims SET job_key = ? WHERE job_key = ?',
          `${project}:${to}`,
          `${project}:${from}`,
        );
        run(
          'UPDATE OR REPLACE job_seen SET job_key = ? WHERE job_key = ?',
          `${project}:${to}`,
          `${project}:${from}`,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return changed;
  }

  /** The items posted in one thread, oldest first (at most `limit`). */
  itemsInThread(channel: string, threadTs: string, limit = 20): Item[] {
    return (
      this.db
        .prepare('SELECT * FROM items WHERE channel = ? AND thread_ts = ? ORDER BY created_at DESC LIMIT ?')
        .all(channel, threadTs, limit) as Record<string, unknown>[]
    )
      .map(toItem)
      .reverse();
  }

  /** True when the project has ever had an item with this key (any status). */
  hasKey(project: string, key: string): boolean {
    return Boolean(
      this.db.prepare('SELECT 1 FROM items WHERE project = ? AND key = ? LIMIT 1').get(project, key),
    );
  }

  /**
   * True when an item with this key was ever decided or closed (anything but pending), even one since
   * deleted by retention (`decided_keys`).
   */
  hasDecidedKey(project: string, key: string): boolean {
    return Boolean(
      this.db.prepare('SELECT 1 FROM decided_keys WHERE project = ? AND key = ?').get(project, key),
    );
  }

  /** Items, newest first (or in queue order for `approved`, the order queues run them). */
  items(
    filter: {
      project?: string;
      kind?: string;
      queue?: string;
      statuses?: ItemStatus[];
      since?: number;
      limit?: number;
    } = {},
  ): Item[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    const add = (sql: string, ...values: (string | number)[]) => {
      where.push(sql);
      args.push(...values);
    };
    if (filter.project) add('project = ?', filter.project);
    if (filter.kind) add('kind = ?', filter.kind);
    if (filter.queue) add('queue = ?', filter.queue);
    if (filter.statuses?.length)
      add(`status IN (${filter.statuses.map(() => '?').join(', ')})`, ...filter.statuses);
    if (filter.since !== undefined) add('updated_at >= ?', filter.since);
    const order =
      filter.statuses?.length === 1 && filter.statuses[0] === 'approved'
        ? 'COALESCE(queue_rank, decided_at), created_at'
        : 'created_at DESC';
    const rows = this.db
      .prepare(
        `SELECT * FROM items ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order} LIMIT ?`,
      )
      .all(...args, filter.limit ?? 500);
    return (rows as Record<string, unknown>[]).map(toItem);
  }

  setItemMessage(id: string, messageTs: string): void {
    this.db.prepare('UPDATE items SET message_ts = ? WHERE id = ?').run(messageTs, id);
  }

  /** Keeps a chat message until its turn ends (`removeInbox`), so a crash doesn't lose it. */
  addInbox(m: Omit<InboxMessage, 'id' | 'receivedAt' | 'startedAt'>): number {
    const r = this.db
      .prepare(
        `INSERT INTO inbox (channel, thread_ts, ts, user, text, received_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(m.channel, m.threadTs, m.ts, m.user, m.text, this.now());
    return Number(r.lastInsertRowid);
  }

  /** Its turn has started (a crash now interrupts it, rather than leaving it unread). */
  startInbox(id: number): void {
    this.db.prepare('UPDATE inbox SET started_at = ? WHERE id = ?').run(this.now(), id);
  }

  removeInbox(id: number): void {
    this.db.prepare('DELETE FROM inbox WHERE id = ?').run(id);
  }

  /** Messages left from before a restart, oldest first. */
  inbox(): InboxMessage[] {
    const rows = this.db.prepare('SELECT * FROM inbox ORDER BY id').all() as Record<string, unknown>[];
    const opt = <T>(v: unknown) => (v ?? undefined) as T | undefined;
    return rows.map((r) => ({
      id: r.id as number,
      channel: r.channel as string,
      threadTs: r.thread_ts as string,
      ts: r.ts as string,
      user: r.user as string,
      text: r.text as string,
      receivedAt: r.received_at as number,
      startedAt: opt(r.started_at),
    }));
  }

  /** New field values (and the checks for them) on a pending item. */
  updateItemFields(id: string, fields: ItemField[], checks: ItemCheck[]): Item | undefined {
    this.db
      .prepare("UPDATE items SET fields = ?, checks = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
      .run(JSON.stringify(fields), JSON.stringify(checks), this.now(), id);
    return this.getItem(id);
  }

  /**
   * Records the decision once. Undefined when the item was already decided (a double tap, or two
   * browsers at the same time).
   */
  decideItem(
    id: string,
    d: {
      status: 'approved' | 'rejected' | 'done';
      decision: string;
      by: string;
      reply?: string;
      seal?: string;
      runNow?: boolean;
    },
  ): Item | undefined {
    const t = this.now();
    const result = this.db
      .prepare(
        `UPDATE items SET status = ?, decision = ?, decided_by = ?, decided_at = ?, reply = ?, seal = ?, run_now = ?,
           finished_at = CASE WHEN ? = 'approved' THEN NULL ELSE ? END, updated_at = ? WHERE id = ? AND status = 'pending'`,
      )
      .run(
        d.status,
        d.decision,
        d.by,
        t,
        d.reply ?? null,
        d.seal ?? null,
        d.runNow ? 1 : 0,
        d.status,
        t,
        t,
        id,
      );
    if (result.changes === 0) return undefined;
    const item = this.getItem(id) as Item;
    if (d.status === 'approved' && item.queue && item.priority !== undefined) this.placeByPriority(item);
    return this.getItem(id);
  }

  /**
   * Puts a newly approved item ahead of the first approved item in its queue ranked lower (or
   * unranked), so a queue runs its best items first. Places a person set by moving items keep theirs.
   */
  private placeByPriority(item: Item): void {
    const queue = this.items({
      project: item.project,
      queue: item.queue,
      statuses: ['approved'],
      limit: 1000,
    }).filter((i) => i.id !== item.id);
    const at = queue.findIndex((i) => i.priority === undefined || i.priority < (item.priority as number));
    if (at < 0) return; // the lowest: its approval time already puts it last
    const next = queueKey(queue[at] as Item);
    const prev = at > 0 ? queueKey(queue[at - 1] as Item) : next - 1;
    this.db.prepare('UPDATE items SET queue_rank = ? WHERE id = ?').run((prev + next) / 2, item.id);
  }

  /** A revise request on a pending item: it stays pending until the new draft replaces it. */
  noteRevision(id: string, reply: string): Item | undefined {
    this.db
      .prepare("UPDATE items SET reply = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
      .run(reply, this.now(), id);
    return this.getItem(id);
  }

  /** Moves approved items to running; returns the ones it moved (never one twice). */
  startItems(ids: string[]): Item[] {
    const t = this.now();
    const started: Item[] = [];
    for (const id of ids) {
      const r = this.db
        .prepare(
          "UPDATE items SET status = 'running', started_at = ?, run_started_at = NULL, updated_at = ? WHERE id = ? AND status = 'approved'",
        )
        .run(t, t, id);
      if (r.changes > 0) started.push(this.getItem(id) as Item);
    }
    return started;
  }

  /** The executor's report for one running item. */
  finishItem(id: string, status: 'done' | 'failed', result?: string): Item | undefined {
    const t = this.now();
    const r = this.db
      .prepare(
        "UPDATE items SET status = ?, result = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'running'",
      )
      .run(status, result?.slice(0, 4_000) ?? null, t, t, id);
    return r.changes > 0 ? this.getItem(id) : undefined;
  }

  /**
   * A paused run's card is `done` once decided; when the run acting on it then times out or fails, it
   * becomes `failed`, so the Approvals page never shows an unfinished action as done.
   */
  failDecidedItem(id: string, result: string): Item | undefined {
    const t = this.now();
    const r = this.db
      .prepare(
        "UPDATE items SET status = 'failed', result = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'done'",
      )
      .run(result.slice(0, 4_000), t, t, id);
    return r.changes > 0 ? this.getItem(id) : undefined;
  }

  /** A status line on an approved or running item ("comment posted; the note goes out Wednesday"), or why it was withdrawn. */
  noteItem(id: string, result: string | undefined): Item | undefined {
    this.db
      .prepare(
        "UPDATE items SET result = ?, updated_at = ? WHERE id = ? AND status IN ('approved', 'running', 'cancelled')",
      )
      .run(result?.slice(0, 4_000) ?? null, this.now(), id);
    return this.getItem(id);
  }

  /**
   * The executor could not take a running item yet (a daily cap, a pause): back to approved, not
   * before `runAfter`, with why in `result`. It no longer counts against the queue's caps.
   */
  deferItem(id: string, runAfter: number, note?: string): Item | undefined {
    const r = this.db
      .prepare(
        "UPDATE items SET status = 'approved', started_at = NULL, run_after = ?, result = ?, updated_at = ? WHERE id = ? AND status = 'running'",
      )
      .run(runAfter, note?.slice(0, 4_000) ?? null, this.now(), id);
    return r.changes > 0 ? this.getItem(id) : undefined;
  }

  /** The executor started on these running items (see `run_started_at`). */
  markRunStarted(ids: string[]): void {
    const t = this.now();
    const mark = this.db.prepare("UPDATE items SET run_started_at = ? WHERE id = ? AND status = 'running'");
    for (const id of ids) mark.run(t, id);
  }

  /**
   * Running items their executor never started on (they waited for its run when tara-agent stopped):
   * back to approved, so a restart doesn't fail drafts nobody tried to send. Returns them.
   */
  restoreUnstarted(note: string): Item[] {
    const ids = (
      this.db
        .prepare("SELECT id FROM items WHERE status = 'running' AND run_started_at IS NULL")
        .all() as Array<{
        id: string;
      }>
    ).map((r) => r.id);
    return ids.map((id) => this.deferItem(id, this.now(), note)).filter((i): i is Item => Boolean(i));
  }

  /** Running items of these kinds whose run had started (a card's own command when tara-agent stopped). */
  startedRunning(kinds: string[]): Item[] {
    if (!kinds.length) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM items WHERE status = 'running' AND run_started_at IS NOT NULL AND kind IN (${kinds.map(() => '?').join(', ')}) ORDER BY id`,
      )
      .all(...kinds) as Record<string, unknown>[];
    return rows.map(toItem);
  }

  /** Running items nobody reported (the run ended or tara-agent restarted): failed, never run again. */
  failRunning(reason: string, ids?: string[]): Item[] {
    if (ids && !ids.length) return [];
    const running = this.items({ statuses: ['running'], limit: 1000 }).filter(
      (i) => !ids || ids.includes(i.id),
    );
    return running.map((i) => this.finishItem(i.id, 'failed', reason)).filter((i): i is Item => Boolean(i));
  }

  /**
   * Running items nobody reported, whose run had started: maybe sent, maybe not. Marked `uncertain`
   * (never run again on their own) for a person to settle (`resolveUncertain`). Returns them.
   */
  markUncertain(reason: string, ids?: string[]): Item[] {
    if (ids && !ids.length) return [];
    const t = this.now();
    const out: Item[] = [];
    for (const i of this.items({ statuses: ['running'], limit: 1000 })) {
      if (ids && !ids.includes(i.id)) continue;
      const r = this.db
        .prepare(
          "UPDATE items SET status = 'uncertain', result = ?, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'running'",
        )
        .run(reason.slice(0, 4_000), t, t, i.id);
      if (r.changes > 0) out.push(this.getItem(i.id) as Item);
    }
    return out;
  }

  /**
   * A person settles an uncertain item: it went out (`done`), send it again (back to `approved`, at
   * the front of nothing: its queue's next turn), or drop it (`failed`).
   */
  resolveUncertain(id: string, outcome: 'sent' | 'retry' | 'drop', by: string): Item | undefined {
    const t = this.now();
    const note = {
      sent: `Marked as sent by ${by}`,
      retry: `Queued again by ${by} (it had not gone out)`,
      drop: `Dropped by ${by} (not sent)`,
    }[outcome];
    const r =
      outcome === 'retry'
        ? this.db
            .prepare(
              "UPDATE items SET status = 'approved', started_at = NULL, finished_at = NULL, run_started_at = NULL, run_after = ?, result = ?, updated_at = ? WHERE id = ? AND status = 'uncertain'",
            )
            .run(t, note, t, id)
        : this.db
            .prepare(
              "UPDATE items SET status = ?, result = ?, updated_at = ? WHERE id = ? AND status = 'uncertain'",
            )
            .run(outcome === 'sent' ? 'done' : 'failed', note, t, id);
    return r.changes > 0 ? this.getItem(id) : undefined;
  }

  cancelItem(id: string, by: string): Item | undefined {
    const t = this.now();
    const r = this.db
      .prepare(
        `UPDATE items SET status = 'cancelled', decided_by = COALESCE(decided_by, ?), updated_at = ?
         WHERE id = ? AND status IN ('pending', 'approved')`,
      )
      .run(by, t, id);
    return r.changes > 0 ? this.getItem(id) : undefined;
  }

  /**
   * Moves an approved item up, down, to the top or bottom of its queue, or to a place in it (0 is
   * first) (`sameKind`: among the items of its kind, for a queue that alternates kinds). The moved
   * items keep their sort keys, handed out in the new order, so items approved later still go after
   * them. Undefined when it is not an approved queue item.
   */
  moveItem(id: string, to: 'up' | 'down' | 'top' | 'bottom' | number, sameKind = false): Item | undefined {
    const item = this.getItem(id);
    if (item?.status !== 'approved' || !item.queue) return undefined;
    const queue = this.items({
      project: item.project,
      queue: item.queue,
      kind: sameKind ? item.kind : undefined,
      statuses: ['approved'],
      limit: 10_000,
    });
    const from = queue.findIndex((i) => i.id === id);
    const last = queue.length - 1;
    const target =
      typeof to === 'number'
        ? Math.min(Math.max(0, Math.trunc(to)), last)
        : to === 'top'
          ? 0
          : to === 'bottom'
            ? last
            : to === 'up'
              ? Math.max(0, from - 1)
              : Math.min(last, from + 1);
    if (target === from) return item;
    const keys = queue.map(queueKey);
    const order = [...queue];
    order.splice(target, 0, ...order.splice(from, 1));
    const update = this.db.prepare('UPDATE items SET queue_rank = ? WHERE id = ?');
    this.db.exec('BEGIN');
    try {
      let last = Number.NEGATIVE_INFINITY;
      order.forEach((i, n) => {
        // Equal keys (a bulk approval in one millisecond) would leave the order to chance.
        last = Math.max(keys[n] as number, last + 0.001);
        update.run(last, i.id);
      });
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getItem(id);
  }

  /** Pending items (of one project) older than `before` expire; old finished items are deleted. */
  expireItems(before: number, project?: string): number {
    const t = this.now();
    const changed = this.db
      .prepare(
        `UPDATE items SET status = 'expired', updated_at = ? WHERE status = 'pending' AND created_at < ?${
          project ? ' AND project = ?' : ''
        }`,
      )
      .run(t, before, ...(project ? [project] : [])).changes;
    this.db
      .prepare(
        "DELETE FROM items WHERE status IN ('done', 'failed', 'rejected', 'expired', 'cancelled') AND updated_at < ?",
      )
      .run(t - ITEM_RETENTION_MS);
    return Number(changed);
  }

  /** Items of a queue that started since `since` (for caps), newest first. */
  queueStarts(project: string, queue: string, since: number): Item[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM items WHERE project = ? AND queue = ? AND started_at >= ? ORDER BY started_at DESC',
      )
      .all(project, queue, since);
    return (rows as Record<string, unknown>[]).map(toItem);
  }

  /** The latest item a queue started, whenever it was. */
  lastQueueStart(project: string, queue: string): Item | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM items WHERE project = ? AND queue = ? AND started_at IS NOT NULL ORDER BY started_at DESC LIMIT 1',
      )
      .get(project, queue);
    return row ? toItem(row as Record<string, unknown>) : undefined;
  }

  lastSlot(project: string, queue: string): number {
    const row = this.db
      .prepare('SELECT last_slot FROM queue_state WHERE project = ? AND queue = ?')
      .get(project, queue) as { last_slot: number } | undefined;
    return row?.last_slot ?? 0;
  }

  setLastSlot(project: string, queue: string, slot: number): void {
    this.db
      .prepare(
        `INSERT INTO queue_state (project, queue, last_slot) VALUES (?, ?, ?)
         ON CONFLICT (project, queue) DO UPDATE SET last_slot = excluded.last_slot`,
      )
      .run(project, queue, slot);
  }

  addWebMessage(m: Omit<WebMessage, 'id' | 'createdAt' | 'updatedAt'>): number {
    const t = this.now();
    const r = this.db
      .prepare(
        `INSERT INTO web_messages (channel, thread_ts, ts, kind, user, text, data, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.channel,
        m.threadTs,
        m.ts,
        m.kind,
        m.user ?? null,
        m.text,
        m.data === undefined ? null : JSON.stringify(m.data),
        t,
        t,
      );
    return Number(r.lastInsertRowid);
  }

  /** Changes a dashboard message's text and/or data; false when there is no such message. */
  updateWebMessage(
    channel: string,
    ts: string,
    change: { text?: string; data?: unknown; kind?: string },
  ): boolean {
    const sets: string[] = ['updated_at = ?'];
    const args: (string | number | null)[] = [this.now()];
    if (change.text !== undefined) {
      sets.push('text = ?');
      args.push(change.text);
    }
    if (change.data !== undefined) {
      sets.push('data = ?');
      args.push(JSON.stringify(change.data));
    }
    if (change.kind !== undefined) {
      sets.push('kind = ?');
      args.push(change.kind);
    }
    const r = this.db
      .prepare(`UPDATE web_messages SET ${sets.join(', ')} WHERE channel = ? AND ts = ?`)
      .run(...args, channel, ts);
    return Number(r.changes) > 0;
  }

  deleteWebMessage(channel: string, ts: string): void {
    this.db.prepare('DELETE FROM web_messages WHERE channel = ? AND ts = ?').run(channel, ts);
  }

  getWebMessage(channel: string, ts: string): WebMessage | undefined {
    const row = this.db.prepare('SELECT * FROM web_messages WHERE channel = ? AND ts = ?').get(channel, ts) as
      | Record<string, unknown>
      | undefined;
    return row ? webMessageRow(row) : undefined;
  }

  /** Writes one row and reads it back: undefined when the database takes writes, else what failed. */
  checkWrite(): string | undefined {
    try {
      const at = this.now();
      this.db.prepare('INSERT OR REPLACE INTO heartbeat (id, at) VALUES (1, ?)').run(at);
      const row = this.db.prepare('SELECT at FROM heartbeat WHERE id = 1').get() as
        | { at: number }
        | undefined;
      return row?.at === at ? undefined : 'the row written was not read back';
    } catch (err) {
      return (err as Error).message;
    }
  }

  /** The CLI's latest usage report (a RateLimit as JSON) and when it came, if any was saved. */
  claudeUsage(): { json: string; at: number } | undefined {
    const row = this.db.prepare('SELECT json, at FROM claude_usage WHERE id = 1').get() as
      | { json: string; at: number }
      | undefined;
    return row ? { json: row.json, at: row.at } : undefined;
  }

  /** Keeps `json` as the CLI's latest usage report, replacing the one before. */
  setClaudeUsage(json: string): void {
    this.db
      .prepare('INSERT OR REPLACE INTO claude_usage (id, json, at) VALUES (1, ?, ?)')
      .run(json, this.now());
  }

  /**
   * Writes a consistent copy of the database to `file` (which must not exist) and checks the copy.
   * Returns `ok`, or what `quick_check` found wrong with it.
   */
  backupTo(file: string): string {
    this.db.prepare('VACUUM INTO ?').run(file);
    const copy = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = copy.prepare('PRAGMA quick_check').all() as Array<{ quick_check: string }>;
      return rows.map((r) => r.quick_check).join('; ');
    } finally {
      copy.close();
    }
  }

  /** A card posted as a reply in a thread it doesn't own (a run's, or a day's `Run <queue>` thread). */
  setItemThread(id: string, channel: string, threadTs: string, messageTs: string): void {
    this.db
      .prepare('UPDATE items SET channel = ?, thread_ts = ?, message_ts = ? WHERE id = ?')
      .run(channel, threadTs, messageTs, id);
  }

  /** A dashboard thread's messages, oldest first: its root and every reply (`afterId`: only newer ones). */
  webThread(
    channel: string,
    threadTs: string,
    opts: { afterId?: number; limit?: number } = {},
  ): WebMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM web_messages WHERE channel = ? AND (thread_ts = ? OR ts = ?) AND id > ?
         ORDER BY id LIMIT ?`,
      )
      .all(channel, threadTs, threadTs, opts.afterId ?? 0, opts.limit ?? 500) as Record<string, unknown>[];
    return rows.map(webMessageRow);
  }

  webMessageById(id: number): WebMessage | undefined {
    const row = this.db.prepare('SELECT * FROM web_messages WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? webMessageRow(row) : undefined;
  }

  /** Of these attention keys, the ones not sent yet (`push_sent`, src/web/notify.ts). */
  unpushed(keys: string[]): string[] {
    const seen = this.db.prepare('SELECT 1 FROM push_sent WHERE key = ?');
    return keys.filter((k) => !seen.get(k));
  }

  markPushed(keys: string[], at: number): void {
    const add = this.db.prepare('INSERT OR IGNORE INTO push_sent (key, at) VALUES (?, ?)');
    for (const k of keys) add.run(k, at);
  }

  /** Hides an attention item until its key changes (it fails again); skips older than 90 days are forgotten. */
  skipAttention(key: string, by: string, at: number): void {
    this.db.prepare('DELETE FROM skipped_attention WHERE at < ?').run(at - 90 * 86_400_000);
    this.db
      .prepare('INSERT OR REPLACE INTO skipped_attention (key, by, at) VALUES (?, ?, ?)')
      .run(key, by, at);
  }

  skippedAttention(): Set<string> {
    const rows = this.db.prepare('SELECT key FROM skipped_attention').all() as Array<{ key: string }>;
    return new Set(rows.map((r) => r.key));
  }

  /** When an alert key was sent, if it was. */
  pushedAt(key: string): number | undefined {
    return (this.db.prepare('SELECT at FROM push_sent WHERE key = ?').get(key) as { at: number } | undefined)
      ?.at;
  }

  /** Sets when an alert key was sent (a repeating one, such as the unread digest). */
  setPushed(key: string, at: number): void {
    this.db.prepare('INSERT OR REPLACE INTO push_sent (key, at) VALUES (?, ?)').run(key, at);
  }

  /** Forgets sent keys older than `before`: an item still open by then is sent once more. */
  prunePushed(before: number): number {
    return Number(this.db.prepare('DELETE FROM push_sent WHERE at < ?').run(before).changes);
  }

  vaultMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM vault_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  setVaultMeta(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO vault_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }

  vaultLogins(): VaultRow[] {
    return (
      this.db.prepare('SELECT * FROM vault_logins ORDER BY service, id').all() as Record<string, unknown>[]
    ).map(vaultRow);
  }

  vaultLogin(id: string): VaultRow | undefined {
    const r = this.db.prepare('SELECT * FROM vault_logins WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? vaultRow(r) : undefined;
  }

  /** Adds or replaces a login (created_at kept). */
  saveVaultLogin(r: VaultRow): void {
    this.db
      .prepare(
        `INSERT INTO vault_logins (id, projects, service, account, sites, login_url, secret, has_totp, open_with, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET projects = excluded.projects, service = excluded.service,
           account = excluded.account, sites = excluded.sites, login_url = excluded.login_url,
           secret = excluded.secret, has_totp = excluded.has_totp, open_with = excluded.open_with,
           note = excluded.note, updated_at = excluded.updated_at`,
      )
      .run(
        r.id,
        JSON.stringify(r.projects),
        r.service,
        r.account ?? null,
        JSON.stringify(r.sites),
        r.loginUrl,
        r.secret,
        r.hasTotp ? 1 : 0,
        r.openWith ?? null,
        r.note ?? null,
        r.createdAt,
        r.updatedAt,
      );
  }

  mcpServerRows(project?: string): McpServerRow[] {
    const rows = (
      project
        ? this.db.prepare('SELECT * FROM mcp_servers WHERE project = ? ORDER BY name').all(project)
        : this.db.prepare('SELECT * FROM mcp_servers ORDER BY project, name').all()
    ) as Record<string, unknown>[];
    return rows.map(mcpServerRow);
  }

  mcpServerRow(project: string, name: string): McpServerRow | undefined {
    const r = this.db
      .prepare('SELECT * FROM mcp_servers WHERE project = ? AND name = ?')
      .get(project, name) as Record<string, unknown> | undefined;
    return r ? mcpServerRow(r) : undefined;
  }

  /** Adds or replaces a server (created_at kept). */
  saveMcpServerRow(r: McpServerRow): void {
    this.db
      .prepare(
        `INSERT INTO mcp_servers (project, name, url, transport, token, enabled, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project, name) DO UPDATE SET url = excluded.url, transport = excluded.transport,
           token = excluded.token, enabled = excluded.enabled, note = excluded.note,
           updated_at = excluded.updated_at`,
      )
      .run(
        r.project,
        r.name,
        r.url,
        r.transport,
        r.token ?? null,
        r.enabled ? 1 : 0,
        r.note ?? null,
        r.createdAt,
        r.updatedAt,
      );
  }

  deleteMcpServerRow(project: string, name: string): boolean {
    return (
      Number(
        this.db.prepare('DELETE FROM mcp_servers WHERE project = ? AND name = ?').run(project, name).changes,
      ) === 1
    );
  }

  deleteVaultLogin(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM vault_logins WHERE id = ?').run(id).changes) === 1;
  }

  addVaultUse(u: Omit<VaultUse, 'id'>): void {
    this.db
      .prepare(
        'INSERT INTO vault_uses (login_id, project, action, status, detail, by, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(u.loginId, u.project ?? null, u.action, u.status, u.detail ?? null, u.by ?? null, u.at);
  }

  /** Newest first; one login's, or all. */
  vaultUses(opts: { loginId?: string; since?: number; limit?: number } = {}): VaultUse[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM vault_uses WHERE (? IS NULL OR login_id = ?) AND at >= ? ORDER BY at DESC, id DESC LIMIT ?`,
      )
      .all(opts.loginId ?? null, opts.loginId ?? null, opts.since ?? 0, opts.limit ?? 100) as Record<
      string,
      unknown
    >[];
    return rows.map((r) => ({
      id: r.id as number,
      loginId: r.login_id as string,
      project: (r.project as string | null) ?? undefined,
      action: r.action as string,
      status: r.status as string,
      detail: (r.detail as string | null) ?? undefined,
      by: (r.by as string | null) ?? undefined,
      at: r.at as number,
    }));
  }

  close(): void {
    this.db.close();
  }
}

function mcpServerRow(r: Record<string, unknown>): McpServerRow {
  return {
    project: r.project as string,
    name: r.name as string,
    url: r.url as string,
    transport: r.transport === 'sse' ? 'sse' : 'http',
    token: (r.token as string | null) ?? undefined,
    enabled: r.enabled === 1,
    note: (r.note as string | null) ?? undefined,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

function vaultRow(r: Record<string, unknown>): VaultRow {
  const list = (v: unknown) => {
    try {
      const parsed = JSON.parse(v as string);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };
  return {
    id: r.id as string,
    projects: list(r.projects),
    service: r.service as string,
    account: (r.account as string | null) ?? undefined,
    sites: list(r.sites),
    loginUrl: r.login_url as string,
    secret: r.secret as string,
    hasTotp: r.has_totp === 1,
    openWith: (r.open_with as string | null) ?? undefined,
    note: (r.note as string | null) ?? undefined,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

function webMessageRow(r: Record<string, unknown>): WebMessage {
  let data: unknown;
  try {
    data = r.data ? JSON.parse(r.data as string) : undefined;
  } catch {
    data = undefined;
  }
  return {
    id: r.id as number,
    channel: r.channel as string,
    threadTs: r.thread_ts as string,
    ts: r.ts as string,
    kind: r.kind as WebMessage['kind'],
    user: (r.user as string | null) ?? undefined,
    text: r.text as string,
    data,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}
