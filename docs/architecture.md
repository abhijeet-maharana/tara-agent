# Architecture

tara-agent is one Node process per host. It never calls the Anthropic API: every piece of model work is a run of the official `claude` CLI in headless mode, started in the right project directory.

```
                 ┌────────────────────────── tara-agent (one process) ───────────────────────────┐
 Dashboard ◄────►│ Dashboard threads (WebChat, SQLite)                                            │
 (Inbox, chat,   │   messages ─► SessionManager ─┐                                                │
  buttons, push) │   buttons  ─► Bridge ─────────┤                                                │
                 │                               ▼                                                │
                 │ Scheduler (croner) ─► job runner ─► Runner ─► claude -p … (cwd = project repo) │
                 │       ▲                                         │   ├─ repo's CLAUDE.md, skills  │
                 │  .tara/jobs.json (each repo)                    │   ├─ repo's .mcp.json servers  │
                 │                                                 │   └─ tara MCP server (stdio) ──┼─┐
                 │ HTTP API 127.0.0.1:4100 ◄──── dashboards, scripts                              │ │
                 │   /internal/* ◄──────────────────────── per-run token ─────────────────────────┼─┘
                 │ Store (SQLite): sessions, runs, slot claims, approvals                         │
                 └────────────────────────────────────────────────────────────────────────────────┘
```

## Modules

| Path | Responsibility |
|---|---|
| `src/index.ts`, `src/agent.ts` | The CLI (`validate`, `rename-jobs`, serve; signals and exit) and `startAgent`, which wires and starts everything and returns `stop()` (tested with a fake chat in `test/agent.test.ts`) |
| `src/config/` | Host config (YAML), project config and jobs files (JSON), all validated with zod |
| `src/runner/` | Builds CLI arguments, strips credentials from the environment, spawns the CLI, parses its stream, kills the process group on timeout or stop. `run.ts` is Claude Code; `agy.ts` is the Antigravity CLI harness for `harness: "agy"` jobs (stream-json in and out, tara's MCP tools through a per-run plugin) |
| `src/sessions/manager.ts` | Dashboard thread ↔ Claude session, chat concurrency cap, live status message, "stop" and "run <job name>" |
| `src/sessions/threads.ts` | One run at a time per dashboard thread, shared by chat turns and jobs: replies wait for the run, "stop" ends it |
| `src/scheduler/` | Job timing (croner), slot claims, catch-up, locks, job `steps` (`steps.ts`), `Run <name>` threads (`run-trigger.ts`) |
| `src/bridge/bridge.ts` | Per-run MCP config and token, approval buttons, permission prompts, file uploads |
| `src/mcp/server.ts` | The stdio MCP server Claude starts: `request_approval`, `ask_question` (answer buttons in the thread; a tap is the next message), `request_privileged`, `run_with_secrets`, `send_file`, `permission`, items, jobs and reminders |
| `src/secrets/` | Commands with secrets (`run_with_secrets`): allowlist, values on a pipe, masked output, session grants |
| `src/vault/` | The Vault: saved website logins runs sign in with without seeing them (`vault.ts`, `sign-in.ts`, `crypto.ts`), and remote MCP servers per project whose tokens it seals (`mcp-servers.ts`), merged into every run's MCP servers next to tara's |
| `src/privileged/` | Root actions through the root-owned helper `deploy/tara-priv.mjs` (list, plan, run) |
| `src/http/server.ts`, `src/http/routes/` | The HTTP front door (`server.ts`: allowed networks, tokens and cookies, fallback and project-app proxies) and its route tables, one file per area, each listing its paths: `system` (health, drain, metrics), `jobs` (jobs, runs, queues, schedule), `sessions`, `items` (approval cards), `reminders`, `code`, `internal` (`/internal/*` for the MCP server) and `pages` (the dashboard's HTML). `context.ts` holds the lookups they share, `router.ts` the matcher |
| `src/code/repo.ts`, `src/http/code.ts` | The Code page: read-only git status, diffs and files of each repo, through a private index copy ([code-view.md](code-view.md)) |
| `src/health/`, `src/http/health.ts`, `src/http/observe.ts` | The Health page. Now: checks of tara-agent, each project's jobs and each project's `healthUrl`, where a check red twice in a row that is not `quiet` becomes an urgent Inbox item and a push; while the Internet check (`INTERNET_KEY`, the monitor's `offlineKey`, a probe of the Claude API and GitHub) is red, only it counts. Trends: runs, cost, usage, job lengths, uptime and machine samples over days. Logs: tara-agent's own warnings and errors plus `logUnits` from the journal, grouped. `GET /metrics` for Prometheus |
| `src/web/` | Dashboard threads (`WebChat`, see [Dashboard threads](#dashboard-threads)), live replies (`reply.ts`), Markdown blocks (`format.ts`), Web Push (`push.ts`) and voice notes (`voice.ts`) |
| `src/http/dashboard.ts` | Server-rendered dashboard (home, jobs, runs, sessions); `inbox.ts` the Inbox, `attention.ts` its urgent / waiting / later tiers, `thread.ts` what tara-agent itself posts in a thread (with its buttons), `pwa.ts` the installed app; `cron-text.ts` turns schedules into plain English |
| `src/memory/memory.ts` | Project memory: `.tara/memory.md` (kept by learning turns) plus recent decisions on cards, given to every fresh session in its first prompt (`memoryBlock`) |
| `src/reminders/reminders.ts` | Reminders: stored in SQLite, checked every 30 s, posted with no Claude run (a `Run Reminder` thread and a push right away, not held by quiet hours), optionally sent to the project's `reminders.hookUrl`. Scheduled tasks (`schedule_task`) live in the same table: at their time they open a `Run <title>` thread and start a chat run on their note through the session manager; `src/http/reminders-page.ts` is the dashboard page |
| `src/store/store.ts` | `node:sqlite` with numbered migrations |

## A chat turn

1. A message arrives: from the Inbox chat box (`POST /chat`, a new thread in `web-<project>`) or a session page's reply box (`POST /sessions/<id>/say`). A thread is one key (`web-<project>:<ts>`). The prompt puts the person's words after a `## Message` heading.
2. `SessionManager` queues it behind any running turn in that thread, then waits for a chat slot.
3. It opens a live reply in the thread (`WebChat.stream`), then starts `claude -p --include-partial-messages --session-id <new>` (or `--resume <id>`), with the prompt on stdin and `cwd` set to the project.
4. `tool_use` / `tool_result` events become task lines on the card; text deltas are appended as Markdown (batched about once a second, sub-agent output left out). The `result` event gives the reply, session id, usage and the 5-hour window, and the card's title becomes "✅ Done · 13s · 2 steps". The stream is the answer: nothing is reposted.
5. The run is stored with its usage. The session page follows it live and reloads when it ends.

## A scheduled job

1. croner fires; the scheduler works out the slot time and **claims** it in SQLite. A claimed slot never runs again, even after a restart. A slot whose CLI is at its usage limit is kept as `held` and runs after the reset.
2. It opens a `Run <job name>` thread on the dashboard (e.g. `Run Weekly GA4 Audit`; the id only when two jobs share a name), the words a person would type (`openRunThread` in `src/scheduler/run-trigger.ts`), and starts the run there.
3. The job waits for a job slot (`jobConcurrency`) and its named locks (for example `chrome`).
4. The status line is the thread's first reply, and the run streams its steps and text live into the thread. An empty reply → "🔇 nothing to report" plus a line in the thread saying Claude wrote no reply; the thread and session stay. A reply starting with `❌` → marked failed. Otherwise the headline on the status line. Claude's whole reply, exactly as written, always goes in the thread, even a one-line one.
5. The job thread is saved as a session, so replying on its page continues the job's conversation ("why didn't you check X?").
6. The result shows on the run's page and in the Inbox's runs list. A single run pushes nothing; a failure streak (`attention.urgent`) becomes an urgent item.

On start, each enabled job runs its most recent missed slot once if it is younger than `catchUpHours` and after the job was first seen on this host (also `Run <job name>`). Runs started with `run <job name>` or a card decision run in that thread; a queue and Run now open their own `Run <job name>` thread (`openRunThread`).

## Dashboard threads

`src/web/chat.ts`: every conversation and run is a **dashboard thread**: a channel `web-<project>` and a thread ts, so sessions, `Threads` locks, cards, files and `TARA_THREAD` key on them. It lives in SQLite (`web_messages`), with files on disk.

```
 runJob / SessionManager ──► WebChat        (web-<project>: SQLite, files on disk)
                               │  live replies ──► the session page
                               │  permission prompts, "Which job?" ──► buttons on the thread page (POST /buttons)
                               │  approval cards ──► Approvals page and the thread (options to tap)
 urgent items (attention.ts) ──► Inbox + Web Push (src/web/push.ts), held in quiet hours
```

1. A session's page shows Claude's transcript and what tara-agent itself posts in the thread (`src/http/thread.ts`): reminders, notes, a permission prompt's Allow / Deny, "Which job should I run?". A tap goes to `POST /buttons` and needs an unlocked browser, like any decision. A waiting approval card shows at the top with its options to tap (`Approvals.tap`, the same decision as on the Approvals page, its advised session or the "· new session" one); edits, a note and the full details stay on the Approvals page.
2. A message typed on the session page (`POST /sessions/<id>/say`) is stored in the thread and continues its session. **Edit** on one of the owner's messages (`POST /sessions/<id>/edit`) sends new text in its place: the turn resumes after the reply before it (`--resume-session-at`), first putting back the files changed since when asked (`--rewind-files`); a transcript is a tree, and pages read its live branch. Scheduled tasks, reminders and card decisions that need a fresh session open their own `Run <name>` thread.
3. `src/http/attention.ts` sorts what needs the owner into **urgent**, **waiting** and **later**. Urgent: a confirmed red Health check that isn't `quiet`, a permission prompt a run waits on, and a job's failure streak (`attention.urgent`). With host `push`, every minute each new urgent item is pushed once to every subscribed browser; during `http.quietHours` they are held and sent as one when the hours end. A reminder is pushed at its time, not held.
4. A usage limit on a CLI holds scheduled runs on it until it resets (`LimitHolds`); the held slots then run once.

## An approval

1. During a turn, Claude calls `request_approval` on tara's MCP server.
2. The MCP server posts to `/internal/approval` with its run token. tara-agent stores the approval and posts its card in the run's thread, where its options can be tapped, with a link to the Approvals page (edits, notes, full details).
3. The tool tells Claude to end its turn without acting.
4. **Where it is acted on** is advised on the card (on the Approvals page, `src/approvals/session-choice.ts`) from the asking session's context size, turns and idle time, and can be overridden there: **continue** resumes that session (step 5), **new** (needs `handoff` notes) acts in a new thread: tara opens a `Run <Job>` thread and the job runs a fresh session there (`Scheduler.decided`, trigger `decision`) with the project memory (`src/memory/memory.ts`), the card, its notes and the decision (`buildDecisionPrompt`), keeping the earlier run's scratch folder; a chat's card becomes a chat in a `Run <Kind>` thread. Both threads link to each other. A plain no starts nothing. Without notes, step 5 always applies.
5. A tap is recorded once (SQLite `UPDATE … WHERE status = 'pending'`), the card shows who chose what, and `USER DECISION on "<title>": <option>` is fed into the thread like a typed message, which resumes the session. If the job that asked was renamed or removed since (e.g. merged into another job), the decision goes to a chat in the card's thread instead of being dropped.
6. From the Approvals page, a **note** goes into the card's thread like a typed reply (`Approvals.note`), shown as `📝 Note from the Approvals page: …`, and the agent answers there. A card no run raised gets a new `Run <Kind>` thread first. A **decision** that continues a session goes to it directly, since a job's decision resumes the job (its locks, timeout and handoff).

Permission prompts work the same way, except their buttons are tapped on the thread's page, and the MCP call blocks (polling every 45 s) until Allow, Deny or the 10-minute timeout. A waiting prompt is urgent, so it is pushed.

## Design choices

- **One CLI process per turn**, not a long-lived process: sessions live in the CLI's own storage (Claude Code sessions, agy conversations), so restarts lose nothing. A session remembers its harness, so later turns use the same CLI.
- **Plain replies**: a `✅`/`⚠️` headline, or `❌` first when the job could not be done (no code words).
- **A job's instructions and scripts live in its skill**, not in `jobs.json`: one place to read and edit, and learning turns improve them with the rest of the skill. `jobs.json` holds only when and how a job runs.
- **One record, one place:** sessions, runs and cards live in tara-agent, and the dashboard is the whole control surface. Only urgent items leave it, as a push that opens the dashboard.
- **Outward actions run as jobs:** anything that sends, posts or calls Claude runs as a job or skill, so it shows as a run; project servers keep only plumbing timers (syncs, cleanup, watchdogs).
- **Local HTTP for the MCP bridge** instead of a socket per session: one code path, easy to test, token per run.
- **No outbound calls except the CLI, Web Push and the health probes** (plus what you configure: voice models, hooks, health URLs). No telemetry: `/metrics` is only scraped by what you point at it.
