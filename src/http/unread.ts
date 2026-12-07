import type { Store, UnreadThread } from '../store/store.js';
import { FAILED, headline } from './dashboard.js';

/**
 * Unread: every chat reply and job result counts as unread until the owner opens its session (a session
 * page marks its own thread read while it is open, `POST /read`). The Sessions page tags those rows
 * "unread"; Slack alerts (src/web/notify.ts) tell of them. Unread is separate from Done: the Active tab lists
 * every thread not marked done (`thread_done`, `POST /done`), read or not.
 */

export type UnreadLabel = 'reply' | 'needs you' | 'failed' | 'done';

export interface UnreadItem {
  threadKey: string;
  /** The thread's page (its session, or its messages). */
  href: string;
  title: string;
  project: string;
  /** The latest run's first line. */
  headline: string;
  /** When the latest run ended. */
  at: number;
  /** Runs that ended since the thread was last read. */
  runs: number;
  label: UnreadLabel;
  /** A conversation (no job ran in its thread): the owner is waiting for its reply. */
  chat: boolean;
}

export interface UnreadNames {
  /** A job's name, by project and job id. */
  job: (project: string, jobId: string) => string | undefined;
  /** A chat's first message, when it has no name yet. */
  preview?: (project: string, sessionId: string) => string | undefined;
}

/** A thread's page: its key is `<channel>:<ts>`. */
export const threadHref = (threadKey: string) => {
  const at = threadKey.indexOf(':');
  return `/t/${encodeURIComponent(threadKey.slice(0, at))}/${encodeURIComponent(threadKey.slice(at + 1))}`;
};

/** The unread threads as the alerts list them, newest first. */
export function unreadItems(store: Store, names: UnreadNames, threads?: UnreadThread[]): UnreadItem[] {
  return (threads ?? store.unreadThreads()).map((t) => {
    const run = t.lastRun;
    const at = t.threadKey.indexOf(':');
    const waiting =
      at > 0 &&
      store
        .itemsInThread(t.threadKey.slice(0, at), t.threadKey.slice(at + 1))
        .some((i) => i.status === 'pending' || i.status === 'uncertain');
    const chat = !t.jobId;
    const first =
      !t.title && chat && run.sessionId
        ? names.preview?.(run.project, run.sessionId)?.split('\n')[0]
        : undefined;
    return {
      threadKey: t.threadKey,
      href: threadHref(t.threadKey),
      title:
        t.title ??
        (t.jobId ? (names.job(run.project, t.jobId) ?? t.jobId) : undefined) ??
        first?.slice(0, 80) ??
        'Chat',
      project: run.project,
      headline: headline(run),
      at: run.endedAt,
      runs: t.runs,
      label: waiting ? 'needs you' : FAILED.includes(run.status) ? 'failed' : chat ? 'reply' : 'done',
      chat,
    };
  });
}
