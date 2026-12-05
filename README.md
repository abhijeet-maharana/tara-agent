# tara-agent

![tara-agent: a 24/7 AI agent that works on your projects and asks you before it acts](docs/images/hero.svg)

**A 24/7 AI agent that works on your projects, with a human in the loop through a web dashboard you install on your phone.**

tara-agent runs on your own server around the clock. It runs scheduled jobs, answers you in its dashboard, and does real work in your project repos: reports, checks, outreach drafts, fixes. Whenever something needs a person (sending a message, a risky change, a login), it stops and asks. You approve from the dashboard, usually from your phone, and it carries on.

## Features

**Always on**
- **Scheduled jobs.** Cron jobs per project, run day and night. A job can run a cheap script first and only wake the agent when there is something to do.
- **Survives restarts.** Sessions, approvals and schedules are stored locally. Missed jobs catch up after downtime, and no job slot runs twice.
- **No work, no model.** A job's `gate` runs a cheap check before Claude starts: nothing to do ends the run as `skipped`, at no cost. `requires` lists services that must answer first (else `blocked`, one notice), and `budgetUsd` stops a runaway run.
- **Never sends twice.** An approved item whose run crashed mid-send becomes `uncertain` and waits for you to say whether it went out, instead of being sent again.
- **Learns from every run.** After each run, the agent looks back once and fixes the instructions it followed (a wrong selector, a missing step, a trap to avoid). Set `selfImprove: "trouble"` to learn only from runs that went wrong.

**Human in the loop**
- **Questions with buttons.** The agent asks with Approve / Reject (or your own options) on the Approvals page. Your tap continues the same session.
- **Approvals dashboard.** Drafts (messages, emails, posts) wait as cards you can edit, approve, reject or send back for a new version. Approved ones go out on a schedule, with daily limits.
- **Permission prompts.** When the agent wants a tool it isn't allowed to use, you get **Allow / Deny** in the thread.
- **Root actions on approval.** It never gets sudo. It asks for actions from an allowlist, and you approve them.

**Talk to it**
- **Chat on the dashboard.** Pick a project in the **Inbox** chat box and write, or speak a voice note. A message starts a session, and replies on its page continue it. Progress streams live.
- **Many projects, one agent.** Every project keeps its own repo, instructions, skills and tools.

**See everything**
- **Web dashboard.** What's running, what needs you, failing jobs, the day's schedule, full transcripts of every run, and your repos' uncommitted changes. Installs as an app on your phone, with an inbox, push for urgent items only and voice notes in chat.
- **`tara-agent doctor`.** One command checks the config, every job's skill, required services, shared skills and the running agent's health checks.
- **Project services and data.** `packages/kit` gives a project's own server its SQLite database with migrations, a data API (shown on the dashboard's **Data** tab and used by agents' data tools), a tara-agent client and HTTP access rules.
- **Deploys, backups, host checks.** `deploy/` holds release folders with automatic rollback, encrypted off-site backups with a monthly restore test, and a heartbeat and cleanup for the host.
- **Mac desk widget.** A desktop panel with what needs you, approvals, running and next, next to the Mac's own temperature, memory and load ([`examples/macos-desk-widget`](examples/macos-desk-widget)).

## How it works

![How tara-agent connects the dashboard and your project repos](docs/images/how-it-works.svg)

1. You write in the dashboard's **Inbox** (the installed app's home) or reply on a session's page. Each conversation is a dashboard thread of one project.
2. tara-agent starts the `claude` CLI in headless mode inside that project's repo, or resumes the thread's session.
3. Claude's progress streams into the thread as a task list, followed by the answer.
4. Scheduled jobs use the same path: on their cron time, tara-agent opens a `Run <job>` thread on the dashboard and runs the job's script and prompt there. Replying on its page continues the job's session.
5. Everything (sessions, runs, approvals) is stored in a local SQLite file. The dashboard and local API read from it.
6. Only urgent things (a red health check, a run waiting on a permission prompt, a job that keeps failing, a reminder) are pushed to your phone.

Anything that goes out to other people (an email, a post, a reply) waits as a card until you approve it:

![How a draft goes out: job drafts, card waits, you decide, queue, sent](docs/images/approval-flow.svg)

## Quick start

**You need:** Node 22.13 or newer, and Claude Code installed and logged in (`claude`, then `/login`) as the user that will run tara-agent.

1. **Install:**
   ```sh
   git clone https://github.com/abhijeet-maharana/tara-agent && cd tara-agent
   npm ci && npm run build
   ```
2. **Host config:** copy [`examples/config.yaml`](examples/config.yaml) to `~/.config/tara-agent/config.yaml` and list your project paths.
3. **Secrets:** put `TARA_HTTP_TOKEN` (opens the dashboard) and `TARA_ADMIN_TOKEN` (unlocks a browser for decisions and chat) in `~/.config/tara-agent/env` (see [`.env.example`](.env.example)).
4. **Each project:** add `<repo>/.tara/config.json` with at least a `name` (see [`examples/project`](examples/project/.tara)).
5. **Run:** `node dist/index.js`.
6. **Open the dashboard** over HTTPS (for example `https://desk.example.ts.net`), sign in with the token, and unlock the browser on `/unlock`. On a phone, use **Add to Home Screen**, then turn on notifications on the **Inbox**.

Write a message in the Inbox chat box. Claude replies on the conversation's page.

### Add a scheduled job

Create `<repo>/.tara/jobs.json`. tara-agent picks up changes within 30 seconds.

```json
{
  "tz": "Asia/Kolkata",
  "jobs": [
    { "skill": "order-report", "cron": "45 10 * * *" }
  ]
}
```

**A job is its skill.** `skill` is the job's id, and the job is named after it (`order-report` → *Order Report*). What the job does goes in that skill, `.claude/skills/order-report/SKILL.md`, under a `## Job` section:

```markdown
## Job

Check yesterday's late orders and summarise them.
```

To try it right away, press **Run now** on the Jobs page, or type `run order report` in the Inbox chat box.

`skill` and `cron` are all most jobs need. Every other job option (model, time limits, a cheap `gate` check, steps) is optional: see [Jobs](docs/configuration.md#jobs).

## Run it as a service

On Linux, use the systemd units in [`deploy/systemd/`](deploy/systemd/) (macOS: [below](#on-macos-launchd)):

```sh
cp deploy/systemd/tara-agent.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now tara-agent
loginctl enable-linger "$USER"
journalctl --user -u tara-agent -f
```

- If `claude` isn't on the service's `PATH`, set `claude.bin` to its full path in the host config.
- If a project uses MCP servers from its `.mcp.json`, approve them for headless runs: add `"enableAllProjectMcpServers": true` to that repo's `.claude/settings.local.json`, then check with `claude mcp list`.
- On an always-on machine, **run it as its own user** with access only to the project repos. Setup steps are in [`docs/security.md`](docs/security.md#run-as-a-dedicated-user).

### On macOS (launchd)

The plists in [`deploy/launchd/`](deploy/launchd/) are the macOS twins of the systemd units: tara-agent with split users, plus the host jobs. Node comes from Homebrew (`/opt/homebrew/bin/node`, 22.13+).

```sh
sudo $EDITOR /etc/tara-agent/config.yaml /etc/tara-agent.env   # config (examples/config.yaml) and dashboard tokens
sudo deploy/split-users.sh        # users _tara-agent and tara, sudoers, ACLs, installs system/tara-agent
node deploy/release/tara-deploy.mjs tara-agent --config deploy/release/tara-agent.json --host <mac>   # first release, loads it
tail -f /Library/Logs/tara-agent/tara-agent.log
sudo launchctl kickstart -k system/tara-agent                   # restart
```

| Label | Runs | As | Twin of |
|---|---|---|---|
| `tara-agent` | always (KeepAlive on failure) | `_tara-agent` | `tara-agent-split-users.service` |
| `claude-update` | daily 04:30 | `tara` | `claude-update.timer` |
| `tara-backup` | daily 01:40 | root | `tara-backup.timer` |
| `tara-cleanup` | Saturday 23:30 | root | `tara-cleanup.timer` |
| `tara-heartbeat` | every 5 min | root | `tara-heartbeat.timer` |
| `tara-agent-cert` | 1st of the month | root | monthly `tailscale cert` |

Each goes to `/Library/LaunchDaemons/<label>.plist` (root:wheel 644) and logs to `/Library/Logs/tara-agent/<label>.log`, rotated by [`newsyslog-tara-agent.conf`](deploy/launchd/newsyslog-tara-agent.conf). Install steps are in each file's header.

- **No secrets in a plist** (every user can read them). A service starts through `tara-env-exec`, which loads its env file and then runs it.
- **PATH** in each plist includes `/opt/homebrew/bin`: launchd's own doesn't.
- **Temp folder:** the agent's default temp (`/var/folders/…`) is private to it, but each run's prompt and MCP files must be readable by the run user. So `tara-agent.plist` sets `TMPDIR=/var/tmp/tara-agent`, which `split-users.sh` makes (agent user, run user's group, mode 1770): the twin of systemd's `PrivateTmp`.
- **Claude login:** on macOS it lives in the user's keychain, which a service user can't open. Make a year-long token as the run user (`sudo -u tara -i claude setup-token`), write it to a file only the agent user reads (`sudo sh -c 'umask 077; cat >/etc/tara-agent/claude-oauth-token; chown root:_tara-agent /etc/tara-agent/claude-oauth-token; chmod 640 /etc/tara-agent/claude-oauth-token'`, paste, Enter, Ctrl-D; macOS `install` can't read `/dev/stdin`) and set `TARA_CLAUDE_OAUTH_TOKEN_FILE=/etc/tara-agent/claude-oauth-token` in `/etc/tara-agent.env`. tara-agent reads the file and writes the token to each run's fd 3 through a pipe (the CLI reads no token from an open file), never in its environment or command line; the file's date is the token's start, and the Health page warns from 30 days before it ends (an urgent push once that check turns red). Check it with a real run (a chat or a job's Run now), the path that must work.
- **First install:** `split-users.sh` installs the plist pointing at `/opt/tara-agent/current` (`RELEASE`), then the first `tara-deploy tara-agent` makes that release and loads the job ([docs/deploy.md](docs/deploy.md)).
- **Project services:** `sudo deploy/add-service-user.sh <user> <home> [<log label>...]` makes each service's hidden role account, its private `TMPDIR` (`<home>/tmp`) and its rotated log files.
- **Logs view:** `health.logUnits` are launchd labels on macOS, read from `health.logDir` (default `/Library/Logs/tara-agent`).
- **Privacy prompts:** keep repos and data out of `~/Documents`, `~/Desktop` and `~/Downloads`; a background service can't answer a macOS permission dialog.

## Chat

No commands to remember: just write in the Inbox chat box, or tap 🎤 for a voice note (with host `voice` models).

| You type | What happens |
|---|---|
| Any message in the Inbox | Starts a session in the chosen project's repo and opens its page; replies there continue it |
| A reply while it's working | Waits, and is read as soon as the current work finishes (the thread says so). This includes a scheduled job's thread |
| `stop` (or `cancel`) | Stops whatever is running in the thread, a chat turn or a job. Only the word on its own; "stop the ads" is a normal message. The page's **Stop** does the same |
| `run <job name>` | Runs a job now. In the Inbox it gets its own `Run` thread; as a reply on a session page, the run posts its result there. A job id or a skill the job uses works too (`run google-analytics`); several matches get buttons |
| "Which jobs run today?" | Claude answers with its `list_jobs` tool |
| "Remind me on the 19th of every month to file GSTR-3B" | Claude sets it with `set_reminder`; on time tara-agent opens a `Run Reminder` thread and pushes it to your phone, with no Claude run. "What reminders do I have?" and "cancel that one" work too |

## Dashboard

Open `http://127.0.0.1:4100` (or the address you set under `http`).

![The Approvals page: a login request, decisions with your own options, and drafts waiting to go out](docs/images/approvals.png)

| Page | Shows |
|---|---|
| **Inbox** (`/`) | The start page: what's running and Claude usage, one line for what waits on Approvals (e.g. "3 to decide · 1 failing job · 2 health problems"), the job runs of the last 3 days, what's coming up, and a chat box with voice notes |
| **Approvals** | Everything that needs you, as cards. **Waiting**: problems (failing jobs with **Run now**, red and amber health checks with **Open**, **Fix with Claude** and **Check again**, **Skip** to hide one until it fails again), questions (paused runs first), notices (Mark all seen) and drafts to send (Approve all per kind). **Queued**: approved drafts in the order they go out. **Done**: past decisions |
| **Jobs** | **List**: every job with its schedule, recent results, usage, **Run now** and **Pause**. **Timeline** (`/schedule`): a day of runs with queue slots, overlaps, free time and missed runs |
| **Sessions** | Every chat and job run, with full transcripts; a running one shows its steps live, with **Stop** |
| **More** | Health, Reminders, Code (each repo's uncommitted changes, read-only), Browsers, Vault and Data, when they are set up |

### Words the dashboard uses

| Word | Means |
|---|---|
| **Session** | One conversation with Claude, on its own page: a chat you started, or a job run. You reply on its page to continue it |
| **Run** | One time a job ran. Each run has a session |
| **Approval** (card) | Something waiting for your decision: a question, or a draft to send |
| **Queued** | An approved draft waiting for its queue's next send time |
| **Notice** | A card that only tells you something; nothing to decide |

## Security

**Anyone who can chat on the dashboard can make Claude act on your machine.** Treat an unlocked browser like a shell.

- Keep the dashboard on a private network (localhost or a tailnet) and keep `TARA_HTTP_TOKEN` and `TARA_ADMIN_TOKEN` secret.
- The default `permissionMode: default` runs only the tools in `allowedTools`. For anything else, the thread gets **Allow / Deny** buttons.
- `bypassPermissions` runs everything without asking. Use it only for projects you fully control.
- Claude never gets the dashboard tokens or other secrets in its environment.

Full threat model: [`docs/security.md`](docs/security.md).

## Documentation

| Doc | Covers |
|---|---|
| [`docs/configuration.md`](docs/configuration.md) | Every setting: host, project, jobs, files, approvals, queues, local API |
| [`docs/security.md`](docs/security.md) | Threat model, dedicated user, split users, privileged actions, secret runs |
| [`docs/host.md`](docs/host.md) | Host tools: heartbeat, cleanup, "host is off" alert |
| [`docs/deploy.md`](docs/deploy.md) | Deploying tara-agent and project services with automatic rollback |
| [`docs/backups.md`](docs/backups.md) | Daily copy, encrypted off-site backup, restore test |
| [`docs/architecture.md`](docs/architecture.md) | Modules and how a chat turn, job and approval flow |
| [`docs/code-view.md`](docs/code-view.md) | The Code page |
| [`packages/kit/README.md`](packages/kit/README.md) | Shared code for a project's own service: database, data API, tara client, access rules |
| [`docs/dashboard-look.md`](docs/dashboard-look.md) | Reusing the dashboard style in your own project dashboards |
| [`CHANGELOG.md`](CHANGELOG.md), [`CONTRIBUTING.md`](CONTRIBUTING.md) | Changes and how to contribute |

## Development

```sh
npm run typecheck && npm run lint && npm test
npm run dev -- --config ./my-config.yaml
```

## License

[MIT](LICENSE)
