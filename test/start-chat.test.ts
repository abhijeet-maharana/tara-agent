import { describe, expect, it } from 'vitest';
import type { Project } from '../src/config/schema.js';
import type { IncomingMessage } from '../src/sessions/manager.js';
import { Store } from '../src/store/store.js';
import { WebChat } from '../src/web/chat.js';
import { chatStarter } from '../src/web/start-chat.js';

const project = (name: string, title: string, about?: string): Project => ({
  dir: `/r/${name}`,
  config: {
    name,
    title,
    about,
    permissionMode: 'default',
    chatModel: 'opus',
    allowedTools: [],
    billing: 'subscription',
    selfImprove: 'off',
  },
});

/** A picker model that answers `answer` and records the prompt. */
function model(answer: string) {
  const prompts: string[] = [];
  const fetchImpl = (async (_u: string, init: RequestInit) => {
    prompts.push(JSON.parse(String(init.body)).messages[0].content);
    return Response.json({ choices: [{ message: { content: answer } }] });
  }) as unknown as typeof fetch;
  return { prompts, fetchImpl };
}

function setup(answer: string, extra: Project[] = []) {
  const store = new Store(':memory:');
  const web = new WebChat(store, '/tmp/tara-web-files-test');
  const handled: IncomingMessage[] = [];
  const stopped: string[] = [];
  const m = model(answer);
  const realFetch = globalThis.fetch;
  globalThis.fetch = m.fetchImpl;
  const chats = chatStarter({
    projects: [project('shop', 'Shop', 'the online store'), project('home', 'Home'), ...extra],
    web,
    store,
    handle: async (msg) => void handled.push(msg),
    stop: (key) => void stopped.push(key),
    jobs: (p) => (p === 'shop' ? [{ id: 'sla', name: 'Order SLA' }] : []),
    picker: { url: 'http://127.0.0.1:1/v1/chat/completions', models: ['fast'] },
    threadPath: (c, ts) => `/t/${c}/${ts}`,
  });
  return {
    store,
    chats,
    handled,
    stopped,
    prompts: m.prompts,
    restore: () => (globalThis.fetch = realFetch),
  };
}

describe('chats from the Inbox', () => {
  it('starts in the chosen project with no note', async () => {
    const t = setup('home');
    try {
      const { channel, ts } = await t.chats.start('shop', 'how are sales?');
      expect(channel).toBe('web-shop');
      expect(t.store.webThread(channel, ts).map((m) => m.kind)).toEqual(['text']);
      expect(t.handled[0]).toMatchObject({
        channel,
        threadTs: ts,
        user: 'dashboard',
        text: 'how are sales?',
      });
      expect(t.prompts).toEqual([]);
    } finally {
      t.restore();
    }
  });

  it('picks with Auto, says so, and moves to another project on a tap', async () => {
    const t = setup('home');
    try {
      const { channel, ts } = await t.chats.start('auto', 'water the plants');
      expect(channel).toBe('web-home');
      expect(t.prompts[0]).toContain('- shop (Shop): the online store');
      expect(t.prompts[0]).toContain('Jobs: Order SLA');
      const [asked, note] = t.store.webThread(channel, ts);
      expect(asked).toMatchObject({ user: 'dashboard', text: 'water the plants' });
      expect(note?.text).toBe('🧭 Auto-picked *Home*.');
      expect(JSON.stringify(note?.data)).toContain('"action_id":"tara:move:shop"');
      expect(JSON.stringify(note?.data)).not.toContain('tara:move:home');

      const moved = await t.chats.move({
        actionId: 'tara:move:shop',
        value: 'shop',
        user: 'dashboard',
        channel,
        messageTs: note?.ts as string,
        threadTs: ts,
      });
      expect(t.stopped).toEqual([`web-home:${ts}`]);
      expect(moved?.url).toMatch(/^\/t\/web-shop\//);
      const there = t.store.webThread('web-shop', moved?.url.split('/')[3] as string);
      expect(there.map((m) => m.text)).toEqual(['water the plants']);
      expect(t.handled.map((m) => m.channel)).toEqual(['web-home', 'web-shop']);
      expect(t.store.getWebMessage(channel, note?.ts as string)?.text).toBe('➡️ Moved to Shop');
    } finally {
      t.restore();
    }
  });

  it('says when the picker gave no answer and the first project was used', async () => {
    const t = setup('no idea');
    try {
      const { channel, ts } = await t.chats.start('auto', 'hello');
      expect(channel).toBe('web-shop');
      expect(t.store.webThread(channel, ts)[1]?.text).toBe(
        "🧭 Auto-picked *Shop* (the picker didn't answer).",
      );
    } finally {
      t.restore();
    }
  });

  it('never lets Auto pick a project that runs as another user, but starts there when chosen', async () => {
    const t = setup('admin', [{ ...project('admin', 'Admin', 'anything on the machine'), runAs: 'owner' }]);
    try {
      const picked = await t.chats.start('auto', 'restart the server');
      expect(picked.channel).not.toBe('web-admin');
      expect(t.prompts[0]).not.toContain('admin');
      expect((await t.chats.start('admin', 'restart the server')).channel).toBe('web-admin');
    } finally {
      t.restore();
    }
  });
});
