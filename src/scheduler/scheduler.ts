import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Cron } from 'croner';
import type { Bridge } from '../bridge/bridge.js';
import { JOBS_FILE, loadJobs } from '../config/load.js';
import type {
  AgyPermissions,
  Harness,
  HostConfig,
  JobConfig,
  Project,
  ScheduledJob,
} from '../config/schema.js';
import type { Runner } from '../runner/run.js';
import type { ChatPort, Logger } from '../sessions/manager.js';
import { Threads } from '../sessions/threads.js';
import type { Item, SlotClaim, Store } from '../store/store.js';
import { Locks, Semaphore } from '../util/concurrency.js';
import { webChannel } from '../web/chat.js';
import type { GateRunner } from './gate.js';
import { type JobRunnerDeps, type JobStatus, type JobTrigger, type JobWait, runJob } from './job-runner.js';
import { HELD_RETRY_MS, LimitHolds } from './limits.js';
import type { DecidedCard } from './prompt.js';
import { runName, type ScheduledKind } from './run-trigger.js';

export interface JobInfo {
  id: string;
  name: string;
  enabled: boolean;
  /** Busy: started, or waiting to start (see `waitingFor`). */
  running: boolean;
  /** A busy job that hasn't started yet: what it waits for. */
  waitingFor?: JobWait;
  /** When the current run got its slot and locks (unset while waiting or idle). */
  startedAt?: Date;
  /** Unset: runs only from a queue or by hand. */
  cron?: string;
  tz: string;
  skills: string[];
  model: string;
  /** The CLI the job runs on (unset: claude). */
  harness?: Harness;
  /** Models its steps run on where they differ from `model` (same harness). */
  stepModels?: string[];
  /** Claude jobs: the job's own `effort`; unset runs at the host `claude.effort`. */
  effort?: string;
  /** Efforts its steps run at where they differ from the job's (steps with their own `effort`). */
  stepEfforts?: string[];
  /** The harness and model an approved card continues on, when not the job's own. */
  handoff?: { harness: Harness; model: string };
  /** The harness and model its sessions move to when its own harness is out of quota or capacity. */
  fallback?: { harness: Harness; model: string };
  /** Typical run time from the jobs file. */
  durationMinutes?: number;
  /** Named locks it holds while running (e.g. a browser's). */
  locks?: string[];
  nextRun?: Date;
  lastStatus?: string;
  lastRunAt?: Date;
  lastError?: string;
}

/** What chat ("run <job name>") and the `list_jobs` / `run_job` tools need from the scheduler. */
export interface JobControl {
  list(project: string): JobInfo[];
  /**
   * Runs a job now; with `thread`, inside that chat message's thread. `note`: what the person asked
   * for, given to the run with the job's instructions.
   */
  trigger(
    project: string,
    id: string,
    by: string,
    thread?: { channel: string; ts: string },
    opts?: { note?: string },
  ): 'started' | 'unknown' | 'running';
  /** A job's `agyPermissions`, for a thread reply that continues its agy session. */
  agyPermissions?(project: string, id: string): AgyPermissions | undefined;
  /** A job's own `effort`, for a thread reply that continues its session. */
  effort?(project: string, id: string): string | undefined;
  /** A chat hit the usage limit of `harness`: scheduled runs on it wait until `resetAt`. */
  noteLimit?(harness: string, resetAt: number): void;
}

export interface SchedulerDeps {
  projects: Project[];
  host: HostConfig;
  store: Store;
  chat: ChatPort;
  run: Runner;
  log: Logger;
  env?: NodeJS.ProcessEnv;
  bridge?: Bridge;
  /** Shared with the chat sessions, so replies in a job's thread wait for it and "stop" reaches it. */
  threads?: Threads;
  newSessionId?: () => string;
  now?: () => number;
  /** How often job files are checked for changes. */
  reloadIntervalMs?: number;
  /** A thread's page on the dashboard. */
  threadUrl?: (channel: string, ts: string) => string | undefined;
  /** The dashboard's Approvals page, linked from summaries of runs that left cards. */
  approvalsUrl?: string;
  /** Runs a job's `gate` (as the run user on a host with `claude.runAs`). */
  gate?: GateRunner;
  /** Whether a job's `requires` URL answers (tests). */
  probe?: (url: string) => Promise<boolean>;
  /** A run acting on an approved card stopped before it finished (`Approvals.unfinished`). */
  unfinished?: JobRunnerDeps['unfinished'];
  /** The project's remote MCP servers from the Vault page, for every run. */
  remoteMcpServers?: JobRunnerDeps['remoteMcpServers'];
}

interface Entry {
  scheduled: ScheduledJob;
  /** Fires the job; absent for disabled jobs. */
  cron?: Cron;
  /** Paused copy used only for date maths (previous/next slot); absent for queue-only jobs. */
  clock?: Cron;
}

const jobKey = (project: string, id: string) => `${project}:${id}`;

export class Scheduler implements JobControl {
  private readonly entries = new Map<string, Entry>();
  private readonly running = new Set<string>();
  /** Decisions on job cards handed to `resume` and not done yet (`decisionsPending`). */
  private decisionsWaiting = 0;
  /** Where each busy job is: waiting for something, or started at a time. */
  private readonly stages = new Map<string, { waitingFor?: JobWait; startedAt?: number }>();
  /** Cancels a launched run while it still waits for its locks or a slot (Pause). */
  private readonly waitCancels = new Map<string, AbortController>();
  private readonly fileStamps = new Map<string, number>();
  /** A project's jobs file that failed to load (the old jobs keep running), until it loads again. */
  private readonly fileErrors = new Map<string, { message: string; at: number }>();
  private readonly slots: Semaphore;
  private readonly locks = new Locks();
  private readonly threads: Threads;
  /** CLIs at their usage limit: scheduled runs on them wait (slots kept as `held`) until it resets. */
  readonly holds: LimitHolds;
  /**
   * Draining before a restart: scheduled slots that come up start nothing and are left `aborted`, so the
   * restarted process catches them up; running jobs finish.
   */
  draining = false;
  private readonly controller = new AbortController();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly now: () => number;
  /** Claims older than this belong to an earlier process. */
  private readonly startedAt: number;
  private poller: NodeJS.Timeout | undefined;

  constructor(private readonly deps: SchedulerDeps) {
    this.slots = new Semaphore(deps.host.jobConcurrency);
    this.threads = deps.threads ?? new Threads();
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    this.holds = new LimitHolds(this.now);
  }

  /** Loads every project's jobs, runs missed slots, and starts watching the job files. */
  start(): void {
    for (const project of this.deps.projects) this.reload(project, { catchUp: true });
    this.poller = setInterval(() => {
      this.checkFiles();
      if (!this.draining) for (const harness of this.holds.ended()) this.retryHeld(harness);
    }, this.deps.reloadIntervalMs ?? 30_000);
    this.poller.unref();
  }

  /** Stops scheduling and aborts running jobs; resolves when they have wound down. */
  async stop(): Promise<void> {
    if (this.poller) clearInterval(this.poller);
    for (const entry of this.entries.values()) this.stopEntry(entry);
    this.entries.clear();
    this.controller.abort();
    await Promise.allSettled([...this.inflight]);
  }

  /** When this scheduler started: slots before it were missed by an earlier process (or downtime). */
  get started(): number {
    return this.startedAt;
  }

  /** Projects whose `.tara/jobs.json` didn't load, with the error; their previous jobs keep running. */
  jobFileErrors(): Map<string, { message: string; at: number }> {
    return new Map(this.fileErrors);
  }

  /**
   * Each enabled scheduled job's latest slot at or before `at`, its claim key and when the job was first
   * seen here, for the Health page's missed-slot check.
   */
  latestSlots(
    project: string,
    at: number,
  ): Array<{ id: string; key: string; slot: number; firstSeen: number }> {
    return [...this.entries.values()].flatMap(({ scheduled: { project: p, job }, clock }) => {
      if (p.config.name !== project || !job.enabled || !clock) return [];
      const slot = this.slotAtOrBefore(clock, at);
      const key = jobKey(project, job.id);
      return slot === undefined ? [] : [{ id: job.id, key, slot, firstSeen: this.deps.store.firstSeen(key) }];
    });
  }

  /** The names of the project's jobs' own MCP servers (a Vault page server may not take one). */
  jobServerNames(project: string): string[] {
    return [
      ...new Set(
        [...this.entries.values()]
          .filter((e) => e.scheduled.project.config.name === project)
          .flatMap((e) => Object.keys(e.scheduled.job.mcpServers ?? {})),
      ),
    ];
  }

  agyPermissions(project: string, id: string): AgyPermissions | undefined {
    return this.entries.get(jobKey(project, id))?.scheduled.job.agyPermissions;
  }

  effort(project: string, id: string): string | undefined {
    return this.entries.get(jobKey(project, id))?.scheduled.job.effort;
  }

  list(project: string): JobInfo[] {
    return [...this.entries.values()]
      .filter((e) => e.scheduled.project.config.name === project)
      .map(({ scheduled: { job }, cron }) => {
        const last = this.deps.store.lastJobRun(project, job.id);
        const key = jobKey(project, job.id);
        const stage = this.running.has(key) ? this.stages.get(key) : undefined;
        return {
          id: job.id,
          name: job.name,
          enabled: job.enabled,
          running: this.running.has(key),
          ...(stage?.waitingFor && { waitingFor: stage.waitingFor }),
          ...(stage?.startedAt && { startedAt: new Date(stage.startedAt) }),
          cron: job.cron,
          tz: job.tz ?? this.deps.host.timezone,
          skills: job.skills,
          model: job.model,
          harness: job.harness,
          stepModels: [
            ...new Set(job.steps.flatMap((s) => (s.model && s.model !== job.model ? [s.model] : []))),
          ],
          effort: job.harness === 'claude' ? job.effort : undefined,
          stepEfforts:
            job.harness === 'claude'
              ? [
                  ...new Set(
                    job.steps.flatMap((s) => (s.effort && s.effort !== job.effort ? [s.effort] : [])),
                  ),
                ]
              : [],
          handoff: job.handoff,
          fallback: job.fallback,
          durationMinutes: job.durationMinutes,
          locks: job.locks,
          nextRun: cron?.nextRun() ?? undefined,
          lastStatus: last?.status,
          lastRunAt: last ? new Date(last.startedAt) : undefined,
          lastError: last?.error,
        };
      })
      .sort((a, b) => (a.nextRun?.getTime() ?? Infinity) - (b.nextRun?.getTime() ?? Infinity));
  }

  /** Re-reads every project's job file now (normally polled every 30 s). */
  /** Whether a job exists and is on (not paused). */
  enabled(project: string, id: string): boolean {
    const job = this.entries.get(jobKey(project, id))?.scheduled.job;
    return job?.enabled === true && this.heldUntil(job) === undefined;
  }

  noteLimit(harness: string, resetAt: number): void {
    this.holds.hit(harness, resetAt);
  }

  /** When a job may run again, while every CLI it could run on is at its usage limit. */
  heldUntil(job: Pick<JobConfig, 'harness' | 'fallback'>): number | undefined {
    const own = this.holds.heldUntil(job.harness ?? 'claude');
    if (own === undefined) return undefined;
    if (!job.fallback) return own;
    const other = this.holds.heldUntil(job.fallback.harness);
    return other === undefined ? undefined : Math.min(own, other);
  }

  /**
   * A usage limit on `harness` has reset: the latest slot of each of its jobs that was held (or hit the
   * limit), when no later slot has run and it is under a day old, runs now, once.
   */
  retryHeld(harness: string): void {
    let retried = 0;
    for (const { scheduled } of this.entries.values()) {
      const { project, job } = scheduled;
      if (!job.enabled || !job.cron || (job.harness ?? 'claude') !== harness) continue;
      const key = jobKey(project.config.name, job.id);
      const last = this.deps.store.latestClaim(key);
      if (!last || (last.status !== 'held' && last.status !== 'limit')) continue;
      if (this.now() - last.slot > HELD_RETRY_MS || this.heldUntil(job) !== undefined) continue;
      if (this.fire(scheduled, last.slot, 'catch-up', true)) retried++;
    }
    this.deps.log.info(
      `${harness} usage limit reset: ${retried} held ${retried === 1 ? 'job runs' : 'jobs run'} now`,
    );
  }

  reloadAll(): void {
    for (const project of this.deps.projects) this.reload(project, { catchUp: false });
  }

  /**
   * Pauses or resumes a job: flips its `enabled` in the project's jobs file (which stays the source
   * of truth) and reloads that project so the change takes effect at once.
   */
  setEnabled(project: string, id: string, enabled: boolean): 'ok' | 'unknown' {
    // A paused job's run that is still waiting in line doesn't start; one already started finishes.
    if (!enabled) this.waitCancels.get(jobKey(project, id))?.abort();
    return this.editJob(project, id, (job) => {
      // A missing `enabled` means on, so resuming removes the key: a pause + resume leaves the file as it was.
      const changed = enabled ? 'enabled' in job : job.enabled !== false;
      if (enabled) delete job.enabled;
      else job.enabled = false;
      return changed;
    });
  }

  /** Sets a job's typical run time (`durationMinutes`), which the schedule view uses. */
  setDuration(project: string, id: string, minutes: number): 'ok' | 'unknown' {
    return this.editJob(project, id, (job) => {
      const changed = job.durationMinutes !== minutes;
      job.durationMinutes = minutes;
      return changed;
    });
  }

  /** Changes one job in the project's jobs file (the source of truth) and reloads that project at once. */
  private editJob(
    project: string,
    id: string,
    edit: (job: { id?: string; skill?: string; enabled?: boolean; durationMinutes?: number }) => boolean,
  ): 'ok' | 'unknown' {
    const owner = this.deps.projects.find((p) => p.config.name === project);
    if (!owner) return 'unknown';
    const file = path.join(owner.dir, JOBS_FILE);
    if (!existsSync(file)) return 'unknown';
    const doc = JSON.parse(readFileSync(file, 'utf8')) as {
      jobs?: Array<{ id?: string; skill?: string; enabled?: boolean; durationMinutes?: number }>;
    };
    // A `skill` job has no `id` key in the file: its skill is its id.
    const job = doc.jobs?.find((j) => (j.id ?? j.skill) === id);
    if (!job) return 'unknown';
    if (edit(job)) {
      // Written the way these files are kept (2-space JSON), so nothing else in them changes.
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
      renameSync(tmp, file);
    }
    this.reload(owner, { catchUp: false });
    return 'ok';
  }

  /** Start times of a project's enabled jobs in [from, to); more than `limit` means the job runs too often to plan. */
  plannedRuns(
    project: string,
    from: number,
    to: number,
    limit: number,
  ): Array<{ id: string; starts: number[] }> {
    return [...this.entries.values()]
      .filter((e) => e.scheduled.project.config.name === project && e.scheduled.job.enabled)
      .map(({ scheduled: { job }, clock }) => {
        const starts: number[] = [];
        let next = clock?.nextRun(new Date(from - 1));
        while (clock && next && next.getTime() < to && starts.length <= limit) {
          starts.push(next.getTime());
          next = clock.nextRun(next);
        }
        return { id: job.id, starts };
      });
  }

  trigger(
    project: string,
    id: string,
    by: string,
    thread?: { channel: string; ts: string },
    opts: { note?: string } = {},
  ): 'started' | 'unknown' | 'running' {
    const key = jobKey(project, id);
    const entry = this.entries.get(key);
    if (!entry) return 'unknown';
    if (this.running.has(key)) return 'running';
    this.launch(entry.scheduled, { kind: 'manual', by, note: opts.note, thread });
    return 'started';
  }

  private reload(project: Project, opts: { catchUp: boolean }): void {
    const name = project.config.name;
    const file = path.join(project.dir, JOBS_FILE);
    this.fileStamps.set(project.dir, this.stamp(file));
    let jobs: ScheduledJob[];
    try {
      jobs = loadJobs(project);
      for (const { job } of jobs)
        if (job.cron)
          new Cron(job.cron, { paused: true, timezone: job.tz ?? this.deps.host.timezone }).stop();
    } catch (err) {
      const message = (err as Error).message;
      this.fileErrors.set(name, { message, at: this.now() });
      this.deps.log.error(`[${name}] jobs not reloaded: ${message}`);
      // Logs and the dashboard only (fileErrors): the channel holds nothing but `Run <Skill Name>` messages.
      return;
    }

    this.fileErrors.delete(name);
    for (const [key, entry] of this.entries) {
      if (entry.scheduled.project.config.name === name) {
        this.stopEntry(entry);
        this.entries.delete(key);
      }
    }
    for (const scheduled of jobs) {
      const { job } = scheduled;
      const key = jobKey(name, job.id);
      const timezone = job.tz ?? this.deps.host.timezone;
      const clock = job.cron ? new Cron(job.cron, { paused: true, timezone }) : undefined;
      const entry: Entry = { scheduled, clock };
      this.entries.set(key, entry);
      if (!job.enabled || !job.cron || !clock) continue;
      const firstSeen = this.deps.store.firstSeen(key);
      // An error in `fire` (e.g. the database) is logged; croner would otherwise drop it without a word.
      const onError = (err: unknown) =>
        this.deps.log.error(`[${key}] scheduled slot: ${(err as Error).message}`);
      entry.cron = new Cron(job.cron, { timezone, catch: onError }, () => {
        const slot = this.slotAtOrBefore(clock, this.now() + 1_000);
        if (slot !== undefined) this.fire(scheduled, slot, 'schedule');
      });
      if (opts.catchUp) this.catchUp(scheduled, clock, firstSeen);
    }
    const scheduled = jobs.filter((j) => j.job.enabled && j.job.cron).length;
    const unscheduled = jobs.filter((j) => !j.job.cron).length;
    this.deps.log.info(
      `[${name}] ${scheduled}/${jobs.length} jobs scheduled${unscheduled ? ` (${unscheduled} run from queues or on demand)` : ''}`,
    );
  }

  private catchUp(scheduled: ScheduledJob, clock: Cron, firstSeen: number): void {
    const windowMs = this.deps.host.catchUpHours * 3_600_000;
    if (!scheduled.job.catchUp || windowMs <= 0) return;
    const slot = this.slotAtOrBefore(clock, this.now());
    // Only slots after the job was first seen here: a newly added job must not fire for its past.
    if (slot === undefined || slot < firstSeen || this.now() - slot > windowMs) return;
    this.fire(scheduled, slot, 'catch-up');
  }

  private slotAtOrBefore(clock: Cron, at: number): number | undefined {
    return clock.previousRuns(1, new Date(at))[0]?.getTime();
  }

  /**
   * A scheduled slot, once: claims it and starts the run in a new dashboard thread. Skipped when the
   * job is still running or the slot was already claimed.
   */
  private fire(scheduled: ScheduledJob, slot: number, kind: ScheduledKind, retakeHeld = false): boolean {
    const { project, job } = scheduled;
    const key = jobKey(project.config.name, job.id);
    if (this.running.has(key)) {
      this.deps.log.warn(`[${key}] still running; skipped slot ${new Date(slot).toISOString()}`);
      return false;
    }
    if (this.draining) {
      if (this.deps.store.claimSlot(key, slot, this.startedAt)) {
        this.deps.store.finishSlot(key, slot, 'aborted');
        this.deps.log.info(
          `[${key}] draining for a restart; slot ${new Date(slot).toISOString()} left for after it`,
        );
      }
      return false;
    }
    const held = this.heldUntil(job);
    if (held !== undefined) {
      // At the usage limit: no run that would only fail. The slot is kept and runs after the reset.
      if (this.deps.store.claimSlot(key, slot, this.startedAt)) {
        this.deps.store.finishSlot(key, slot, 'held');
        this.deps.log.info(`[${key}] held until ${new Date(held).toISOString()} (usage limit)`);
      }
      return false;
    }
    const before = this.deps.store.slotClaim(key, slot);
    if (!this.deps.store.claimSlot(key, slot, this.startedAt, retakeHeld ? ['held', 'limit'] : []))
      return false;
    const finish = (status: JobStatus | 'stopped' | 'interrupted') =>
      this.deps.store.finishSlot(key, slot, status);
    const progress = (p: { threadKey?: string; worked?: boolean }) => this.deps.store.noteSlot(key, slot, p);
    // Cut short after it did some work (a post, an email): it goes on in its own session, never from scratch.
    if (before?.worked) return this.continueSlot(scheduled, before, finish, progress);
    this.launch(scheduled, { kind }, finish, progress);
    return true;
  }

  /**
   * A slot whose run was cut short (`limit`, a restart's `aborted`, a `running` claim its process left)
   * after it started work: the same session continues in its thread, told to check what is already done.
   * Without a session to continue, it is not run again (`interrupted`), and its thread says why.
   */
  private continueSlot(
    scheduled: ScheduledJob,
    before: SlotClaim,
    finish: (status: JobStatus | 'stopped' | 'interrupted') => void,
    progress: (p: { threadKey?: string; worked?: boolean }) => void,
  ): boolean {
    const { job } = scheduled;
    const why =
      before.status === 'limit'
        ? 'the usage limit stopped it'
        : before.status === 'aborted'
          ? 'tara-agent restarted'
          : 'tara-agent stopped (a crash or a restart)';
    const cut = before.threadKey?.lastIndexOf(':') ?? -1;
    const channel = before.threadKey?.slice(0, cut);
    const threadTs = before.threadKey?.slice(cut + 1);
    const session = before.threadKey ? this.deps.store.getSession(before.threadKey) : undefined;
    if (!channel || !threadTs || !session?.started) {
      finish('interrupted');
      this.deps.log.warn(`[${jobKey(scheduled.project.config.name, job.id)}] ${why} partway; not run again`);
      if (channel && threadTs)
        void this.deps.chat
          .post(
            channel,
            threadTs,
            `⚠️ *${job.name}* stopped partway (${why}) and can't continue its session. It is not run again, so nothing is done twice: check what it did above, then run it yourself if needed.`,
          )
          .catch(() => {});
      return true;
    }
    this.launch(
      scheduled,
      {
        kind: 'resume',
        by: 'tara-agent',
        channel,
        threadTs,
        interrupted: true,
        text: `Your run was stopped partway: ${why}. Some of its steps already ran. Before doing anything, check what is already done (sent, posted, saved, changed) and don't do it again. Then finish the job and report as usual.`,
      },
      finish,
      progress,
    );
    return true;
  }

  /**
   * Continues a job's session after a decision on its approval card, as that job (its slot, locks,
   * prompt and timeout), once any run of it in progress has finished.
   */
  async resume(
    project: string,
    id: string,
    r: { channel?: string; threadTs: string; text: string; by: string; card?: DecidedCard },
  ): Promise<JobStatus | 'unknown'> {
    // A job with a handoff runs no model for a declined card: the card already
    // show the decision, and a turn would only say "skipped" (on the paid harness, after a handoff).
    if (r.card?.declined && this.entries.get(jobKey(project, id))?.scheduled.job.handoff) return 'silent';
    // Kept in the store until its run is done: a restart while it waits for the job doesn't lose it.
    const { store } = this.deps;
    const row = store.addJobDecision(project, id, r);
    this.decisionsWaiting++;
    try {
      return await this.whenFree(project, id, { kind: 'resume', ...r }, (p) => {
        if (p.threadKey) store.startJobDecision(row);
      });
    } finally {
      this.decisionsWaiting--;
      store.removeJobDecision(row);
    }
  }

  /** Decisions on job cards not yet acted on, or being acted on now: a restart must wait for them. */
  get decisionsPending(): number {
    return this.decisionsWaiting;
  }

  /**
   * Decisions left from before a restart, found in the store at start. One still waiting for its job goes
   * to it now; one whose run had started is not acted on again (it may have done part): its thread says so.
   */
  async recoverDecisions(): Promise<void> {
    const { store, chat, log } = this.deps;
    const left = store.jobDecisions();
    const runs: Promise<unknown>[] = [];
    for (const d of left) {
      store.removeJobDecision(d.id);
      const r = d.decision as Parameters<Scheduler['resume']>[2];
      const channel = r.channel ?? webChannel(d.project);
      if (d.startedAt !== undefined) {
        await chat
          .post(
            channel,
            r.threadTs,
            `⚠️ tara-agent restarted while this run was acting on your decision (${r.text.split('\n')[0]?.slice(0, 200)}). It may have done part of it: reply to continue, or check before deciding again.`,
          )
          .catch((err: Error) => log.warn(`decision recovery note not posted: ${err.message}`));
        continue;
      }
      log.info(`[${d.project}] job ${d.jobId}: acting on a decision left from before the restart`);
      runs.push(
        this.resume(d.project, d.jobId, r).catch((err: Error) =>
          log.error(`[${d.project}] recovered decision: ${err.message}`),
        ),
      );
    }
    await Promise.all(runs);
  }

  /**
   * Runs a queue's executor job on its items. `held`: nothing ran (its CLI is at the usage limit, or the
   * run hit it before any tool call), so the items can wait for the reset instead of failing.
   */
  async runQueue(
    project: string,
    id: string,
    queue: string,
    items: Item[],
  ): Promise<JobStatus | 'unknown' | 'held' | 'not-started'> {
    const key = jobKey(project, id);
    while (this.running.has(key)) await new Promise((r) => setTimeout(r, 2_000));
    const entry = this.entries.get(key);
    if (!entry) return 'unknown';
    if (this.heldUntil(entry.scheduled.job) !== undefined) return 'held';
    let toolCalls: number | undefined;
    const status = await this.launch(entry.scheduled, { kind: 'queue', queue, items }, (_, calls) => {
      toolCalls = calls;
    });
    // Nothing ran: hit the limit before any tool call, or paused (or stopped) while it waited in line.
    if (!toolCalls && status === 'limit') return 'held';
    if (toolCalls === undefined && status === 'aborted') return 'not-started';
    return status;
  }

  private async whenFree(
    project: string,
    id: string,
    trigger: JobTrigger,
    progress?: (p: { threadKey?: string; worked?: boolean }) => void,
  ): Promise<JobStatus | 'unknown'> {
    const key = jobKey(project, id);
    while (this.running.has(key)) await new Promise((r) => setTimeout(r, 2_000));
    const entry = this.entries.get(key);
    if (!entry) return 'unknown';
    return this.launch(entry.scheduled, trigger, undefined, progress);
  }

  /** The jobs of one project, as loaded. */
  private jobsOf(project: string): JobConfig[] {
    return [...this.entries.values()]
      .filter((e) => e.scheduled.project.config.name === project)
      .map((e) => e.scheduled.job);
  }

  private launch(
    scheduled: ScheduledJob,
    trigger: JobTrigger,
    done?: (status: JobStatus | 'stopped', toolCalls?: number) => void,
    progress?: (p: { threadKey?: string; worked?: boolean }) => void,
  ): Promise<JobStatus> {
    const key = jobKey(scheduled.project.config.name, scheduled.job.id);
    this.running.add(key);
    const cancelWait = new AbortController();
    this.waitCancels.set(key, cancelWait);
    let result: JobStatus = 'error';
    let closed = false;
    // Only a shutdown's `aborted` leaves the slot open to be claimed again after the restart; a run a
    // person stopped ("stop" in its thread, Stop on the dashboard) stays stopped.
    const close = (status: JobStatus, toolCalls?: number) => {
      if (closed) return;
      closed = true;
      done?.(status === 'aborted' && !this.controller.signal.aborted ? 'stopped' : status, toolCalls);
    };
    const named = {
      ...scheduled,
      runName: runName(
        scheduled.job,
        this.jobsOf(scheduled.project.config.name),
        scheduled.project.config.words,
      ),
    };
    const task = runJob(
      {
        host: this.deps.host,
        store: this.deps.store,
        chat: this.deps.chat,
        run: this.deps.run,
        log: this.deps.log,
        slots: this.slots,
        locks: this.locks,
        threads: this.threads,
        env: this.deps.env,
        bridge: this.deps.bridge,
        newSessionId: this.deps.newSessionId,
        now: this.deps.now,
        threadUrl: this.deps.threadUrl,
        holds: this.holds,
        cancelWait: cancelWait.signal,
        gate: this.deps.gate,
        probe: this.deps.probe,
        unfinished: this.deps.unfinished,
        remoteMcpServers: this.deps.remoteMcpServers,
        onWait: (waitingFor) => this.stages.set(key, waitingFor ? { waitingFor } : { startedAt: this.now() }),
      },
      named,
      trigger,
      this.controller.signal,
      // The slot closes when the run is recorded, not after its learning turns (up to 5 minutes more).
      close,
      progress,
    )
      .then((status) => {
        result = status;
        close(status);
      })
      .catch((err: Error) => {
        this.deps.log.error(`[${key}] ${err.message}`);
        // Closed as failed: left `running`, the slot would be run again from scratch after a restart.
        close('error');
      })
      .finally(() => {
        this.running.delete(key);
        this.stages.delete(key);
        if (this.waitCancels.get(key) === cancelWait) this.waitCancels.delete(key);
        this.inflight.delete(task);
      });
    this.inflight.add(task);
    return task.then(() => result);
  }

  private checkFiles(): void {
    for (const project of this.deps.projects) {
      const stamp = this.stamp(path.join(project.dir, JOBS_FILE));
      if (stamp !== this.fileStamps.get(project.dir)) this.reload(project, { catchUp: false });
    }
  }

  private stamp(file: string): number {
    try {
      return statSync(file).mtimeMs;
    } catch {
      return 0;
    }
  }

  private stopEntry(entry: Entry): void {
    entry.cron?.stop();
    entry.clock?.stop();
  }

  /** For tests: resolves when every launched job has finished. */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }
}
