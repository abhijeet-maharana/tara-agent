import { randomUUID } from 'node:crypto';
import { ANSWER, ANSWER_OTHER } from '../../bridge/bridge.js';
import type { Rewind } from '../../sessions/manager.js';
import { isWebChannel } from '../../web/chat.js';
import { IMAGES_BODY_BYTES, withImages } from '../../web/images.js';
import type { ServerContext } from '../context.js';
import { HttpError, numParam, readJson, str } from '../io.js';
import { type Route, route } from '../router.js';

/**
 *   GET  /sessions?project=<name>&limit=30   latest sessions with their last run
 *   GET  /sessions/<id>/transcript     the conversation as JSON (prompts, replies, tool calls and results)
 *   GET  /sessions/<id>/live           {running, task}: the run working in its thread now
 *   GET  /sessions/<id>/events         the same as Server-Sent Events, on every change (in server.ts: it streams)
 *   POST /sessions/<id>/stop           the session page's Stop (unlocked browser)
 *   POST /sessions/<id>/message        {text} continues that session's thread as its owner; needs the
 *                                      header `x-tara-admin: <TARA_ADMIN_TOKEN>` (for a person's own Claude
 *                                      fixing a run, never for runs)
 *   POST /sessions/<id>/say            {text, images?, now?} the session page's reply box (unlocked
 *                                      browser); `now` stops the running turn so this is read next
 *   POST /sessions/<id>/edit           {uuid, text, files?} the session page's Edit (unlocked browser): sends
 *                                      `text` in place of the message `uuid`, dropping what came after it
 *                                      (and, with `files`, putting back the files Claude changed since)
 *                                      → {url, fresh}: fresh = the thread moved to a new session (its page: url)
 *   POST /threads/message              {thread: "<channel>:<ts>", text} continues a thread by its key, the
 *                                      message shown in it; needs `x-tara-admin` (tara-release reporting a
 *                                      deploy back to the chat that started it, whose turn had to end first)
 *   POST /read                         {threads: [threadKey…]} marks them read now: an open session page
 *                                      (unlocked browser) → {active, unread} counts
 *   POST /done                         {threads: [threadKey…], undo?} marks them done now (and read), or
 *                                      with `undo` moves them back to Active; {all: <ms>, project?, kind?}
 *                                      marks every active thread (of that project and kind) done as of
 *                                      then (unlocked browser) → {active, unread} counts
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
  /** Shows the message in a dashboard thread, then continues the thread's session with it. */
  const say = async (
    threadKey: string,
    channel: string,
    threadTs: string,
    user: string,
    text: string,
    now?: boolean,
    rewind?: Rewind,
  ) => {
    const send = continueThread();
    const ts =
      isWebChannel(channel) && options.web ? await options.web.post(channel, threadTs, text, user) : threadTs;
    void send({ channel, threadTs, ts, user, text, ...(now && { now }), ...(rewind && { rewind }) }).catch(
      (err: Error) => options.log.warn(`reply in ${threadKey}: ${err.message}`),
    );
  };

  /** The thread keys a Done or read button sent (100 at most). */
  const threadKeys = (body: Record<string, unknown>) =>
    Array.isArray(body.threads)
      ? body.threads.filter((k): k is string => typeof k === 'string' && k.includes(':')).slice(0, 100)
      : [];
  /** What the sidebar badge and the app icon show next. */
  const counts = () => ({ ok: true, active: store.activeCount(), unread: store.unreadCount() });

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
      const body = await readJson(req, IMAGES_BODY_BYTES);
      const images = c.images(body.images);
      const text = c.messageText(body.text, images.length);
      const { session, channel, threadTs } = threadOf(params.id ?? '');
      const project = c.project(session.project);
      if (images.length && !project) throw new HttpError(404, 'This session’s project is not on this host');
      const paths = project && options.images ? options.images.save(project, images) : [];
      await say(
        session.threadKey,
        channel,
        threadTs,
        'dashboard',
        withImages(text, paths),
        body.now === true,
      );
      return { ok: true, threadKey: session.threadKey };
    }),
    // The session page's Edit on one of the owner's messages, as Claude Code's rewind: the conversation
    // goes back to just before it and continues with the new text. The first message has nothing before
    // it, so its edit starts the thread on a fresh session (the old one stays on disk).
    route('POST /sessions/:id/edit', async ({ req, params }) => {
      c.human(req);
      const id = params.id ?? '';
      const body = await readJson(req);
      const uuid = str(body.uuid);
      const text = c.messageText(body.text, 0);
      if (!uuid) throw new HttpError(400, '"uuid" is required');
      const { session, channel, threadTs } = threadOf(id);
      const current = store.getSession(session.threadKey);
      if (current?.sessionId !== id)
        throw new HttpError(
          409,
          'This conversation moved on to a newer version: edit it from its latest page',
        );
      if (current.harness === 'agy') throw new HttpError(400, 'Messages in an agy session can’t be edited');
      if (c.liveTask(id)?.status === 'running')
        throw new HttpError(409, 'A turn is running in this session: stop it first');
      const project = c.project(session.project);
      const message = c.transcript(id, project?.dir)?.find((e) => e.kind === 'user' && e.uuid === uuid);
      if (!project || message?.kind !== 'user')
        throw new HttpError(404, 'That message is no longer in this conversation');
      const rewind: Rewind = {
        sessionId: id,
        message: uuid,
        ...(message.resumeAt && { at: message.resumeAt }),
        ...(body.files === true && { files: true }),
      };
      if (!rewind.at)
        store.saveSession({
          threadKey: session.threadKey,
          project: current.project,
          sessionId: randomUUID(),
          model: project.config.chatModel,
          started: false,
        });
      await say(session.threadKey, channel, threadTs, 'dashboard', text, false, rewind);
      return { ok: true, url: `/t/${channel}/${threadTs}`, fresh: !rewind.at };
    }),
    route('POST /threads/message', async ({ req }) => {
      c.adminHeader(req);
      const body = await readJson(req);
      const thread = str(body.thread) ?? '';
      const text = str(body.text)?.slice(0, 20_000);
      if (!text) throw new HttpError(400, '"text" is required');
      const at = thread.indexOf(':');
      if (at < 1 || at === thread.length - 1) throw new HttpError(400, '"thread" must be "<channel>:<ts>"');
      await say(thread, thread.slice(0, at), thread.slice(at + 1), 'admin', text);
      return { ok: true, threadKey: thread };
    }),
    // Unread (src/http/unread.ts): an open session page keeps its thread read.
    route('POST /read', async ({ req }) => {
      c.human(req);
      const keys = threadKeys(await readJson(req));
      if (!keys.length) throw new HttpError(400, '"threads" is required');
      store.markRead(keys, Date.now());
      return counts();
    }),
    // Active and Done (the Sessions page's tabs): a row's ✓, "Done (n)", "All done", a session page's Done.
    route('POST /done', async ({ req }) => {
      c.human(req);
      const body = await readJson(req);
      if (typeof body.all === 'number') {
        // As of when the list was shown: a run that ended since stays active.
        const kind = body.kind === 'job' || body.kind === 'chat' ? body.kind : undefined;
        const active = store.sessionsOverview({
          project: str(body.project),
          kind,
          state: 'active',
          limit: 2_000,
        });
        store.markDone([...new Set(active.map((s) => s.threadKey))], Math.min(body.all, Date.now()));
        return counts();
      }
      const keys = threadKeys(body);
      if (!keys.length) throw new HttpError(400, '"threads" or "all" is required');
      if (body.undo === true) store.markNotDone(keys);
      else store.markDone(keys, Date.now());
      return counts();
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
      // A question's own-answer box (`ask_question`): any words, on a message that is a question.
      const asked = blocks.some(
        (b) =>
          b.type === 'actions' &&
          Array.isArray(b.elements) &&
          (b.elements as Array<{ action_id?: string }>).some((e) => e.action_id?.startsWith(ANSWER)),
      );
      const typed = actionId === ANSWER_OTHER && asked && value.trim().length > 0 && value.length <= 20_000;
      if (!message || !(real || typed)) throw new HttpError(404, 'No such button in this session');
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
