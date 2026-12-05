export type TaskStatus = 'in_progress' | 'complete' | 'error';

/** One change to a live reply: more text, a new title, or a task added or ticked off. */
export type StreamChunk =
  | { type: 'markdown_text'; text: string }
  | { type: 'plan_update'; title: string }
  | { type: 'task_update'; id: string; title: string; status: TaskStatus };

/** A live reply in a dashboard thread (`WebChat.stream`): one message whose text and task list grow. */
export interface StreamPort {
  start(channel: string, threadTs: string): Promise<string>;
  append(channel: string, ts: string, chunks: StreamChunk[]): Promise<void>;
  stop(channel: string, ts: string): Promise<void>;
}

export interface Finish {
  /** One line for the card/status, e.g. "✅ Done · 12s · 3 steps · claude-opus-5-5". */
  summary: string;
  ok: boolean;
  /**
   * The final answer (added only when it wasn't already streamed). `null`: it is shown elsewhere (e.g.
   * a job's result on its page), so the thread adds nothing for it.
   */
  answer: string | null;
  /** Extra notes after the answer (e.g. blocked tools). */
  notes: string[];
}

/** How one turn shows up in its thread while Claude works. */
export interface TurnReply {
  /** Called once the turn got a slot and Claude starts. */
  working(): void;
  text(delta: string): void;
  /** A new text block starts (after tool calls): keep it apart from the previous one. */
  textBreak(): void;
  toolStart(id: string, title: string): void;
  toolEnd(id: string, ok: boolean): void;
  finish(result: Finish): Promise<void>;
}

/**
 * One message per turn with a live task list (one line per tool, ticked off as it finishes) and
 * Claude's text below it as it is written. Changes are sent at most every `intervalMs`, in order.
 */
export class StreamReply implements TurnReply {
  private ts: string | undefined;
  private title: string;
  private readonly tasks = new Map<string, { title: string; status: TaskStatus }>();
  private pendingTasks = new Set<string>();
  private pendingTitle = true;
  private buffer = '';
  /** All text sent so far, to know whether the answer is in already. */
  private sent = '';
  private timer: NodeJS.Timeout | undefined;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly port: StreamPort,
    private readonly channel: string,
    private readonly threadTs: string,
    waiting: boolean,
    private readonly intervalMs: number,
  ) {
    this.title = waiting ? '⏳ Waiting for a free slot…' : '⏳ Working…';
    this.enqueue();
  }

  working(): void {
    if (this.title === '⏳ Working…') return;
    this.title = '⏳ Working…';
    this.pendingTitle = true;
    this.schedule();
  }

  text(delta: string): void {
    this.buffer += delta;
    this.schedule();
  }

  textBreak(): void {
    const sofar = this.sent + this.buffer;
    if (sofar.trim() && !sofar.endsWith('\n\n')) this.buffer += sofar.endsWith('\n') ? '\n' : '\n\n';
  }

  toolStart(id: string, title: string): void {
    this.tasks.set(id, { title: title.slice(0, 256), status: 'in_progress' });
    this.pendingTasks.add(id);
    this.schedule();
  }

  toolEnd(id: string, ok: boolean): void {
    const task = this.tasks.get(id);
    if (!task) return;
    task.status = ok ? 'complete' : 'error';
    this.pendingTasks.add(id);
    this.schedule();
  }

  async finish(result: Finish): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    await this.chain;
    // Anything still running when the turn ends is done.
    for (const [id, task] of this.tasks) {
      if (task.status === 'in_progress') {
        task.status = result.ok ? 'complete' : 'error';
        this.pendingTasks.add(id);
      }
    }
    if (result.ok && result.answer !== null && !(this.sent + this.buffer).trim())
      this.buffer += result.answer.trim() || '_(no text reply)_';
    if (!result.ok) {
      this.textBreak();
      this.buffer += result.summary;
    }
    for (const note of result.notes) {
      this.textBreak();
      this.buffer += note;
    }
    this.title = result.summary;
    this.pendingTitle = true;
    this.enqueue();
    await this.chain;
    if (this.ts) await this.port.stop(this.channel, this.ts).catch(() => {});
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.enqueue();
    }, this.intervalMs);
  }

  /** Sends what is pending, one call at a time, in order. */
  private enqueue(): void {
    this.chain = this.chain.then(() => this.send()).catch(() => {});
  }

  private async send(): Promise<void> {
    const chunks: StreamChunk[] = [];
    if (this.pendingTitle) chunks.push({ type: 'plan_update', title: this.title.slice(0, 256) });
    for (const id of this.pendingTasks) {
      const task = this.tasks.get(id);
      if (task) chunks.push({ type: 'task_update', id, title: task.title, status: task.status });
    }
    const text = this.buffer;
    if (text) chunks.push({ type: 'markdown_text', text });
    this.pendingTitle = false;
    this.pendingTasks = new Set();
    this.buffer = '';
    if (!chunks.length) return;
    this.ts ??= await this.port.start(this.channel, this.threadTs);
    await this.port.append(this.channel, this.ts, chunks);
    this.sent += text;
  }
}
