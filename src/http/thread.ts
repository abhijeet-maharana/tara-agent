import type { WebMessage } from '../store/store.js';
import { isApprovalCard } from '../web/chat.js';
import { type DashboardContext, esc, layout, md, pageHead, relative } from './dashboard.js';

/**
 * What tara-agent itself posts in a dashboard thread (a reminder, a note, "Which job?", a permission
 * prompt): the session page shows Claude's transcript, and this shows the rest. Buttons are tapped
 * through `POST /buttons`; an approval card is decided on the Approvals page.
 */

type Element = { type?: string; text?: unknown; action_id?: string; value?: string; style?: string };
type Block = { type?: string; text?: unknown; elements?: Element[] };

const textOf = (t: unknown): string =>
  typeof t === 'string'
    ? t
    : typeof (t as { text?: unknown })?.text === 'string'
      ? (t as { text: string }).text
      : '';

/** A Block Kit card as HTML: its text blocks, then its `tara:` buttons (approval cards link to Approvals). */
function blocksHtml(m: WebMessage, canTap: boolean): string {
  const blocks = Array.isArray(m.data) ? (m.data as Block[]) : [];
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === 'actions') continue;
    if (b.type === 'context')
      parts.push(
        `<div class="meta">${md((b.elements ?? []).map((e) => textOf(e.text ?? e)).join(' '))}</div>`,
      );
    else if (b.type === 'divider') parts.push('<hr>');
    else {
      const text = textOf(b.text);
      if (text) parts.push(md(text));
    }
  }
  if (!parts.length) parts.push(md(m.text));
  if (isApprovalCard(blocks as never)) {
    parts.push('<div class="actions"><a class="btn ghost" href="/approvals">Decide on Approvals</a></div>');
    return parts.join('');
  }
  const buttons = blocks
    .filter((b) => b.type === 'actions')
    .flatMap((b) => b.elements ?? [])
    .filter((e) => e.type === 'button' && e.action_id?.startsWith('tara:'));
  if (buttons.length)
    parts.push(
      canTap
        ? `<div class="actions">${buttons
            .map(
              (e) =>
                `<button type="button" class="btn${e.style === 'danger' ? ' ghost' : ''}" data-tap="${esc(e.action_id ?? '')}" data-value="${esc(e.value ?? '')}" data-channel="${esc(m.channel)}" data-ts="${esc(m.ts)}" data-thread="${esc(m.threadTs)}">${esc(textOf(e.text))}</button>`,
            )
            .join('')}</div>`
        : '<div class="meta"><a href="/unlock">Unlock this browser</a> to answer.</div>',
    );
  return parts.join('');
}

/** A message as a card; a live reply (`stream`) is in the transcript, so it is left out. */
function messageHtml(m: WebMessage, canTap: boolean, now: number): string {
  if (m.kind === 'stream') return '';
  const who = m.user ? 'You' : 'tara-agent';
  const body =
    m.kind === 'blocks'
      ? blocksHtml(m, canTap)
      : m.kind === 'file'
        ? `<a href="/web-files/${m.id}" download>${esc((m.data as { name?: string })?.name ?? m.text)}</a>`
        : md(m.text);
  return `<article class="card${m.user ? ' accent' : ''}"><div class="meta"><b>${who}</b><span>${esc(relative(m.createdAt, now))}</span></div><div class="md">${body}</div></article>`;
}

/** Whether a message has buttons still to tap (not an approval card). */
export function waitingButtons(m: WebMessage): boolean {
  if (m.kind !== 'blocks' || !Array.isArray(m.data)) return false;
  const blocks = m.data as Block[];
  return (
    !isApprovalCard(blocks as never) &&
    blocks.some(
      (b) => b.type === 'actions' && (b.elements ?? []).some((e) => e.action_id?.startsWith('tara:')),
    )
  );
}

/** An auto-pick note ("🧭 Auto-picked …", src/agent.ts): its "Ask in <project>" buttons. */
export function isPickNote(m: WebMessage): boolean {
  if (m.kind !== 'blocks' || !Array.isArray(m.data)) return false;
  return (m.data as Block[]).some((b) =>
    (b.elements ?? []).some((e) => e.action_id?.startsWith('tara:move:')),
  );
}

/** A pick note stays open this long: long enough to see a wrong pick, then it folds away. */
const PICK_OPEN_MS = 10 * 60_000;

/**
 * The session page's part: buttons still waiting, open at the top; tara-agent's other posts folded
 * (a person's own messages are in the transcript).
 */
export function threadNotes(messages: WebMessage[], canTap: boolean, now: number): string {
  const own = messages.filter((m) => !m.user && m.kind !== 'stream');
  const open = (m: WebMessage) => (isPickNote(m) ? now - m.createdAt < PICK_OPEN_MS : waitingButtons(m));
  const waiting = own.filter(open);
  const rest = own.filter((m) => !open(m) && m.kind !== 'file');
  const shown = waiting.map((m) => messageHtml(m, canTap, now)).join('');
  const folded = rest.length
    ? `<details class="spaced"><summary>Posts in this thread (${rest.length})</summary>${rest
        .map((m) => messageHtml(m, canTap, now))
        .join('')}</details>`
    : '';
  return shown + folded;
}

/** A thread with no Claude session (a reminder, a skipped task): its messages, oldest first. */
export function threadPage(
  ctx: DashboardContext,
  messages: WebMessage[],
  canTap: boolean,
  now: number,
): string {
  const title = (messages[0]?.text ?? 'Thread').split('\n')[0]?.slice(0, 80) || 'Thread';
  return layout(
    ctx,
    title,
    'Sessions',
    `${pageHead(title)}${messages.map((m) => messageHtml(m, canTap, now)).join('') || '<div class="empty">Nothing here.</div>'}`,
    { script: canTap ? BUTTONS_SCRIPT : undefined },
  );
}

/** A button in a thread: `POST /buttons`, then a reload to show what it did. */
export const BUTTONS_SCRIPT = `
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-tap]');
  if (!b) return;
  b.disabled = true;
  try {
    const r = await post('/buttons', { channel: b.dataset.channel, ts: b.dataset.ts, threadTs: b.dataset.thread, actionId: b.dataset.tap, value: b.dataset.value });
    if (r && r.url) location.href = r.url;
    else setTimeout(() => location.reload(), 800);
  } catch (err) { toast(err.message, { error: true }); b.disabled = false; }
});
`;
