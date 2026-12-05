import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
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
import { Incidents } from '../slack/incidents.js';
import type { Item, Store } from '../store/store.js';
import { Locks, Semaphore } from '../util/concurrency.js';
import { type Delivery, deliveryOf, webOf } from '../web/chat.js';
import type { GateRunner } from './gate.js';
import { type JobRunnerDeps, type JobStatus, type JobTrigger, type JobWait, runJob } from './job-runner.js';
import { HELD_RETRY_MS, LimitHolds } from './limits.js';
import type { DecidedCard } from './prompt.js';
import { runName, SCHEDULE_BY, type ScheduledKind, scheduledRunText } from './slack-trigger.js';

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
  /** Where its unattended runs happen: the dashboard with a Slack summary, or a Slack thread. */
  delivery?: Delivery;
  nextRun?: Date;
  lastStatus?: string;
  lastRunAt?: Date;
  lastError?: string;
}

/** What chat ("run <job name>") and the `list_jobs` / `run_job` tools need from the scheduler. */
export interface JobControl {
  list(project: string): JobInfo[];
  /**
   * Runs a job now; with `thread`, inside that chat message's thread. `by` = SCHEDULE_BY: the bot
   * saw its own trigger message, and the run is that scheduled slot (once; 'unknown' otherwise).
   * `replyIn`: the Slack thread it was asked for in, where its result summary then goes.
   */
  trigger(
    project: string,
    id: string,
    by: string,
    thread?: { channel: string; ts: string },
    opts?: { replyIn?: { channel: string; ts: string }; note?: string },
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
  /** How long a posted trigger may wait for the bot before the scheduler starts it itself. */
  pickupTimeoutMs?: number;
  /** A Slack thread's link, once Slack is connected. */
  threadUrl?: (channel: string, ts: string) => string | undefined;
  /** The dashboard's Approvals page, linked from summaries of runs that left cards. */
  approvalsUrl?: string;
  /** Runs a job's `gate` (as the run user on a host with `claude.runAs`). */
  gate?: GateRunner;
  /** Whether a job's `requires` URL answers (tests). */
  probe?: (url: string) => Promise<boolean>;
  /** A run acting on an approved card stopped before it finished (`Approvals.unfinished`). */
  unfinished?: JobRunnerDeps['unfinished'];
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
  /** Where each busy job is: waiting for something, or started at a time. */
  private readonly stages = new Map<string, { waitingFor?: JobWait; startedAt?: number }>();
  /** Cancels a launched run while it still waits for its locks or a slot (Pause). */
  private readonly waitCancels = new Map<string, AbortController>();
  /** Slots whose trigger message is posted in Slack, waiting for the bot to pick it up. */
  private readonly pending = new Map<string, { slot: number; kind: ScheduledKind; byPerson: boolean }>();
  /** Watchdogs of posted triggers, cleared on stop. */
  private readonly pickups = new Set<NodeJS.Timeout>();
  private readonly fileStamps = new Map<string, number>();
  /** A project's jobs file that failed to load (the old jobs keep running), until it loads again. */
  private readonly fileErrors = new Map<string, { message: string; at: number }>();
  private readonly slots: Semaphore;
  private readonly locks = new Locks();
  private readonly threads: Threads;
  /** Usage limits and lost logins, one Slack message each for all the runs they fail. */
  private readonly incidents: Incidents;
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
    this.incidents = new Incidents({
      chat: deps.chat,
      log: deps.log,
      host: hostname(),
      runAs: deps.host.claude.runAs,
      now: this.now,
    });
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
    for (const timer of this.pickups) clearTimeout(timer);
    this.pickups.clear();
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

  agyPermissions(project: string, id: string): AgyPermissions | undefined {
    return this.entries.get(jobKey(project, id))?.scheduled.job.agyPermissions;
  }

  effort(project: string, id: string): string | undefined {
    return this.entries.get(jobKey(project, id))?.scheduled.job.effort;
  }

  list(project: string): JobInfo[] {
    return [...this.entries.values()]
      .filter((e) => e.scheduled.project.config.name === project)
      .map(({ scheduled: { job, project: owner }, cron }) => {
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
          delivery: deliveryOf(this.deps.host, owner, job),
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
    opts: { replyIn?: { channel: string; ts: string }; note?: string } = {},
  ): 'started' | 'unknown' | 'running' {
    const key = jobKey(project, id);
    const entry = this.entries.get(key);
    if (by === SCHEDULE_BY) {
      // Taken once: a redelivered Slack event (or an old trigger message) starts nothing.
      const pending = this.pending.get(key);
      this.pending.delete(key);
      if (!entry || !pending) return 'unknown';
      // Paused (Pause, or the project's emergency stop) between the trigger post and its pickup: the
      // slot is skipped, never started by the pickup watchdog after all.
      if (!entry.scheduled.job.enabled) {
        this.deps.store.finishSlot(key, pending.slot, 'skipped');
        return 'unknown';
      }
      if (this.running.has(key)) {
        this.deps.store.finishSlot(key, pending.slot, 'skipped');
        return 'running';
      }
      this.launch(entry.scheduled, { kind: pending.kind, thread, byPerson: pending.byPerson }, (status) =>
        this.deps.store.finishSlot(key, pending.slot, status),
      );
      return 'started';
    }
    if (!entry) return 'unknown';
    if (this.running.has(key)) return 'running';
    this.launch(entry.scheduled, { kind: 'manual', by, note: opts.note, thread, replyIn: opts.replyIn });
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
      entry.cron = new Cron(job.cron, { timezone, catch: true }, () => {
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
   * A scheduled slot, once: claims it and posts its trigger message in the project channel. The bot
   * picks that message up and starts the run in its thread (see `trigger`). Skipped when the job is
   * still running or the slot was already claimed. A slot whose message never comes back stays
   * claimed as `running`, so the next start catches it up.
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
    if (!this.deps.store.claimSlot(key, slot, this.startedAt, retakeHeld ? ['held', 'limit'] : []))
      return false;
    const { chat } = this.deps;
    // `delivery: summary`: no trigger message; the run starts here, on the dashboard, and Slack gets
    // only its result.
    if (webOf(chat) && deliveryOf(this.deps.host, project, job) === 'summary') {
      this.launch(scheduled, { kind }, (status) => this.deps.store.finishSlot(key, slot, status));
      return true;
    }
    const channel = project.config.slackChannel;
    const words = project.config.words;
    const text = scheduledRunText(runName(job, this.jobsOf(project.config.name), words), words);
    const asBot = () => {
      // Set before posting: Slack can deliver the message event before the post call returns.
      this.pending.set(key, { slot, kind, byPerson: false });
      return chat.post(channel, undefined, text);
    };
    const asPerson = chat.postAsUser?.bind(chat);
    const post = asPerson
      ? (() => {
          this.pending.set(key, { slot, kind, byPerson: true });
          return asPerson(channel, text).catch((err: Error) => {
            // e.g. not_in_channel: that person isn't in the channel. The bot posts it instead.
            this.deps.log.warn(
              `[${key}] trigger not posted as the user (${err.message}); posting as the bot`,
            );
            return asBot();
          });
        })()
      : asBot();
    post.then(
      (ts) => this.watchPickup(key, slot, { channel, ts }),
      (err: Error) => {
        this.deps.log.error(`[${key}] trigger message not posted: ${err.message}`);
        this.pending.delete(key);
        // Aborted slots are claimed again on the next start.
        this.deps.store.finishSlot(key, slot, 'aborted');
      },
    );
    return true;
  }

  /**
   * Slack can drop a message event (a socket reconnect, an outage). A trigger the bot hasn't picked
   * up in time is started by the scheduler itself, in the same thread, as if the bot had.
   */
  private watchPickup(key: string, slot: number, thread: { channel: string; ts: string }): void {
    const timer = setTimeout(() => {
      this.pickups.delete(timer);
      if (this.pending.get(key)?.slot !== slot) return; // picked up already
      const at = key.lastIndexOf(':'); // ids have no ':'
      const [project, id] = [key.slice(0, at), key.slice(at + 1)];
      this.deps.log.warn(`[${key}] trigger not picked up from Slack in time; starting it here`);
      this.trigger(project, id, SCHEDULE_BY, thread);
    }, this.deps.pickupTimeoutMs ?? 120_000);
    timer.unref();
    this.pickups.add(timer);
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
    // A job with a handoff runs no model for a declined card: the card and its Slack message already
    // show the decision, and a turn would only say "skipped" (on the paid harness, after a handoff).
    if (r.card?.declined && this.entries.get(jobKey(project, id))?.scheduled.job.handoff) return 'silent';
    return this.whenFree(project, id, { kind: 'resume', ...r });
  }

  /**
   * Acts on a decision on a card with handoff notes: a fresh session of the job, in a new `Run` thread,
   * as that job (its slot, locks and timeout), once any run of it in progress has finished.
   */
  async decided(
    project: string,
    id: string,
    r: { by: string; text: string; card: DecidedCard; from: { channel: string; threadTs: string } },
  ): Promise<JobStatus | 'unknown'> {
    return this.whenFree(project, id, { kind: 'decision', ...r });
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

  private async whenFree(project: string, id: string, trigger: JobTrigger): Promise<JobStatus | 'unknown'> {
    const key = jobKey(project, id);
    while (this.running.has(key)) await new Promise((r) => setTimeout(r, 2_000));
    const entry = this.entries.get(key);
    if (!entry) return 'unknown';
    return this.launch(entry.scheduled, trigger);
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
        incidents: this.incidents,
        approvalsUrl: this.deps.approvalsUrl,
        holds: this.holds,
        cancelWait: cancelWait.signal,
        gate: this.deps.gate,
        probe: this.deps.probe,
        unfinished: this.deps.unfinished,
        onWait: (waitingFor) => this.stages.set(key, waitingFor ? { waitingFor } : { startedAt: this.now() }),
      },
      named,
      trigger,
      this.controller.signal,
      // The slot closes when the run is recorded, not after its learning turns (up to 5 minutes more).
      close,
    )
      .then((status) => {
        result = status;
        close(status);
      })
      .catch((err: Error) => this.deps.log.error(`[${key}] ${err.message}`))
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
