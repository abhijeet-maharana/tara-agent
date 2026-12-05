import type { StoredRun } from '../store/store.js';
import type { Attention, AttentionItem, Tier } from './attention.js';
import {
  anchor,
  type DashboardContext,
  esc,
  FAILED,
  type HomeParts,
  headline,
  layout,
  MIC_SCRIPT,
  md,
  pageHead,
  projectTag,
  relative,
  section,
} from './dashboard.js';

/**
 * The Inbox (`/`, and `/inbox` for the installed app): the one start page. What runs now, what needs
 * the owner in the three tiers of `/attention` (urgent, waiting, later), the latest job runs marked
 * "needs you", "failed" or "done", what comes up next, a box to start a chat, and the switch for push
 * notifications (src/web/push.ts).
 */

export type RunLabel = 'needs you' | 'failed' | 'done';

export interface InboxRun {
  run: StoredRun;
  jobName: string;
  label: RunLabel;
  /** Its session page, else its run page. */
  href: string;
}

export interface InboxView {
  /** Undefined until `/attention` has been read once. */
  attention?: Attention;
  runs: InboxRun[];
  /** Runs in the last 24 hours that found nothing to do: one line under the runs. */
  quietRuns?: number;
  /** Waiting notices (cards that only tell): one line that opens them. */
  notices?: number;
  /** Running now, coming up, models (homeParts). */
  home?: HomeParts;
  /** One line from the projects' `.tara/quotes.txt`, picked at random for this visit (see quotes.ts). */
  quote?: string;
  /** Projects a chat can start in. */
  projects: Array<{ name: string; title: string }>;
  /** This browser may start chats and turn on notifications (unlocked, from another device). */
  canSay: boolean;
  /** Chats can start here (`POST /chat`). */
  chat: boolean;
  /** "Auto" is offered first: the server picks the project (src/web/picker.ts). */
  auto?: boolean;
  /** Voice notes are transcribed (`POST /voice`). */
  voice: boolean;
  /** Web Push is set up on the server. */
  push: boolean;
  now: number;
}

/** How a run shows in the feed: it has a card waiting for a decision, it failed, or it is done. */
export function runLabel(run: StoredRun, waiting: boolean): RunLabel {
  if (waiting) return 'needs you';
  return FAILED.includes(run.status) ? 'failed' : 'done';
}

const TIERS: Array<{ tier: Tier; title: string; tone: string }> = [
  { tier: 'urgent', title: 'Urgent', tone: 'bad' },
  { tier: 'waiting', title: 'Waiting', tone: 'warn' },
  { tier: 'later', title: 'Later', tone: '' },
];

const LABEL_TONE: Record<RunLabel, string> = { 'needs you': 'warn', failed: 'bad', done: 'ok' };

/** Where an item opens: its own link, else its job on the Jobs page. */
function itemHref(i: AttentionItem): string | undefined {
  if (i.url) return i.url;
  if (i.kind === 'job-failing' || i.kind === 'job-paused') {
    const m = /^job-(?:failing|paused):([^/]+)\/([^:]+)/.exec(i.key);
    if (m) return `/jobs#${anchor({ project: m[1] as string, id: m[2] as string })}`;
  }
  if (i.kind === 'permission') return '/sessions';
  return undefined;
}

function itemCard(ctx: DashboardContext, i: AttentionItem, tone: string, now: number): string {
  const href = itemHref(i);
  const external = href && /^https?:/.test(href);
  const title = href
    ? `<a class="title" href="${esc(href)}"${external ? ' target="_blank" rel="noopener"' : ''}>${esc(i.title)}</a>`
    : `<span class="title">${esc(i.title)}</span>`;
  return `<article class="card${tone ? ` ${tone}` : ''}">${title}<div class="meta">${
    i.project ? projectTag(ctx, i.project) : ''
  }${i.at ? `<span>${esc(relative(i.at, now))}</span>` : ''}</div>${
    i.detail ? `<div class="meta">${esc(i.detail.split('\n')[0] ?? '')}</div>` : ''
  }</article>`;
}

/** Two or more red health checks show as one card that opens the Health page, so job failures stay in sight. */
function healthCard(list: AttentionItem[], tone: string, now: number): string {
  const names = list.map((i) => i.title.replace(/ has a problem$/, ''));
  const since = Math.min(...list.map((i) => i.at ?? now));
  return `<article class="card${tone ? ` ${tone}` : ''}"><a class="title" href="/health">${list.length} health checks failing</a><div class="meta">${esc(
    names.join(' · '),
  )}</div><div class="meta"><span>since ${esc(relative(since, now))}</span></div></article>`;
}

/** One tier's cards, health checks folded into one when there are several. */
function tierCards(ctx: DashboardContext, list: AttentionItem[], tone: string, now: number): string[] {
  const health = list.filter((i) => i.kind === 'health');
  if (health.length < 2) return list.map((i) => itemCard(ctx, i, tone, now));
  const rest = list.filter((i) => i.kind !== 'health').map((i) => itemCard(ctx, i, tone, now));
  return [...rest, healthCard(health, tone, now)];
}

export function inboxPage(ctx: DashboardContext, v: InboxView): string {
  const items = v.attention?.items ?? [];
  let open = 0;
  const tiers = v.attention
    ? TIERS.map(({ tier, title, tone }) => {
        const list = items.filter((i) => i.tier === tier);
        if (!list.length) return '';
        // Later is only told when asked: folded.
        if (tier === 'later')
          return `<details class="later"><summary>Later (${list.length})</summary>${list
            .map((i) => itemCard(ctx, i, tone, v.now))
            .join('')}</details>`;
        const cards = tierCards(ctx, list, tone, v.now);
        open += cards.length;
        return section(title, cards.join(''), { sub: String(cards.length) });
      }).join('')
    : '<div class="empty">Reading what needs you…</div>';
  const clear =
    v.attention && !open ? '<div class="card ok"><span class="title">✅ Nothing needs you</span></div>' : '';
  const notes = v.attention?.notes.length
    ? `<div class="meta">Couldn't read: ${esc(v.attention.notes.join(' · '))}</div>`
    : '';

  const mic = v.voice
    ? '<button type="button" class="btn quiet mic" data-mic aria-label="Record a voice note" title="Record a voice note">🎤</button>'
    : '';
  // Last on the page and sticky, as in a messaging app: always in reach, above the list it scrolls over.
  const chat = !v.chat
    ? ''
    : v.canSay
      ? `<form class="composer inbox-chat" id="chat"><label class="sr-only" for="chat-text">New chat</label>
<textarea id="chat-text" name="text" rows="1" enterkeyhint="send" placeholder="Ask ${esc(ctx.agentName)} something…" required></textarea>
<div class="composer-bar"><select name="project" class="input chat-project" aria-label="Project">${v.auto ? '<option value="auto">Auto</option>' : ''}${v.projects
          .map((p) => `<option value="${esc(p.name)}">${esc(p.title)}</option>`)
          .join(
            '',
          )}</select><span class="actions">${mic}<button type="submit" class="btn">Start</button></span></div></form>`
      : '<div class="empty"><a href="/unlock">Unlock this browser</a> to start chats here.</div>';

  const feed = v.runs.length
    ? `<ul class="runs inbox-runs">${v.runs
        .map(
          (r) =>
            `<li><a href="${esc(r.href)}"><span class="tag ${LABEL_TONE[r.label]}">${r.label}</span><span class="grow"><b>${esc(
              r.jobName,
            )}</b> <span class="dim">${esc(headline(r.run).slice(0, 140))}</span></span><span class="dim">${esc(
              relative(r.run.endedAt, v.now),
            )}</span></a></li>`,
        )
        .join('')}</ul>`
    : '<div class="empty">No job runs in the last 3 days.</div>';
  const quietLine = v.quietRuns
    ? `<div class="meta">${v.quietRuns} more ${v.quietRuns === 1 ? 'run' : 'runs'} in the last 24 hours found nothing to do</div>`
    : '';
  const noticeLine = v.notices
    ? `<article class="card"><a class="title" href="/approvals#fyi">${v.notices} ${
        v.notices === 1 ? 'notice' : 'notices'
      } to glance at</a><div class="meta">for your information, nothing to decide</div></article>`
    : '';

  const push = v.push
    ? `<section class="section"><div class="card" id="push" data-can="${v.canSay ? '1' : ''}"><div class="card-head"><div class="grow"><div class="title">Notifications</div><div class="meta" id="push-state">Only urgent items, and none in quiet hours.</div></div><div class="actions"><button type="button" class="btn ghost" id="push-test" hidden>Send a test</button><button type="button" class="btn" id="push-on" hidden>Turn on</button></div></div></div></section>`
    : '';

  // #inbox-live is swapped in place by the refresh (INBOX_SCRIPT); the chat box is outside it, so a draft stays.
  return layout(
    ctx,
    'Inbox',
    'Inbox',
    // The refresh keeps the quote (INBOX_SCRIPT): it changes only when the page is opened.
    `<div id="inbox-live">${pageHead('Inbox', open ? `${open} need${open === 1 ? 's' : ''} you` : undefined)}${
      v.quote
        ? `<p class="quote"><span aria-hidden="true">✨</span> <span class="quote-text">${esc(v.quote)}</span></p>`
        : ''
    }${v.home?.nowbar ?? ''}${clear}${tiers}${noticeLine}${notes}${section('Runs', feed + quietLine, {
      sub: 'last 3 days',
      more: '<a class="more" href="/jobs">All jobs →</a>',
    })}${v.home ? v.home.coming + v.home.models : ''}</div>${push}${chat}`,
    { script: `${INBOX_SCRIPT}${v.voice ? MIC_SCRIPT : ''}${v.push ? PUSH_SCRIPT : ''}` },
  );
}

/**
 * The Inbox's script. The list refreshes itself every 20 s and when the app is opened again (an app on a
 * Home Screen has no reload), keeping "Later" open if it was. The chat box: `POST /chat`, then to the new
 * conversation's page.
 */
const INBOX_SCRIPT = `
(() => {
  const live = document.getElementById('inbox-live');
  if (!live) return;
  const refresh = async () => {
    if (document.hidden) return;
    try {
      const r = await fetch(location.pathname, { headers: { accept: 'text/html' } });
      if (!r.ok) return;
      const next = new DOMParser().parseFromString(await r.text(), 'text/html').getElementById('inbox-live');
      if (!next) return;
      // Folded parts (Later, Models) stay open if they were.
      const opened = [...live.querySelectorAll('details')].map((d) => d.open);
      const quote = live.querySelector('.quote-text')?.textContent;
      live.innerHTML = next.innerHTML;
      const fresh = live.querySelector('.quote-text');
      if (fresh && quote) fresh.textContent = quote;
      live.querySelectorAll('details').forEach((d, i) => { if (opened[i]) d.open = true; });
    } catch {}
  };
  setInterval(refresh, 20000);
  document.addEventListener('visibilitychange', refresh);
})();
(() => {
  const form = document.getElementById('chat');
  if (!form) return;
  const box = form.querySelector('textarea');
  const fit = () => { box.style.height = 'auto'; box.style.height = box.scrollHeight + 'px'; };
  box.addEventListener('input', fit);
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    // Enter sends, on every device; Shift + Enter is a new line.
    if (!e.shiftKey) { e.preventDefault(); form.requestSubmit(); }
  });
  const saved = localStorage.getItem('tara:chat-project');
  if (saved && [...form.project.options].some((o) => o.value === saved)) form.project.value = saved;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = box.value.trim();
    if (!text) return;
    const button = form.querySelector('button[type=submit]');
    button.disabled = true;
    try {
      localStorage.setItem('tara:chat-project', form.project.value);
      const r = await post('/chat', { project: form.project.value, text });
      location.href = r.url;
    } catch (err) { toast(err.message, { error: true }); button.disabled = false; }
  });
})();
`;

/** The Notifications card: subscribes this browser to Web Push (`/push/*`). */
const PUSH_SCRIPT = `
(() => {
  const card = document.getElementById('push');
  if (!card) return;
  const state = document.getElementById('push-state');
  const on = document.getElementById('push-on');
  const test = document.getElementById('push-test');
  const say = (t) => { state.textContent = t; };
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !window.isSecureContext)
    return say(/iPhone|iPad/.test(navigator.userAgent) && !standalone
      ? 'On iPhone: open this page over HTTPS, Share → Add to Home Screen, then turn notifications on in the app.'
      : 'This browser can\\'t get notifications here (it needs HTTPS and Web Push).');
  if (!card.dataset.can) return say('Unlock this browser to turn notifications on.');
  const b64 = (s) => { const p = '='.repeat((4 - (s.length % 4)) % 4); const raw = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, (c) => c.charCodeAt(0)); };
  const show = async () => {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    on.hidden = false;
    test.hidden = !sub;
    on.textContent = sub ? 'Turn off' : 'Turn on';
    say(sub ? 'On for this device. Only urgent items, none in quiet hours.' : 'Off for this device. Only urgent items would come, none in quiet hours.');
    return sub;
  };
  on.addEventListener('click', async () => {
    on.disabled = true;
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await post('/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
        await sub.unsubscribe();
      } else {
        if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications are blocked in the settings');
        const { publicKey } = await (await fetch('/push/key')).json();
        const fresh = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(publicKey) });
        await post('/push/subscribe', { subscription: fresh.toJSON() });
        toast('Notifications on');
      }
    } catch (err) { toast(err.message, { error: true }); }
    on.disabled = false;
    show();
  });
  test.addEventListener('click', async () => {
    try { const r = await post('/push/test'); toast(r.sent ? 'Sent: it should show in a few seconds' : 'Nothing was sent'); }
    catch (err) { toast(err.message, { error: true }); }
  });
  show().catch((err) => say(err.message));
})();
`;

/** A chat started a moment ago, before its session exists: what was asked, reloaded until it starts. */
export function startingPage(
  ctx: DashboardContext,
  text: string,
  notes?: { html: string; script?: string },
): string {
  return layout(
    ctx,
    'Starting…',
    'Sessions',
    `${pageHead('Starting…')}<article class="card accent"><div class="title">You</div><div class="md">${md(text)}</div></article>${notes?.html ?? ''}<div class="empty">● ${esc(ctx.agentName)} is starting; this page opens the conversation when it does.</div>`,
    { script: `${notes?.script ?? ''}setTimeout(() => location.reload(), 1000);` },
  );
}
