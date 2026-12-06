import { deflateSync } from 'node:zlib';
import { esc } from './dashboard.js';

/**
 * The dashboard as an installable app (a PWA): its manifest, service worker and icons. These are served
 * without the HTTP token: browsers fetch a manifest and icons without cookies, and none of them holds
 * anything but the agent's name. The app opens on the Inbox (`/inbox`).
 */

const BG = '#090d16';

export function manifest(agentName: string): string {
  return JSON.stringify({
    name: agentName,
    short_name: agentName.slice(0, 12),
    id: '/inbox',
    start_url: '/inbox',
    scope: '/',
    display: 'standalone',
    background_color: BG,
    theme_color: BG,
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    ],
  });
}

/** What the app shows when the dashboard can't be reached (off the tailnet, or the service is down). */
function offlinePage(agentName: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="${BG}"><title>${esc(agentName)}</title></head>
<body style="margin:0;background:${BG};color:#cbd5e1;font:16px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;display:grid;place-items:center;min-height:100vh;text-align:center;padding:24px;box-sizing:border-box">
<div><h1 style="color:#f8fafc;font-size:20px;margin:0 0 8px">Can't reach ${esc(agentName)}</h1><p style="margin:0 0 16px;color:#94a3b8">Check that this device is on the private network (VPN), then try again.</p>
<button onclick="location.reload()" style="background:#38bdf8;color:#04121c;border:0;border-radius:10px;padding:10px 18px;font:inherit;font-weight:600">Try again</button></div></body></html>`;
}

/**
 * The service worker: shows pushed notifications (src/web/push.ts) and opens their page on a tap, puts
 * the Sessions page's Active count on the app icon, and
 * shows the offline page when a page can't load. Nothing is cached: every page is read fresh.
 */
export function serviceWorker(agentName: string): string {
  return `const NAME = ${JSON.stringify(agentName)};
const OFFLINE = ${JSON.stringify(offlinePage(agentName))};
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE, { headers: { 'content-type': 'text/html; charset=utf-8' } })));
});
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: e.data && e.data.text() }; }
  // The Active count goes on the app icon.
  if (typeof d.count === 'number') try { self.navigator.setAppBadge?.(d.count); } catch {}
  // Every push must show a notification (Safari ends the subscription otherwise).
  e.waitUntil(self.registration.showNotification(d.title || NAME, {
    body: d.body || '',
    tag: d.tag,
    renotify: Boolean(d.tag),
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: d.url || '/inbox' },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/inbox', self.location.origin).href;
  e.waitUntil((async () => {
    const own = url.startsWith(self.location.origin);
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = own && wins.find((w) => w.url.startsWith(self.location.origin));
    if (win) { await win.focus(); return win.navigate(url); }
    return self.clients.openWindow(url);
  })());
});
`;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf: Buffer) => {
  let c = 0xffffffff;
  for (const b of buf) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

const rgb = (hex: string) =>
  [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

/**
 * The app icon as a PNG, `size` pixels square: a ring and a dot in the accent colour on the dark
 * background, filling the square (so it also works as a maskable icon, which is cropped to a circle).
 */
export function iconPng(size: number): Buffer {
  const bg = rgb(BG);
  const fg = rgb('#38bdf8');
  const c = size / 2;
  const ring = { r: size * 0.26, w: size * 0.055 };
  const dot = size * 0.085;
  const rows: Buffer[] = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 3);
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - c, y + 0.5 - c);
      // Coverage with a one-pixel soft edge, so the curves aren't jagged.
      const inRing = Math.max(0, Math.min(1, ring.w / 2 + 0.5 - Math.abs(d - ring.r)));
      const inDot = Math.max(0, Math.min(1, dot + 0.5 - d));
      const a = Math.max(inRing, inDot);
      for (let i = 0; i < 3; i++)
        row[1 + x * 3 + i] = Math.round((bg[i] as number) * (1 - a) + (fg[i] as number) * a);
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The PWA's public files by path: content type and body. */
export function pwaFiles(agentName: string): Map<string, { type: string; body: string | Buffer }> {
  return new Map([
    ['/manifest.webmanifest', { type: 'application/manifest+json', body: manifest(agentName) }],
    ['/sw.js', { type: 'text/javascript; charset=utf-8', body: serviceWorker(agentName) }],
    ['/icons/icon-192.png', { type: 'image/png', body: iconPng(192) }],
    ['/icons/icon-512.png', { type: 'image/png', body: iconPng(512) }],
    ['/icons/apple-touch-icon.png', { type: 'image/png', body: iconPng(180) }],
  ]);
}
