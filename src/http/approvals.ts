import type { SessionChoice } from '../approvals/session-choice.js';
import type { QueueConfig } from '../config/schema.js';
import { nextRun } from '../scheduler/queues.js';
import { SECRET_FINGERPRINT_FIELD, SECRET_INPUT_FIELD, SECRET_RUN_KIND } from '../secrets/secret-runs.js';
import type { Item } from '../store/store.js';
import { AUTO_PROJECT } from '../web/picker.js';
import type { AttentionItem } from './attention.js';
import {
  anchor,
  type DashboardContext,
  esc,
  layout,
  md,
  pageHead,
  projectTag,
  relative,
  section,
  when,
} from './dashboard.js';

/**
 * The Approvals page: every card that waits for a person, from every project. Paused runs wait for a
 * decision; drafts wait for approval (with edits) and then run at their queue's time (in the order
 * set on the Queue page). Tabs: Waiting and Done (the last 30 days).
 */

export type ApprovalsTab = 'waiting' | 'done';
// The Waiting tab also holds failing jobs and red health checks (Problems), so everything that needs a
// person is dealt with on this one page; the Inbox only counts them.

/** The Queue page's tabs: the same three as the Approvals page, with "Queued" on. */
export const queueTabs = (project?: string) => {
  const q = project ? `project=${encodeURIComponent(project)}` : '';
  return `<div class="toolbar"><div class="chips"><a class="chip" href="/approvals${q ? `?${q}` : ''}">Waiting</a><a class="chip on" href="/queue${
    q ? `?${q}` : ''
  }" aria-current="page">Queued</a><a class="chip" href="/approvals?tab=done${q ? `&${q}` : ''}">Done</a></div></div>`;
};

export interface ApprovalsData {
  tab: ApprovalsTab;
  project?: string;
  kind?: string;
  /** Items of the tab (already filtered by project). */
  items: Item[];
  counts: Record<ApprovalsTab, number>;
  /** Queue config per project, for "goes out …". */
  queues: (project: string) => Record<string, QueueConfig>;
  /** This browser holds the decision cookie. */
  canDecide: boolean;
  now: number;
  /** Job names by `project:jobId`, so a card says which job raised it. */
  jobNames?: Map<string, string>;
  /** Each waiting card's advice on where its decision is acted on (a new session or the same one), by id. */
  advice?: Map<string, SessionChoice | undefined>;
  /** Failing jobs and red health checks (from `/attention`), shown as cards first on the Waiting tab. */
  problems?: AttentionItem[];
}

/** A health check's prompt for Fix with Claude: what is wrong, and to say the step when it needs a person. */
export function fixPrompt(p: Pick<AttentionItem, 'title' | 'detail' | 'project'>): string {
  return `${p.title}${p.project ? ` (project ${p.project})` : ''}, as the Health page says: ${
    p.detail ?? 'no detail'
  }\nFind the cause and fix it. If only I can do it (a sign-in, a command that needs sudo), tell me the exact step.`;
}

/**
 * A failing job or a health check (red, or amber: needs a look soon) as a card, like an approval card:
 * what is wrong, since when, the error, and what can be done (Run now, Open, Fix with Claude, Check
 * again). It goes away on its own once it is fixed.
 */
function problemCard(ctx: DashboardContext, p: AttentionItem, canAct: boolean, now: number): string {
  // A failing job, or a health check about a job's missed start: both can be run now.
  const job = /^job-failing:([^/]+)\/([^:]+)/.exec(p.key) ?? /^health:jobs:([^:]+):slot:([^:]+):/.exec(p.key);
  const failing = p.kind === 'job-failing';
  const name = p.title.replace(/ (failed|has a problem|needs a look).*$/, '');
  const run =
    job && canAct
      ? `<button type="button" class="btn ghost" data-action="run" data-job="${esc(job[1] as string)}/${esc(job[2] as string)}" data-name="${esc(name)}">Run now</button>`
      : '';
  let host = '';
  try {
    host = p.link ? new URL(p.link).host : '';
  } catch {}
  const open = host
    ? `<a class="btn ghost" href="${esc(p.link as string)}" target="_blank" rel="noopener">Open ${esc(host)}</a>`
    : '';
  const fix =
    !failing && canAct
      ? `<button type="button" class="btn ghost" data-fix="${esc(fixPrompt(p))}" data-project="${esc(p.project ?? AUTO_PROJECT)}">Fix with Claude</button>`
      : '';
  const rest = failing
    ? `<a class="btn quiet" href="/jobs#${anchor({ project: job?.[1] as string, id: job?.[2] as string })}">See its runs</a>`
    : `${canAct ? '<button type="button" class="btn quiet" data-recheck>Check again</button>' : ''}<a class="btn quiet" href="/health">Open Health</a>`;
  // Skip hides it until it fails again (a new streak, or red again after being fine).
  const skip = canAct
    ? `<button type="button" class="btn quiet" data-skip="${esc(p.key)}" title="Hide it until it fails again">Skip</button>`
    : '';
  return `<article class="card item ${p.warn ? 'warn' : 'bad'}" data-problem="${esc(p.key)}">
<div class="card-head"><div class="grow"><span class="title">${esc(p.title)}</span>
<div class="meta">${p.project ? projectTag(ctx, p.project) : ''}<span>${failing ? 'job' : p.warn ? 'health check · needs a look soon' : 'health check'}</span>${
    p.at ? `<span>since ${esc(relative(p.at, now))}</span>` : ''
  }</div></div></div>
${p.detail ? `<pre>${esc(p.detail)}</pre>` : ''}
<div class="actions">${run}${open}${fix}${rest}${skip}</div></article>`;
}

/** The Problems section: failing jobs first, then health checks. */
function problemsSection(
  ctx: DashboardContext,
  problems: AttentionItem[],
  canAct: boolean,
  now: number,
): string {
  if (!problems.length) return '';
  const order = (p: AttentionItem) => (p.kind === 'job-failing' ? 0 : p.warn ? 2 : 1);
  const cards = [...problems]
    .sort((a, b) => order(a) - order(b))
    .map((p) => problemCard(ctx, p, canAct, now));
  return `<div data-group id="problems">${section('Problems', cards.join(''), {
    sub: `${problems.length} · failing jobs, then red and amber health checks; each goes away once fixed, or Skip it until it fails again`,
  })}</div>`;
}

/**
 * The page of the session a card belongs to (`/t/<channel>/<ts>`): its conversation, live while it
 * runs, with a box to write in. Cards link there instead of holding a chat of their own.
 */
export function sessionLink(item: Pick<Item, 'channel' | 'threadTs'>): string | undefined {
  return item.channel && item.threadTs
    ? `/t/${encodeURIComponent(item.channel)}/${encodeURIComponent(item.threadTs)}`
    : undefined;
}

/** Most items a tab lists (and counts). */
export const ITEMS_LIMIT = 500;
const DAY_MS = 86_400_000;
/** Kind chips shown before "More". */
const TOP_KINDS = 6;

/** Cards that only tell (their first option, e.g. "Seen", just closes them): not counted as waiting. */
export const isNotice = (item: Pick<Item, 'kind'>) => item.kind === 'notice';
/**
 * A job's run is paused until this card is decided. (Every card has a thread, so the job id is
 * the sign: a script's question or a notice has none.)
 */
export const runWaits = (item: Pick<Item, 'mode' | 'jobId' | 'kind'>) =>
  item.mode === 'resume' && Boolean(item.jobId) && !isNotice(item);

const ACRONYMS = new Set([
  'ga4',
  'seo',
  'b2b',
  'b2c',
  'x',
  'gbp',
  'ci',
  'pr',
  'ui',
  'api',
  'sla',
  'rto',
  'gst',
  'pnl',
  'qr',
]);
/** "seo-code-change" → "SEO code change", "decision" → "Decisions". */
export const kindLabel = (kind: string) => {
  if (kind === 'decision') return 'Decisions';
  const words = kind
    .split(/[-_\s]+/)
    .map((w) => (ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w.toLowerCase()));
  const text = words.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
};

const STATUS_TONE: Record<string, string> = {
  done: 'ok',
  approved: '',
  running: '',
  failed: 'bad',
  uncertain: 'warn',
  rejected: 'dim',
  expired: 'dim',
  cancelled: 'dim',
};

const APPROVALS_SCRIPT = `
const card = (el) => el.closest('[data-item]');
// A problem's Skip: hidden until it fails again.
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-skip]');
  if (!b) return;
  b.disabled = true;
  try {
    await post('/attention/skip', { key: b.dataset.skip });
    b.closest('[data-problem]').remove();
    toast('Skipped. It comes back if it fails again.');
  } catch (err) { toast(err.message, { error: true }); b.disabled = false; }
});
// A health card's Fix with Claude: a new chat about it, opened.
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-fix]');
  if (!b) return;
  b.disabled = true;
  try { const r = await post('/chat', { project: b.dataset.project, text: b.dataset.fix }); location.href = r.url; }
  catch (err) { toast(err.message, { error: true }); b.disabled = false; }
});
// A health card's Check again: runs every check now, then shows the result.
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-recheck]');
  if (!b) return;
  b.disabled = true;
  try { await post('/health/check'); toast('Checked again'); reload(); } catch (err) { toast(err.message, { error: true }); b.disabled = false; }
});
const editedFields = (c) => {
  const out = {};
  c.querySelectorAll('[data-field]').forEach((f) => {
    const value = f.dataset.type === 'list' ? f.value.split('\\n').map((l) => l.trim()).filter(Boolean) : f.value;
    if (JSON.stringify(value) !== f.dataset.original) out[f.dataset.field] = value;
  });
  return out;
};
const decide = async (c, option, runNow, session) => {
  const reply = c.querySelector('[data-reply]')?.value.trim() || undefined;
  if (option === 'Revise' && !reply) { c.classList.add('open'); c.querySelector('[data-reply]').focus(); return toast('Say what to change, then press Revise again'); }
  const was = [...c.querySelectorAll('button')].map((b) => b.disabled);
  c.querySelectorAll('button').forEach((b) => (b.disabled = true));
  try {
    const mode = session || c.querySelector('[data-session]:checked')?.value || undefined;
    const box = c.querySelector('[data-secret]');
    const secret = box && !/^(reject|deny|no|cancel|stop|decline|skip)/i.test(option) ? box.value : undefined;
    if (box && secret !== undefined && !secret.trim()) { box.focus(); c.querySelectorAll('button').forEach((b, i) => (b.disabled = was[i])); return toast('Type the value first'); }
    const r = await post('/items/' + c.dataset.item + '/decide', { option, fields: editedFields(c), reply, runNow: Boolean(runNow), seen: Number(c.dataset.version), session: mode, secret });
    if (box) box.value = '';
    if (option === 'Revise') {
      // The card keeps waiting: it shows the request until the agent's new version replaces it.
      if (r.item?.updatedAt) c.dataset.version = r.item.updatedAt;
      let note = c.querySelector('.revising');
      if (!note) { note = document.createElement('div'); note.className = 'revising'; c.querySelector('.reply').before(note); }
      note.textContent = '✏️ Revising: ' + reply + '. ' + AGENT + ' is on it; this card updates when the new version is ready.';
      c.querySelector('[data-reply]').value = '';
      c.querySelectorAll('button').forEach((b, i) => (b.disabled = was[i]));
      return toast('Sent to ' + AGENT + '. The card stays here and updates with the new version.');
    }
    toast(option + ': ' + c.dataset.title);
    c.remove();
    document.querySelectorAll('[data-group]').forEach((g) => { if (!g.querySelector('[data-item]')) g.remove(); });
  } catch (err) {
    toast(err.message, { error: true });
    c.querySelectorAll('button').forEach((b, i) => (b.disabled = was[i]));
  }
};
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.decide) return decide(card(b), b.dataset.decide, b.dataset.now, b.dataset.mode);
  if (b.dataset.fold !== undefined) { const c = card(b); const open = c.classList.toggle('open'); b.setAttribute('aria-expanded', open); return; }
  if (b.dataset.expand !== undefined) { const body = card(b).querySelector('.body'); body.classList.toggle('open'); b.textContent = body.classList.contains('open') ? 'Show less' : 'Show all'; return; }
  if (b.dataset.openNote !== undefined) { const c = card(b); c.classList.add('open'); c.querySelector('[data-fold]')?.setAttribute('aria-expanded', 'true'); c.querySelector('[data-reply]').focus(); return; }
  // A note without a decision: to the agent in the card's session, whose page then shows the answer live.
  // The card keeps waiting here.
  if (b.dataset.note !== undefined) {
    const c = card(b), box = c.querySelector('[data-reply]'), text = box.value.trim();
    if (!text) { box.focus(); return toast('Write the note first'); }
    b.disabled = true;
    try {
      const r = await post('/items/' + c.dataset.item + '/note', { text });
      box.value = '';
      if (r.session) { location.href = r.session; return; }
      toast('Sent to ' + AGENT + '. The answer shows in the session of this card.');
    } catch (err) { toast(err.message, { error: true }); }
    b.disabled = false;
    return;
  }
  if (b.dataset.resolve) {
    const c = card(b);
    b.disabled = true;
    try { await post('/items/' + c.dataset.item + '/resolve', { outcome: b.dataset.resolve }); toast(b.dataset.done); reload(); } catch (err) { toast(err.message, { error: true }); b.disabled = false; }
    return;
  }
  if (b.dataset.cancel) {
    if (!(await ask('Cancel "' + b.dataset.title + '"?', 'It will not run. ' + AGENT + ' can propose it again.', 'Cancel it', true))) return;
    try { await post('/items/' + b.dataset.cancel + '/cancel'); toast('Cancelled'); reload(); } catch (err) { toast(err.message, { error: true }); }
    return;
  }
  if (b.dataset.bulk) {
    const g = b.closest('[data-group]');
    const picked = [...g.querySelectorAll('[data-pick]:checked')].map((x) => x.dataset.pick);
    const ids = picked.length ? picked : [...g.querySelectorAll('[data-item][data-clean]')].map((x) => x.dataset.item);
    if (!ids.length) return toast('Nothing that can be approved as it is', { error: true });
    const seen = b.dataset.notice !== undefined;
    if (!seen && !(await ask('Approve ' + ids.length + (ids.length === 1 ? ' item?' : ' items?'), 'Each runs at its queue\\'s time, as it is now. Unsaved edits on these cards are not included.', 'Approve ' + ids.length))) return;
    try {
      const seen = Object.fromEntries(ids.map((id) => [id, Number(document.getElementById('item-' + id)?.dataset.version)]).filter(([, v]) => v));
      const r = await post('/items/bulk', { ids, option: b.dataset.bulk, seen });
      toast(r.decided.length + (seen ? ' marked ' + b.dataset.bulk.toLowerCase() : ' approved') + (r.failed.length ? ', ' + r.failed.length + ' not: ' + r.failed[0].error : ''), r.failed.length ? { error: true } : {});
      reload();
    } catch (err) { toast(err.message, { error: true }); }
  }
});
// A link to one card (#item-…) opens it.
const target = location.hash.startsWith('#item-') && document.getElementById(location.hash.slice(1));
if (target) { target.classList.add('open'); target.querySelector('[data-fold]')?.setAttribute('aria-expanded', 'true'); }
document.addEventListener('input', (e) => {
  const f = e.target.closest('[data-field]');
  if (!f || !f.dataset.max) return;
  const n = f.value.length;
  const count = f.parentElement.querySelector('.count');
  count.textContent = n + '/' + f.dataset.max;
  count.classList.toggle('over', n > Number(f.dataset.max));
});
document.addEventListener('change', (e) => {
  const pick = e.target.closest('[data-pick]');
  if (!pick) return;
  const g = pick.closest('[data-group]');
  const n = g.querySelectorAll('[data-pick]:checked').length;
  const b = g.querySelector('[data-bulk]');
  if (b) b.textContent = n ? 'Approve ' + n + ' selected' : b.dataset.label;
});
`;

const APPROVALS_CSS = `<style>
.item .handoff{margin-top:8px;font-size:13px}.item .handoff>summary{cursor:pointer;color:var(--text-dim)}.item .body{margin-top:8px;font-size:14px;overflow-wrap:anywhere}.item .body.long:not(.open){max-height:260px;overflow:hidden;-webkit-mask-image:linear-gradient(#000 75%,transparent);mask-image:linear-gradient(#000 75%,transparent)}
.btn.expand{margin-top:6px}
.media{display:flex;gap:8px;overflow-x:auto;margin-top:10px;align-items:flex-start}.media img,.media video{height:180px;border-radius:8px;border:1px solid var(--border);background:var(--bg)}.media video{height:min(62vh,520px);max-width:100%;aspect-ratio:9/16;background:#000;object-fit:contain}
.fieldset{display:grid;gap:10px;margin-top:12px}.fieldset .field{position:relative}
.fieldset textarea{min-height:90px;width:100%;min-width:0}.fieldset input.input{width:100%;min-width:0}
.count{position:absolute;right:8px;top:0;font-size:11px;color:var(--text-dim)}.count.over{color:var(--red);font-weight:600}
.checks{list-style:none;margin:10px 0 0;padding:0;display:grid;gap:4px;font-size:13px}
.checks li::before{content:'⚠ ';}.checks li.bad{color:var(--red)}.checks li.warn{color:var(--amber)}
.reply{margin-top:10px}.reply textarea{width:100%;min-width:0;min-height:60px}.reply .actions{margin-top:8px;align-items:center}.reply .hint{font-size:12.5px}
.advice{margin-top:10px;font-size:13px;color:var(--text-dim);display:flex;gap:6px 14px;flex-wrap:wrap;align-items:center}
.advice b{color:var(--text)}.advice label{display:inline-flex;gap:5px;align-items:center;cursor:pointer}
.item .actions{margin-top:12px}.pick{width:18px;height:18px;accent-color:var(--accent)}
.revising{color:var(--amber);font-size:13px;margin-top:8px}
.why{color:var(--red);font-size:13px;margin-top:10px;line-height:1.4}
.merged{padding:4px 15px 2px}.merged .sub-head{margin:8px 0}
.merged>.item{border:0;border-top:1px solid var(--border);border-radius:0;margin:0;padding-left:0;padding-right:0;background:none}
.merged>.item.bad .title{color:var(--red)}
.result{font-size:13px;color:var(--text-dim);margin-top:4px;overflow-wrap:anywhere}
.item:not(.open) .fold{display:none}.item:not(.open) .actions{margin-top:8px}.item:not(.open){padding-top:10px;padding-bottom:10px}
.kinds-more>summary{display:block;list-style:none}.kinds-more>summary::-webkit-details-marker{display:none}
.kinds-more .chips{margin-top:6px}
.sub-head{margin:14px 0 8px}.sub-head h3{margin:0;font-size:14px;color:var(--text-heading)}.sub-head .more{margin-left:auto}
.lock{color:var(--amber);background:var(--amber-dim);border-radius:var(--radius);padding:11px 14px;margin-bottom:14px}
</style>`;

function fieldHtml(f: Item['fields'][number], editable: boolean, item?: Item): string {
  // A secret-run card's value is typed here, sent once with the decision and never stored on the card.
  if (item?.kind === SECRET_RUN_KIND && f.key === SECRET_FINGERPRINT_FIELD) return '';
  if (item?.kind === SECRET_RUN_KIND && item.mode === 'resume' && f.key === SECRET_INPUT_FIELD)
    return editable && item.status === 'pending'
      ? `<label class="field">${esc(f.label)} (sent only to the command, never stored)<input class="input" type="password" data-secret autocomplete="off" spellcheck="false"></label>`
      : '';
  const value = Array.isArray(f.value) ? f.value.join('\n') : f.value;
  const original = esc(JSON.stringify(f.value));
  const attrs = `data-field="${esc(f.key)}" data-type="${f.type}" data-original="${original}"${f.maxLength ? ` data-max="${f.maxLength}"` : ''}${
    editable && !f.readOnly ? '' : ' readonly'
  }`;
  const count = f.maxLength
    ? `<span class="count${value.length > f.maxLength ? ' over' : ''}">${value.length}/${f.maxLength}</span>`
    : '';
  // A one-line field whose value has line breaks (a tweet) still needs a box that keeps them.
  const input =
    f.type === 'text' && !value.includes('\n')
      ? `<input class="input" ${attrs} value="${esc(value)}">`
      : `<textarea class="input" ${attrs} rows="${Math.min(12, Math.max(3, value.split('\n').length + 1))}">${esc(value)}</textarea>`;
  return `<label class="field">${esc(f.label)}${count}${input}</label>`;
}

/** Web and same-site links only: a `javascript:` or `data:` URL on a card would run on the dashboard. */
export const safeMediaUrl = (url: string) => /^(https?:\/\/|\/(?![/\\]))/i.test(url.trim());

export function mediaHtml(item: Item): string {
  const media = item.media.filter((m) => safeMediaUrl(m.url));
  if (!media.length) return '';
  return `<div class="media">${media
    .map((m) =>
      m.type === 'video'
        ? `<video src="${esc(m.url)}"${m.poster && safeMediaUrl(m.poster) ? ` poster="${esc(m.poster)}"` : ''} controls playsinline preload="none" title="${esc(m.caption ?? '')}"></video>`
        : m.type === 'file'
          ? `<a class="chip" href="${esc(m.url)}" target="_blank" rel="noopener noreferrer">📄 ${esc(m.caption ?? 'Open file')} ↗</a>`
          : `<a href="${esc(m.url)}" target="_blank" rel="noopener noreferrer"><img src="${esc(m.url)}" alt="${esc(m.caption ?? '')}" loading="lazy"></a>`,
    )
    .join('')}</div>`;
}

/** "goes out Tue 14:40 · linkedin · EU" (`withQueue` false: without the queue's name). */
export function goesOut(
  ctx: DashboardContext,
  item: Item,
  queues: ApprovalsData['queues'],
  now: number,
  withQueue = true,
): string {
  if (item.mode !== 'queue') return '';
  const all = queues(item.project);
  const cfg = all[item.queue ?? ''];
  const at = nextRun(item, cfg?.fills ? all[cfg.fills] : cfg, ctx.timeZone, now);
  const where = [withQueue && item.queue, item.window].filter(Boolean).join(' · ');
  return `<span>${at ? `goes out ${esc(at <= now + 60_000 ? 'now' : when(at, ctx.timeZone))}` : 'no window coming up'}${where ? ` · ${esc(where)}` : ''}</span>`;
}

/** "expires in 5h" when a waiting card has less than a day left (project `approvals.expireDays`, default 7). */
function expiresSoon(ctx: DashboardContext, item: Item, now: number): string {
  const days = ctx.projects.find((p) => p.config.name === item.project)?.config.approvals?.expireDays ?? 7;
  const at = item.createdAt + days * DAY_MS;
  return at - now < DAY_MS ? `<span class="tag bad">expires ${esc(relative(at, now))}</span>` : '';
}

/**
 * Where a decision is acted on: the advice and why, and (when the card can do both) a choice to use the
 * other one. Picked before an option; the default is the advice, which the thread's card shows too.
 */
function adviceHtml(id: string, choice: SessionChoice | undefined, canDecide: boolean): string {
  if (!choice) return '';
  const text = (mode: SessionChoice['mode']) =>
    mode === 'new' ? 'a new session will be created' : 'continues in the existing session';
  const line = `<span>Upon approval, <b>${text(choice.mode)}</b> · ${esc(choice.why)}</span>`;
  if (!choice.alternative || !canDecide) return `<div class="advice">${line}</div>`;
  const radio = (mode: SessionChoice['mode'], label: string) =>
    `<label><input type="radio" data-session name="session-${esc(id)}" value="${mode}"${mode === choice.mode ? ' checked' : ''}> ${label}</label>`;
  return `<div class="advice">${line}${radio(choice.mode, 'as advised')}${radio(
    choice.alternative,
    choice.alternative === 'new' ? 'use a new session' : 'continue the existing session',
  )}</div>`;
}

function waitingCard(
  ctx: DashboardContext,
  item: Item,
  data: ApprovalsData,
  multi: boolean,
  open = false,
): string {
  const blocking = item.checks.some((c) => c.blocking);
  const blockers = item.checks.filter((c) => c.blocking).map((c) => c.text);
  const source = item.source ? (data.jobNames?.get(`${item.project}:${item.source}`) ?? item.source) : '';
  const expiry = expiresSoon(ctx, item, data.now);
  const long = (item.body?.length ?? 0) > 700;
  const advice = data.advice?.get(item.id);
  const session = sessionLink(item);
  const buttons = data.canDecide
    ? [
        ...item.options.map((o, i) => {
          const negative = /^(reject|deny|no|cancel|stop|decline|skip)/i.test(o);
          const kind = i === 0 ? 'green' : negative ? 'quiet' : 'ghost';
          return `<button type="button" class="btn ${kind}" data-decide="${esc(o)}"${!negative && blocking ? ` disabled title="${esc(`Can't ${o.toLowerCase()} yet: ${blockers.join('; ')}`)}"` : ''}>${esc(o)}</button>`;
        }),
        item.mode === 'queue' && item.options[0]
          ? `<button type="button" class="btn quiet" data-decide="${esc(item.options[0])}" data-now="1"${blocking ? ' disabled' : ''} title="Skip the window and run as soon as the queue is free">${esc(item.options[0])} &amp; run now</button>`
          : '',
        `<button type="button" class="btn ${blocking ? 'ghost' : 'quiet'}" data-open-note>${blocking ? 'Fix it…' : item.mode === 'queue' ? 'Revise or ask…' : 'Ask…'}</button>`,
        session
          ? `<a class="btn quiet" href="${esc(session)}" title="The session behind this card, live: watch it and write to ${esc(ctx.agentName)} there">Open session ↗</a>`
          : '',
      ].join('')
    : session
      ? `<a class="btn quiet" href="${esc(session)}">Open session ↗</a>`
      : '';
  // Why an option is off, next to it: the checks alone sit inside the folded card.
  const why = blocking
    ? `<div class="why">⛔ ${item.options[0] ? `${esc(item.options[0])} is off: ` : ''}${esc(blockers.join('; '))}.${
        data.canDecide
          ? ` Tell ${esc(ctx.agentName)} the fix with <b>Fix it…</b> (it makes a new version), or skip it.`
          : ''
      }</div>`
    : '';
  return `<article class="card item${blocking ? ' bad' : ''}${open ? ' open' : ''}" id="item-${esc(item.id)}" data-item="${esc(item.id)}" data-version="${item.updatedAt}" data-title="${esc(item.title)}"${
    blocking ? '' : ' data-clean'
  }>
<div class="card-head"><div class="grow"><button type="button" class="fold-btn" data-fold aria-expanded="${open}"><span class="title">${esc(item.title)}</span></button>
<div class="meta">${multi ? projectTag(ctx, item.project) : ''}${source ? `<span>${esc(source)}</span>` : ''}${
    runWaits(item) ? '<span class="tag warn">a run is waiting</span>' : ''
  }<span>${esc(relative(item.createdAt, data.now))}</span>${expiry}${goesOut(ctx, item, data.queues, data.now)}${
    item.checks.length
      ? `<span class="tag ${blocking ? 'bad' : 'warn'}">${item.checks.length} ${item.checks.length === 1 ? 'check' : 'checks'}</span>`
      : ''
  }</div></div>${
    data.canDecide && item.mode === 'queue' && !blocking
      ? `<input type="checkbox" class="pick" data-pick="${esc(item.id)}" aria-label="Select">`
      : ''
  }</div>
<div class="fold">
${item.body ? `<div class="body${long ? ' long' : ''}">${md(item.body)}</div>${long ? '<button type="button" class="btn quiet expand" data-expand>Show all</button>' : ''}` : ''}
${
  item.handoff
    ? `<details class="handoff"><summary>Handoff notes · what a new session gets to act on it</summary><div class="body">${md(item.handoff)}</div></details>`
    : ''
}
${mediaHtml(item)}
${item.fields.length ? `<div class="fieldset">${item.fields.map((f) => fieldHtml(f, data.canDecide, item)).join('')}</div>` : ''}
${item.checks.length ? `<ul class="checks">${item.checks.map((c) => `<li class="${c.blocking ? 'bad' : 'warn'}">${esc(c.text)}</li>`).join('')}</ul>` : ''}
${item.reply ? `<div class="revising">✏️ Revising: ${esc(item.reply)}. ${esc(ctx.agentName)} is on it; this card updates when the new version is ready.</div>` : ''}
${
  data.canDecide
    ? `<div class="reply"><textarea class="input" data-reply rows="2" placeholder="${
        item.mode === 'queue'
          ? `What should change (Revise: ${esc(ctx.agentName)} makes a new version), or a question for ${esc(ctx.agentName)} (Send)`
          : `A note or question for ${esc(ctx.agentName)}`
      }"></textarea><div class="actions"><button type="button" class="btn ghost" data-note title="Goes to ${esc(ctx.agentName)} in the card's session, which then opens; the card keeps waiting">Send</button>${
        item.mode === 'queue'
          ? '<button type="button" class="btn ghost" data-decide="Revise">Revise</button>'
          : ''
      }<span class="dim hint">Send asks ${esc(ctx.agentName)} without deciding and opens the session to see the answer live. Or pick an option: the note goes with your decision.</span></div></div>`
    : ''
}
</div>
${why}${adviceHtml(item.id, advice, data.canDecide)}${buttons ? `<div class="actions">${buttons}</div>` : ''}</article>`;
}

/** A send whose run never said whether it went out: what it was, why it is unsure, and three answers. */
function uncertainCard(ctx: DashboardContext, item: Item, data: ApprovalsData, multi: boolean): string {
  const btn = (outcome: string, label: string, done: string, cls = 'ghost') =>
    `<button type="button" class="btn ${cls}" data-resolve="${outcome}" data-done="${esc(done)}">${esc(label)}</button>`;
  return `<article class="card" data-item="${esc(item.id)}"><div class="row"><span class="dot warn"></span><span class="grow"><span class="title">${esc(item.title)}</span>
<span class="meta">${multi ? projectTag(ctx, item.project) : ''}<span class="tag warn">uncertain</span><span>${esc(kindLabel(item.kind))}</span><span>${esc(
    relative(item.finishedAt ?? item.updatedAt, data.now),
  )}</span></span>${item.result ? `<div class="result">${esc(item.result.slice(0, 400))}</div>` : ''}</span></div>${
    data.canDecide
      ? `<div class="actions">${btn('sent', 'It went out', 'Marked as sent', '')}${btn('retry', "It didn't: send again", 'Queued again')}${btn('drop', 'Drop it', 'Dropped')}</div>`
      : ''
  }</article>`;
}

function doneRow(ctx: DashboardContext, item: Item, data: ApprovalsData, multi: boolean): string {
  return `<div class="row"><span class="dot ${STATUS_TONE[item.status] === 'ok' ? 'ok' : STATUS_TONE[item.status] === 'bad' ? 'bad' : 'dim'}"></span><span class="grow"><span class="title">${esc(item.title)}</span>
<span class="meta">${multi ? projectTag(ctx, item.project) : ''}<span class="tag ${STATUS_TONE[item.status] ?? 'dim'}">${esc(item.status)}</span><span>${esc(
    kindLabel(item.kind),
  )}</span>${item.decision ? `<span>${esc(item.decision)}</span>` : ''}<span>${esc(relative(item.finishedAt ?? item.updatedAt, data.now))}</span></span>${
    item.result ? `<div class="result">${esc(item.result.slice(0, 300))}</div>` : ''
  }</span></div>`;
}

/**
 * The Waiting tab's cards, by section: sends that may have gone out, questions, notices, drafts by kind.
 * Empty when nothing waits.
 */
function waitingSections(ctx: DashboardContext, data: ApprovalsData, multi: boolean, items: Item[]): string {
  let shown = items;
  const oldest = (a: Item, b: Item) => a.createdAt - b.createdAt;
  // Sends whose run never said how it went: first, they may have gone out.
  const unsure = shown.filter((i) => i.status === 'uncertain');
  shown = shown.filter((i) => i.status !== 'uncertain');
  // Only a card or two on screen (a filter): open them.
  const openAll = shown.length <= 2;
  const cards = (items: Item[]) => items.map((i) => waitingCard(ctx, i, data, multi, openAll)).join('');
  // Questions: a paused run (or a script) needs an answer. The runs that wait come first, then the oldest.
  const questions = shown
    .filter((i) => i.mode !== 'queue' && !isNotice(i))
    .sort((a, b) => Number(runWaits(b)) - Number(runWaits(a)) || oldest(a, b));
  // Drafts that go out once approved, by kind (most first), each kind with its Approve all.
  const drafts = shown.filter((i) => i.mode === 'queue');
  const inKind = (k: string) => drafts.filter((i) => i.kind === k);
  const draftKinds = [...new Set(drafts.map((i) => i.kind))].sort(
    (a, b) => inKind(b).length - inKind(a).length,
  );
  const notices = shown.filter((i) => i.mode !== 'queue' && isNotice(i)).sort(oldest);
  const seen = notices[0]?.options[0];
  return [
    problemsSection(ctx, data.problems ?? [], data.canDecide, data.now),
    unsure.length
      ? `<div data-group>${section(
          'Did these go out?',
          unsure.map((i) => uncertainCard(ctx, i, data, multi)).join(''),
          { sub: `${unsure.length} · their run stopped before saying; never sent again on its own` },
        )}</div>`
      : '',
    questions.length
      ? `<div data-group>${section('Needs your answer', cards(questions), {
          sub: `${questions.length} · paused runs first, then the oldest`,
        })}</div>`
      : '',
    notices.length
      ? `<div data-group id="fyi">${section('For your information', cards(notices), {
          sub: `${notices.length} · not counted as waiting`,
          more:
            data.canDecide && seen && notices.length > 1
              ? `<button type="button" class="btn ghost more" data-bulk="${esc(seen)}" data-notice data-label="Mark all ${esc(seen.toLowerCase())}">Mark all ${esc(seen.toLowerCase())}</button>`
              : '',
        })}</div>`
      : '',
    draftKinds.length
      ? `<section class="section"><div class="sec-head"><h2>Drafts to send</h2><span>${drafts.length} · go out at their queue's time once approved</span></div>${draftKinds
          .map((k) => {
            // Ranked drafts (a proposer's priority) first, highest first; the rest oldest first.
            const group = inKind(k).sort(
              (a, b) =>
                Number(b.priority !== undefined) - Number(a.priority !== undefined) ||
                (b.priority ?? 0) - (a.priority ?? 0) ||
                oldest(a, b),
            );
            const clean = group.filter((i) => !i.checks.some((c) => c.blocking));
            const label = `Approve all ${clean.length}`;
            const bulk =
              data.canDecide && clean.length > 1 && group[0]?.options[0]
                ? `<button type="button" class="btn ghost more" data-bulk="${esc(group[0].options[0])}" data-label="${esc(label)}">${esc(label)}</button>`
                : '';
            const stuck = group.length - clean.length;
            const head = `<h3>${esc(kindLabel(k))}</h3><span>${group.length}${stuck ? ` · ${stuck} need a fix` : ''}</span>${bulk}`;
            // Several drafts of one kind: one card with a row each (tap a row to open it), not a stack of cards.
            return group.length > 1
              ? `<div data-group class="card merged"><div class="sec-head sub-head">${head}</div>${cards(group)}</div>`
              : `<div data-group><div class="sec-head sub-head">${head}</div>${cards(group)}</div>`;
          })
          .join('')}</section>`
      : '',
  ].join('');
}

export function approvalsPage(ctx: DashboardContext, data: ApprovalsData): string {
  const multi = !data.project && ctx.projects.length > 1;
  const link = (q: Partial<Record<'tab' | 'project' | 'kind', string | undefined>>) => {
    const p = new URLSearchParams(
      Object.entries({
        tab: data.tab === 'waiting' ? undefined : data.tab,
        project: data.project,
        kind: data.kind,
        ...q,
      }).filter((e): e is [string, string] => Boolean(e[1])),
    );
    return `/approvals${p.size ? `?${p}` : ''}`;
  };
  const tab = (t: ApprovalsTab) =>
    `<a class="chip${data.tab === t ? ' on' : ''}" href="${link({ tab: t === 'waiting' ? '' : t, kind: '' })}">${
      { waiting: 'Waiting', done: 'Done' }[t]
    }<small>${data.counts[t] >= ITEMS_LIMIT ? `${ITEMS_LIMIT}+` : data.counts[t]}</small></a>`;
  // A draft's life in order: waiting for you, approved and in line (the Queue page), done.
  const tabs = `${tab('waiting')}<a class="chip" href="/queue${
    data.project ? `?project=${encodeURIComponent(data.project)}` : ''
  }">Queued</a>${tab('done')}`;
  const projectChips =
    ctx.projects.length > 1
      ? [
          `<a class="chip${data.project ? '' : ' on'}" href="${link({ project: '' })}">All</a>`,
          ...ctx.projects.map(
            (p) =>
              `<a class="chip${data.project === p.config.name ? ' on' : ''}" href="${link({ project: p.config.name })}">${esc(
                p.config.title ?? p.config.name,
              )}</a>`,
          ),
        ].join('')
      : '';
  const count = (k: string) => data.items.filter((i) => i.kind === k).length;
  // Most cards first; the chosen kind always stays in view.
  const kinds = [...new Set(data.items.map((i) => i.kind))].sort(
    (a, b) => count(b) - count(a) || a.localeCompare(b),
  );
  const chip = (k: string) =>
    `<a class="chip${data.kind === k ? ' on' : ''}" href="${link({ kind: k })}">${esc(kindLabel(k))}<small>${count(k)}</small></a>`;
  const top = kinds.filter((k, i) => i < TOP_KINDS || k === data.kind);
  const rest = kinds.filter((k) => !top.includes(k));
  const kindChips =
    kinds.length > 1
      ? `<a class="chip${data.kind ? '' : ' on'}" href="${link({ kind: '' })}">Every kind</a>${top.map(chip).join('')}${
          rest.length
            ? `<details class="kinds-more"><summary class="chip">More<small>${rest.length}</small></summary><div class="chips">${rest.map(chip).join('')}</div></details>`
            : ''
        }`
      : '';
  const shown = data.kind ? data.items.filter((i) => i.kind === data.kind) : data.items;

  let body: string;
  if (data.tab === 'waiting') {
    body = waitingSections(ctx, data, multi, shown);
    if (!body) body = '<div class="clear">✓ Nothing waiting for you.</div>';
  } else {
    body = shown.length
      ? `<div class="todo">${shown.map((i) => doneRow(ctx, i, data, multi)).join('')}</div>`
      : '<div class="empty">Nothing finished in the last 30 days.</div>';
  }

  return layout(
    ctx,
    'Approvals',
    'Approvals',
    `${APPROVALS_CSS}${pageHead('Approvals', "Decide here. Paused runs continue with your answer; approved drafts run at their queue's time, one at a time.")}
${data.canDecide ? '' : '<div class="lock">This browser can look but not decide. <a href="/unlock">Unlock it</a> once with the approvals key (only from your own phone or computer).</div>'}
<div class="toolbar"><div class="chips">${tabs}</div></div>
${projectChips ? `<div class="toolbar"><div class="chips">${projectChips}</div></div>` : ''}
${kindChips ? `<div class="toolbar"><div class="chips">${kindChips}</div></div>` : ''}
${body}`,
    { refresh: data.tab !== 'waiting', script: APPROVALS_SCRIPT },
  );
}

/** The one-time form that gives this browser the decision cookie. */
export function unlockPage(ctx: DashboardContext, error?: string): string {
  return layout(
    ctx,
    'Unlock',
    'Approvals',
    `${pageHead('Unlock this browser', 'Enter the approvals key (TARA_ADMIN_TOKEN) once. Only a person on their own device should do this: decisions are refused from the machine the agent runs on.')}
${error ? `<div class="alert">${esc(error)}</div>` : ''}
<form method="post" action="/unlock" class="card" style="max-width:440px;display:grid;gap:10px">
<label class="field">Approvals key<input class="input" type="password" name="token" autocomplete="current-password" required></label>
<div class="actions"><button type="submit" class="btn">Unlock</button></div></form>`,
  );
}
