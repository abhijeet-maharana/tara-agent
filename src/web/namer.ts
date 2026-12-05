import type { Store } from '../store/store.js';
import { type CompletionOptions, complete } from './completion.js';

/**
 * Names dashboard chats, as the session list and page show them: once a chat's first reply is in, the
 * host's small model (`picker`, the same one that picks a chat's project) gets the first message and
 * the start of the reply, and answers a short title. A name the owner gave is never replaced. Without
 * `picker` nothing is named and a chat keeps its first message's line. A thread with no dashboard
 * messages (from before them, or a scheduled task's) is named from what the caller read instead: its
 * first prompt and its last reply.
 */
const TIMEOUT_MS = 15_000;

export function namePrompt(message: string, reply: string | undefined): string {
  return [
    'Give this chat a short title: 2 to 6 words, plain English, in sentence case, no quotes, no ending period.',
    'Say what it is about (for a link, what the reply says it is). Reply with the title only.',
    '',
    `Message:\n${message.slice(0, 1500)}`,
    ...(reply ? ['', `Start of the reply:\n${reply.slice(0, 1500)}`] : []),
  ].join('\n');
}

/** The model's answer as a title: its first line, without quotes, markdown or a "Title:" label. */
export function cleanTitle(answer: string | undefined): string | undefined {
  const line = answer
    ?.split('\n')
    .map((l) => l.trim())
    .find(Boolean)
    ?.replace(/[*_`"“”]/g, '')
    .replace(/^(?:#+\s*|title:\s*)/i, '')
    .replace(/\.$/, '')
    .trim();
  return line ? line.slice(0, 80) : undefined;
}

export interface NamerDeps {
  store: Pick<Store, 'webThread' | 'threadTitle' | 'setThreadTitle'>;
  model?: CompletionOptions;
  fetchImpl?: typeof fetch;
}

/** What a thread without dashboard messages is named from. */
export interface NameFrom {
  message?: string;
  reply?: string;
}

/**
 * → `name(threadKey, from?)`: names the dashboard chat once, when it has a message and a reply and no name.
 * Calls go one at a time, so a page of old chats doesn't send a burst.
 */
export function chatNamer(d: NamerDeps) {
  const tried = new Set<string>();
  let queue = Promise.resolve();
  const one = async (threadKey: string, from?: () => NameFrom): Promise<void> => {
    const cut = threadKey.indexOf(':');
    if (!d.model || cut < 1 || tried.has(threadKey) || d.store.threadTitle(threadKey)) return;
    const messages = d.store.webThread(threadKey.slice(0, cut), threadKey.slice(cut + 1), { limit: 50 });
    const fallback = messages.some((m) => m.user) ? undefined : from?.();
    const message = messages.find((m) => m.user && m.kind === 'text')?.text ?? fallback?.message;
    const reply =
      messages.find((m) => !m.user && (m.kind === 'text' || m.kind === 'stream') && m.text.trim())?.text ??
      fallback?.reply;
    if (!message || !reply) return;
    tried.add(threadKey);
    const title = cleanTitle(await complete(d.model, namePrompt(message, reply), TIMEOUT_MS, d.fetchImpl));
    if (title) d.store.setThreadTitle(threadKey, title, 'auto');
  };
  return (threadKey: string, from?: () => NameFrom): Promise<void> => {
    const next = queue.then(() => one(threadKey, from));
    queue = next.catch(() => undefined);
    return next;
  };
}
