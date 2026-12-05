import { isWebChannel } from '../../web/chat.js';
import type { ServerContext } from '../context.js';
import { HttpError, numParam, readJson, str } from '../io.js';
import { type Route, route } from '../router.js';

/**
 *   GET  /sessions?project=<name>&limit=30   latest sessions with their last run
 *   GET  /sessions/<id>/transcript     the conversation as JSON (prompts, replies, tool calls and results)
 *   GET  /sessions/<id>/live           {running, task}: the run working in its thread now
 *   POST /sessions/<id>/stop           the session page's Stop (unlocked browser)
 *   POST /sessions/<id>/message        {text} continues that session's thread as its owner; needs the
 *                                      header `x-tara-admin: <TARA_ADMIN_TOKEN>` (for a person's own Claude
 *                                      fixing a run, never for runs)
 *   POST /sessions/<id>/say            {text} the session page's reply box (unlocked browser)
 *   POST /buttons                      {channel, ts, threadTs?, actionId, value} a button in a dashboard
 *                                      thread: a permission prompt, "Which job?", "Ask in <project>"
 *                                      (unlocked browser) → {url} when it opened another thread
 */
export function sessionRoutes(c: ServerContext): Route<unknown>[] {
  const { options } = c;
  const { store } = options;
  /** The session's thread, or 404. */
  const threadOf = (sessionId: string) => {
    const session = store.sessionsOverview({ sessionId, limit: 1 })[0];
    const at = session?.threadKey.indexOf(':') ?? -1;
    if (!session || at < 1) throw new HttpError(404, 'No thread for this session');
    const channel = session.threadKey.slice(0, at);
    const threadTs = session.threadKey.slice(at + 1);
    if (!threadTs) throw new HttpError(404, 'No thread for this session');
    return { session, channel, threadTs };
  };
  const continueThread = () => {
    if (!options.continueThread) throw new HttpError(404, 'Chat is not running');
    return options.continueThread;
  };

  return [
    route('GET /sessions', ({ url }) => ({
      sessions: store.sessionsOverview({
        project: c.optionalProject(url),
        limit: numParam(url, 'limit', 30, 1, 200),
      }),
    })),
    route('GET /sessions/:id/transcript', ({ params }) => {
      const entries = c.transcript(params.id ?? '');
      if (!entries) throw new HttpError(404, 'No transcript for this session on this host');
      return { sessionId: params.id, entries };
    }),
    route('GET /sessions/:id/live', ({ params }) => {
      const task = c.liveTask(params.id ?? '');
      return { running: task?.status === 'running', task: task ?? null };
    }),
    // The session page's Stop.
    route('POST /sessions/:id/stop', ({ req, params }) => {
      c.human(req);
      const task = c.liveTask(params.id ?? '');
      if (task?.status !== 'running' || !options.activity?.stop(task.id))
        throw new HttpError(409, 'Nothing is running in this session');
      return { ok: true };
    }),
    route('POST /sessions/:id/message', async ({ req, params }) => {
      c.adminHeader(req);
      const send = continueThread();
      const text = str((await readJson(req)).text);
      if (!text) throw new HttpError(400, '"text" is required');
      const { session, channel, threadTs } = threadOf(params.id ?? '');
      void send({ channel, threadTs, ts: threadTs, user: 'admin', text });
      return { ok: true, threadKey: session.threadKey };
    }),
    // The session page's Rename: the owner's name for the conversation; empty goes back to the default.
    route('POST /sessions/:id/title', async ({ req, params }) => {
      c.human(req);
      const title = str((await readJson(req)).text)
        ?.replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
      const { session } = threadOf(params.id ?? '');
      store.setThreadTitle(session.threadKey, title || undefined, 'owner');
      return { ok: true, title: store.threadTitle(session.threadKey)?.title ?? null };
    }),
    // The session page's reply box, from an unlocked browser.
    route('POST /sessions/:id/say', async ({ req, params }) => {
      c.human(req);
      const send = continueThread();
      const text = str((await readJson(req)).text)?.slice(0, 20_000);
      if (!text) throw new HttpError(400, '"text" is required');
      const { session, channel, threadTs } = threadOf(params.id ?? '');
      const user = 'dashboard';
      const ts =
        isWebChannel(channel) && options.web
          ? await options.web.post(channel, threadTs, text, user)
          : threadTs;
      void send({ channel, threadTs, ts, user, text }).catch((err: Error) =>
        options.log.warn(`reply in ${session.threadKey}: ${err.message}`),
      );
      return { ok: true, threadKey: session.threadKey };
    }),
    route('POST /buttons', async ({ req }) => {
      c.human(req);
      if (!options.button) throw new HttpError(404, 'Buttons are off');
      const body = await readJson(req);
      const channel = str(body.channel);
      const ts = str(body.ts);
      const actionId = str(body.actionId);
      const value = str(body.value) ?? '';
      if (!channel || !isWebChannel(channel) || !ts || !actionId?.startsWith('tara:'))
        throw new HttpError(400, '"channel", "ts" and a tara: "actionId" are required');
      // Only a button the thread really has: the page can't make up a tap.
      const message = store
        .webThread(channel, str(body.threadTs) ?? ts)
        .find((m) => m.ts === ts && m.kind === 'blocks');
      const blocks = Array.isArray(message?.data)
        ? (message.data as Array<{ type?: string; elements?: unknown }>)
        : [];
      const real = blocks.some(
        (b) =>
          b.type === 'actions' &&
          Array.isArray(b.elements) &&
          (b.elements as Array<{ action_id?: string; value?: string }>).some(
            (e) => e.action_id === actionId && (e.value ?? '') === value,
          ),
      );
      if (!message || !real) throw new HttpError(404, 'No such button in this session');
      const done = await options.button({
        actionId,
        value,
        user: 'dashboard',
        channel,
        messageTs: ts,
        threadTs: message.threadTs,
      });
      // A button that opened another thread ("Ask in <project>") sends the page there.
      return { ok: true, ...(done?.url && { url: done.url }) };
    }),
  ];
}
