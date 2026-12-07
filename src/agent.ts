import { execFileSync } from 'node:child_process';
import type { Server } from 'node:http';
import { homedir, hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { Approvals } from './approvals/approvals.js';
import { Bridge } from './bridge/bridge.js';
import { codeReaders } from './code/repo.js';
import { DEFAULT_HOST_CONFIG, expandHome, loadHostConfig, loadProjects } from './config/load.js';
import { CiJobs } from './github/actions.js';
import { PullRequests } from './github/pull-requests.js';
import {
  agentChecks,
  healthSources,
  internetProbe,
  jobChecks,
  machine,
  oversizedSkills,
} from './health/checks.js';
import { claudeLoginReader } from './health/claude-login.js';
import { readLogFiles } from './health/journal.js';
import { HealthMonitor, problemChecks } from './health/monitor.js';
import { Observability } from './health/observability.js';
import { readOffsiteStatus } from './health/offsite.js';
import { type AttentionSources, gatherAttention, githubPullRequests } from './http/attention.js';
import { probeBrowser, projectBrowser } from './http/browser-usage.js';
import { startHttpServer } from './http/server.js';
import { transcriptPath } from './http/transcript.js';
import { unreadItems } from './http/unread.js';
import { oversizedMemory } from './memory/memory.js';
import { Privileged } from './privileged/privileged.js';
import { Reminders } from './reminders/reminders.js';
import { Activity } from './runner/activity.js';
import { runAgy } from './runner/agy.js';
import { copySession, type RunAs, resolveChatRunAs, resolveRunAs } from './runner/as-user.js';
import { readBackground } from './runner/background.js';
import { Conversations, TabSweeper } from './runner/browser-tabs.js';
import { probeRunFiles, type Runner, runClaude } from './runner/run.js';
import { ownTempDir, scratchPath, sweepScratch, sweepTemp } from './runner/workspace.js';
import { gateRunner } from './scheduler/gate.js';
import { QueueWorker } from './scheduler/queues.js';
import { openRunThread } from './scheduler/run-trigger.js';
import { Scheduler } from './scheduler/scheduler.js';
import { SecretRuns } from './secrets/secret-runs.js';
import { type Logger, SessionManager } from './sessions/manager.js';
import { Threads } from './sessions/threads.js';
import { backupDaily } from './store/backup.js';
import { Store } from './store/store.js';
import { zonedClock } from './util/time.js';
import { McpServers } from './vault/mcp-servers.js';
import { Vault } from './vault/vault.js';
import { isWebChannel, WebChat, webChannel } from './web/chat.js';
import { CONTINUE_LABEL, cardContinuer } from './web/continue-in.js';
import { imageStore } from './web/images.js';
import { chatNamer } from './web/namer.js';
import { Notifier } from './web/notify.js';
import { chatStarter } from './web/start-chat.js';
import { transcribeAudio } from './web/voice.js';

export interface AgentOptions {
  /** The host config file (default `DEFAULT_HOST_CONFIG`). */
  configFile?: string;
  log: Logger;
  /** Where secrets and settings are read from (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Called once the state database is open (index.ts keeps warnings and errors in it). */
  onStore?: (store: Store) => void;
}

/** A running agent. `stop` ends runs and listeners; the caller closes `store` and exits. */
export interface Agent {
  store: Store;
  http?: Server;
  stop(): Promise<void>;
}

/** Checks the CLI starts, as the user runs will use (`claude.runAs`, through sudo). */
function claudeVersion(bin: string, runAs?: string): string {
  const [cmd, args] = runAs ? ['sudo', ['-n', '-u', runAs, '--', bin, '--version']] : [bin, ['--version']];
  try {
    return execFileSync(cmd as string, args as string[], { encoding: 'utf8', timeout: 15_000 }).trim();
  } catch {
    throw new Error(
      `Cannot run "${bin} --version"${runAs ? ` as ${runAs} (check the sudoers rule)` : ''}. Install Claude Code and log in as ${runAs ?? 'this user'}.`,
    );
  }
}

export function loadAll(configFlag: string | undefined, onBroken?: (dir: string, err: Error) => void) {
  const host = loadHostConfig(path.resolve(expandHome(configFlag ?? DEFAULT_HOST_CONFIG)));
  const projects = loadProjects(host, onBroken);
  return { host, projects };
}

/**
 * Starts everything `tara-agent` runs: the HTTP server and dashboard, the scheduler, queues,
 * reminders, health checks and the housekeeping timers.
 */
export async function startAgent(opts: AgentOptions): Promise<Agent> {
  const { log } = opts;
  const env = opts.env ?? process.env;
  // Housekeeping timers, cleared by `stop`.
  const timers: NodeJS.Timeout[] = [];
  const every = (fn: () => void, ms: number) => void timers.push(setInterval(fn, ms).unref());
  // A project whose config doesn't load is left out (and shown on the Health page); the rest run.
  const skipped: Array<{ dir: string; message: string }> = [];
  // The latest daily copy of the database (set further down), for the Health page.
  let backupState: { day?: string; error?: string } = {};
  const { host, projects } = loadAll(opts.configFile, (dir, err) => {
    skipped.push({ dir, message: err.message });
    log.error(`Project ${dir} left out: ${err.message}`);
  });
  if (!projects.length) throw new Error('No project config loaded; see the errors above');
  for (const p of projects)
    if (p.pinDrift)
      log.warn(
        `Project ${p.config.name}: .tara/config.json changes pinned ${p.pinDrift.join(', ')}; host trusted wins`,
      );
  if (host.http.decisionsFromLocal)
    log.warn(
      '⚠️  http.decisionsFromLocal is on: chat and decisions are taken from this machine, so a Claude run as the same user can approve its own drafts. Use it only to try tara-agent on one computer.',
    );
  log.info(`Claude Code: ${claudeVersion(host.claude.bin, host.claude.runAs)}`);
  for (const p of projects) {
    const { name, permissionMode, chatModel, billing } = p.config;
    log.info(`Project ${name}: ${p.dir} (${permissionMode}, ${chatModel}, ${billing})`);
    if (permissionMode === 'bypassPermissions')
      log.warn(`⚠️  ${name} runs with bypassPermissions: its runs can run any command without asking.`);
  }

  const store = new Store(path.join(host.stateDir as string, 'tara.db'));
  opts.onStore?.(store);
  const runAs = host.claude.runAs ? resolveRunAs(host.claude.runAs) : undefined;
  if (runAs) log.info(`Claude runs as ${runAs.user} (${runAs.home})`);
  // Chats a person writes run as `claude.chatRunAs` (e.g. the owner's own account); jobs stay `runAs`.
  const chatUser = (() => {
    if (!host.claude.chatRunAs) return undefined;
    try {
      const user = resolveChatRunAs(host.claude.chatRunAs, runAs);
      log.warn(
        `⚠️  Chats run as ${user.user}: they have that user's rights, not ${runAs?.user ?? 'this user'}'s.`,
      );
      return user;
    } catch (err) {
      log.error(
        `claude.chatRunAs: can't run as ${host.claude.chatRunAs} (${(err as Error).message}); chats run as ${runAs?.user ?? 'this user'}`,
      );
      return undefined;
    }
  })();
  // Where each run user's Claude keeps its sessions (the dashboard reads transcripts from both).
  const runConfigDir = env.CLAUDE_CONFIG_DIR ?? path.join(runAs?.home ?? homedir(), '.claude');
  const chatReader = chatUser && { readAs: chatUser.user, configDir: path.join(chatUser.home, '.claude') };
  /** Hands a session of `runAs` to the chat user: a copy of its transcript in that user's ~/.claude. */
  const moveSession =
    chatUser &&
    ((cwd: string, sessionId: string) =>
      copySession(
        { file: transcriptPath(cwd, sessionId, runConfigDir), user: runAs },
        { file: transcriptPath(cwd, sessionId, path.join(chatUser.home, '.claude')), user: chatUser },
      ));
  // The dashboard as you open it: host `dashboardUrl`, else this machine's name and port (e.g.
  // http://desk:4000, which Tailscale's MagicDNS resolves on every device of the tailnet).
  const dashboardUrl = (
    host.dashboardUrl ?? (host.http.enabled ? `http://${hostname()}:${host.http.port}` : '')
  ).replace(/\/$/, '');
  // A thread's page on the dashboard: its path, and its link.
  const threadPath = (channel: string, ts: string) => `/t/${channel}/${ts}`;
  const threadUrl = (channel: string, ts: string) =>
    dashboardUrl ? `${dashboardUrl}${threadPath(channel, ts)}` : undefined;
  // Every labelled run, live, for a running session's page (its steps and Stop).
  const activity = new Activity({ threadUrl });
  // Each run goes through the CLI it names (`harness`): Claude Code, or agy for agy jobs.
  // CLI processes alive now, of every kind (chat turns, jobs, steps, learning turns): `/health` is idle at 0.
  let liveRuns = 0;
  const run: Runner = activity.wrap(async (o) => {
    liveRuns++;
    try {
      // A session of the chat user (`claude.chatRunAs`) runs as that user, with its own Claude config: no
      // CLAUDE_CONFIG_DIR (it would move ~/.claude.json too). Its own tools come first on PATH
      // (~/.local/bin), as in its own shell.
      if (o.user && o.user !== chatUser?.user)
        throw new Error(`Can't run as ${o.user}: it isn't this host's claude.chatRunAs`);
      const own = o.user ? chatUser : undefined;
      const { CLAUDE_CONFIG_DIR: _, ...ownEnv } = own ? o.env : {};
      if (own) ownEnv.PATH = [path.join(own.home, '.local', 'bin'), ownEnv.PATH].filter(Boolean).join(':');
      const as = own ? { ...o, runAs: own, env: ownEnv } : runAs ? { ...o, runAs } : o;
      return await (o.harness === 'agy' ? runAgy : runClaude)(as);
    } finally {
      liveRuns--;
    }
  });
  let manager: SessionManager | undefined;
  let bridge: Bridge | undefined;
  // Every thread is a dashboard thread (`web-<project>`, src/web/chat.ts).
  const web = new WebChat(store, host.stateDir as string);
  const chat = web;
  // Root actions: the helper's allowlist is the source of truth; without it runs can only ask a person.
  const privileged = host.privileged
    ? new Privileged(
        host.privileged.command,
        undefined,
        host.privileged.commandUser
          ? { user: host.privileged.commandUser, shell: host.privileged.commandShell }
          : undefined,
      )
    : undefined;
  await privileged
    ?.load()
    .then((actions) => log.info(`Root actions: ${actions.map((a) => a.id).join(', ') || 'none'}`))
    .catch((err: Error) => log.warn(`Root actions are unavailable: ${err.message}`));
  // Commands with secrets: values stay in files only tara-agent reads; commands run as their own user.
  const secretRuns = host.secretRuns ? new SecretRuns(host.secretRuns, projects, { log }) : undefined;
  if (secretRuns)
    log.info(
      `Secret runs: ${
        projects
          .filter((p) => secretRuns.has(p.config.name))
          .map(
            (p) =>
              `${p.config.name} (${secretRuns
                .commands(p.config.name)
                .map((c) => c.id)
                .join(', ')})`,
          )
          .join('; ') || 'no project has commands'
      }`,
    );
  const approvals = new Approvals({
    store,
    chat,
    log,
    projects,
    timeZone: host.timezone,
    sealKey: env.APPROVAL_SEAL_KEY || undefined,
    privileged,
    secretRuns,
    autoApprove: host.autoApprove,
    threadUrl,
    // "Do it with full access" on "run this yourself" cards: the thread continues as the chat user.
    continueIn: chatUser && {
      label: CONTINUE_LABEL,
      move: cardContinuer({
        projects,
        user: chatUser.user,
        web,
        handle: (msg) => (manager as SessionManager).handle(msg),
        start: (name, text) => chats.start(name, text),
        log,
      }),
    },
  });
  if (!env.APPROVAL_SEAL_KEY) log.warn('APPROVAL_SEAL_KEY is not set: approved items are not sealed');
  // Saved website logins: runs sign in through tara-agent and never see a secret.
  const vault = new Vault({
    store,
    key: env.TARA_VAULT_KEY || undefined,
    log,
    afterFailureMs: host.vault.retryAfterFailureMinutes * 60_000,
    maxPerHour: host.vault.maxSignInsPerHour,
    debugDir: path.join(host.stateDir as string, 'vault-debug'),
  });
  if (vault.on) log.info(`Vault: ${vault.list().length} saved logins`);
  else if (env.TARA_VAULT_KEY) log.error(`Vault: ${vault.problem}`);
  // Remote MCP servers added on the Vault page; their tokens are sealed with the vault's key.
  let scheduler: Scheduler | undefined;
  const mcpServers = new McpServers({
    store,
    vault,
    log,
    projects: () =>
      projects.map((p) => ({
        name: p.config.name,
        dir: p.dir,
        jobServers: scheduler?.jobServerNames(p.config.name) ?? [],
      })),
  });
  const remoteMcpServers = (project: string) => mcpServers.forRun(project);
  // Pull requests: the token stays here, runs only get the tools.
  const githubToken = env.TARA_GITHUB_TOKEN || undefined;
  if (host.github.length && !githubToken)
    log.warn('github is set but TARA_GITHUB_TOKEN is not: pull requests are off');
  const prRaiser =
    host.github.length && githubToken
      ? new PullRequests({
          repos: host.github,
          token: githubToken,
          agentName: host.agentName,
          stateDir: host.stateDir as string,
          log,
          runAs,
          shareGid: runAs?.gid,
        })
      : undefined;
  const ciJobs =
    prRaiser && githubToken ? new CiJobs({ repos: host.github, token: githubToken, log }) : undefined;
  if (prRaiser) log.info(`Pull requests: ${host.github.map((g) => `${g.project} → ${g.repo}`).join(', ')}`);
  // tara's MCP tools reach tara-agent through the local API, so they need it.
  if (host.http.enabled) {
    bridge = new Bridge({
      apiUrl: `http://${host.http.bind === '0.0.0.0' ? '127.0.0.1' : host.http.bind}:${host.http.port}`,
      chat,
      store,
      approvals,
      privileged,
      secretRuns,
      pullRequests: prRaiser,
      ciJobs,
      vault,
      log,
      projects,
      timeZone: host.timezone,
      runAs,
      chatUser,
    });
  } else {
    log.warn('http is disabled: approval buttons, permission prompts and send_file are off');
  }
  // Chat turns and job runs share threads: one Claude session at a time per thread.
  const threads = new Threads();
  scheduler = new Scheduler({
    projects,
    host,
    store,
    chat,
    run,
    bridge,
    threads,
    log,
    threadUrl,
    gate: gateRunner(runAs),
    unfinished: (u) => approvals.unfinished(u),
    remoteMcpServers,
  });
  manager = new SessionManager({
    projects,
    host,
    store,
    chat,
    run,
    jobs: scheduler,
    threads,
    bridge,
    remoteMcpServers,
    chatUser: chatUser && moveSession && { user: chatUser.user, move: moveSession },
    log,
  });
  const reminders = new Reminders({
    store,
    chat,
    projects,
    timeZone: host.timezone,
    log,
    notify: (notice) => notifier?.send(notice) ?? Promise.resolve(),
    threadPath,
    startRun: (msg) => (manager as SessionManager).handle(msg),
    catchUpMs: host.catchUpHours * 3_600_000,
  });
  if (bridge) {
    bridge.onDecision = (msg) => (manager as SessionManager).handle(msg);
    bridge.jobs = scheduler;
    bridge.reminders = reminders;
  }
  approvals.onChat = (msg) => (manager as SessionManager).handle(msg);
  approvals.onJob = (project, jobId, r) => scheduler.resume(project, jobId, r);
  const queues = new QueueWorker({
    projects,
    store,
    log,
    jobs: scheduler,
    timeZone: host.timezone,
    onFinished: (item) => approvals.finished(item),
  });
  /** A new "Run <what>" thread in the project, its title the first reply, then a run on `prompt`. */
  const startThread = async (name: string | undefined, what: string, title: string, prompt: string) => {
    const project = projects.find((p) => p.config.name === name);
    if (!project) throw new Error(`No project "${name}" to ask in`);
    const channel = webChannel(project.config.name);
    const ts = await openRunThread(chat, channel, what, project.config.words);
    await chat.post(channel, ts, title);
    void (manager as SessionManager).handle({ channel, threadTs: ts, ts, user: 'dashboard', text: prompt });
    return { url: threadUrl(channel, ts), thread: { channel, ts } };
  };
  const readers = codeReaders(host, projects);
  const pullRequests = host.attention.github ? githubPullRequests() : undefined;
  const attentionSources: AttentionSources = {
    approvals: () => store.items({ statuses: ['pending', 'uncertain'], limit: 500 }),
    permissions: () => bridge?.pendingPermissions() ?? [],
    jobs: () =>
      projects.flatMap(({ config: { name } }) =>
        scheduler
          .list(name)
          .map((job) => ({ ...job, project: name, recent: store.jobRuns(name, job.id, 10) })),
      ),
    repos: readers,
    pullRequests,
    urgent: host.attention.urgent,
    skipped: () => store.skippedAttention(),
    health: () =>
      problemChecks(health?.snapshot()?.checks ?? []).map((c) => ({
        key: c.key,
        project: c.project,
        name: c.name,
        status: c.status,
        detail: c.detail,
        since: c.since,
        quiet: c.quiet,
        link: c.link,
      })),
  };
  const attention = () => gatherAttention(attentionSources);
  // Slack alerts for what needs you and what is unread (src/web/notify.ts). Git and GitHub items are left
  // out, so they aren't read.
  const notifier: Notifier | undefined = host.notify
    ? new Notifier({
        store,
        token: env.TARA_SLACK_BOT_TOKEN || undefined,
        channel: host.notify.channel,
        dashboardUrl,
        waiting: host.notify.waiting,
        attention: () => gatherAttention({ ...attentionSources, repos: [], pullRequests: undefined }),
        projectTitle: (name) => projects.find((p) => p.config.name === name)?.config.title ?? name,
        timeZone: host.timezone,
        quietHours: host.http.quietHours,
        unread: () =>
          unreadItems(store, {
            job: (project, jobId) => scheduler.list(project).find((j) => j.id === jobId)?.name,
          }),
        unreadMode: host.notify.unread,
        unreadEveryMinutes: host.notify.unreadEveryMinutes,
        log,
      })
    : undefined;
  const voice = host.voice && { ...host.voice, apiKey: env.TARA_VOICE_API_KEY || undefined };
  const picker = host.picker && { ...host.picker, apiKey: env.TARA_PICKER_API_KEY || undefined };
  // Chats get a short name from the same small model once their first reply is in (src/web/namer.ts).
  const nameChat = chatNamer({ store, model: picker });
  // Images attached in the chat boxes, saved in a scratch folder of the project (src/web/images.ts).
  const images = imageStore(projects, host.stateDir as string);
  // Chats from the Inbox, "Auto" picking the project (src/web/start-chat.ts).
  const chats = chatStarter({
    images,
    projects,
    web,
    store,
    handle: (msg) => (manager as SessionManager).handle(msg),
    stop: (key) => threads.stop(key),
    jobs: (name) => scheduler.list(name),
    picker,
    threadPath,
  });
  // The Health page: tara-agent, each project's jobs, each project's own checks (src/health/).
  const dbFile = path.join(host.stateDir as string, 'tara.db');
  // The runs' Claude login, to warn days before it ends (runs inherit this process's CLAUDE_CONFIG_DIR),
  // or their `claude setup-token` token file, which ends a year after the file was written.
  const claudeLogin = claudeLoginReader({
    configDir: runConfigDir,
    readAs: runAs?.user,
    ...(env.TARA_CLAUDE_OAUTH_TOKEN_FILE && { token: { file: env.TARA_CLAUDE_OAUTH_TOKEN_FILE } }),
  });
  const health = host.health.enabled
    ? new HealthMonitor({
        sources: () =>
          healthSources({
            agentName: host.agentName,
            agent: () =>
              agentChecks({
                agentName: host.agentName,
                host,
                internet: () => internetProbe(),
                tasks: () => activity.tasks(),
                usage: () => activity.usage(),
                runsSince: (since) => store.runStats(since),
                dbFile,
                probeBrowser,
                vmHost: () => store.lastVmHostSample(),
                claudeLogin,
                alerts: notifier && (() => notifier.status()),
                runFiles: async () => {
                  const users = [runAs, chatUser].filter((u): u is RunAs => Boolean(u));
                  const problems = await Promise.all(users.map(probeRunFiles));
                  return problems.filter((p): p is string => Boolean(p));
                },
                skippedProjects: () => skipped,
                dbWrite: () => store.checkWrite(),
                pinDrift: () =>
                  projects.flatMap((p) => (p.pinDrift ? [{ project: p.config.name, keys: p.pinDrift }] : [])),
                backup: () => backupState,
                offsite: host.backup.offsite
                  ? () => {
                      const o = host.backup.offsite as NonNullable<typeof host.backup.offsite>;
                      return { status: readOffsiteStatus(o.statusFile), options: o };
                    }
                  : undefined,
                timeZone: host.timezone,
                now: Date.now,
              }),
            projects,
            jobs: (p) => {
              const name = p.config.name;
              return jobChecks({
                project: p,
                skills: () => oversizedSkills(p.dir),
                memory: () => oversizedMemory(p.dir),
                jobs: () => scheduler.list(name),
                recent: (id) => store.jobRuns(name, id, 10),
                latestSlots: (at) => scheduler.latestSlots(name, at),
                slotClaim: (key, slot) => store.slotClaim(key, slot),
                fileError: () => scheduler.jobFileErrors().get(name),
                started: scheduler.started,
                failingAfter: host.health.failingAfter,
                timeZone: host.timezone,
                now: Date.now,
              });
            },
          }),
        store,
        log,
        intervalMs: host.health.intervalMinutes * 60_000,
      })
    : undefined;
  const observe = host.health.enabled
    ? new Observability({
        store,
        projects,
        jobs: (name) => scheduler.list(name),
        monitor: health,
        running: () => activity.tasks().filter((t) => t.status === 'running').length,
        usage: () => activity.usage()?.utilization,
        agentName: host.agentName,
        timeZone: host.timezone,
        logUnits: host.health.logUnits,
        // No journal on macOS: launchd services log to files.
        ...(process.platform === 'darwin' && {
          journal: (units: string[], since: number) => readLogFiles(units, since, host.health.logDir),
        }),
        started: Date.now(),
      })
    : undefined;
  // HTTP first: when tara-agent takes over a port, the hand-over gap is as short as possible.
  const http = host.http.enabled
    ? await startHttpServer({
        ...host.http,
        drain: {
          set: (on) => {
            scheduler.draining = on;
            queues.draining = on;
            if (manager) manager.draining = on;
            log.info(on ? 'Draining for a restart: no new scheduled or queue runs' : 'Drain ended');
          },
          state: () => ({
            draining: scheduler.draining,
            liveRuns,
            queueBatches: queues.busy,
            // A card's command, or a decision waiting for its job: a restart now would lose its result.
            handing: approvals.commandsBusy + scheduler.decisionsPending,
          }),
        },
        // The name the dashboard is opened by is always a good Host.
        hosts: [
          ...host.http.hosts,
          URL.canParse(dashboardUrl) ? new URL(dashboardUrl).hostname : 'localhost',
        ],
        token: env.TARA_HTTP_TOKEN || undefined,
        scheduler,
        store,
        bridge,
        approvals,
        reminders,
        vault,
        mcpServers,
        adminToken: env.TARA_ADMIN_TOKEN || undefined,
        readAs: runAs?.user,
        chatReader,
        continueThread: (msg) => (manager as SessionManager).handle(msg),
        // A tap on a thread's button: "Which job?" choices, a permission prompt's Allow or Deny, a card's options.
        button: (tap) =>
          tap.actionId.startsWith('tara:move:')
            ? chats.move(tap)
            : (tap.actionId.startsWith('tara:approval:')
                ? approvals.tap(tap.actionId, tap.value, tap.user)
                : tap.actionId.startsWith('tara:runjob:')
                  ? (manager as SessionManager).runButton(tap)
                  : (bridge?.handleButton(tap) ?? Promise.resolve())
              ).then(() => undefined),
        web,
        background: (name, label, scratchId) => {
          const p = projects.find((x) => x.config.name === name);
          return p ? readBackground(scratchPath(p, host.stateDir as string, label, scratchId)) : [];
        },
        attention,
        notifier,
        transcribe: voice && ((audio, format) => transcribeAudio(audio, format, voice)),
        startChat: chats.start,
        images,
        nameChat: picker ? nameChat : undefined,
        autoPick: Boolean(picker) && projects.length > 1,
        activity,
        health,
        observe,
        code: readers.length
          ? {
              readers,
              // A new thread in the project, its answer on the dashboard.
              ask: (repo, title, prompt) => startThread(repo.askIn, 'code-question', title, prompt),
            }
          : undefined,
        projects: projects.map((p) => p.config.name),
        browsers: host.browsers,
        dashboard: {
          projects,
          timeZone: host.timezone,
          agentName: host.agentName,
          hostName: hostname(),
          models: {
            effort: host.claude.effort,
            voice: host.voice?.models,
          },
        },
        log,
      })
    : undefined;
  scheduler.start();
  // Before the queue worker, which would take a card's cut command for an unsent queue item.
  approvals.recover();
  queues.start();
  void scheduler
    .recoverDecisions()
    .catch((err: Error) => log.error(`recovering job decisions: ${err.message}`));
  reminders.start();
  // Chat messages a crash left unanswered: answered now, or their thread is told (SessionManager.recover).
  void manager.recover().catch((err: Error) => log.error(`recovering chat messages: ${err.message}`));
  if (notifier) {
    const { error } = notifier.status();
    if (error) log.warn(`Slack alerts are off: ${error}`);
    else
      log.info(
        `Slack alerts: urgent items${host.notify?.waiting ? ', waiting items' : ''}, unread: ${host.notify?.unread}`,
      );
    every(() => void notifier.tick().catch((err: Error) => log.warn(`Slack alerts: ${err.message}`)), 60_000);
  }
  // The machine every 5 minutes, for the Trends view's charts.
  const sample = () => {
    try {
      const m = machine(host.stateDir, dbFile);
      store.addHostSample({
        at: Date.now(),
        load: m.load,
        memUsed: 1 - m.memFree,
        diskUsed: m.diskUsed,
        swapUsed: m.swapUsed,
      });
    } catch (err) {
      log.warn(`Machine sample not stored: ${(err as Error).message}`);
    }
  };
  if (host.health.enabled) {
    sample();
    every(sample, 300_000);
  }

  // Scratch folders of sessions not used for `scratchDays` (runner/workspace.ts).
  const sweep = () => {
    const removed = sweepScratch(projects, host.stateDir as string, host.scratchDays);
    if (removed) log.info(`Deleted ${removed} unused scratch ${removed === 1 ? 'folder' : 'folders'}`);
  };
  sweep();
  every(sweep, 3_600_000);
  // The temp folder runs share: what crashed runs, restarts and tests left there, after `scratchDays`.
  const tempDir = tmpdir();
  const sweepTmp = () =>
    void sweepTemp({
      dir: tempDir,
      days: host.scratchDays,
      users: [runAs?.user, chatUser?.user].filter((u): u is string => !!u),
      all: ownTempDir(tempDir),
      warn: (m) => log.warn(m),
    }).then((removed) => {
      if (removed) log.info(`Deleted ${removed} old ${removed === 1 ? 'entry' : 'entries'} in ${tempDir}`);
    });
  sweepTmp();
  every(sweepTmp, 3_600_000);

  // Run history and slot claims older than `retentionDays`, once at start and then daily.
  const prune = () => {
    try {
      const before = Date.now() - host.retentionDays * 86_400_000;
      const { runs, claims, sessions } = store.prune(before);
      web.sweep(before);
      if (runs || claims || sessions)
        log.info(
          `Deleted ${runs} runs, ${claims} slot claims and ${sessions} sessions older than ${host.retentionDays} days`,
        );
    } catch (err) {
      log.error(`Pruning the state database failed: ${(err as Error).message}`);
    }
  };
  prune();
  every(prune, 86_400_000);

  // A checked copy of the database each day (store/backup.ts): at start when today's is missing, then
  // hourly so a day is never skipped. A failed copy is an error on the Logs page.
  const backupDir = path.resolve(
    expandHome(host.backup.dir ?? path.join(host.stateDir as string, 'backups')),
  );
  const backup = () => {
    try {
      const day = zonedClock(Date.now(), host.timezone).day;
      const { file, removed } = backupDaily(store, backupDir, host.backup.keep, day);
      if (file)
        log.info(`Backed up the state database to ${file}${removed ? `, deleted ${removed} old` : ''}`);
      backupState = { day };
    } catch (err) {
      backupState = { error: (err as Error).message };
      log.error(`Backing up the state database failed: ${(err as Error).message}`);
    }
  };
  backup();
  every(backup, 3_600_000);
  // After the scheduler and the first backup, so the first checks see them (not "No copy yet").
  health?.start();

  // Stale browser tabs: runs share each Chrome without locks and close their own tabs; this closes
  // what is left (runner/browser-tabs.ts), never a tab a conversation still going may own or a kept one.
  const sameUrl = (a: string, b: string) =>
    a.replace(/^ws:/, 'http:').replace(/\/$/, '').replace('localhost', '127.0.0.1') ===
    b.replace(/^ws:/, 'http:').replace(/\/$/, '').replace('localhost', '127.0.0.1');
  // A chat's tabs stay its own across turns and between them, until it is idle for staleMinutes.
  const conversations = new Conversations(Math.max(0, ...host.browsers.map((b) => b.staleMinutes)) * 60_000);
  for (const t of activity.tasks()) conversations.update(t);
  activity.subscribe((e) => {
    if (e.type !== 'task') return;
    conversations.update(e.task);
    const { kind, status, thread } = e.task;
    if (kind === 'chat' && status !== 'running' && thread && isWebChannel(thread.channel))
      void nameChat(`${thread.channel}:${thread.ts}`).catch((err: Error) =>
        log.warn(`naming a chat: ${err.message}`),
      );
  });
  const tabSweeper = new TabSweeper({
    browsers: () =>
      host.browsers
        .filter((b) => b.closeTabs)
        .map((b) => {
          const using = projects.filter((p) => {
            const url = projectBrowser(p.dir).cdpUrl;
            return url !== undefined && sameUrl(url, b.cdpUrl);
          });
          return {
            cdpUrl: b.cdpUrl,
            staleMs: b.staleMinutes * 60_000,
            projects: using.map((p) => p.config.name),
            keepUrls: using.flatMap((p) => (p.config.keepTabsUrl ? [p.config.keepTabsUrl] : [])),
          };
        }),
    oldestRun: (names) => conversations.oldest(names, Date.now()),
    log: (m) => log.info(m),
  });
  const sweepTabs = () =>
    void tabSweeper.sweep().catch((err) => log.warn(`Tab sweep: ${(err as Error).message}`));
  every(sweepTabs, 300_000);

  return {
    store,
    http,
    stop: async () => {
      for (const t of timers) clearInterval(t);
      manager?.stopAll();
      health?.stop();
      secretRuns?.stopAll();
      http?.close();
      queues.stop();
      reminders.stop();
      await scheduler.stop().catch(() => {});
    },
  };
}
