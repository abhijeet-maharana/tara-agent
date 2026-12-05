import type { StoredRun } from '../store/store.js';
import type { Attention, AttentionItem, Tier } from './attention.js';
import {
  anchor,
  type DashboardContext,
  esc,
  FAILED,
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
 * The Inbox (`/inbox`): the installed app's first page. What needs the owner in the three tiers of
 * `/attention` (urgent, waiting, later), a box to start a chat, the latest job runs marked "needs you",
 * "failed" or "done", and the switch for push notifications (src/web/push.ts).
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

export function inboxPage(ctx: DashboardContext, v: InboxView): string {
  const items = v.attention?.items ?? [];
  const open = items.filter((i) => i.tier !== 'later').length;
  const tiers = v.attention
    ? TIERS.map(({ tier, title, tone }) => {
        const list = items.filter((i) => i.tier === tier);
        if (!list.length) return '';
        const body = list.map((i) => itemCard(ctx, i, tone, v.now)).join('');
        // Later is only told when asked: folded.
        return tier === 'later'
          ? `<details class="later"><summary>Later (${list.length})</summary>${body}</details>`
          : section(title, body, { sub: String(list.length) });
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
  const chat = !v.chat
    ? ''
    : v.canSay
      ? `<form class="composer inbox-chat" id="chat"><label class="sr-only" for="chat-text">New chat</label>
<textarea id="chat-text" name="text" rows="1" placeholder="Ask ${esc(ctx.agentName)} something…" required></textarea>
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
    : '<div class="empty">No job runs yet.</div>';

  const push = v.push
    ? `<section class="section"><div class="card" id="push" data-can="${v.canSay ? '1' : ''}"><div class="card-head"><div class="grow"><div class="title">Notifications</div><div class="meta" id="push-state">Only urgent items, and none in quiet hours.</div></div><div class="actions"><button type="button" class="btn ghost" id="push-test" hidden>Send a test</button><button type="button" class="btn" id="push-on" hidden>Turn on</button></div></div></div></section>`
    : '';

  return layout(
    ctx,
    'Inbox',
    'Inbox',
    `${pageHead('Inbox', open ? `${open} need${open === 1 ? 's' : ''} you` : undefined)}${clear}${tiers}${notes}${chat}${section(
      'Runs',
      feed,
      { more: '<a class="more" href="/jobs">All jobs</a>' },
    )}${push}`,
    { script: `${INBOX_SCRIPT}${v.voice ? MIC_SCRIPT : ''}${v.push ? PUSH_SCRIPT : ''}` },
  );
}

/** The Inbox's chat box: `POST /chat`, then to the new conversation's page. */
const INBOX_SCRIPT = `
(() => {
  const form = document.getElementById('chat');
  if (!form) return;
  const box = form.querySelector('textarea');
  const fit = () => { box.style.height = 'auto'; box.style.height = box.scrollHeight + 'px'; };
  box.addEventListener('input', fit);
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) form.requestSubmit(); });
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
    { script: `${notes?.script ?? ''}setTimeout(() => location.reload(), 2500);` },
  );
}
