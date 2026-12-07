import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Approvals } from '../src/approvals/approvals.js';
import { Bridge } from '../src/bridge/bridge.js';
import type { Project } from '../src/config/schema.js';
import type { IncomingMessage } from '../src/sessions/manager.js';
import { Store } from '../src/store/store.js';
import { CONTINUE_LABEL, cardContinuer } from '../src/web/continue-in.js';
import { FakeChat } from './fakes.js';

const silent = { info() {}, warn() {}, error() {} };

function project(name: string): Project {
  return {
    dir: mkdtempSync(path.join(tmpdir(), `tara-continue-${name}-`)),
    config: {
      name,
      permissionMode: 'bypassPermissions',
      chatModel: 'sonnet',
      allowedTools: [],
      billing: 'subscription',
      selfImprove: 'trouble',
    },
  } as Project;
}

function setup(fail = false) {
  const shop = project('shop');
  const chat = new FakeChat('ts');
  const store = new Store(':memory:');
  const handled: IncomingMessage[] = [];
  const started: Array<{ project: string; text: string }> = [];
  let n = 0;
  const now = () => Date.parse('2026-10-26T08:30:00Z');
  const newId = () => `id${++n}`;
  const approvals = new Approvals({
    store,
    chat,
    log: silent,
    projects: [shop],
    timeZone: 'UTC',
    now,
    newId,
    continueIn: {
      label: CONTINUE_LABEL,
      move: cardContinuer({
        projects: [shop],
        user: 'owner',
        web: chat,
        handle: async (msg) => {
          if (fail) throw new Error('no slot');
          handled.push(msg);
        },
        start: async (p, text) => {
          started.push({ project: p, text });
          return { channel: `web-${p}`, ts: '200.1' };
        },
        log: silent,
      }),
    },
  });
  const chats: IncomingMessage[] = [];
  approvals.onChat = async (m) => void chats.push(m);
  const bridge = new Bridge({
    apiUrl: 'http://127.0.0.1:1',
    chat,
    store,
    approvals,
    log: silent,
    projects: [shop],
    timeZone: 'UTC',
    now,
    newId,
  });
  const h = bridge.open({
    project: shop,
    channel: 'web-shop',
    threadTs: '100.1',
    kind: 'chat',
    permissionPrompts: false,
  });
  const token = JSON.parse(readFileSync(h.mcpConfigPath, 'utf8')).mcpServers.tara.env
    .TARA_RUN_TOKEN as string;
  return { shop, chat, store, handled, started, chats, approvals, bridge, token };
}

describe('"Do it with full access" on a "run this yourself" card', () => {
  it('continues the card’s own thread as a person, so it moves to the chat user', async () => {
    const { shop, store, handled, started, chats, approvals, bridge, token } = setup();
    const card = await bridge.requestPrivileged(token, {
      command: 'deploy shop',
      reason: 'the code changed',
    });
    expect(card.options).toEqual(['I ran it, continue', CONTINUE_LABEL, 'Reject']);

    await approvals.decide(card.id as string, { option: CONTINUE_LABEL, by: 'dashboard', reply: 'go' });
    await approvals.settled();

    expect(store.getItem(card.id as string)?.status).toBe('done');
    expect(chats).toEqual([]); // not the usual decision message
    expect(started).toEqual([]);
    const [msg] = handled;
    expect(msg).toMatchObject({ channel: 'web-shop', threadTs: '100.1', user: 'dashboard' });
    expect(msg?.text).toContain(`USER DECISION on "Run as root: deploy shop": ${CONTINUE_LABEL}`);
    expect(msg?.text).toContain('now runs as owner');
    expect(msg?.text).toContain(`The work is in ${shop.dir}`);
    expect(msg?.text).toContain('Note: go');
    expect(msg?.text).toContain('```\ndeploy shop\n```');
  });

  it('says so in the thread when it could not continue', async () => {
    const { chat, approvals, bridge, token } = setup(true);
    const card = await bridge.requestPrivileged(token, { command: 'y', reason: 'r' });
    await approvals.decide(card.id as string, { option: CONTINUE_LABEL, by: 'dashboard' });
    await approvals.settled();
    expect(chat.blockPosts.at(-1)?.text).toBe(
      '⚠️ Could not continue with full access: no slot. Run the command yourself, then reply here.',
    );
  });
});
