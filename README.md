# tara-agent

![tara-agent: a 24/7 AI agent that works on your projects and asks you before it acts](docs/images/hero.svg)

**A 24/7 AI agent that works on your projects, with a human in the loop through a web dashboard you install on your phone.**

tara-agent runs on your own server around the clock. It runs scheduled jobs, answers you in its dashboard, and does real work in your project repos: reports, checks, outreach drafts, fixes. Whenever something needs a person (sending a message, a risky change, a login), it stops and asks. You approve from the dashboard, usually from your phone, and it carries on.

<p align="center"><img src="docs/images/demo.gif" width="320" alt="On the phone: a decision card is opened and approved with one tap, then the same session carries on and does the work"></p>

**Bring your own Claude subscription.** tara-agent drives the [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) CLI that you install and log in to yourself, on your own machine. It runs the official, unmodified `claude` binary with your own login and never shares it with anyone. Runs count against your own Pro or Max plan; you don't need an API key (a project can use one instead with `"billing": "api"`). There is no hosted service and no account with us: your sessions, approvals and logs stay in a SQLite file on your machine.

**Status:** a personal project that runs one person's business and personal jobs every day. It works, but expect rough edges and breaking changes before 1.0.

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
- **Web dashboard.** What's running, what needs you, failing jobs, the day's schedule, full transcripts of every run, and your repos' uncommitted changes. Installs as an app on your phone, with an inbox and voice notes in chat; what needs you comes as a Slack alert.
- **`tara-agent doctor`.** One command checks the config, every job's skill, required services, shared skills and the running agent's health checks.
- **Project services and data.** `packages/kit` gives a project's own server its SQLite database with migrations, a data API (shown on the dashboard's **Data** tab and used by agents' data tools), a tara-agent client and HTTP access rules.
- **Deploys, backups, host checks.** `deploy/` holds release folders with automatic rollback, encrypted off-site backups with a monthly restore test, and a heartbeat and cleanup for the host.
- **Mac desk widget.** A desktop panel with what needs you, approvals, running and next, next to the Mac's own temperature, memory and load ([`examples/macos-desk-widget`](examples/macos-desk-widget)).

## Compared with other tools

There are bigger and more polished projects. Pick tara-agent when you want **approval cards and draft queues at the center**, per-repo cron jobs, and a thin wrapper around the official Claude Code CLI.

| Tool | Best at | Where it differs from tara-agent |
|---|---|---|
| [Claude Code Remote Control](https://code.claude.com/docs/en/remote-control) and [scheduled tasks](https://code.claude.com/docs/en/routines) | Zero setup, official phone app | Scheduled tasks run in Anthropic's cloud, not on your machine; no draft queues or approval cards |
| [OpenClaw](https://github.com/openclaw/openclaw) | Personal assistant in your chat apps, huge community | Chat-first; approvals are tool prompts, not editable drafts that wait in a queue |
| [Hermes Agent](https://github.com/NousResearch/hermes-agent) | Self-improving agent across many chat channels | Mainly API keys; Claude subscription support is experimental |
| [n8n](https://github.com/n8n-io/n8n) | Visual workflows, hundreds of integrations, human review steps | You build workflows; model calls use an API key; fair-code license |
| [Goose](https://github.com/aaif-goose/goose) | General local agent with many model providers | Desktop/CLI tool; no dashboard approvals or send queues |
| [Happy](https://github.com/slopus/happy), [CloudCLI](https://github.com/siteboon/claudecodeui) | Driving Claude Code sessions from your phone | Remote UIs for your own sessions; scheduled jobs and approval queues are not their focus |

## How it works

![How tara-agent connects the dashboard and your project repos](docs/images/how-it-works.svg)

1. You write in the dashboard's **Inbox** (the installed app's home) or reply on a session's page. Each conversation is a dashboard thread of one project.
2. tara-agent starts the `claude` CLI in headless mode inside that project's repo, or resumes the thread's session.
3. Claude's progress streams into the thread as a task list, followed by the answer.
4. Scheduled jobs use the same path: on their cron time, tara-agent opens a `Run <job>` thread on the dashboard and runs the job's script and prompt there. Replying on its page continues the job's session.
5. Everything (sessions, runs, approvals) is stored in a local SQLite file. The dashboard and local API read from it.
6. What needs you (a card to decide, a red health check, a run waiting on a permission prompt, a failing job, a reminder) comes as a message in a Slack channel of yours, with a link to it.

Anything that goes out to other people (an email, a post, a reply) waits as a card until you approve it:

![How a draft goes out: job drafts, card waits, you decide, queue, sent](docs/images/approval-flow.svg)

## Quick start

**You need:**
- **Node 22.13 or newer.**
- **Claude Code** installed and logged in (`claude`, then `/login`) as the user that will run tara-agent.
- **A second device**, usually your phone, that can reach this machine (same Wi-Fi or a [Tailscale](https://tailscale.com) tailnet). Chat and decisions are refused from the machine tara-agent runs on, so a Claude run there can never approve its own drafts.
- **Just trying it on one laptop?** Add `decisionsFromLocal: true` under `http` in the host config (step 2) and skip the second device. A Claude run could then approve its own drafts, so turn it off before anything real is sent ([why](docs/security.md#split-users-approvals)).

About 10 minutes from clone to a reply in the dashboard:

1. **Install:**
   ```sh
   git clone https://github.com/abhijeet-maharana/tara-agent && cd tara-agent
   npm ci && npm run build
   ```
2. **Host config:** copy [`examples/config.yaml`](examples/config.yaml) to `~/.config/tara-agent/config.yaml` and list your project paths. So your phone can reach it, add the machine's address and network:
   ```yaml
   http:
     bind: 0.0.0.0
     allowFrom: ['127.0.0.0/8', '::1/128', '192.168.0.0/16', '100.64.0.0/10'] # LAN and Tailscale
   ```
3. **Secrets:** put `TARA_HTTP_TOKEN` (opens the dashboard) and `TARA_ADMIN_TOKEN` (unlocks a browser for decisions and chat) in `~/.config/tara-agent/env` (see [`.env.example`](.env.example)). Any long random string works: `openssl rand -hex 24`.
4. **Each project:** add `<repo>/.tara/config.json` with at least a `name` (see [`examples/project`](examples/project/.tara)). `node dist/index.js validate` checks the config.
5. **Run:** `set -a; . ~/.config/tara-agent/env; set +a; node dist/index.js`. The service units below load the env file for you; a plain `node` start does not.
6. **Open the dashboard on your phone:** `http://<machine-ip>:4100/?token=<TARA_HTTP_TOKEN>`, then unlock it on `/unlock` with `TARA_ADMIN_TOKEN`. Installing it as an app needs HTTPS ([Installed app](docs/configuration.md#installed-app)), for example `https://desk.example.ts.net` with `tailscale cert`.

Write a message in the Inbox chat box. Claude replies on the conversation's page.

**Want it set up for you?** I set up tara-agent for teams and individuals (host, phone access, split users, your first jobs) for a fixed price. [Get in touch](https://github.com/abhijeet-maharana).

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
- **Claude login:** on macOS it lives in the user's keychain, which a service user can't open. Make a year-long token as the run user (`sudo -u tara -i claude setup-token`), write it to a file only the agent user reads (`sudo sh -c 'umask 077; cat >/etc/tara-agent/claude-oauth-token; chown root:_tara-agent /etc/tara-agent/claude-oauth-token; chmod 640 /etc/tara-agent/claude-oauth-token'`, paste, Enter, Ctrl-D; macOS `install` can't read `/dev/stdin`) and set `TARA_CLAUDE_OAUTH_TOKEN_FILE=/etc/tara-agent/claude-oauth-token` in `/etc/tara-agent.env`. tara-agent reads the file and writes the token to each run's fd 3 through a pipe (the CLI reads no token from an open file), never in its environment or command line; the file's date is the token's start, and the Health page warns from 30 days before it ends (an urgent alert once that check turns red). Check it with a real run (a chat or a job's Run now), the path that must work.
- **First install:** `split-users.sh` installs the plist pointing at `/opt/tara-agent/current` (`RELEASE`), then the first `tara-deploy tara-agent` makes that release and loads the job ([docs/deploy.md](docs/deploy.md)).
- **Project services:** `sudo deploy/add-service-user.sh <user> <home> [<log label>...]` makes each service's hidden role account, its private `TMPDIR` (`<home>/tmp`) and its rotated log files.
- **Logs view:** `health.logUnits` are launchd labels on macOS, read from `health.logDir` (default `/Library/Logs/tara-agent`). Each service starts its entry file with `import '@tara-agent/kit/log-time'` so its lines carry a time.
- **Privacy prompts:** keep repos and data out of `~/Documents`, `~/Desktop` and `~/Downloads`; a background service can't answer a macOS permission dialog.

## Chat

No commands to remember: just write in the Inbox chat box, or tap 🎤 for a voice note (with host `voice` models).

| You type | What happens |
|---|---|
| Any message in the Inbox | Starts a session in the chosen project's repo and opens its page; replies there continue it |
| A reply while it's working | Waits, and is read as soon as the current work finishes (the thread says so). This includes a scheduled job's thread |
| `stop` (or `cancel`) | Stops whatever is running in the thread, a chat turn or a job. Only the word on its own; "stop the ads" is a normal message. The page's **Stop** does the same |
| `run <job name>` | Runs a job now. In the Inbox it gets its own `Run` thread; as a reply on a session page, the run posts its result there. A job id or a skill the job uses works too (`run google-analytics`); several matches get buttons. A job of another project gets a **Run in &lt;project&gt;** button |
| "Which jobs run today?" | Claude answers with its `list_jobs` tool |
| "Remind me on the 19th of every month to file GSTR-3B" | Claude sets it with `set_reminder`; on time tara-agent opens a `Run Reminder` thread and sends it to Slack, with no Claude run. "What reminders do I have?" and "cancel that one" work too |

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
