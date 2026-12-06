import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import type { QueueConfig } from '../../config/schema.js';
import type { Task } from '../../runner/activity.js';
import { threadKey } from '../../sessions/manager.js';
import type { ItemStatus, SessionState } from '../../store/store.js';
import { dayKey } from '../../util/time.js';
import { isWebChannel } from '../../web/chat.js';
import { type ApprovalsTab, approvalsPage, ITEMS_LIMIT, isNotice, unlockPage } from '../approvals.js';
import { loadLogins, probeBrowser, projectNeeds, SiteScanner } from '../browser-usage.js';
import { browsersPage } from '../browsers.js';
import {
  codeDiffPage,
  codeFilePage,
  codeHomePage,
  codeRepoPage,
  codeSearchPage,
  codeTreePage,
  type SessionEdit,
  sessionEditsHtml,
} from '../code.js';
import { FREQUENT_MS, type ServerContext } from '../context.js';
import {
  anchor,
  type DashboardContext,
  doneBars,
  errorPage,
  homeParts,
  type JobView,
  jobsPage,
  jobsViewParam,
  jobWeeks,
  type LiveCard,
  lastLine,
  modelUses,
  runHref,
  runPage,
  sessionPage,
  sessionsPage,
} from '../dashboard.js';
import { type DataPageView, type DataTable, dataCall, dataPage, editPage, withData } from '../data.js';
import { healthPage } from '../health.js';
import { inboxPage, runLabel, startingPage } from '../inbox.js';
import { DAY_MS } from '../io.js';
import { logsPage, trendsPage } from '../observe.js';
import { queuePage } from '../queue.js';
import { loadQuotes, pickQuote } from '../quotes.js';
import { remindersPage } from '../reminders-page.js';
import { makeRoute, type Route, type RouteRequest } from '../router.js';
import { isDayKey, schedulePage } from '../schedule.js';
import { BUTTONS_SCRIPT, isPickNote, threadNotes, threadPage, threadQuestions } from '../thread.js';
import {
  editedFiles,
  firstPrompt,
  openBackgroundTools,
  splitMessage,
  type TranscriptEntry,
} from '../transcript.js';
import { vaultPage } from '../vault-page.js';

/** A dashboard page: its HTML, or undefined to fall through to the JSON API of the same path. */
export type PageRoute = Route<string | undefined, DashboardContext>;

const route = (spec: string, run: PageRoute['run']) => makeRoute(spec, run);

/** Sessions per page of the Sessions list. */
const SESSIONS_PAGE = 50;
/** Runs per job shown on the dashboard (recent-runs strip and history). */
const RECENT_RUNS = 10;
/** Finished items shown on the Done tab. */
const DONE_DAYS = 30;
/** The Browsers page looks at this many days of transcripts. */
const BROWSER_DAYS = 30;

/** The dashboard's HTML pages (`GET` with `Accept: text/html`), in the order they are tried. */
export function pageRoutes(c: ServerContext): PageRoute[] {
  const { options, now, timeZone } = c;
  const { store, scheduler } = options;
  const { reminders, health, observe, approvals, browsers, code, vault, mcpServers } = options;
  const namesOf = (ctx: DashboardContext) => ctx.projects.map((p) => p.config.name);
  /** `?project=` when it is one of the dashboard's projects. */
  const projectParam = (url: URL, ctx: DashboardContext) => {
    const p = url.searchParams.get('project') ?? undefined;
    return p && namesOf(ctx).includes(p) ? p : undefined;
  };

  const jobViews = (ctx: DashboardContext): JobView[] =>
    namesOf(ctx).flatMap((project) => {
      const runBy = c.queueExecutors(project);
      return scheduler.list(project).map((job) => ({
        ...job,
        project,
        recent: store.jobRuns(project, job.id, RECENT_RUNS),
        queues: runBy.get(job.id),
      }));
    });

  /** A live run's page: its session; a job step (a session of its own, no thread) links to its job. */
  const liveHref = (t: Task) =>
    t.thread
      ? `/t/${encodeURIComponent(t.thread.channel)}/${encodeURIComponent(t.thread.ts)}`
      : t.jobId
        ? `/jobs#${anchor({ project: t.project, id: t.jobId })}`
        : undefined;

  /** The Sessions page's "Running now" board: each running run, the cards its thread waits on, what else needs you. */
  const liveBoardData = async (project?: string) => {
    const waiting = store
      .items({ statuses: ['pending', 'uncertain'], limit: ITEMS_LIMIT })
      .filter((i) => !isNotice(i));
    const runs = (options.activity?.tasks() ?? [])
      .filter((t) => t.status === 'running' && (!project || t.project === project))
      .map((t): LiveCard => {
        const step = t.steps.at(-1);
        return {
          kind: t.kind,
          project: t.project,
          title: t.title,
          jobId: t.jobId,
          href: liveHref(t),
          startedAt: t.startedAt,
          step: step && { text: step.text, state: step.state, at: step.at },
          stepCount: t.stepCount,
          said: lastLine(t.text),
          cards: waiting
            .filter((i) => t.thread && i.channel === t.thread.channel && i.threadTs === t.thread.ts)
            .map((i) => i.title),
        };
      });
    const attention = await c.glance.attentionNow();
    const urgent = (attention?.items ?? []).filter(
      (i) => i.tier === 'urgent' && i.kind !== 'approval',
    ).length;
    return { runs, needs: { cards: waiting.length, urgent } };
  };

  const sessionsList = async ({ req, url }: RouteRequest, ctx: DashboardContext) => {
    const project = url.searchParams.get('project') || undefined;
    const kindParam = url.searchParams.get('kind');
    const kind = kindParam === 'job' || kindParam === 'chat' ? kindParam : undefined;
    const state: SessionState = url.searchParams.get('state') === 'done' ? 'done' : 'active';
    const count = (s: SessionState) => store.sessionsCount({ project, kind, state: s });
    const counts = { active: count('active'), done: count('done') };
    const total = counts[state];
    const pages = Math.max(1, Math.ceil(total / SESSIONS_PAGE));
    const pageNo = Math.min(pages, Math.max(1, Math.floor(Number(url.searchParams.get('page')) || 1)));
    // Threads with a run working in them, and the job when it is one (its run isn't recorded yet).
    const runningThreads = new Map(
      (options.activity?.tasks() ?? [])
        .filter((t) => t.status === 'running' && t.thread)
        .map((t) => [threadKey(t.thread?.channel ?? '', t.thread?.ts ?? ''), t.jobId] as const),
    );
    const sessions = store.sessionsOverview({
      project,
      kind,
      state,
      limit: SESSIONS_PAGE,
      offset: (pageNo - 1) * SESSIONS_PAGE,
    });
    // Chats on this page without a name get one in the background; the list's refresh shows it.
    for (const s of sessions)
      if (!s.title && !s.jobId && !runningThreads.has(s.threadKey))
        void options
          .nameChat?.(s.threadKey, () => {
            const first = c.preview(s.project, s.sessionId);
            return { message: (first && splitMessage(first)?.message) ?? first, reply: s.lastRun?.output };
          })
          .catch(() => undefined);
    return sessionsPage(
      ctx,
      sessions,
      c.jobNames(namesOf(ctx)),
      { project, kind, state },
      {
        preview: c.preview,
        runningThreads,
        now: now(),
        page: { at: pageNo, of: pages, total },
        counts,
        canTap: c.canDecide(req),
        live: state === 'active' ? await liveBoardData(project) : undefined,
      },
    );
  };

  /** A session's page: its transcript, live steps while it runs, its files and a reply box. */
  /**
   * The files a session's edit tools wrote, each with its repo on the Code page and its uncommitted
   * change now. A repo that can't be read leaves its files without a change.
   */
  const sessionEdits = async (entries: TranscriptEntry[] | undefined): Promise<SessionEdit[]> => {
    const edited = entries ? editedFiles(entries) : [];
    if (!edited.length) return [];
    const readers = code?.readers ?? [];
    const inRepo = (file: string) =>
      readers
        .filter((r) => file.startsWith(`${path.resolve(r.repo.dir)}${path.sep}`))
        .sort((a, b) => b.repo.dir.length - a.repo.dir.length)[0];
    const located = edited.map((e) => ({ ...e, reader: inRepo(path.resolve(e.file)) }));
    // Each repo's changes, and the files git serves (not ignored or excluded), so a link never 404s.
    const states = new Map(
      await Promise.all(
        [...new Set(located.flatMap((e) => (e.reader ? [e.reader] : [])))].map(
          async (r) =>
            [
              r,
              {
                changes: (await r.status().catch(() => undefined))?.changes ?? [],
                files: new Set(await r.files().catch(() => [])),
              },
            ] as const,
        ),
      ),
    );
    return located.map(({ file, edits, reader }) => {
      if (!reader) return { file, edits };
      const rel = path.relative(path.resolve(reader.repo.dir), path.resolve(file)).split(path.sep).join('/');
      const state = states.get(reader);
      const change = state?.changes.find((c) => c.path === rel);
      return {
        file,
        edits,
        repo: reader.repo,
        path: rel,
        shown: Boolean(state?.files.has(rel)),
        ...(change && { change }),
      };
    });
  };

  const sessionView = async (req: IncomingMessage, ctx: DashboardContext, id: string): Promise<string> => {
    const session = store.sessionsOverview({ sessionId: id, limit: 1 })[0];
    // Its latest run, even when the session's thread was cleared (a silent job run).
    const run = store.latestSessionRun(id) ?? session?.lastRun;
    const project = session?.project ?? run?.project;
    const dir = c.project(project)?.dir;
    // Sessions whose thread was cleared are still on disk: look in every project.
    const entries = c.transcript(id, dir);
    // A job's first run is recorded when it ends: until then the live task names the job.
    const task = c.liveTask(id);
    const jobId = run?.jobId ?? task?.jobId;
    const jobName = jobId
      ? c.jobNames(namesOf(ctx)).get(`${run?.project ?? task?.project}:${jobId}`)
      : undefined;
    const running = task?.status === 'running';
    const key = session?.threadKey;
    const at = key?.indexOf(':') ?? -1;
    const channel = key && at > 0 ? key.slice(0, at) : undefined;
    const onDashboard = isWebChannel(channel);
    const files =
      key && onDashboard && options.web
        ? options.web
            .files(channel, key.slice(at + 1))
            .map((f) => ({ id: f.id, name: f.name, comment: f.comment }))
        : undefined;
    const canTap = Boolean(options.button) && c.canDecide(req);
    // A chat opened before it had a name (or from before names): named now, shown from the next visit.
    if (key && !session?.title && !jobId && !running)
      void options
        .nameChat?.(key, () => {
          const first = entries ? firstPrompt(entries) : undefined;
          return { message: (first && splitMessage(first)?.message) ?? first, reply: run?.output };
        })
        .catch(() => undefined);
    // Opening a thread reads it. Done (Active → Done) is the owner's tap; the page links to the next active one.
    if (key) store.markRead([key], now());
    // The one after this in the Active list's order, wrapping to the top: taking the first other one
    // would bounce between the top two (often both running) and never reach the rest.
    const actives = key ? store.sessionsOverview({ state: 'active' }) : [];
    const here = actives.findIndex((s) => s.threadKey === key);
    const next = here < 0 ? actives[0] : (actives[here + 1] ?? (here > 0 ? actives[0] : undefined));
    const active = Boolean(session?.active);
    const left = store.activeCount() - (active ? 1 : 0);
    const thread = key && onDashboard ? store.webThread(channel, key.slice(at + 1)) : undefined;
    const notes = thread
      ? {
          html: threadNotes(thread, canTap, now()),
          questions: threadQuestions(thread, canTap, now()),
          script: canTap ? BUTTONS_SCRIPT : undefined,
        }
      : undefined;
    return sessionPage(ctx, session, id, entries, {
      done: key
        ? doneBars(key, {
            active,
            next: next && `/sessions/${encodeURIComponent(next.sessionId)}`,
            left,
            canTap: c.canDecide(req),
          })
        : undefined,
      notes,
      jobName,
      run,
      running,
      canStop: running && c.canDecide(req),
      canSay: session && options.continueThread ? c.canDecide(req) : undefined,
      canRename: Boolean(session) && c.canDecide(req),
      voice: Boolean(options.transcribe),
      files,
      edits: sessionEditsHtml(await sessionEdits(entries)),
      // A chat's scratch folder is named by its session id, a job run's by the session's scratch id.
      background: project
        ? {
            tasks:
              options.background?.(
                project,
                jobId ?? 'chat',
                (jobId && key && store.getSession(key)?.scratchId) || id,
              ) ?? [],
            tools: running && entries ? openBackgroundTools(entries) : [],
            now: now(),
          }
        : undefined,
    });
  };

  /** What runs now, what comes up and which model does what: the Inbox's status parts. */
  const homeData = (ctx: DashboardContext, at: number) => {
    // Jobs every half hour or more often: one line under "Coming up" instead of filling it.
    const every = new Map<string, number>();
    for (const p of namesOf(ctx))
      for (const { id, starts } of scheduler.plannedRuns(p, at, at + DAY_MS, 2)) {
        const gap = (starts[1] ?? Infinity) - (starts[0] ?? 0);
        if (gap <= FREQUENT_MS) every.set(`${p}:${id}`, gap);
      }
    const views = jobViews(ctx);
    const live = options.activity
      ?.tasks()
      .filter((t) => t.status === 'running')
      .map((t) => ({
        kind: t.kind,
        project: t.project,
        title: t.title,
        jobId: t.jobId,
        href: liveHref(t),
      }));
    return homeParts(ctx, {
      live,
      models: modelUses(ctx.projects, views, options.dashboard?.models),
      effort: options.dashboard?.models?.effort,
      jobs: views.map((j) => ({
        ...j,
        everyMs: every.get(`${j.project}:${j.id}`),
        liveSessionId: j.startedAt ? c.liveJobSession(j.project, j.id, j.startedAt) : undefined,
      })),
      usage: c.usageNow(at),
      uptimeSeconds: Math.floor((at - c.started) / 1000),
      now: at,
    });
  };

  /** Cards waiting for a decision and notices, for the Inbox's line about the Approvals page. */
  const waitingCounts = () => {
    const items = store.items({ statuses: ['pending', 'uncertain'], limit: ITEMS_LIMIT });
    const notices = items.filter(isNotice).length;
    return { cards: items.length - notices, notices };
  };

  /** The Inbox, the start page (`/` and the app's `/inbox`): what needs you, what runs, a chat box (see http/inbox.ts). */
  const inbox = async (r: RouteRequest, ctx: DashboardContext) => {
    // `/?project=…` and `/?kind=…` were the sessions list before it moved to /sessions.
    if (r.url.searchParams.has('project') || r.url.searchParams.has('kind')) return sessionsList(r, ctx);
    const { req } = r;
    const at = now();
    const attention = await c.glance.attentionNow();
    const names = c.jobNames(namesOf(ctx));
    const recent = store.recentJobRuns(60).filter((run) => run.endedAt >= at - 3 * DAY_MS);
    const quiet = (run: { status: string }) => run.status === 'silent' || run.status === 'skipped';
    const runs = recent
      .filter((run) => !quiet(run))
      .slice(0, 25)
      .map((run) => {
        // A run "needs you" while a card it raised waits for a decision.
        const cut = run.threadKey?.indexOf(':') ?? -1;
        const waiting =
          cut > 0 &&
          store
            .itemsInThread(run.threadKey?.slice(0, cut) ?? '', run.threadKey?.slice(cut + 1) ?? '')
            .some((i) => i.status === 'pending' || i.status === 'uncertain');
        return {
          run,
          jobName: names.get(`${run.project}:${run.jobId}`) ?? run.jobId ?? 'Run',
          label: runLabel(run, waiting),
          href: runHref(run),
        };
      });
    return inboxPage(ctx, {
      attention,
      runs,
      quietRuns: recent.filter((run) => quiet(run) && run.startedAt >= at - DAY_MS).length,
      // What waits on the Approvals page, as one line here.
      waiting: approvals ? waitingCounts() : undefined,
      home: homeData(ctx, at),
      quote: pickQuote(loadQuotes(ctx.projects.map((p) => p.dir))),
      projects: ctx.projects.map((p) => ({ name: p.config.name, title: p.config.title ?? p.config.name })),
      canSay: c.canDecide(req),
      chat: Boolean(options.startChat),
      auto: Boolean(options.startChat && options.autoPick),
      voice: Boolean(options.transcribe),
      push: Boolean(options.push),
      now: at,
    });
  };

  /** Each project's queues, read once per page. */
  const queueReader = () => {
    const configs = new Map<string, Record<string, QueueConfig>>();
    return (name: string) => {
      if (!configs.has(name)) configs.set(name, c.queuesOrNone(name) ?? {});
      return configs.get(name) ?? {};
    };
  };

  const approvalsList = async ({ req, url }: RouteRequest, ctx: DashboardContext) => {
    const at = now();
    const project = projectParam(url, ctx);
    const tab: ApprovalsTab = url.searchParams.get('tab') === 'done' ? 'done' : 'waiting';
    const STATUSES: Record<ApprovalsTab, ItemStatus[]> = {
      waiting: ['pending', 'uncertain'],
      done: ['done', 'failed', 'rejected', 'expired', 'cancelled'],
    };
    const since = (t: ApprovalsTab) => (t === 'done' ? at - DONE_DAYS * DAY_MS : undefined);
    const list = (t: ApprovalsTab) =>
      store.items({ project, statuses: STATUSES[t], since: since(t), limit: ITEMS_LIMIT });
    const items = list(tab);
    return approvalsPage(ctx, {
      tab,
      project,
      kind: url.searchParams.get('kind') ?? undefined,
      items,
      // Live advice; a card whose message says otherwise by now is edited to match.
      advice:
        tab === 'waiting' && approvals
          ? new Map(items.map((i) => [i.id, approvals.syncAdvice(i).choice]))
          : undefined,
      counts: { waiting: list('waiting').filter((i) => !isNotice(i)).length, done: list('done').length },
      jobNames: c.jobNames(namesOf(ctx)),
      queues: queueReader(),
      canDecide: c.canDecide(req),
      // Failing jobs and red health checks, as cards (of the chosen project, when one is).
      problems:
        tab === 'waiting'
          ? ((await c.glance.attentionNow())?.items ?? []).filter(
              (i) => (i.kind === 'job-failing' || i.kind === 'health') && (!project || i.project === project),
            )
          : undefined,
      now: at,
    });
  };

  const queueList = ({ req, url }: RouteRequest, ctx: DashboardContext) => {
    const at = now();
    const project = projectParam(url, ctx);
    return queuePage(ctx, {
      project,
      approved: store.items({ project, statuses: ['approved'], limit: 1000 }),
      running: store.items({ project, statuses: ['running'], limit: 100 }),
      pending: store.items({ project, statuses: ['pending'], limit: 500 }),
      // What went out lately, for each queue's "last out".
      finished: store.items({
        project,
        statuses: ['done', 'failed'],
        since: at - 14 * DAY_MS,
        limit: ITEMS_LIMIT,
      }),
      queues: queueReader(),
      canDecide: c.canDecide(req),
      now: at,
    });
  };

  const schedule = ({ url }: RouteRequest, ctx: DashboardContext) => {
    const at = now();
    const today = dayKey(at, timeZone);
    const day = url.searchParams.get('day');
    const project = projectParam(url, ctx);
    const chosen = isDayKey(day) ? day : today;
    // Running jobs, each with the session to watch it in; busy ones not started yet wait.
    const running = new Map<string, string | undefined>();
    const waiting = new Set<string>();
    for (const p of namesOf(ctx))
      for (const j of scheduler.list(p))
        if (j.waitingFor) waiting.add(`${p}:${j.id}`);
        else if (j.running) running.set(`${p}:${j.id}`, c.liveJobSession(p, j.id, j.startedAt));
    return schedulePage(ctx, c.dayPlan(chosen, project), {
      day: chosen,
      today,
      project,
      now: at,
      running,
      waiting,
      projectsWithJobs: namesOf(ctx).filter((p) => scheduler.list(p).length > 0),
    });
  };

  /** The Browsers page reads transcripts and asks each Chrome. */
  const sites = new SiteScanner({ readAs: options.readAs, days: BROWSER_DAYS, now });
  const browsersView = async (ctx: DashboardContext, list: NonNullable<typeof browsers>) => {
    const at = now();
    const scan = sites.scan(ctx.projects.map((p) => p.dir));
    // The first scan reads every recent transcript: show what is read so far rather than wait long.
    await Promise.race([scan, new Promise((r) => setTimeout(r, 4_000).unref())]);
    const jobOf = store.sessionJobs(at - BROWSER_DAYS * DAY_MS);
    return browsersPage(ctx, {
      browsers: await Promise.all(list.map(probeBrowser)),
      needs: projectNeeds(
        ctx.projects,
        (p) => sites.sessions(p.dir),
        (sid) => jobOf.get(sid),
        (p) => scheduler.list(p),
        undefined,
        list,
      ),
      jobNames: c.jobNames(options.projects),
      scanning: sites.scanning,
      days: BROWSER_DAYS,
      now: at,
    });
  };

  /** The Code pages (they read git). */
  const codePages = (): PageRoute[] => {
    if (!code) return [];
    const reader = (r: RouteRequest) => c.codeReader(r.params.repo);
    const file = (r: RouteRequest) => r.url.searchParams.get('path') ?? '';
    const changes = async (r: RouteRequest) => (await reader(r).status()).changes;
    return [
      route('GET /code', async ({ url }, ctx) => {
        const query = url.searchParams.get('q')?.trim();
        if (query) return codeSearchPage(ctx, query, await c.searchAll(query));
        return codeHomePage(
          ctx,
          await Promise.all(code.readers.map(async (r) => ({ repo: r.repo, status: await r.status() }))),
          now(),
        );
      }),
      route('GET /code/:repo', async (r, ctx) => {
        const { repo } = reader(r);
        const query = r.url.searchParams.get('q')?.trim();
        if (query) return codeSearchPage(ctx, query, [{ repo, result: await reader(r).search(query) }], repo);
        return codeRepoPage(ctx, repo, await reader(r).status(), now(), c.canDecide(r.req));
      }),
      route('GET /code/:repo/diff', async (r, ctx) => {
        const { repo } = reader(r);
        const all = await changes(r);
        const diff = await reader(r).diff(file(r));
        const change = all.find((ch) => ch.path === file(r));
        return change && codeDiffPage(ctx, repo, change, diff, c.canDecide(r.req));
      }),
      route('GET /code/:repo/file', async (r, ctx) => {
        const all = await changes(r);
        return codeFilePage(
          ctx,
          reader(r).repo,
          file(r),
          await reader(r).read(file(r)),
          all.find((ch) => ch.path === file(r)),
          c.canDecide(r.req),
          r.url.searchParams.get('view') === 'source' ? 'source' : 'formatted',
        );
      }),
      route('GET /code/:repo/files', async (r, ctx) => {
        const all = await changes(r);
        return codeTreePage(ctx, reader(r).repo, file(r), await reader(r).tree(file(r)), all);
      }),
    ];
  };

  return [
    route('GET /', inbox),
    route('GET /inbox', inbox),
    route('GET /sessions', sessionsList),
    route('GET /sessions/:id', ({ req, params }, ctx) => sessionView(req, ctx, params.id ?? '')),
    // A dashboard thread's link: its session's page, else its messages.
    route('GET /t/:channel/:ts', ({ req, params }, ctx) => {
      const id = store.getSession(`${params.channel}:${params.ts}`)?.sessionId;
      if (id) return sessionView(req, ctx, id);
      const messages = isWebChannel(params.channel) ? store.webThread(params.channel, params.ts ?? '') : [];
      if (!messages.length)
        return errorPage(ctx, 404, 'This session has not started yet, or it was cleared.');
      // A chat just started from the Inbox: only the person's message so far; its session comes soon.
      const at = now();
      if (messages.every((m) => m.user || isPickNote(m)) && at - (messages[0]?.createdAt ?? 0) < 5 * 60_000) {
        const canTap = c.canDecide(req);
        return startingPage(ctx, messages[0]?.text ?? '', {
          html: threadNotes(messages, canTap, at),
          script: canTap ? BUTTONS_SCRIPT : undefined,
        });
      }
      return threadPage(ctx, messages, Boolean(options.button) && c.canDecide(req), at);
    }),
    route('GET /jobs', ({ url }, ctx) => {
      const at = now();
      const weeks = jobWeeks(store.runsSince(at - 7 * DAY_MS));
      return jobsPage(
        ctx,
        jobViews(ctx).map((j) => ({ ...j, week: weeks.get(`${j.project}:${j.id}`) })),
        at,
        jobsViewParam(url.searchParams.get('view')),
      );
    }),
    route('GET /runs/:id', ({ params }, ctx) => {
      const run = store.getRun(Number(params.id));
      if (!run) return errorPage(ctx, 404);
      const job = run.jobId ? scheduler.list(run.project).find((j) => j.id === run.jobId) : undefined;
      return runPage(ctx, run, job);
    }),
    route('GET /schedule', schedule),
    route('GET /unlock', (_r, ctx) => unlockPage(ctx)),
    ...(approvals ? [route('GET /approvals', approvalsList), route('GET /queue', queueList)] : []),
    ...(vault
      ? [
          route('GET /vault', ({ req }, ctx) => {
            const saved = vault.list();
            const known = new Set(
              saved.map((l) => `${l.service.toLowerCase()}|${(l.account ?? '').toLowerCase()}`),
            );
            const suggestions = ctx.projects.flatMap((p) => {
              const file = loadLogins(p.dir);
              if (!file || 'error' in file) return [];
              return file.logins
                .filter((l) => !known.has(`${l.service.toLowerCase()}|${(l.account ?? '').toLowerCase()}`))
                .map((login) => ({ project: p.config.name, login }));
            });
            return vaultPage(ctx, {
              on: vault.on,
              problem: vault.problem,
              logins: saved,
              uses: vault.uses({ limit: 100 }),
              mcpServers: mcpServers?.list() ?? [],
              suggestions,
              canEdit: c.canDecide(req),
              now: now(),
            });
          }),
        ]
      : []),
    ...(reminders
      ? [
          route('GET /reminders', (_r, ctx) =>
            remindersPage(ctx, { reminders: (p) => reminders.list(p), now: now() }),
          ),
        ]
      : []),
    ...(health
      ? [
          route('GET /health', async (_r, ctx) => {
            const attention = await c.glance.attentionNow();
            return healthPage(ctx, {
              snapshot: health.snapshot(),
              history: health.history(7),
              label: (key) => health.label(key),
              uptimeSeconds: Math.floor((now() - c.started) / 1000),
              now: now(),
              cards: attention?.items.filter((i) => i.kind === 'health').length,
            });
          }),
        ]
      : []),
    ...(observe
      ? [
          route('GET /health/trends', ({ url }, ctx) => {
            const days = Number(url.searchParams.get('days'));
            return trendsPage(ctx, observe.trends([7, 14, 30].includes(days) ? days : 14));
          }),
          route('GET /health/logs', async ({ url }, ctx) => {
            const hours = Number(url.searchParams.get('hours'));
            return logsPage(ctx, await observe.logs([1, 24, 168].includes(hours) ? hours : 24));
          }),
        ]
      : []),
    ...(browsers ? [route('GET /browsers', (_r, ctx) => browsersView(ctx, browsers))] : []),
    route('GET /data', ({ url, req }, ctx) => dataView(undefined, url, ctx, c.canDecide(req))),
    route('GET /data/:project', ({ url, params, req }, ctx) =>
      dataView(params.project, url, ctx, c.canDecide(req)),
    ),
    route('GET /data/:project/edit', async ({ url, params, req }, ctx) => {
      const p = withData(ctx.projects).find((x) => x.config.name === params.project);
      if (!p?.config.dataUrl) return errorPage(ctx, 404);
      try {
        const tables = (await dataCall(p.config.dataUrl, '/tables')) as DataTable[];
        const table = tables.find((t) => t.name === url.searchParams.get('table'));
        if (!table) return errorPage(ctx, 404, 'No such table.');
        const key = url.searchParams.get('key') ?? undefined;
        const values =
          key === undefined
            ? {}
            : ((await dataCall(
                p.config.dataUrl,
                `/${encodeURIComponent(table.name)}/${encodeURIComponent(key)}`,
              )) as Record<string, unknown>);
        return editPage(ctx, { project: p.config.name, table, key, values, canEdit: c.canDecide(req) });
      } catch (err) {
        return errorPage(ctx, 500, (err as Error).message);
      }
    }),
    ...codePages(),
  ];
}

/** Rows per page of a table on the Data tab. */
const DATA_PAGE = 50;

/** The Data tab for one project (the first with a `dataUrl` when none is named). */
async function dataView(
  name: string | undefined,
  url: URL,
  ctx: DashboardContext,
  canEdit: boolean,
): Promise<string> {
  const list = withData(ctx.projects);
  const p = name ? list.find((x) => x.config.name === name) : list[0];
  if (!p?.config.dataUrl)
    return errorPage(ctx, 404, 'No project here has a data API (`dataUrl` in .tara/config.json).');
  const base = p.config.dataUrl;
  const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') ?? '0', 10) || 0);
  const view: DataPageView = {
    project: p.config.name,
    projects: list.map((x) => ({ name: x.config.name, title: x.config.title ?? x.config.name })),
    tables: [],
    offset,
    pageSize: DATA_PAGE,
    canEdit,
    saved: url.searchParams.get('saved') ?? undefined,
  };
  try {
    view.tables = (await dataCall(base, '/tables')) as DataTable[];
  } catch (err) {
    view.error = `The data API at ${base} did not answer: ${(err as Error).message}`;
    return dataPage(ctx, view);
  }
  const table = url.searchParams.get('table') ?? undefined;
  view.table = view.tables.some((t) => t.name === table) ? table : undefined;
  const sql = url.searchParams.get('sql')?.trim();
  try {
    if (sql) {
      view.sql = sql;
      view.result = (await dataCall(base, '/sql', {
        method: 'POST',
        body: { sql },
      })) as DataPageView['result'];
    } else if (view.table) {
      const got = (await dataCall(
        base,
        `/${encodeURIComponent(view.table)}?limit=${DATA_PAGE}&offset=${offset}`,
      )) as { rows: Array<Record<string, unknown>> };
      view.rows = got.rows;
    }
  } catch (err) {
    view.error = (err as Error).message;
  }
  return dataPage(ctx, view);
}
