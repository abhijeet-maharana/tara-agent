import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Block, ChatPort } from '../sessions/manager.js';
import type { Store, WebMessage } from '../store/store.js';
import type { StreamChunk, StreamPort, TaskStatus } from './reply.js';

/**
 * Dashboard threads: where every conversation and run happens. Each is a channel and a thread ts (so
 * sessions, locks, cards and files key on them), kept in SQLite (`web_messages`) and shown on the
 * dashboard: a session's page, its messages with buttons, its files.
 *
 * A project's channel is `web-<project>`. Neither a channel nor a ts has a ':' (thread keys split on it).
 */

const PREFIX = 'web-';

export const webChannel = (project: string) => `${PREFIX}${project}`;
export const isWebChannel = (channel: string | undefined): channel is string =>
  Boolean(channel?.startsWith(PREFIX));
/** The project a dashboard channel belongs to. */
export const webProject = (channel: string) =>
  isWebChannel(channel) ? channel.slice(PREFIX.length) : undefined;
export const isWebKey = (key: string) => key.startsWith(PREFIX);

/** The task card of a streamed reply, as the dashboard shows it. */
export interface StreamState {
  title: string;
  tasks: Array<{ id: string; title: string; status: TaskStatus }>;
  done: boolean;
}

/** A file posted in a dashboard thread (`send_file`). */
export interface WebFile {
  name: string;
  /** Where it is kept on this machine. */
  path: string;
  comment?: string;
}

/**
 * The dashboard's side of the chat: every call lands in `web_messages`. Streams (a live reply with a task
 * card) are kept as one message whose text grows and whose task list is updated.
 */
export class WebChat implements ChatPort {
  private lastMicros = 0;
  readonly filesDir: string;
  readonly stream: StreamPort;

  constructor(
    private readonly store: Store,
    stateDir: string,
    private readonly now: () => number = Date.now,
  ) {
    this.filesDir = path.join(stateDir, 'web-files');
    const streams = new Map<string, StreamState>();
    const save = (channel: string, ts: string, state: StreamState, text?: string) =>
      this.store.updateWebMessage(channel, ts, { data: state, ...(text === undefined ? {} : { text }) });
    this.stream = {
      start: async (channel, threadTs) => {
        const ts = this.nextTs();
        const state: StreamState = { title: '⏳ Working…', tasks: [], done: false };
        streams.set(ts, state);
        this.store.addWebMessage({ channel, threadTs, ts, kind: 'stream', text: '', data: state });
        return ts;
      },
      append: async (channel, ts, chunks: StreamChunk[]) => {
        const state = streams.get(ts) ?? { title: '', tasks: [], done: false };
        streams.set(ts, state);
        let text = '';
        for (const c of chunks) {
          if (c.type === 'markdown_text') text += c.text;
          else if (c.type === 'plan_update') state.title = c.title;
          else {
            const task = state.tasks.find((t) => t.id === c.id);
            if (task) Object.assign(task, { title: c.title, status: c.status });
            else state.tasks.push({ id: c.id, title: c.title, status: c.status });
          }
        }
        const prev = this.store.getWebMessage(channel, ts)?.text ?? '';
        save(channel, ts, state, text ? prev + text : undefined);
      },
      stop: async (channel, ts) => {
        const state = streams.get(ts);
        streams.delete(ts);
        if (state) save(channel, ts, { ...state, done: true });
      },
    };
  }

  /** A ts like "1731999999.000123", unique and rising, so anything that reads ts as a time still can. */
  nextTs(): string {
    const micros = Math.max(this.now() * 1000, this.lastMicros + 1);
    this.lastMicros = micros;
    return `${Math.floor(micros / 1e6)}.${String(micros % 1e6).padStart(6, '0')}`;
  }

  async post(channel: string, threadTs: string | undefined, text: string, user?: string): Promise<string> {
    const ts = this.nextTs();
    this.store.addWebMessage({ channel, threadTs: threadTs ?? ts, ts, kind: 'text', text, user });
    return ts;
  }

  async delete(channel: string, ts: string): Promise<void> {
    this.store.deleteWebMessage(channel, ts);
  }

  async update(channel: string, ts: string, text: string, blocks?: Block[]): Promise<void> {
    this.store.updateWebMessage(channel, ts, blocks ? { text, data: blocks, kind: 'blocks' } : { text });
  }

  async postBlocks(
    channel: string,
    threadTs: string | undefined,
    text: string,
    blocks: Block[],
  ): Promise<string> {
    const ts = this.nextTs();
    this.store.addWebMessage({ channel, threadTs: threadTs ?? ts, ts, kind: 'blocks', text, data: blocks });
    return ts;
  }

  async uploadFile(
    channel: string,
    threadTs: string,
    file: { name: string; data: Buffer },
    comment?: string,
  ): Promise<void> {
    const ts = this.nextTs();
    const dir = path.join(this.filesDir, ts.replace('.', '-'));
    mkdirSync(dir, { recursive: true });
    const safe = file.name.replace(/[^\w.-]+/g, '_').slice(0, 120) || 'file';
    const target = path.join(dir, safe);
    writeFileSync(target, file.data);
    const data: WebFile = { name: file.name, path: target, comment };
    this.store.addWebMessage({ channel, threadTs, ts, kind: 'file', text: comment ?? file.name, data });
  }

  /** The files posted in a thread since `since` (ms), oldest first. */
  files(channel: string, threadTs: string, since = 0): Array<WebFile & { id: number }> {
    return this.store
      .webThread(channel, threadTs)
      .filter((m) => m.kind === 'file' && m.createdAt >= since)
      .map((m) => ({ ...(m.data as WebFile), id: m.id }));
  }

  /** Deletes stored files older than `before` (ms); returns how many folders went. */
  sweep(before: number): number {
    let removed = 0;
    let names: string[];
    try {
      names = readdirSync(this.filesDir);
    } catch {
      return 0;
    }
    for (const name of names) {
      const dir = path.join(this.filesDir, name);
      try {
        if (statSync(dir).mtimeMs < before) {
          rmSync(dir, { recursive: true, force: true });
          removed++;
        }
      } catch {
        // Gone already.
      }
    }
    return removed;
  }
}

/** Whether a Block Kit message has `tara:` buttons (an approval card, a permission prompt). */
export function hasButtons(blocks: Block[] | undefined): boolean {
  return Boolean(
    blocks?.some(
      (b) =>
        b.type === 'actions' &&
        Array.isArray(b.elements) &&
        (b.elements as Array<{ action_id?: string }>).some((e) => e.action_id?.startsWith('tara:')),
    ),
  );
}

/** Whether a Block Kit message is an approval card (`tara:approval:` buttons). */
export function isApprovalCard(blocks: Block[] | undefined): boolean {
  return Boolean(
    blocks?.some(
      (b) =>
        b.type === 'actions' &&
        Array.isArray(b.elements) &&
        (b.elements as Array<{ action_id?: string }>).some((e) => e.action_id?.startsWith('tara:approval:')),
    ),
  );
}

/** A thread's messages as the dashboard shows them. */
export type { WebMessage };
