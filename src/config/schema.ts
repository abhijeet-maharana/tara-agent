import { Cron } from 'croner';
import { z } from 'zod';

/** Claude Code permission modes (`default` is the older name of `manual`). */
export const permissionModes = [
  'default',
  'manual',
  'auto',
  'dontAsk',
  'acceptEdits',
  'plan',
  'bypassPermissions',
] as const;

/** The agent CLI a run goes through: Claude Code, or Google's Antigravity CLI (`agy`). */
export const harnesses = ['claude', 'agy'] as const;

/**
 * Project settings that decide what tara-agent itself does with its own rights (where it sends approved
 * items and card events, which billing and permission mode runs get, what it proxies
 * and reads). Host `trusted` can pin them, so a run editing `.tara/config.json` can't change them.
 */
export const PINNED_PROJECT_KEYS = [
  'permissionMode',
  'billing',
  'systemPromptFile',
  'dashboardUrl',
  'healthUrl',
  'dataUrl',
  'keepTabsUrl',
  'approvals',
  'reminders',
] as const;
/** Claude Code `--effort` levels. */
export const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const effortSchema = z.enum(efforts);
export type Effort = z.infer<typeof effortSchema>;
export type Harness = (typeof harnesses)[number];

/**
 * agy permission rules (`action(target)`, e.g. `command(npx tsc)`, `write_file(/tmp)`, `mcp(server/*)`),
 * passed as session-only settings. Headless agy can't ask, so anything not allowed is denied.
 */
export const agyPermissionsSchema = z.object({
  allow: z.array(z.string().min(1)).default([]),
  deny: z.array(z.string().min(1)).default([]),
  ask: z.array(z.string().min(1)).default([]),
});
export type AgyPermissions = z.infer<typeof agyPermissionsSchema>;

/**
 * A job's own stdio MCP server, added to tara's for every session of the job (both harnesses).
 * `${VAR}` in `command`, `args` and `env` is replaced from the run's environment (`TARA_SCRATCH`,
 * `TARA_JOB_DATA`, the job's `env`). Under agy its tools are named `tara_<name>`.
 */
export const mcpServerSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});
export type McpServer = z.infer<typeof mcpServerSchema>;

/** A remote MCP server added on the Vault page, in Claude's `--mcp-config` shape. */
export interface RemoteMcpServer {
  type: 'http' | 'sse';
  url: string;
  headers?: Record<string, string>;
}

/** Any MCP server a run gets next to tara's: a job's own (stdio) or a remote one. */
export type RunMcpServer = McpServer | RemoteMcpServer;

/**
 * One step of a job: a fresh session of the job's harness and model that runs before the main prompt,
 * with the job's MCP servers but no chat tools. Its reply goes into the main prompt. What it does is
 * the `### Step: <name>` part of the job's section in its skill.
 */
export const jobStepSchema = z.object({
  name: z.string().min(1).max(80),
  /** The skill holding this step's part. Defaults to the job's first skill. */
  skill: z.string().min(1).optional(),
  /** Defaults to the job's `timeoutMinutes`. */
  timeoutMinutes: z.number().positive().optional(),
  /** Defaults to the job's `model` (same harness), e.g. a faster model for long browser steps. */
  model: z.string().min(1).optional(),
  /** Claude steps: `--effort` for this step. Defaults to the job's `effort`, then the host's. */
  effort: effortSchema.optional(),
  /** `agy` jobs: rules for this step instead of the job's `agyPermissions`. */
  agyPermissions: agyPermissionsSchema.optional(),
});
export type JobStep = z.infer<typeof jobStepSchema>;

/** A project's GitHub repo for pull requests (host `github`). */
export const githubRepoSchema = z.object({
  project: z.string().min(1),
  /** `owner/name`. */
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'repo must be "owner/name"'),
  /** The branch PRs go into. */
  base: z.string().min(1).default('main'),
});
export type GithubRepo = z.input<typeof githubRepoSchema>;

/** Disk use that turns the Health page amber by default: earlier on macOS, whose Macs often have small disks. */
const DISK_WARN_PERCENT = process.platform === 'darwin' ? 80 : 85;

/** `~/.config/tara-agent/config.yaml`: host-level settings. Never committed; secrets come from env. */
export const hostConfigSchema = z.object({
  /** What the agent calls itself: told to Claude in every run and shown on the dashboard. */
  agentName: z.string().min(1).default('tara'),
  /** Project repo paths. Each repo describes itself in `.tara/config.json`. */
  projects: z.array(z.string().min(1)).min(1),
  /** Max Claude sessions running at once on this host. */
  concurrency: z.number().int().min(1).max(16).default(8),
  claude: z
    .object({
      bin: z.string().default('claude'),
      /** Per-turn wall-clock limit for chat turns. */
      chatTimeoutMinutes: z.number().positive().default(20),
      /** Effort for every run (`--effort`) a job's own `effort` doesn't set; unset uses each model's default. */
      effort: effortSchema.optional(),
      /**
       * Run Claude and pre-run scripts as this OS user (through sudo), so they can't read tara-agent's
       * database or secrets. See docs/security.md.
       */
      runAs: z.string().optional(),
      /**
       * Project folders (as in `projects`) whose runs go as another OS user instead of `runAs`: e.g. the
       * owner's own account, for a project with full access to the machine. Lives here, not in the repo,
       * so a run can't move itself to another user. The user must be in `runAs`'s primary group (run
       * files are shared through it), and tara-agent needs a sudoers rule for it. Such a project is never
       * chosen by the Inbox's Auto. See docs/security.md "Projects that run as another user".
       */
      runAsFor: z.record(z.string(), z.string().min(1)).optional(),
      /**
       * A project (by name) where a "run this yourself" card (`request_privileged` with a `command`) can
       * carry on: the card gets a "Continue in <project>" option that starts a chat there with the card
       * and the session that raised it, so a project in `runAsFor` can run the command and finish the
       * task. See docs/security.md "Projects that run as another user".
       */
      continueIn: z.string().optional(),
    })
    .default({ bin: 'claude', chatTimeoutMinutes: 20 }),
  /**
   * Antigravity CLI, for jobs with `harness: "agy"`. Log it in once as the run user (`agy`, then
   * Google sign-in). See docs/configuration.md "agy jobs".
   */
  agy: z
    .object({
      bin: z.string().default('agy'),
    })
    .default({ bin: 'agy' }),
  /**
   * Root actions a run may ask for (`request_privileged`), through the root-owned helper
   * deploy/tara-priv.mjs. Unset = off. See docs/security.md "Privileged actions".
   */
  privileged: z
    .object({
      /** How to start the helper. */
      command: z.array(z.string().min(1)).min(1).default(['sudo', '-n', '/usr/local/sbin/tara-priv']),
      /**
       * A free-form `command` card gets "Run as <user>": approving it runs the exact command as this OS
       * user (`sudo -n -u <user>`, so tara-agent needs a sudoers rule for it) and its output goes back to
       * the run. Unset: a person runs it. See docs/security.md "Privileged actions".
       */
      commandUser: z.string().min(1).optional(),
      /** How such a command runs: the shell and its flags, the command last (e.g. `["/bin/zsh", "-lc"]`). */
      commandShell: z.array(z.string().min(1)).min(1).default(['/bin/sh', '-lc']),
    })
    .optional(),
  /**
   * Commands a chat run may start with secrets it never sees (`run_with_secrets`), such as a dev server
   * that needs a production env. The values live in `file` (readable only by tara-agent's own user);
   * each command runs as `user` with only its `keys`, after a person approves it on a card. Scheduled
   * jobs never get it. Unset = off. See docs/security.md "Secret runs".
   */
  secretRuns: z
    .object({
      /** The OS user commands run as (through sudo); not the run user. */
      user: z.string().min(1),
      /** That user's HOME (caches, npm). */
      home: z.string().min(1),
      /** Keyed by project name. */
      projects: z.record(
        z.string(),
        z.object({
          /** `KEY=value` file with the values (mode 600, tara-agent's own user). */
          file: z.string().min(1).optional(),
          commands: z.record(
            z.string().regex(/^[\w-]{1,40}$/, 'a command id: letters, digits, - and _'),
            z.object({
              description: z.string().min(1).max(200),
              /** Folder inside the repo to run in. */
              cwd: z.string().default('.'),
              /** The command and its arguments; `{name}` takes the argument `name`. */
              run: z.array(z.string().min(1)).min(1),
              /** Names of the values it gets from `file`. */
              keys: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
              /** Arguments a run may pass, each with the pattern its whole value must match. */
              args: z.record(z.string().regex(/^\w{1,30}$/), z.string().min(1)).default({}),
              /**
               * A value a person types on the card (Approvals page only), passed as env `name`. Such a
               * card is never approved for the rest of a session.
               */
              input: z
                .object({
                  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
                  label: z.string().min(1).max(80),
                })
                .optional(),
              /** Keeps running (a dev server): the tool returns once it started. */
              background: z.boolean().default(false),
              /** Foreground commands are stopped after this long. */
              timeoutMinutes: z.number().positive().max(120).default(15),
              /** Plain (not secret) env settings. */
              env: z.record(z.string(), z.string()).default({}),
            }),
          ),
        }),
      ),
    })
    .optional(),
  /**
   * Draft cards a project's own server may approve without a person. For a `kind` card of `project`
   * proposed over `POST /items` with `autoApprove: true`, tara-agent asks `url` (POST {kind, key,
   * fields} → {approve, reason}) and approves it as `auto` on a yes. Only a key's first card (also on a
   * refresh while it is still pending), and only one with no checks. Lives here, not in the repo's `.tara/config.json`, so a run can't turn it on
   * or point it at its own server. See docs/security.md "Auto-approved cards".
   */
  autoApprove: z
    .array(z.object({ project: z.string().min(1), kind: z.string().min(1), url: z.string().url() }))
    .default([]),
  /**
   * Projects whose runs may open pull requests (`start_pull_request`, `open_pull_request`) on GitHub,
   * on `<agentName>/<name>` branches into `base`. The token comes from TARA_GITHUB_TOKEN and never
   * reaches a run. Lives here, not in the repo, so a run can't point it at another repo or branch.
   * See docs/security.md "Pull requests".
   */
  github: z.array(githubRepoSchema).default([]),
  /**
   * Settings of a project that only the host config may set, keyed by the project's repo path (as listed
   * in `projects`). Runs can edit `.tara/config.json`, so for a project listed here the keys in
   * `PINNED_PROJECT_KEYS` come from this entry only: the repo's own values for them are ignored (and shown
   * on the Health page when they differ). `executorUrls`: the only URLs its queues may send approved items
   * to. See docs/security.md "Pinned project settings".
   */
  trusted: z
    .record(
      z.string(),
      z
        .object({ executorUrls: z.array(z.string().url()).default([]) })
        .catchall(z.unknown())
        .superRefine((entry, ctx) => {
          for (const key of Object.keys(entry))
            if (key !== 'executorUrls' && !(PINNED_PROJECT_KEYS as readonly string[]).includes(key))
              ctx.addIssue({ code: 'custom', path: [key], message: `"${key}" can't be pinned` });
        }),
    )
    .default({}),
  /** Where the SQLite state lives. Defaults to `~/.local/state/tara-agent`. */
  stateDir: z.string().optional(),
  /** Days after its last use that a session's scratch folder (`TARA_SCRATCH`) is deleted. */
  scratchDays: z.number().min(1).default(3),
  /**
   * Days of history kept in the state database: runs, slot claims and sessions not used since are
   * deleted daily (each job's latest run stays). Finished approval cards are kept 60 days.
   */
  retentionDays: z.number().int().min(14).default(90),
  /**
   * Daily copies of the state database, checked after writing. `dir` defaults to `<stateDir>/backups`;
   * point it at another disk (or a folder another machine copies off) so a failing disk doesn't take
   * the copies with it. `keep` is how many days of copies stay.
   */
  backup: z
    .object({
      dir: z.string().optional(),
      keep: z.number().int().min(1).default(7),
      /**
       * The off-site backup (deploy/backup/tara-backup.mjs): the status file it writes. Shows as the
       * "Off-site backup" and "Restore test" checks on the Health page. Unset = no such checks.
       */
      offsite: z
        .object({
          statusFile: z.string(),
          maxAgeHours: z.number().positive().default(30),
          restoreTestDays: z.number().positive().default(35),
        })
        .optional(),
    })
    .default({ keep: 7 }),
  /**
   * Speech-to-text for the dashboard's mic buttons (`POST /voice`): an OpenAI-compatible chat
   * completions URL whose models take audio (e.g. Gemini), tried in order. The key comes from
   * TARA_VOICE_API_KEY. Unset: no mic.
   */
  voice: z
    .object({
      url: z.string().url(),
      models: z.array(z.string().min(1)).min(1),
    })
    .optional(),
  /**
   * "Auto" project for a new chat on the Inbox: a small fast model (OpenAI-compatible chat completions
   * URL, models tried in order) picks the project from the message. The key comes from
   * TARA_PICKER_API_KEY. Unset: no "Auto", the owner picks the project.
   */
  picker: z
    .object({
      url: z.string().url(),
      models: z.array(z.string().min(1)).min(1),
    })
    .optional(),
  /**
   * The shared browsers runs drive (Chrome with remote debugging), one per Chrome instance, e.g. one
   * per signed-in identity. Runs share them without locks: each opens and closes its own tabs, and
   * every 5 minutes tara closes stale ones (`staleMinutes`; see runner/browser-tabs.ts).
   */
  browsers: z
    .array(
      z.object({
        /** The browser's name on the Browsers page (also a job lock in older jobs files). */
        lock: z.string().min(1),
        /** Chrome's DevTools address, as in the Chrome MCP server's `--browserUrl`. */
        cdpUrl: z.string().url(),
        /** false: never close stale tabs in this browser. */
        closeTabs: z.boolean().default(true),
        /**
         * A tab open this long, since before every conversation still going in this browser, is closed.
         * A chat thread counts as going while a turn runs and for this long after its last turn.
         */
        staleMinutes: z.number().positive().default(30),
      }),
    )
    .refine((b) => new Set(b.map((x) => x.lock)).size === b.length, {
      message: 'each browser needs its own lock',
    })
    .default([{ lock: 'chrome', cdpUrl: 'http://127.0.0.1:9222', closeTabs: true, staleMinutes: 30 }]),
  /** Saved website logins (src/vault/). */
  vault: z
    .object({
      /**
       * After a failed sign-in, how long a login waits for a person before runs may try it again (a
       * second wrong password can lock the account). 0 turns the wait off, e.g. while testing a site.
       */
      retryAfterFailureMinutes: z.number().min(0).max(1440).default(30),
      /** Sign-ins one login may make in an hour; more means something keeps signing it out. */
      maxSignInsPerHour: z.number().int().min(1).max(100).default(4),
    })
    .default({ retryAfterFailureMinutes: 30, maxSignInsPerHour: 4 }),
  /**
   * The dashboard's address as the owner opens it, for links to runs (e.g. in pull requests).
   * Unset: `http://<this machine's name>:<http.port>` (e.g. http://desk:4000 over Tailscale).
   */
  dashboardUrl: z.string().url().optional(),
  /** Minimum gap between edits of the live status message. */
  statusIntervalSeconds: z.number().min(1).default(5),
  /** Max scheduled jobs running at once (separate from chat). */
  jobConcurrency: z.number().int().min(1).max(8).default(1),
  /** After downtime, run a job's most recent missed slot if it is at most this old. 0 disables catch-up. */
  catchUpHours: z.number().min(0).default(6),
  /** Default timezone for job schedules and the times shown. Defaults to the host's. */
  timezone: z.string().default(Intl.DateTimeFormat().resolvedOptions().timeZone),
  /** Local control API (jobs, runs, health). Set TARA_HTTP_TOKEN to require a bearer token. */
  http: z
    .object({
      enabled: z.boolean().default(true),
      bind: z.string().default('127.0.0.1'),
      port: z.number().int().min(1).max(65535).default(4100),
      /**
       * CIDR ranges allowed to connect. Transcripts hold everything Claude saw, so when binding beyond
       * localhost keep this to trusted networks, e.g. ["127.0.0.0/8", "::1/128", "100.64.0.0/10"] (Tailscale).
       */
      allowFrom: z.array(z.string()).default(['127.0.0.0/8', '::1/128']),
      /**
       * Extra host names the dashboard is opened by, when bound beyond localhost. IP addresses,
       * `localhost`, one-word names (`desk`), Tailscale names (`*.ts.net`) and the host of
       * `dashboardUrl` are always accepted; any other name in a request's Host is refused, which stops
       * DNS-rebinding pages from reaching the API.
       */
      hosts: z.array(z.string().min(1)).default([]),
      /**
       * Accept chat and decisions from this machine too, to try tara-agent on one computer. Off by
       * default: with it on, a Claude run as the same user can approve its own drafts. Never on a host
       * with approval queues that send anything.
       */
      decisionsFromLocal: z.boolean().default(false),
      /** Pass requests for paths tara-agent doesn't serve to this URL (e.g. the port's previous owner). */
      fallback: z.string().url().optional(),
      /**
       * Also serve HTTPS on this port, e.g. with a Tailscale certificate (`tailscale cert`). Plain HTTP
       * on `port` stays as it is.
       */
      tls: z
        .object({
          port: z.number().int().min(1).max(65535).default(4443),
          cert: z.string().min(1),
          key: z.string().min(1),
          /** HTTPS twin of `appPort`, for the dashboard opened over HTTPS. */
          appPort: z.number().int().min(1).max(65535).optional(),
        })
        .optional(),
      /**
       * Serve project apps shown as tabs (`/app/<name>/…`) on this port instead of the dashboard's own:
       * another origin, so a run that edits an app's pages can't use your unlocked browser to decide its
       * own cards. Unset: same origin as the dashboard (older behaviour).
       */
      appPort: z.number().int().min(1).max(65535).optional(),
      /**
       * Quiet hours in the glance (`GET /glance`), local `HH:MM`: desk panels such as the macOS desk
       * widget hold their notifications then. Default 23:00–07:00.
       */
      quietHours: z
        .object({
          from: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM'),
          to: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM'),
        })
        .optional(),
    })
    .default({
      enabled: true,
      bind: '127.0.0.1',
      port: 4100,
      allowFrom: ['127.0.0.0/8', '::1/128'],
      hosts: [],
      decisionsFromLocal: false,
    }),
  /**
   * The Code page: each repo's files and uncommitted changes, read-only. Without `repos`, the
   * projects are shown. See docs/code-view.md.
   */
  code: z
    .object({
      enabled: z.boolean().default(true),
      repos: z
        .array(
          z.object({
            path: z.string().min(1),
            /** Where its git data is, when not `<path>/.git` (e.g. a one-way copy from another machine). */
            gitDir: z.string().min(1).optional(),
            /** How the page names it. Defaults to the project's title, else the folder name. */
            title: z.string().min(1).max(40).optional(),
            /** Project whose channel "Ask" posts to, for a repo that isn't a project. */
            askIn: z.string().optional(),
          }),
        )
        .optional(),
      /** Never listed, shown or diffed (git pathspec globs). */
      exclude: z.array(z.string().min(1)).default(['**/.env*', '**/*.pem', '**/*.key']),
    })
    .default({ enabled: true, exclude: ['**/.env*', '**/*.pem', '**/*.key'] }),
  /**
   * What needs you (`GET /attention`): approvals, permission prompts, failing jobs, uncommitted work,
   * and your GitHub PRs.
   */
  attention: z
    .object({
      /** Your open PRs and review requests through the `gh` CLI, logged in as the user tara-agent runs as. */
      github: z.boolean().default(true),
      /** Failing jobs that may interrupt you. None (the default): nothing ever does. */
      urgent: z
        .array(
          z
            .object({
              /** A job that failed this many times in a row. */
              consecutiveFailures: z.number().int().min(1).optional(),
              /** This job failing, as `project/jobId`. */
              job: z
                .string()
                .regex(/^[^/]+\/[^/]+$/, 'Use "project/jobId"')
                .optional(),
            })
            .refine(
              (r) => r.consecutiveFailures !== undefined || r.job !== undefined,
              'Set consecutiveFailures or job',
            ),
        )
        .default([]),
    })
    .default({ github: true, urgent: [] }),
  /**
   * Web Push for the dashboard installed as an app (src/web/push.ts): a notification for each new
   * `urgent` item of `/attention`, held during `http.quietHours`. Needs the dashboard over HTTPS
   * (`http.tls`). The VAPID keys are made on first start, in `<stateDir>/vapid.json`. Unset: off.
   */
  push: z
    .object({
      /** Who sends, for the push services (Apple's needs it): `mailto:you@example.com` or an `https:` URL. */
      subject: z
        .string()
        .regex(/^(mailto:\S+@\S+|https:\/\/\S+)$/, 'Use mailto:<address> or an https:// URL'),
      /**
       * Unread replies and job results (src/http/unread.ts), as one notification that replaces the last:
       * `all` pushes a chat's reply soon after it is done (not when its page is open) and job results at
       * most every `unreadEveryMinutes`; `chats` pushes replies only; `off` none. The app icon's count
       * shows them either way.
       */
      unread: z.enum(['all', 'chats', 'off']).default('all'),
      unreadEveryMinutes: z.number().int().min(15).default(120),
    })
    .optional(),
  /**
   * The Health page (`/health` in a browser): tara-agent's own checks, every project's jobs, and each
   * project's `healthUrl`, checked every `intervalMinutes`. Red checks show on the Inbox (`/attention`).
   */
  health: z
    .object({
      enabled: z.boolean().default(true),
      intervalMinutes: z.number().min(1).max(60).default(5),
      /** A run going this long is reported as stuck. */
      stuckMinutes: z.number().positive().default(180),
      /** A job failing this many times in a row is red (once is amber). */
      failingAfter: z.number().int().min(1).default(3),
      /** Disk use (state folder's disk) that turns amber and red, in percent. */
      diskWarnPercent: z.number().min(1).max(100).default(DISK_WARN_PERCENT),
      diskBadPercent: z.number().min(1).max(100).default(95),
      /**
       * Services whose warnings and errors the Logs view shows next to tara-agent's own (e.g. the
       * projects' dashboard services). Linux: systemd units, from the journal (tara-agent's user needs
       * group `systemd-journal`). macOS: launchd labels, read from `<logDir>/<label>.log`.
       */
      logUnits: z.array(z.string().min(1)).default([]),
      /** macOS only: the folder of the services' log files (their plists' StandardOutPath). */
      logDir: z.string().min(1).default('/Library/Logs/tara-agent'),
    })
    .default({
      enabled: true,
      intervalMinutes: 5,
      stuckMinutes: 180,
      failingAfter: 3,
      diskWarnPercent: DISK_WARN_PERCENT,
      diskBadPercent: 95,
      logUnits: [],
      logDir: '/Library/Logs/tara-agent',
    }),
});

const selfImproveSchema = z.enum(['always', 'trouble', 'off']);
export type SelfImprove = z.infer<typeof selfImproveSchema>;

/** `<repo>/.tara/config.json`: committed in the project repo. */
export const projectConfigSchema = z.object({
  name: z
    .string()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase letters, digits and dashes'),
  /** How the dashboard names the project ("Online Shop" for `shop`). Defaults to `name`. */
  title: z.string().min(1).max(40).optional(),
  /** What the project covers, one line: helps "Auto" on the Inbox pick it for a new chat. */
  about: z.string().min(1).max(300).optional(),
  permissionMode: z.enum(permissionModes).default('default'),
  chatModel: z.string().min(1).default('sonnet'),
  /** Tools allowed without asking, in Claude Code `--allowedTools` syntax. */
  allowedTools: z.array(z.string()).default([]),
  /** Extra system prompt appended to every session, relative to the repo root. */
  systemPromptFile: z.string().optional(),
  /** `api` runs the CLI with ANTHROPIC_API_KEY instead of the host's Claude login. */
  billing: z.enum(['subscription', 'api']).default('subscription'),
  /**
   * The project's own web dashboard, if it has one. Without `tabs` the sidebar links to it. With `tabs`
   * it is the app's origin as tara-agent reaches it (e.g. http://127.0.0.1:4001), and its pages show
   * inside tara-agent's dashboard (see docs/dashboard-look.md).
   */
  dashboardUrl: z.string().url().optional(),
  /**
   * The project's own health checks for the Health page: GET → `{checks: [{name, ok, warn?, detail,
   * group?, link?}]}` (or just the list). Without it, a `dashboardUrl` is only checked for an answer.
   */
  healthUrl: z.string().url().optional(),
  /**
   * The project's data API (`@tara-agent/kit` `DataApi`, e.g. `http://127.0.0.1:4002/api/db`): its own
   * database's tables, rows and read-only SQL, shown on the dashboard's Data tab.
   */
  dataUrl: z.string().url().optional(),
  /**
   * Pages of the project's app (`dashboardUrl`) listed in tara-agent's sidebar, in order. Each opens at
   * `/p/<name><path>`, with the app proxied from `/app/<name>/`. The first is the project's landing page.
   */
  tabs: z
    .array(
      z.object({
        path: z.string().regex(/^\/[^\s]*$/, 'an app path starting with /'),
        label: z.string().min(1).max(30),
        icon: z.string().max(8).optional(),
      }),
    )
    .optional(),
  /**
   * Tabs to leave open when a job's browser tabs are closed (host `browsers[].closeTabs`): GET → a JSON
   * list of `{url}` or URL strings (bare or under `result`), matched without query or fragment. For a
   * page a person must finish, such as a form stopped at a captcha. If it doesn't answer, the run's
   * tabs are left open.
   */
  keepTabsUrl: z.string().url().optional(),
  /**
   * How words of a skill name are written in its job's name (`Run <name>`): a skill name's dash-separated
   * words are capitalised unless listed here, e.g. `{"linkedin": "LinkedIn", "sla": "SLA"}`.
   */
  words: z.record(z.string().regex(/^[a-z0-9]+$/), z.string().min(1)).optional(),
  /** Reminders (set by Claude with `set_reminder`, or the local API). */
  reminders: z
    .object({
      /**
       * Where a reminder set with `notify` is also sent: POST {id, text}. E.g. the project's own endpoint
       * that posts to a WhatsApp group. Without it, reminders come as push notifications (host `push`).
       */
      hookUrl: z.string().url().optional(),
      /** What the hook sends to, as the Reminders page names it (e.g. "Ops WhatsApp"). Default "hook". */
      label: z.string().min(1).max(30).optional(),
    })
    .optional(),
  /** Approval items (the Approvals page). */
  approvals: z
    .object({
      /**
       * Checks the project's own rules (lengths, banned words…) on every proposed or edited item:
       * POST {kind, key, fields} → {checks: [{text, blocking}]}. A blocking check stops approval.
       */
      validateUrl: z.string().url().optional(),
      /**
       * Told when an item of this project is decided or finished: POST {event, item}, signed with
       * APPROVAL_SEAL_KEY (HMAC-SHA256 of the body in `x-tara-signature`).
       */
      hookUrl: z.string().url().optional(),
      /** Pending items expire after this many days (default 7). */
      expireDays: z.number().positive().optional(),
    })
    .optional(),
  /**
   * Learning turns: resume a finished run's session once and let Claude fix the skill or instruction
   * file it followed. `always` (default, also `true`): after every run that used a tool; a clean run
   * gets a short look back, a run with trouble the list of what went wrong. `trouble`: only after a run
   * that failed, errored, timed out or had several tool errors. `off` (also `false`): never.
   */
  selfImprove: selfImproveSchema.default('always'),
  /**
   * Parent folder of the per-session scratch folders (`TARA_SCRATCH`), relative to the repo. Keep it
   * out of git. Defaults to `<stateDir>/scratch/<name>`.
   */
  scratchDir: z.string().optional(),
  /** Parent folder of the per-job data folders (`TARA_JOB_DATA`), relative to the repo. Defaults to `<stateDir>/job-data/<name>`. */
  jobDataDir: z.string().optional(),
});

const jobIdPattern = /^[a-z0-9][a-z0-9-]*$/;

/** A cron expression croner accepts; checked when the file loads, not when it first fires. */
const cronString = z.string().refine(
  (expr) => {
    try {
      new Cron(expr, { paused: true }).stop();
      return true;
    } catch {
      return false;
    }
  },
  { message: 'not a valid cron expression' },
);

/** An IANA timezone the runtime knows. */
const timeZoneString = z.string().refine(
  (tz) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  },
  { message: 'not a known timezone' },
);

/**
 * One scheduled job in `<repo>/.tara/jobs.json`, as tara uses it. The file writes a job as
 * `{"skill": "<name>", "cron": …}`: one skill, which is also its id, and its name is the skill's words
 * capitalised (`loadJobs`). The older form (`id`, `name`, `skills`, `locks`) is still read.
 */
export const jobSchema = z
  .object({
    id: z.string().regex(jobIdPattern, 'lowercase letters, digits and dashes'),
    name: z.string().min(1),
    /**
     * Cron expression (5 or 6 fields). Leave it out for a job that runs only when a queue hands it
     * approved items (`.tara/queues.json`) or when started by hand.
     */
    cron: z.string().min(1).optional(),
    /** IANA timezone for `cron`. Defaults to the file's `tz`, then the host timezone. */
    tz: z.string().optional(),
    /** Typical run time, for schedule planning tools (overlap checks, calendars). tara doesn't use it. */
    durationMinutes: z.number().positive().optional(),
    /**
     * Skills the job loads first (at least one). The first one holds the job's instructions: its
     * `## Job: <id>` section, with the scripts to run first (`### Before you start`) and a
     * `### Step: <name>` part per step.
     */
    skills: z.array(z.string()).default([]),
    /** The CLI the job runs on. `agy` jobs need an agy `model` (`agy models` lists them). */
    harness: z.enum(harnesses).default('claude'),
    model: z.string().min(1).default('sonnet'),
    /**
     * Claude jobs: `--effort` for the run, its steps, learning turn and thread replies, e.g. `max` for a
     * tax filing and `low` for a short summary. Defaults to the host `claude.effort`.
     */
    effort: effortSchema.optional(),
    /**
     * `agy` jobs only: allow/deny rules for this job. Without them the project's permission mode
     * applies (`bypassPermissions` skips agy's checks, any other mode allows only tara's own tools).
     */
    agyPermissions: agyPermissionsSchema.optional(),
    /**
     * When a card of the run is approved, carry on in a fresh session on this harness and model instead
     * of the run's own, e.g. an `agy` job that reports findings and leaves approved fixes to Claude. That
     * session gets the card, the decision and the job's instructions (its skill section); later decisions and thread replies stay
     * on it. A declined card (Skip, Reject, …) runs no model at all.
     */
    handoff: z.object({ harness: z.enum(harnesses), model: z.string().min(1) }).optional(),
    /**
     * When the job's harness is out of quota or capacity (e.g. agy's `RESOURCE_EXHAUSTED` or
     * `503 UNAVAILABLE`), rerun that session on this harness and model instead, and keep the rest of the
     * run there. Only fresh sessions fall back: a reply that continues a conversation stays on its CLI.
     */
    fallback: z.object({ harness: z.enum(harnesses), model: z.string().min(1) }).optional(),
    /** The job's own MCP servers, by name (not `tara`). */
    mcpServers: z
      .record(z.string().regex(/^[a-z0-9_-]+$/, 'lowercase letters, digits, _ and -'), mcpServerSchema)
      .refine((m) => !('tara' in m), { message: '"tara" is tara-agent\'s own server' })
      .optional(),
    /** Sessions run one after the other before the main prompt, e.g. one per part of a long check. */
    steps: z.array(jobStepSchema).default([]),
    /** Named locks held for the whole run, e.g. ["chrome"] for jobs that drive the shared browser. */
    locks: z.array(z.string()).default([]),
    timeoutMinutes: z.number().positive().default(30),
    /**
     * The whole run's time, steps included: each session gets its own `timeoutMinutes` but no more than
     * what is left of this (the main session at least 5 minutes, to report). Default: twice
     * `timeoutMinutes` for a job with steps, else `timeoutMinutes`.
     */
    runTimeoutMinutes: z.number().positive().optional(),
    /**
     * A scheduled run that waited longer than this for a job slot or its locks is skipped instead of
     * starting late (e.g. a morning report). Unset: it always runs.
     */
    maxWaitMinutes: z.number().positive().optional(),
    /** Run the most recent missed slot after downtime (see host `catchUpHours`). */
    catchUp: z.boolean().default(true),
    /** Overrides the project's `selfImprove` for this job, e.g. `trouble` for a job that runs every few minutes. */
    selfImprove: selfImproveSchema.optional(),
    /** Extra environment for the CLI (and the scripts it runs). `~/` is expanded. */
    env: z.record(z.string(), z.string()).default({}),
    allowedTools: z.array(z.string()).optional(),
    enabled: z.boolean().default(true),
    /**
     * A command tara-agent runs (`sh -c`, in the repo, as the run user, with the job's environment)
     * before a scheduled, catch-up or Run now run starts the model. Exit 0 with no output (or only one
     * line starting `Skipping`, the reason): nothing to do, the run ends `skipped` without a model
     * session (and without a thread when scheduled). It gets the job's `timeoutMinutes`.
     * Any output, or a non-zero exit, starts the run as usual with what it printed in the prompt
     * (`## Gate output`), so the skill works from it instead of running the check again.
     */
    gate: z.string().min(1).optional(),
    /**
     * Services the job needs, as URLs that must answer (any status below 500) before a run starts,
     * e.g. a browser's `http://127.0.0.1:9222/json/version` or a project server's `/health`. When one
     * doesn't, the run ends `blocked` without a model session (a Health check turns red), and a
     * queue's items go back to wait for the next try.
     */
    requires: z.array(z.string().url()).optional(),
    /**
     * Claude jobs: stop a run that has spent this many US dollars (`--max-budget-usd`; checked between
     * turns, so a run may go a little over). The run ends `over-budget`. A guard against a runaway
     * run, not a quota: unset, nothing is limited.
     */
    budgetUsd: z.number().positive().optional(),
  })
  .refine((j) => j.skills.length > 0, {
    message: 'a job needs a skill: its instructions are the skill\'s "## Job: <id>" section',
    path: ['skills'],
  })
  .refine((j) => !j.fallback || j.fallback.harness !== j.harness, {
    message: "a fallback needs another harness than the job's own",
    path: ['fallback'],
  });

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');
const days = z
  .string()
  .regex(
    /^(mon|tue|wed|thu|fri|sat|sun)(-(mon|tue|wed|thu|fri|sat|sun))?(,(mon|tue|wed|thu|fri|sat|sun)(-(mon|tue|wed|thu|fri|sat|sun))?)*$/,
    'e.g. "mon-fri" or "tue,thu"',
  );

/** A time window approved items may run in, in its own timezone (e.g. the recipient's morning). */
export const queueWindowSchema = z.object({
  tz: z.string().optional(),
  days: days.default('mon-sun'),
  from: hhmm,
  to: hhmm,
});

/** One queue in `<repo>/.tara/queues.json`: how approved items of a kind run, one at a time. */
export const queueSchema = z
  .object({
    /**
     * Who runs the items: a job (gets them in its prompt), a URL (gets a POST per item, sealed), or
     * `external`: the project's own server runs them on its own schedule and reports each one
     * (`POST /items/<id>/report`); tara-agent never starts them.
     */
    executor: z.union([
      z.object({ job: z.string().regex(jobIdPattern) }),
      // The job that runs a skill is named after it: `{skill}` is the same as `{job}`.
      z.object({ skill: z.string().regex(jobIdPattern) }).transform(({ skill }) => ({ job: skill })),
      z.object({ url: z.string().url() }),
      z.object({ external: z.literal(true) }),
    ]),
    /** Items given to one job run. */
    batch: z.number().int().positive().default(1),
    /** Items run only while their window (the item's `window`, or any) is open. */
    windows: z.record(z.string(), queueWindowSchema).optional(),
    /** Instead of windows: one batch per cron slot. */
    slots: cronString.optional(),
    /** With slots: take turns between these kinds (oldest approval first within a kind). */
    alternate: z.array(z.string()).optional(),
    /**
     * Instead of slots or windows: run only in the slots of this other queue that it leaves empty
     * (nothing of its own due), e.g. extra posts that go out only when no main post is waiting.
     */
    fills: z.string().regex(jobIdPattern).optional(),
    caps: z
      .object({
        perDay: z.number().int().positive().optional(),
        perWeek: z.number().int().positive().optional(),
      })
      .default({}),
    /** A person sets the order of its approved items on the Queue page (otherwise oldest approval first). */
    reorder: z.boolean().optional(),
    /** Minutes between two runs of this queue. */
    gapMinutes: z.number().nonnegative().default(0),
    /** Timezone for slots, window defaults and the cap day. Defaults to the jobs file `tz`, then the host. */
    tz: timeZoneString.optional(),
  })
  .refine((q) => !(q.windows && q.slots), { message: 'use windows or slots, not both' })
  .refine((q) => !(q.fills && (q.windows || q.slots)), {
    message: 'a queue that fills another has no windows or slots',
  });

export const queuesFileSchema = z
  .object({ queues: z.record(z.string().regex(jobIdPattern), queueSchema) })
  .superRefine(({ queues }, ctx) => {
    for (const [name, q] of Object.entries(queues))
      if (q.fills && !queues[q.fills]?.slots)
        ctx.addIssue({
          code: 'custom',
          path: ['queues', name, 'fills'],
          message: `"${q.fills}" is not a queue with slots`,
        });
  });

export type QueueWindow = z.infer<typeof queueWindowSchema>;
export type QueueConfig = z.infer<typeof queueSchema>;

/** `<repo>/.tara/jobs.json`. */
/**
 * Values every job in the file gets unless it sets its own, so a key most jobs share is written once.
 * A job overrides one by setting it (`"locks": []` for a job that doesn't need the shared lock).
 */
export const jobDefaultsSchema = z
  .object({
    harness: z.enum(harnesses),
    model: z.string().min(1),
    effort: effortSchema,
    locks: z.array(z.string()),
    timeoutMinutes: z.number().positive(),
  })
  .partial()
  .strict();

const jobsArraySchema = z.array(jobSchema).superRefine((jobs, ctx) => {
  const seen = new Set<string>();
  for (const [i, j] of jobs.entries()) {
    if (seen.has(j.id))
      ctx.addIssue({ code: 'custom', path: [i, 'id'], message: `duplicate job id "${j.id}"` });
    seen.add(j.id);
  }
});

/**
 * A skill's job name: its dash-separated words capitalised, or as `words` writes them
 * (`invoice-sender` → "Invoice Sender", `linkedin` → "LinkedIn" with that word).
 */
export function skillJobName(skill: string, words: Record<string, string> = {}): string {
  return skill
    .split('-')
    .filter(Boolean)
    .map((w) => words[w] ?? w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** Keys a `{"skill": …}` job doesn't take: the skill is its id, name and only skill, and runs hold no locks. */
const SKILL_JOB_DERIVED = ['id', 'name', 'skills', 'locks'] as const;

/** `<repo>/.tara/jobs.json`; `words` names its `{"skill": …}` jobs (project config `words`). */
export const jobsFileSchemaFor = (words: Record<string, string> = {}) =>
  z
    .object({
      /** IANA timezone for every job's `cron` that doesn't set its own `tz`. Defaults to the host timezone. */
      tz: z.string().optional(),
      /** Environment shared by every job in this repo. `~/` is expanded. */
      env: z.record(z.string(), z.string()).default({}),
      defaults: jobDefaultsSchema.default({}),
      jobs: z.array(z.record(z.string(), z.unknown())),
    })
    .transform((file, ctx) => {
      const raw = file.jobs.map((job, i) => {
        if (!('skill' in job)) return { ...file.defaults, ...job };
        for (const key of SKILL_JOB_DERIVED)
          if (key in job)
            ctx.addIssue({
              code: 'custom',
              path: ['jobs', i, key],
              message: `a job with "skill" has no "${key}": its skill is its id and name, and runs hold no locks`,
            });
        const { skill, ...rest } = job;
        const { locks: _none, ...defaults } = file.defaults;
        if (typeof skill !== 'string') return { ...defaults, ...rest };
        return { ...defaults, ...rest, id: skill, name: skillJobName(skill, words), skills: [skill] };
      });
      // Applied before each job is parsed, so the job's own value (even `[]`) wins and errors point at the job.
      const jobs = jobsArraySchema.safeParse(raw);
      if (!jobs.success) {
        for (const issue of jobs.error.issues) ctx.addIssue({ ...issue, path: ['jobs', ...issue.path] });
        return z.NEVER;
      }
      const { defaults: _applied, ...rest } = file;
      return { ...rest, jobs: jobs.data };
    });

export const jobsFileSchema = jobsFileSchemaFor();

export type HostConfig = z.infer<typeof hostConfigSchema>;
export type JobConfig = z.infer<typeof jobSchema>;
export type JobsFile = z.infer<ReturnType<typeof jobsFileSchemaFor>>;
export type ProjectConfig = z.infer<typeof projectConfigSchema>;
export type PermissionMode = (typeof permissionModes)[number];

export interface Project {
  dir: string;
  config: ProjectConfig;
  /** Contents of `systemPromptFile`, if set. */
  systemPrompt?: string;
  /** Pinned by the host config (`trusted`): the URLs its queues may send to. */
  trusted?: { executorUrls: string[] };
  /** Pinned keys the repo's config set to something else (ignored), for the Health page. */
  pinDrift?: string[];
  /** The OS user its runs go as instead of `claude.runAs`, from host `claude.runAsFor`. */
  runAs?: string;
}

/** A job with its project and fully merged environment. */
export interface ScheduledJob {
  project: Project;
  job: JobConfig;
  env: Record<string, string>;
  /** What its "Run <name>" messages say (`runName`): the job's name unless another job shares it. */
  runName?: string;
}
