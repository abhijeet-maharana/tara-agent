import type { WebMessage } from '../store/store.js';
import { isApprovalCard } from '../web/chat.js';
import { type DashboardContext, esc, layout, md, pageHead, relative, saidHtml } from './dashboard.js';

/**
 * What tara-agent itself posts in a dashboard thread (a reminder, a note, "Which job?", a permission
 * prompt, an approval card): the session page shows Claude's transcript, and this shows the rest.
 * Buttons are tapped through `POST /buttons`; a card's edits and notes stay on the Approvals page.
 */

type Element = { type?: string; text?: unknown; action_id?: string; value?: string; style?: string };
type Block = { type?: string; text?: unknown; elements?: Element[] };

const textOf = (t: unknown): string =>
  typeof t === 'string'
    ? t
    : typeof (t as { text?: unknown })?.text === 'string'
      ? (t as { text: string }).text
      : '';

/**
 * A Block Kit card as HTML: its text blocks, then its `tara:` buttons (an approval card's options too).
 * A question answered by typing (`answered`) shows that instead of its buttons.
 */
function blocksHtml(m: WebMessage, canTap: boolean, answered = false): string {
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
  const card = isApprovalCard(blocks as never);
  const buttons = blocks
    .filter((b) => b.type === 'actions')
    .flatMap((b) => b.elements ?? [])
    .filter((e) => e.type === 'button' && e.action_id?.startsWith('tara:'));
  if (answered) {
    parts.push('<div class="meta">Answered by your reply.</div>');
    return parts.join('');
  }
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
  // A card's edits, note and full details stay on the Approvals page.
  if (card && buttons.length)
    parts.push(
      '<div class="meta"><a href="/approvals">Edit, add a note or see it all on Approvals</a></div>',
    );
  // A question (`ask_question`): the person's own answer, if no button fits.
  if (canTap && buttons.some((e) => e.action_id?.startsWith('tara:answer:')))
    parts.push(
      `<form class="answer-other" data-channel="${esc(m.channel)}" data-ts="${esc(m.ts)}" data-thread="${esc(m.threadTs)}"><input class="input" name="answer" placeholder="Or type your own answer…" aria-label="Your own answer" autocomplete="off"><button type="submit" class="btn ghost">Send</button></form>`,
    );
  return parts.join('');
}

/** A message as a card; a live reply (`stream`) is in the transcript, so it is left out. */
function messageHtml(m: WebMessage, canTap: boolean, now: number, answered = false): string {
  if (m.kind === 'stream') return '';
  const who = m.user ? 'You' : 'tara-agent';
  const body =
    m.kind === 'blocks'
      ? blocksHtml(m, canTap, answered)
      : m.kind === 'file'
        ? `<a href="/web-files/${m.id}" download>${esc((m.data as { name?: string })?.name ?? m.text)}</a>`
        : m.user
          ? saidHtml(m.text)
          : md(m.text);
  return `<article class="card${m.user ? ' accent' : ''}"><div class="meta"><b>${who}</b><span>${esc(relative(m.createdAt, now))}</span></div><div class="md">${body}</div></article>`;
}

/** Whether a message has buttons still to tap (a decided or closed card has none left). */
export function waitingButtons(m: WebMessage): boolean {
  if (m.kind !== 'blocks' || !Array.isArray(m.data)) return false;
  return (m.data as Block[]).some(
    (b) => b.type === 'actions' && (b.elements ?? []).some((e) => e.action_id?.startsWith('tara:')),
  );
}

/** An auto-pick note ("🧭 Auto-picked …", src/agent.ts): its "Ask in <project>" buttons. */
export function isPickNote(m: WebMessage): boolean {
  if (m.kind !== 'blocks' || !Array.isArray(m.data)) return false;
  return (m.data as Block[]).some((b) =>
    (b.elements ?? []).some((e) => e.action_id?.startsWith('tara:move:')),
  );
}

/** A question from `ask_question` (src/bridge/bridge.ts): its answers are `tara:answer:` buttons. */
function isQuestion(m: WebMessage): boolean {
  return (
    m.kind === 'blocks' &&
    Array.isArray(m.data) &&
    (m.data as Block[]).some((b) => (b.elements ?? []).some((e) => e.action_id?.startsWith('tara:answer:')))
  );
}

/** Questions still waiting: none of their buttons tapped, and nothing typed in the thread since. */
function openQuestions(messages: WebMessage[]): WebMessage[] {
  const lastSaid = Math.max(0, ...messages.filter((m) => m.user).map((m) => m.createdAt));
  return messages.filter((m) => isQuestion(m) && waitingButtons(m) && m.createdAt >= lastSaid);
}

/** The session page's open questions, shown after the conversation, where the reply box is. */
export function threadQuestions(messages: WebMessage[], canTap: boolean, now: number): string {
  return openQuestions(messages)
    .map((m) => messageHtml(m, canTap, now))
    .join('');
}

/** A pick note stays open this long: long enough to see a wrong pick, then it folds away. */
const PICK_OPEN_MS = 10 * 60_000;

/**
 * The session page's part: buttons still waiting, open at the top; tara-agent's other posts folded
 * (a person's own messages are in the transcript). Open questions are left to `threadQuestions`.
 */
export function threadNotes(messages: WebMessage[], canTap: boolean, now: number): string {
  const asking = new Set(openQuestions(messages));
  const own = messages.filter((m) => !m.user && m.kind !== 'stream' && !asking.has(m));
  // A question that wasn't tapped but answered by typing is old news: folded with the rest.
  const open = (m: WebMessage) =>
    isPickNote(m) ? now - m.createdAt < PICK_OPEN_MS : waitingButtons(m) && !isQuestion(m);
  const waiting = own.filter(open);
  const rest = own.filter((m) => !open(m) && m.kind !== 'file');
  const shown = waiting.map((m) => messageHtml(m, canTap, now)).join('');
  const folded = rest.length
    ? `<details class="spaced"><summary>Posts in this thread (${rest.length})</summary>${rest
        .map((m) => messageHtml(m, canTap, now, isQuestion(m) && waitingButtons(m)))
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

/**
 * A button in a thread: `POST /buttons`, then a reload to show what it did. A question's own-answer box
 * goes the same way, as `tara:answer:other` with the words typed.
 */
export const BUTTONS_SCRIPT = `
document.addEventListener('submit', async (e) => {
  const f = e.target.closest('form.answer-other');
  if (!f) return;
  e.preventDefault();
  const answer = f.answer.value.trim();
  if (!answer) return;
  const b = f.querySelector('button');
  b.disabled = true;
  try {
    await post('/buttons', { channel: f.dataset.channel, ts: f.dataset.ts, threadTs: f.dataset.thread, actionId: 'tara:answer:other', value: answer });
    setTimeout(() => location.reload(), 800);
  } catch (err) { toast(err.message, { error: true }); b.disabled = false; }
});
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
