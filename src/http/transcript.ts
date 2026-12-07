import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { describeTool } from '../runner/stream.js';

/** One readable step of a Claude Code session. */
export type TranscriptEntry =
  | {
      kind: 'user';
      time?: string;
      text: string;
      /** The message's id in the transcript: the session page's Edit names it (`POST /sessions/<id>/edit`). */
      uuid?: string;
      /**
       * The reply an edit of this message resumes after (`--resume-session-at`): the last assistant
       * message before it. Unset on the first message, whose edit starts a fresh session.
       */
      resumeAt?: string;
    }
  | { kind: 'assistant'; time?: string; text: string }
  /** A background task Claude started (Bash or an agent in the background) ended: its one-line summary. */
  | { kind: 'notice'; time?: string; text: string; failed?: boolean; toolUseId?: string }
  | {
      kind: 'tool';
      time?: string;
      id: string;
      name: string;
      summary: string;
      input: string;
      result?: string;
      isError?: boolean;
      /** The file an edit tool (Write, Edit, MultiEdit, NotebookEdit) wrote. */
      file?: string;
      /** Started in the background (`run_in_background`): a notice with its id says when it ended. */
      background?: boolean;
    };

/** Tools that write a file named in their input; other writes (Bash, MCP tools) can't be told apart. */
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const MAX_TOOL_TEXT = 6_000;

/** Where Claude Code keeps a session's transcript: `<config>/projects/<cwd, non-alphanumerics → '-'>/<id>.jsonl`. */
export function transcriptPath(cwd: string, sessionId: string, configDir?: string): string {
  const dir = configDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude');
  return path.join(dir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function cap(text: string): string {
  return text.length > MAX_TOOL_TEXT
    ? `${text.slice(0, MAX_TOOL_TEXT)}\n… (${text.length - MAX_TOOL_TEXT} more characters)`
    : text;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) =>
        isObject(c) && typeof c.text === 'string' ? c.text : isObject(c) ? `[${String(c.type)}]` : '',
      )
      .join('\n');
  }
  return '';
}

/** A `<task-notification>` message's summary and whether the task failed; undefined for any other text. */
function taskNotice(text: string): { text: string; failed?: boolean; toolUseId?: string } | undefined {
  const block = /^\s*<task-notification>([\s\S]*?)<\/task-notification>/.exec(text)?.[1];
  if (block === undefined) return undefined;
  const tag = (name: string) =>
    new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block)?.[1]?.trim() || undefined;
  const status = tag('status');
  const failed = status !== undefined && !/^completed$/i.test(status);
  const toolUseId = tag('tool-use-id');
  return {
    text: tag('summary') ?? `Background task ${status ?? 'ended'}`,
    ...(failed && { failed }),
    ...(toolUseId && { toolUseId }),
  };
}

/**
 * The records of the conversation as it stands. A transcript is a tree: each record names its parent
 * (`parentUuid`; `logicalParentUuid` across a compaction), and an edited message (`--resume-session-at`)
 * starts a new branch while the old one stays in the file. The newest record is on the live branch, so
 * its ancestors are kept, in file order. A transcript without ids (older ones) is kept whole.
 */
function activeBranch(records: Json[]): Json[] {
  const byId = new Map<string, Json>();
  let leaf: Json | undefined;
  for (const r of records)
    if (typeof r.uuid === 'string') {
      byId.set(r.uuid, r);
      leaf = r;
    }
  if (!leaf) return records;
  const live = new Set<Json>();
  for (let r: Json | undefined = leaf; r && !live.has(r); ) {
    live.add(r);
    const parent: unknown = r.parentUuid ?? r.logicalParentUuid;
    r = typeof parent === 'string' ? byId.get(parent) : undefined;
  }
  return records.filter((r) => typeof r.uuid !== 'string' || live.has(r));
}

/**
 * The conversation in a Claude Code transcript (JSONL): prompts, replies, and each tool call with
 * its result. Internal records (request shapes, attachments, thinking, sub-agent sidechains, meta
 * messages) are left out, and unreadable lines are skipped.
 */
export function parseTranscript(jsonl: string): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  const tools = new Map<string, Extract<TranscriptEntry, { kind: 'tool' }>>();
  const records = activeBranch(
    jsonl.split('\n').flatMap((line) => {
      try {
        const e: unknown = JSON.parse(line);
        return isObject(e) && !e.isSidechain ? [e] : [];
      } catch {
        return [];
      }
    }),
  );
  // The last assistant message so far: where an edit of the next prompt resumes.
  let lastReply: string | undefined;
  for (const e of records) {
    if (e.isMeta || !isObject(e.message)) continue;
    const time = typeof e.timestamp === 'string' ? e.timestamp : undefined;
    const content = e.message.content;
    const uuid = typeof e.uuid === 'string' ? e.uuid : undefined;
    const prompt = (text: string) =>
      entries.push({
        kind: 'user',
        time,
        text,
        ...(uuid && { uuid }),
        ...(lastReply && { resumeAt: lastReply }),
      });
    if (e.type === 'assistant' && uuid) lastReply = uuid;
    if (e.type === 'user') {
      // Claude Code tells the model a background task ended with a raw XML block: show its summary instead.
      const note = typeof content === 'string' ? taskNotice(content) : undefined;
      if (note) {
        entries.push({ kind: 'notice', time, ...note });
        continue;
      }
      if (typeof content === 'string') {
        prompt(content);
        continue;
      }
      for (const c of Array.isArray(content) ? content : []) {
        if (!isObject(c)) continue;
        if (c.type === 'tool_result' && typeof c.tool_use_id === 'string') {
          const tool = tools.get(c.tool_use_id);
          if (tool) {
            tool.result = cap(resultText(c.content));
            tool.isError = c.is_error === true;
          }
        } else if (c.type === 'text' && typeof c.text === 'string') {
          prompt(c.text);
        }
      }
    } else if (e.type === 'assistant') {
      for (const c of Array.isArray(content) ? content : []) {
        if (!isObject(c)) continue;
        if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) {
          entries.push({ kind: 'assistant', time, text: c.text });
        } else if (c.type === 'tool_use') {
          const name = typeof c.name === 'string' ? c.name : 'tool';
          const input = isObject(c.input) ? c.input : {};
          const target = input.file_path ?? input.notebook_path;
          const file = EDIT_TOOLS.has(name) && typeof target === 'string' && target ? target : undefined;
          const tool = {
            kind: 'tool' as const,
            time,
            id: typeof c.id === 'string' ? c.id : '',
            name,
            summary: describeTool(name, c.input),
            input: cap(JSON.stringify(c.input ?? {}, null, 2)),
            ...(file && { file }),
            ...(input.run_in_background === true && { background: true }),
          };
          tools.set(tool.id, tool);
          entries.push(tool);
        }
      }
    }
  }
  return entries;
}

/** Background tasks Claude started that have not ended yet (no notice names them). */
export function openBackgroundTools(
  entries: TranscriptEntry[],
): Array<Extract<TranscriptEntry, { kind: 'tool' }>> {
  const ended = new Set(entries.flatMap((e) => (e.kind === 'notice' && e.toolUseId ? [e.toolUseId] : [])));
  return entries.flatMap((e) =>
    e.kind === 'tool' && e.background && !e.isError && !ended.has(e.id) ? [e] : [],
  );
}

/**
 * The files a session's edit tools wrote, most recently edited first, with how many edits each got.
 * Failed edits don't count.
 */
export function editedFiles(entries: TranscriptEntry[]): Array<{ file: string; edits: number }> {
  const seen = new Map<string, number>();
  for (const e of entries) {
    if (e.kind !== 'tool' || !e.file || e.isError) continue;
    const n = seen.get(e.file) ?? 0;
    seen.delete(e.file);
    seen.set(e.file, n + 1);
  }
  return [...seen].reverse().map(([file, edits]) => ({ file, edits }));
}

/**
 * The transcript of a session, or undefined when this host has no file for it. Claude Code writes
 * transcripts readable by their owner only, so with `claude.runAs` a file tara-agent can't open is
 * read as that user (the sudoers rule that starts runs allows it).
 */
/** Bytes read from the start of a transcript to find its first prompt. */
const HEAD_BYTES = 64 * 1024;

/**
 * A session's first prompt, from the first 64 KB of its transcript, for lists. Claude writes
 * transcripts readable by the run user only, so it is read as `readAs` (sudo head) when tara-agent
 * can't open the file itself.
 */
export function firstPromptOf(
  cwd: string,
  sessionId: string,
  configDir?: string,
  readAs?: string,
): string | undefined {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return undefined;
  const file = transcriptPath(cwd, sessionId, configDir);
  let head: string;
  try {
    const fd = openSync(file, 'r');
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      head = buf.subarray(0, readSync(fd, buf, 0, HEAD_BYTES, 0)).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EACCES' || !readAs) return undefined;
    try {
      head = execFileSync(
        'sudo',
        ['-n', '-u', readAs, '/usr/bin/head', '-c', String(HEAD_BYTES), '--', file],
        {
          encoding: 'utf8',
        },
      );
    } catch {
      return undefined;
    }
  }
  return firstPrompt(parseTranscript(head.slice(0, head.lastIndexOf('\n'))));
}

export function readTranscript(
  cwd: string,
  sessionId: string,
  configDir?: string,
  readAs?: string,
): TranscriptEntry[] | undefined {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return undefined;
  return readTranscriptFile(transcriptPath(cwd, sessionId, configDir), readAs);
}

/**
 * Where a session's transcript is, found by its id in every folder of `<config>/projects`: for a
 * session whose project was removed or moved (its folder is no longer known). Session ids are unique,
 * so the first match is the one. Listed as `readAs` (sudo find) when tara-agent can't open the folder.
 */
export function findTranscript(sessionId: string, configDir?: string, readAs?: string): string | undefined {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return undefined;
  const root = path.join(
    configDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude'),
    'projects',
  );
  const name = `${sessionId}.jsonl`;
  try {
    for (const dir of readdirSync(root)) {
      const file = path.join(root, dir, name);
      if (existsSync(file)) return file;
    }
    return undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EACCES' || !readAs) return undefined;
  }
  try {
    const found = execFileSync(
      'sudo',
      ['-n', '-u', readAs, '/usr/bin/find', root, '-mindepth', '2', '-maxdepth', '2', '-name', name],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return found.split('\n').find(Boolean);
  } catch {
    return undefined;
  }
}

/** A transcript file, parsed; read as `readAs` (sudo cat) when tara-agent can't open it itself. */
export function readTranscriptFile(file: string, readAs?: string): TranscriptEntry[] | undefined {
  // The run user's folder may be closed to tara-agent (it can't even see the file): read it as them.
  const asRunUser = () => {
    if (!readAs) return undefined;
    try {
      return execFileSync('sudo', ['-n', '-u', readAs, '/bin/cat', '--', file], {
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      if (/No such file/i.test(String((err as { stderr?: unknown }).stderr ?? ''))) return undefined;
      throw err;
    }
  };
  let jsonl: string | undefined;
  if (!existsSync(file)) jsonl = asRunUser();
  else
    try {
      jsonl = readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EACCES' || !readAs) throw err;
      jsonl = asRunUser();
    }
  return jsonl === undefined ? undefined : parseTranscript(jsonl);
}

/** Context tara-agent puts before a fresh session's message (memory.ts, manager.ts `threadCards`). */
const CONTEXT_HEADINGS = /^## (Project memory|Cards in this thread)\b/;
const TITLE_MAX = 80;

/**
 * Where a chat's message starts in its prompt: after the `## Message` heading that follows the project
 * memory and the thread's cards (or, in older sessions, after the asker's `<@U1>: ` mention).
 */
const MESSAGE_START = /^(?:## Message\n\n|<@[^>\s]+>:[ \t]*)/m;

/**
 * What a session is called: the first line of the message its first prompt carries, without what
 * tara-agent puts around it. Any other prompt is used from its first line, unless it opens with that
 * context (the message can't be told apart then: undefined, and the caller names it).
 */
export function promptTitle(prompt: string | undefined): string | undefined {
  if (!prompt) return undefined;
  const mention = MESSAGE_START.exec(prompt);
  const message = mention ? prompt.slice(mention.index + mention[0].length) : prompt;
  if (!mention && CONTEXT_HEADINGS.test(message.trimStart())) return undefined;
  const line = message
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return undefined;
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
}

/** The first prompt of a session (with the context before its message, which `promptTitle` skips). */
export function firstPrompt(entries: TranscriptEntry[]): string | undefined {
  return entries.find((e) => e.kind === 'user')?.text;
}

/** A chat prompt split at its message: the context before it, and the message; undefined when not one. */
export function splitMessage(prompt: string): { context: string; message: string } | undefined {
  const m = MESSAGE_START.exec(prompt);
  if (!m) return undefined;
  return { context: prompt.slice(0, m.index).trim(), message: prompt.slice(m.index + m[0].length) };
}
