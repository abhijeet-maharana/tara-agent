# Security

tara-agent lets people on its dashboard, and scheduled prompts, make Claude act on a machine. Treat an unlocked dashboard browser like a shell on that machine.

## Threat model

| Risk | Mitigation |
|---|---|
| Someone who can chat on the dashboard asks Claude to do damage | Keep the dashboard on a private network; keep `TARA_HTTP_TOKEN` and `TARA_ADMIN_TOKEN` secret (chat and decisions need a browser unlocked with the admin token); prefer `permissionMode: default` with a tight `allowedTools`, so anything else asks for Allow/Deny in the thread |
| A job reads hostile text (web pages, chats, email) that tells Claude to do something else (prompt injection) | Run tara-agent as a **dedicated unprivileged user** (below); keep mutations behind `request_approval`; jobs never get permission prompts, so in non-bypass modes an unexpected tool is simply denied |
| Claude reads secrets | The CLI's environment has no dashboard tokens or credentials (only `ANTHROPIC_API_KEY` for projects on API billing); with a dedicated user, repo `.env` files and the owner's home are unreadable |
| Claude edits tara-agent itself or its config | Dedicated user with read-only access to the checkout; config and env file outside its reach |
| A run needs root (a permission it lacks, a service restart) | It never gets sudo: it asks for a **privileged action** from a root-owned allowlist (below); anything not marked `auto` waits for a person's approval |
| Claude approves its own drafts (forges a decision) | **Split users** (below): decisions on the dashboard need a cookie key Claude can't read and must come from another device; approved items are sealed with a key Claude can't read, and executors in other processes check the seal. The unlock and dashboard cookies hold keys derived from `TARA_ADMIN_TOKEN` and `TARA_HTTP_TOKEN`, never the tokens (browsers send a host's cookies to every port on it), and tokens are compared in constant time |
| Another local process drives the bot | The API binds to `127.0.0.1`; set `TARA_HTTP_TOKEN` to require a bearer token; `/internal/*` needs a per-run token that exists only while that run is alive |
| A file upload leaks something outside the project | `send_file` resolves symlinks and only accepts files inside the project or the temp directory |
| A website open in your browser drives the local API (CSRF, DNS rebinding) | Writes whose `Origin` is another host are refused; a server bound to loopback answers only to `localhost`/`127.x`/`[::1]` Host names |
| A run changes a card after you looked at it | The dashboard sends the card version it showed; a card re-proposed since then is refused ("changed since you opened it") |
| A card links to a script (`javascript:` media) | Card media must be `http(s)` URLs or `/` paths, on input and when rendered |
| A learning turn edits code | Its tool calls are checked: an edit to a non-`.md` file or a shell/MCP call is listed with a ⚠️ in its note in the run's thread |

## Run as a dedicated user

The recommended setup on an always-on machine. Scheduled jobs often read untrusted text, and a job that gets talked into something runs with the rights of the user tara-agent runs as.

1. `sudo useradd --create-home --user-group tara` (no sudo, no docker group), then install Claude Code and log in as that user: `sudo -iu tara`, install, `claude`, `/login`.
2. Give it the project repos and nothing else: a shared group with ACLs on the repo directories (`setfacl -m g:tara:rwx,d:g:tara:rwx` on every directory, default ACLs included). If you sync code with Mutagen, create the session with `--default-group-beta=tara`.
3. Keep secrets out: remove the group's access to `.env` files and session/key files in the repos, and keep your home closed (`setfacl -m u:tara:--x ~` lets it pass through to the repos only).
4. Put the dashboard tokens in a root-only `/etc/tara-agent.env` and install `deploy/systemd/tara-agent-dedicated-user.service` as a system unit.

These steps are for Linux. On macOS there is no single-user plist: go straight to [split users](#split-users-approvals), where `deploy/split-users.sh` makes both users and their ACLs.

The agent then can't use your sudo, docker group, browser profiles, other projects or secrets, and can't edit tara-agent itself. In detail:

- A system user with no sudo and no docker group, with its own Claude Code login.
- Repo access through a shared group and **default ACLs** on every repo directory, so files created by either side stay writable for both whatever the umask. Name the owner in the ACLs too, so services started before a group change still work.
- If code reaches the machine by file sync (e.g. Mutagen), have the sync write files with that group: synced files are often staged elsewhere and don't inherit ACLs.
- Remove the group's access to `.env*`, session and key files in the repos, and give the user only pass-through (`--x`) on the owner's home.
- Tokens in a root-only env file that systemd reads before switching user (`deploy/systemd/tara-agent-dedicated-user.service`).
- A periodic root job that re-applies the ACLs to new files is a cheap safety net. Run it from a root-owned copy, never from a path the agent can write.
- **agy jobs** run as the same user with agy's own Google login (`~/.gemini/antigravity-cli`). agy's file tool writes anywhere that user can unless a deny rule stops it, and with `bypassPermissions` and no `agyPermissions` a job passes `--dangerously-skip-permissions`. For agy jobs that read untrusted pages, give them `agyPermissions` with deny rules for the places that matter (e.g. `write_file(/home)`) and only the commands they need.

## Split users (approvals)

With approval cards (the Approvals page), a run must never be able to approve its own drafts. On one user it could: Claude runs as the same user as tara-agent, so it can read tara-agent's environment (`/proc/<pid>/environ`), its database and its config. Split users fixes that:

- **tara-agent runs as its own user** (`tara-agent`). Its database lives in `/var/lib/tara-agent` (mode 700), its config in `/etc/tara-agent/` (root:tara-agent 640), and `TARA_ADMIN_TOKEN` and `APPROVAL_SEAL_KEY` in the root-only env file.
- **Claude and pre-run scripts run as the run user** (`tara`), started through sudo (host `claude.runAs`). The sudoers rule allows tara-agent to become that user only, with `!use_pty` so stopping a run's process group stops Claude too, and `closefrom_override` so a Claude token file (`TARA_CLAUDE_OAUTH_TOKEN_FILE`) is read by tara-agent and written to the CLI's fd 3 through a pipe (`sudo -C 4`), never into the environment or command line. Child environments never carry the two keys or the token.
- **No prompts on command lines.** The system prompt goes to Claude in a file (`--append-system-prompt-file`, in a temp dir only tara-agent and the run user's group can read, removed after the run), so it never fills sudo's log (sudo-rs has no setting to quiet it) or shows in `ps`.
- **Decisions need a person.** Dashboard decisions need the `tara_admin` cookie, set once per browser on `/unlock` with `TARA_ADMIN_TOKEN`, and are refused from any address of the machine itself (where the agent runs). The host setting `http.decisionsFromLocal: true` lifts that refusal so tara-agent can be tried on one computer; it then logs a warning at start. With it on, a Claude run as the same user can call the dashboard from the machine and approve its own drafts, so turn it off before any queue sends real messages, and never use it with split users.
- **Approved items are sealed** (HMAC of kind, id, title and the approved field values with `APPROVAL_SEAL_KEY`). A job executor only ever gets items from tara-agent itself; a URL executor in another process (say a project server sending email) verifies the seal with the same key from its own root-only env file before it acts. (Or, simpler, it reads the item back with `GET /items/<id>` and acts only on what tara-agent holds.)
- **What a run can still do** through the local API: propose drafts (`POST /items`) and ask a question (`POST /items/ask`), both harmless: a person still decides and report items of an `external` queue (`POST /items/<id>/report`). A false report only changes what the page shows; the project acts on its own sealed records, so nothing goes out that a person did not approve.
- tara-agent joins the run user's group, so it still reads transcripts, edits `.tara/jobs.json` (pause, resume, durations) and removes old scratch folders.

`deploy/split-users.sh` sets this up on a dedicated-user install (user, sudoers, ACLs, config, keys, database move, unit) and checks at the end that the run user can't read the state, config or env file. `--rollback` goes back to the single-user unit.

On macOS the same script makes the agent user the hidden role account `_tara-agent` (UID 450–499), creates the run user `tara` as a hidden standard user with its own group when missing (the agent user through `deploy/add-service-user.sh`, which also makes project service users), uses macOS ACLs (`chmod +a`) and loads `deploy/launchd/tara-agent.plist`. The env file is `root:_tara-agent 640` there, because launchd has no `EnvironmentFile`: the wrapper reads it as the agent user. See the README's [macOS section](../README.md#on-macos-launchd).

## Auto-approved cards

Some drafts need no person once a project's own server has checked them (an application whose every answer came from the applicant's profile, say). Host `autoApprove` lists them as `{project, kind, url}`:

- **The host config holds the rule.** It sits in `/etc/tara-agent/` with the other settings a run can't read or change. The repo's `.tara/config.json` can't add one or point it somewhere else.
- **The project's server decides, tara-agent records.** A card proposed over `POST /items` with `autoApprove: true` and a matching rule is sent to `url` (`POST {kind, key, fields}`). Only `{approve: true}` approves it: an error, a timeout or anything else leaves it waiting. The answer's `reason` is kept on the card.
- **Only a key's first card, and only with no checks.** The first card is asked again each time it is refreshed or revised while still pending (a person supplied a missing answer, say). A key that ever had a decided or closed card (approved, failed, rejected, expired, withdrawn) and any card with a check, blocking or not, waits for a person, so a failed send never retries on its own.
- **It is a normal approval otherwise**: sealed, decided by `auto`, shown on the Approvals page and in its run's thread on the dashboard ("Auto-approved: …"), told to the project's hook, and run by its queue.
- A run can ask too (`propose_item` with `autoApprove: true`, or `POST /items`), but the project's server answers for what it would propose, so the server must say yes only to content it built (compare the fields with its own draft) and only when nothing needs a person. For a kind whose content only a run writes (a comment, say), the server can only lint it: turn that on only for content the owner is willing to let a run publish.

## Pull requests

Host `github` lets a project's runs open pull requests (`start_pull_request`, then `open_pull_request`) without ever holding a GitHub token. A private repo on GitHub Free has no branch protection, so a token a run could read would let it push to `main` with `curl`; the rules live in tara-agent instead:

- **The token stays in tara-agent.** `TARA_GITHUB_TOKEN` (in tara-agent's env file) is stripped from every run's environment along with `GITHUB_TOKEN` and `GH_TOKEN`. Git gets it through its environment, never a command line. Use a fine-grained token for the listed repos only, with **Contents** and **Pull requests** read/write, and **Actions** read-only (for `read_ci_job`, below).
- **Host config holds the repo.** `github: [{project, repo, base}]` sits in `/etc/tara-agent/`, so a run can't point it at another repo or base branch.
- **Only `<agentName>/<name>` branches.** The name is checked (lowercase letters, digits, dashes) and always prefixed, so a push can never land on `base`. Pushes are never forced: a branch that moved on GitHub is rejected, not overwritten. Nothing merges; a person does.
- **Workspaces, not the project folder.** `start_pull_request` fetches the base (or the PR's branch) into tara-agent's own bare repo under `<stateDir>/github/` and checks it out into a temp folder the run user can write. `open_pull_request` commits what changed there. The project folder (with its local, unpushed work) is never touched.
- **Nothing a run writes can run code as tara-agent.** Git runs with no system or global config, no hooks and no fsmonitor, and its config and git data are where the run user can't write. Symlinks are committed as links, never followed.
- **Refused paths**: `.github/` (a pushed branch runs its own workflows with the repo's secrets), `.env*`, key and certificate files, SSH keys, `*credentials*`, `.npmrc`. At most 200 files per commit.
- Every PR is logged (`pull request <url> (<n> files)`) and the run replies with its link.

## CI jobs

The same host `github` projects get `read_ci_job`, so a run can see why a GitHub Actions job failed without holding the token:

- **Read-only.** tara-agent only sends `GET /repos/{repo}/actions/jobs/{id}` and `GET …/jobs/{id}/logs`. There is no tool to rerun, cancel or dispatch a workflow, and the token's **Actions** permission is read-only, so GitHub would refuse those anyway.
- **Only the project's own repo.** The input is a job id or a job URL (`github.com/<repo>/actions/runs/<run>/job/<job>`, `github.com/<repo>/runs/<job>`, or its `api.github.com` URL). A URL for any other repo (or host) is refused before any request; a bare id is always looked up in the host-config repo.
- **The token goes only to `api.github.com`.** The log endpoint redirects to a short-lived signed download URL; tara-agent follows it by hand without the `Authorization` header. The token is removed from errors and from the returned log lines.
- **What the run gets**: job name, workflow, branch, commit, status and conclusion, the failed steps, the lines around the first `##[error]` and the last 300 log lines, with timestamps and ANSI codes removed (lines cut at 1000 characters). GitHub masks the repo's secrets in logs, but anything a workflow prints unmasked reaches the run, so don't echo secrets in CI.

## Chats that run as another user

Sometimes the owner wants what they ask on the dashboard to run with full access, as their own account, while jobs keep the run user's limits. Host `claude.chatRunAs` names the OS user that chats a person writes run as, instead of `claude.runAs`:

```yaml
claude:
  runAs: tara       # jobs, steps, scheduled tasks, learning turns of job sessions
  chatRunAs: owner  # what a person writes on the dashboard
```

- **Who counts as a person.** Messages from an unlocked browser (the Inbox, a session page's reply box and Edit, notes and decisions on cards) and from the `x-tara-admin` API. Jobs, steps and scheduled tasks never do, even one a chat scheduled.
- **A session moves once and stays.** When a person writes in a thread (not a job's: see below), its session moves to `chatRunAs`: a started session is copied into that user's `~/.claude` first (if the copy fails it stays with `runAs`, and the log says why). Every later turn of that session runs as that user too, including a job continuing after a decision and learning turns. agy sessions stay with `runAs`.
- **Replying in a job's thread keeps the run user.** The job's transcript holds whatever it read (web pages, messages), so a reply there runs as `runAs`, with its limits. When a step needs more, the run asks with `request_privileged`, and **Do it with full access** on that card moves the thread to `chatRunAs`. From then on the transcript, and the project folder (`.tara/system-prompt.md`, skills, code, writable by `runAs`), steer a run with more rights: keep the files Claude loads by itself (`CLAUDE.md`, `.claude/`, `.mcp.json`, `.tara/system-prompt.md`, `.git/hooks`) closed to the run user.
- **Each run's files are its user's only.** A run's system prompt and MCP config (which holds its token for tara's tools) are mode 600 with an ACL entry for the one user the run runs as (`chmod +a` on macOS, `setfacl` on Linux; the run user's group where ACLs don't work). Through the shared group, a job running as `runAs` could read a `chatRunAs` chat's token and post buttons or cards in that chat.
- **"Do it with full access."** A "run this yourself" card (`request_privileged` with a `command`) also offers this option: the decision goes back to the card's own thread as a person's message, so that run takes over as `chatRunAs`, checks the command, runs it and finishes the task.
- **Only the host config sets it.** A repo's `.tara/config.json` can't, so a run can't move itself to another user.
- **Runs use that user's own `~/.claude`** (its `CLAUDE.md`, settings and skills) with the same Claude login token. The dashboard reads transcripts from both users' folders.
- **sudo rule:** tara-agent needs `<tara-agent user> ALL=(owner) NOPASSWD: ALL`. The user must be in `runAs`'s primary group, which shares the run files (system prompt, MCP config). If either is missing chats run as `runAs`, and the log says why.
- ⚠️ **What it costs.** If `owner` can sudo, so can these runs, and so can anyone who unlocks the dashboard, plus any hostile text such a run reads. tara-agent itself can then become `owner` too. Keep the dashboard on a private network and the admin token on your own devices.

## Privileged actions

Runs have no sudo, yet some failures need root: a file a sync wrote with a tight mode, a project server that needs a restart after a code change. `request_privileged` covers them without giving Claude root:

- **A root-owned helper is the allowlist.** `deploy/tara-priv.mjs` runs only actions listed in `/etc/tara-agent/privileged.json` (root-owned; see `examples/privileged.json`): each a fixed command (absolute path, no shell) with named arguments that must match a pattern in full, never contain `..` or control characters. A path argument is checked again with its symlinks resolved, and the resolved path is what runs, so a link made inside an allowed folder can't point root elsewhere. Action scripts should still not follow links themselves (`chmod -h`, `setfacl -P`, `find -P`): a run can swap a folder for a link between the check and the action. Install a root-owned copy and allow only that path, for the tara-agent user only (never the run user):
  ```sh
  sudo install -o root -g root -m 755 deploy/tara-priv.mjs /usr/local/sbin/tara-priv
  sudo install -o root -g root -m 644 my-privileged.json /etc/tara-agent/privileged.json
  echo 'tara-agent ALL=(root) NOPASSWD: /usr/local/sbin/tara-priv' | sudo tee /etc/sudoers.d/tara-agent-priv
  sudo chmod 440 /etc/sudoers.d/tara-agent-priv && sudo visudo -c
  ```
  Then set host `privileged: {}` (the default command is `sudo -n /usr/local/sbin/tara-priv`) and restart. The helper reads its allowlist from that fixed path when it runs as root, whatever the environment says.
- **Approval by default.** An action runs only after a person approves its card (on the dashboard, with the unlock cookie from another device), the same rules as any decision. The card shows the exact command; its action and arguments are read-only, and the helper checks them again when it runs. Mark an action `auto` only when it is harmless whatever the arguments (re-applying a permission policy, reading a status).
- **Never put in the allowlist** a command that runs code the run user can change as root: a script in a repo it can write, a shell, an editor, a package manager. Restarting a service whose code the run user can edit runs its edits as that service's user, so keep such restarts behind approval (never `auto`) and read what the run changed before you approve.
- **Everything is recorded**: each root action is a card that ends done or failed with its exit code and output, and sudo logs every call.
- **Free-form commands as one user (`privileged.commandUser`).** With host `privileged.commandUser: <user>` (and `commandShell`, default `["/bin/sh", "-lc"]`), a `command` card also offers **Run as <user>**: approving it runs exactly the command the card shows, as that user (`sudo -n -H -u <user> -- <shell> <command>`, from `/`, 15 minutes at most), and the run continues with the exit code and output. The command is a read-only field, so an edit on the Approvals page can't change what runs. Nothing checks the command except you: the run that wrote it may have read hostile text (a web page, an email), so read the whole command before you tap, and pick a user with only the rights you mean to give. tara-agent needs a sudoers rule for that user (`<tara-agent user> ALL=(<user>) NOPASSWD: ALL`).
- A `request_privileged` card shows the command first, then the run's reason; both are at most 2,000 characters (checked again on `/internal`), so the card is never cut and what a tap runs is always in view. A permission prompt whose tool input is too long to show whole (over 5,000 characters) has only **Deny**.
- Without `privileged`, `request_privileged` still works with a `command`: a card asks a person to run it, and **I ran it, continue** resumes the run. Approving it runs nothing; with `claude.chatRunAs` the card can hand the work to that user instead (see "Chats that run as another user").

## Secret runs

Some work needs production secrets, like a dev server that talks to the real database or a script that changes a value in an encrypted env file. `run_with_secrets` lets a chat run start such a command without ever seeing a value:

- **An allowlist in the host config** (`secretRuns`, never in the repo, so a run can't add to it). Each project lists commands: a fixed argv (no shell unless you write one), the folder to run in (inside the repo), the names of the values it gets, and named arguments that must match a pattern in full (never `..` or control characters).
- **The values live in one file per project** (`KEY=value`, mode 600, owned by tara-agent's own user). tara-agent reads it at each start, so a changed value needs no restart. The run user can't read it.
- **Commands run as a separate user** (`secretRuns.user`), through sudo, never as the run user. The values reach the command on a pipe (fd 3), never on a command line, which `ps` shows to every user. A small `node -e` helper reads the pipe, closes it and starts the command with the values in its environment.
- **A person approves each run.** The card shows the exact command, which values it gets, and the files changed since the last commit: the command runs that code with the secrets, so read what a run changed before approving. The card also keeps a fingerprint of HEAD and every changed file's content; it is taken again on approval, and if anything changed since (this run or another one, a job, say), nothing runs. **Run it, and allow it again this session** lets the same chat thread start the same command again at once while the code stays exactly as approved (until tara-agent restarts, at most 12 hours); any change needs a new card. Each of those runs is still kept as a finished card.
- **Don't use watch mode.** A dev server that reloads on file changes would run any later edit (from any run) with the secrets. Start it without watch and restart it through a new run.
- **A value a person types** (a command with `input`): the card gets a password box on the Approvals page only (never in a thread, so the value never passes through a chat message). The value goes with the decision straight to the command as one env variable; it is not stored on the card, logged or sent back. Such a card can't be allowed for the session.
- **Output is masked.** Every value the command got, and its base64 and URL-encoded forms, shows as `[NAME]` in what the run reads back (values under 4 characters are left as they are). A command that prints a value in another form (hex, split across lines) would still leak it, so allow only commands you trust not to print secrets.
- **Chat runs only.** Scheduled jobs (and runs in a job's thread) never get the tools, and nobody can make a card of this kind by hand (`request_approval`, `propose_item` and project servers are refused).
- **Background commands** (`background: true`, a dev server) return once they started and keep running until `secret_run_stop` or tara-agent stops; one at a time per command. Others are stopped after `timeoutMinutes`, and a project's foreground commands run **one at a time**: cards approved close together wait for each other, so two commands that edit the same file or restart the same server never overlap.
- **Limits.** The command runs code from the repo, which the run user can edit: the card's changed-files list is the check. Files git ignores (build output such as `dist/`) are not in it, so have the command rebuild them from tracked sources first. The command's user can read what its command reads. Keep the secrets user out of every group that can write elsewhere, and give it only the values each command needs.

Setup (macOS or Linux):

```sh
# a user with no login shell; its home holds only caches (npm, tsx)
sudo deploy/add-service-user.sh secrets-run /var/lib/secrets-run
# sudo must keep fd 3 open (-C 4), so the tara-agent user needs closefrom_override
echo 'tara-agent ALL=(secrets-run) NOPASSWD: ALL' | sudo tee /etc/sudoers.d/tara-agent-secrets
echo 'Defaults:tara-agent closefrom_override' | sudo tee -a /etc/sudoers.d/tara-agent-secrets
sudo chmod 440 /etc/sudoers.d/tara-agent-secrets && sudo visudo -c
sudo install -d -o tara-agent -m 700 /etc/tara-agent/secrets
sudo install -o tara-agent -m 600 /dev/null /etc/tara-agent/secrets/my-shop.env   # then add KEY=value lines
```

On macOS the agent user is `_tara-agent`: use that name in the sudoers lines and in `-o`. The secrets user must be able to read the repo and run its tools (node, npm). Then add `secretRuns` to the host config (see `examples/config.yaml`) and restart.

## Vault (saved logins)

Runs sign in to websites with saved logins without ever seeing a secret (src/vault/):

- **Where secrets live.** `vault_logins` in tara.db, the password and authenticator key encrypted with AES-256-GCM under `TARA_VAULT_KEY` (root-only env file, stripped from every run's environment). Each value is bound to its login id, so a ciphertext copied to another row won't open. The key's fingerprint is stored once: with a different key the vault stops (nothing read or written) instead of overwriting. Without the key the vault, its page and its tools are off. **Back the key up**: saved logins can't be read without it.
- **How a run signs in.** `vault_sign_in` asks tara-agent, which opens **its own tab** in the project's Chrome over DevTools, types the account, password and current authenticator code there, submits, empties the fields it typed and closes the tab. The tab gets an empty virtual passkey device, so a site asking for a passkey is told "none" instead of Chrome opening a "Use a saved passkey" dialog that would block the submit; image captchas (a picture of characters) count as a captcha like the widget kinds. It never fills a form that asks for more than the account (a contact or newsletter form), and a page that only shows a "Log in" button is reported as `failed` (save the sign-in page's own address), never clicked, unless the login names that button (**Open with button**). When the site then asks for a code sent by email or SMS (no authenticator key saved), tara-agent wipes every password box in the page (shadow roots and same-origin frames too) and **hands that tab to the run** (`needs-code`, with the address after `Sign-in tab left open for you:`); the tab-ownership hook adopts it from that result, and the run types the code it read from the mail. Only after the password is sent: a code asked before it is a plain `needs-code`. The password may still live in the page's own script memory until the page reloads, which a run with `evaluate_script` could in principle dig for; accepted, since the alternative is a person typing every emailed code. A sign-in that doesn't end signed in leaves a screenshot and the page's field list (types and names, never values; shadow DOM included) in `<stateDir>/vault-debug/`, readable only by tara-agent's user and root, last 20 kept, so a person can see what the page showed. The run gets back only a status and the page's address and title (with any echo of the password removed). The tab-ownership hook keeps runs off tabs they didn't open, so a run can't read that tab or plant a script in it.
- **Where a login may be typed.** Only on https pages (http only on this machine) whose host is one of the login's `sites`, checked from the browser's own address of the tab after every step, so a redirect elsewhere stops it (`wrong-site`). Fields inside frames are not filled.
- **No retries.** A field the site asks for again after it was typed (a wrong password) ends the sign-in. After a failure the login waits 30 minutes for a person (saving a new password lifts that); more than 4 sign-ins in an hour are refused. Captchas and SMS or email codes are left to a person.
- **People only for secrets.** Adding, changing, deleting and showing a login need the unlocked browser from another device, like decisions; `GET /vault` and the page show no secret. Every sign-in, reveal and change is logged with who did it (Vault page, kept a year).
- **Limits.** The run still drives the signed-in session afterwards (that is the point), and anything a person types into a card reply (an OTP) still reaches the model.
- **Remote MCP servers** (src/vault/mcp-servers.ts). A server's bearer token is sealed with the same key, bound to its project and name (`mcp_servers` in tara.db). Unlike a password, the run's MCP client needs it: it is written into the run's own `--mcp-config` file (mode 600, or 640 to the run user's group, removed after the run), so a run can read the token of a server its project has. Give such servers the narrowest token the service offers. Only HTTP and SSE servers can be added: a dashboard form that saved a command would let anyone who can unlock the dashboard run code as the run user, so stdio servers stay in files reviewed in git. A token goes only to https addresses, or plain http on this machine, a private network or the tailnet.

## Code page

The Code page (`/code`) shows source code, so it is only as private as the dashboard: keep `http.allowFrom` to your own network and set `TARA_HTTP_TOKEN`. It serves only files git lists (never ignored ones), never `.git`, paths outside the repo or symlinks out of it, and hides `code.exclude` globs (`.env*`, keys) even when tracked. Git runs read-only (no optional locks, a private index copy, no hooks, external diff or textconv). Asking about a file starts a Claude run, so it needs the unlock cookie from another device. See [code-view.md](code-view.md).

## Pinned project settings

Runs can edit their repo, `.tara/config.json` included, and some of its settings decide what tara-agent does with its own rights: where approved items and card events go (`approvals`, `reminders`, queue URL executors), the billing and permission mode runs get, which file it reads as the system prompt, what it proxies (`dashboardUrl`). Host `trusted` pins them per repo path, in `/etc/tara-agent/` where runs can't write:

- For a listed project, those keys come from the host entry only; whatever the repo says is ignored (and the Health page lists the keys the repo tried to change). A key the entry leaves out is unset, not taken from the repo.
- It is keyed by repo path, so renaming the project in its config doesn't get around it.
- `executorUrls` lists the only URLs its queues may send approved items to; a `queues.json` naming another URL fails to load (its items wait) instead of sending.
- Changes apply at the next restart (project config isn't hot-reloaded).
- Keep a pinned key in one place: the host entry. A copy in the repo's config is ignored and only drifts (the Health page lists keys the repo sets to something else, including keys the entry leaves unset).

## Project tabs

`/app/<name>/…` proxies to the project's `dashboardUrl`, so a project app shown as tabs is as private as the dashboard: it needs `http.allowFrom` and `TARA_HTTP_TOKEN` like every page. Only projects with `tabs` are proxied, and only to their configured origin (a path like `//other.host/` is refused). tara-agent's bearer token and its `x-tara-admin`/`x-tara-run` headers are never forwarded. The app's server never receives `tara_token` or the `tara_admin` unlock cookie. Without `http.appPort`, its pages run on tara-agent's origin, so their scripts can call tara-agent with your browser's cookies just like tara-agent's own pages; a run that can edit an app's pages could then approve its own cards when you open the tab. Set `http.appPort` (and `tls.appPort` over HTTPS): apps are then served only on that port, another origin, where a write to tara-agent is refused as cross-site. Without it, serve only apps you trust as much as tara-agent itself. Actions that only a person may take keep their own check in the app. The app's port can then stay closed to browsers.

## Reporting a vulnerability

Please open a private security advisory on GitHub (Security → Report a vulnerability) rather than a public issue.
