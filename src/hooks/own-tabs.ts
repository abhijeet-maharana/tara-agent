/**
 * Keeps each run on its own tabs in a shared Chrome (Claude Code PreToolUse/PostToolUse hook on the
 * project's browser MCP server, added by runner/run.ts). Jobs and chats use the same Chrome at once and
 * hold no lock, and a fresh Chrome MCP server starts on whatever tab is selected, which may be another
 * run's. So a run must open its own tab (`new_page`) before any other page tool, and may select or close
 * only tabs it opened. A page tool that names a page (`pageId`) may use only the run's own tabs too. A later
 * turn of the same session (a new CLI process, so new page numbers: e.g. resumed after an approval card)
 * gets its tabs back by address: `list_pages`, then `select_page` or any page tool with the `pageId` of a
 * page at an address it had.
 *
 * The vault's sign-in tab becomes the run's too when `vault_sign_in` hands it over at a code step (its
 * result names the address after HANDED_OVER).
 *
 * State: one file per session in the temp folder, in a folder per OS user (chats may run as another user
 * than jobs but share the temp folder, and the folder is private to its owner); `TARA_RUN_NONCE` (one per
 * CLI process) tells this process's page numbers from an earlier one's.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** Tools that act on the selected page (chrome-devtools-mcp). Others (new_page, list_pages) are free. */
const PAGE_TOOLS = new Set([
  'navigate_page',
  'click',
  'drag',
  'fill',
  'fill_form',
  'hover',
  'press_key',
  'type_text',
  'upload_file',
  'handle_dialog',
  'wait_for',
  'take_snapshot',
  'take_screenshot',
  'evaluate_script',
  'emulate',
  'resize_page',
  'list_console_messages',
  'get_console_message',
  'list_network_requests',
  'get_network_request',
  'get_css_styles',
  'set_logpoints',
  'take_heapsnapshot',
  'lighthouse_audit',
  'performance_start_trace',
  'performance_stop_trace',
  'performance_analyze_insight',
  'screencast_start',
  'screencast_stop',
]);
const PICK_TOOLS = new Set(['select_page', 'close_page']);

/** How `vault_sign_in`'s result names a tab it leaves open for the run, followed by its address. */
export const HANDED_OVER = 'Sign-in tab left open for you: ';

export interface OwnTabsState {
  /** The CLI process the page numbers below belong to. */
  nonce: string;
  /** Page numbers this process opened (or picked up again by address). */
  own: number[];
  /** Page number → address, from this process's last page list. */
  urls: Record<string, string>;
  /** Addresses of the session's own tabs, kept across processes. */
  ownUrls: string[];
}

export interface HookInput {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
}

export const emptyState = (nonce: string): OwnTabsState => ({ nonce, own: [], urls: {}, ownUrls: [] });

/** The tool's own name (`mcp__chrome__click` → `click`). */
const toolOf = (name = '') => name.slice(name.lastIndexOf('__') + 2);

const pageOf = (input: Record<string, unknown> = {}): number | undefined => {
  const n = input.pageId ?? input.pageIdx;
  return typeof n === 'number' ? n : typeof n === 'string' && /^\d+$/.test(n) ? Number(n) : undefined;
};

const urlKey = (url: string) => {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname.replace(/\/$/, '')}`;
  } catch {
    return url;
  }
};

/** Every string inside a tool response (MCP content blocks, or plain text). */
function texts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(texts);
  if (value && typeof value === 'object') return Object.values(value).flatMap(texts);
  return [];
}

/**
 * The page list in a response: "2: Title (https://…) [selected]", or "3: about:blank" for a page
 * with no title. The address is the last "(scheme:…)" group, so brackets inside it (a search query)
 * or inside the title don't break it.
 */
export function pagesIn(response: unknown): { id: number; url: string; selected: boolean }[] {
  const pages: { id: number; url: string; selected: boolean }[] = [];
  for (const text of texts(response))
    for (const line of text.split('\n')) {
      const m = /^(\d+): (.*?)( \[selected\])?$/.exec(line.trim());
      if (!m) continue;
      const body = m[2] as string;
      const url =
        /(?:^| )\((\w[\w+.-]*:\S*)\)$/.exec(body)?.[1] ?? (/^\w[\w+.-]*:\S*$/.test(body) ? body : undefined);
      if (url) pages.push({ id: Number(m[1]), url, selected: Boolean(m[3]) });
    }
  return pages;
}

/** Whether a page number is this run's: opened by it, or at an address one of the session's tabs had. */
function isOwn(state: OwnTabsState, id: number): boolean {
  if (state.own.includes(id)) return true;
  const url = state.urls[String(id)];
  return Boolean(url && state.ownUrls.includes(urlKey(url)));
}

const RESUME_HINT =
  'After a card or in a later turn your tabs have new page numbers: call list_pages, then use (or select_page) the page at an address you had.';

/** PreToolUse: why this call is refused, or undefined to let it run. */
export function refusal(state: OwnTabsState, input: HookInput): string | undefined {
  const tool = toolOf(input.tool_name);
  const id = pageOf(input.tool_input);
  // select_page/close_page, or a page tool aimed at one page by number.
  if (PICK_TOOLS.has(tool) || (PAGE_TOOLS.has(tool) && id !== undefined)) {
    if (id === undefined || isOwn(state, id)) return undefined;
    if (Object.keys(state.urls).length === 0)
      return `Call list_pages first: page numbers change when a session resumes (e.g. after a card), and your earlier tabs are found by address. Then use page ${id} again if it is yours.`;
    return `Page ${id} is not a tab this session opened: other jobs and chats share this Chrome. Open your own with new_page${tool === 'close_page' ? ', and close only your own tabs' : ''}. ${RESUME_HINT}`;
  }
  if (PAGE_TOOLS.has(tool) && state.own.length === 0)
    return `Open your own tab with new_page first: other jobs and chats share this Chrome, and the selected tab may be theirs. Never use, navigate or close a tab you did not open. ${RESUME_HINT}`;
  return undefined;
}

/** PostToolUse: what the call changed (tabs opened, closed, or seen at an address). */
export function record(state: OwnTabsState, input: HookInput): OwnTabsState {
  const tool = toolOf(input.tool_name);
  const next: OwnTabsState = {
    ...state,
    own: [...state.own],
    urls: { ...state.urls },
    ownUrls: [...state.ownUrls],
  };
  const pages = pagesIn(input.tool_response);
  if (pages.length) next.urls = Object.fromEntries(pages.map((p) => [String(p.id), p.url]));
  const selected = pages.find((p) => p.selected);
  if (tool === 'new_page' && selected && !next.own.includes(selected.id)) next.own.push(selected.id);
  if (tool === 'select_page' || PAGE_TOOLS.has(tool)) {
    const id = pageOf(input.tool_input);
    if (id !== undefined && !next.own.includes(id)) next.own.push(id); // refusal() let it through: it is ours
  }
  if (tool === 'close_page') {
    const id = pageOf(input.tool_input);
    next.own = next.own.filter((n) => n !== id);
  }
  if (tool === 'vault_sign_in')
    for (const text of texts(input.tool_response)) {
      const at = text.indexOf(HANDED_OVER);
      const url = at < 0 ? '' : (text.slice(at + HANDED_OVER.length).split(/\s/)[0] ?? '');
      if (url && !next.ownUrls.includes(urlKey(url))) next.ownUrls.push(urlKey(url));
    }
  // Where the session's own tabs are now, for a later turn.
  for (const p of pages)
    if (next.own.includes(p.id) && !p.url.startsWith('chrome://')) {
      const key = urlKey(p.url);
      if (!next.ownUrls.includes(key)) next.ownUrls.push(key);
    }
  next.ownUrls = next.ownUrls.slice(-50);
  return next;
}

function main(): void {
  let input: HookInput & { session_id?: string };
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return; // nothing to judge: let the call run
  }
  const nonce = process.env.TARA_RUN_NONCE ?? 'none';
  const dir = path.join(tmpdir(), `tara-own-tabs-${process.getuid?.() ?? 'user'}`);
  const file = path.join(dir, `${(input.session_id ?? 'unknown').replace(/[^\w-]/g, '')}.json`);
  let state = emptyState(nonce);
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as OwnTabsState;
    // Another process's page numbers mean nothing here; the addresses carry over.
    state = saved.nonce === nonce ? saved : { ...emptyState(nonce), ownUrls: saved.ownUrls ?? [] };
  } catch {}
  if (input.hook_event_name === 'PreToolUse') {
    const reason = refusal(state, input);
    if (reason)
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: reason,
          },
        }),
      );
    return;
  }
  if (input.hook_event_name === 'PostToolUse') {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(record(state, input)), { mode: 0o600 });
    } catch {}
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
