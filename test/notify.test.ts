import { describe, expect, it } from 'vitest';
import type { Attention, AttentionItem } from '../src/http/attention.js';
import { Store } from '../src/store/store.js';
import { Notifier, type SlackPost, slackEscape } from '../src/web/notify.js';

const silent = { info() {}, warn() {}, error() {} };
const TOKEN = 'xoxb-test-secret';
const DASH = 'https://desk.example.ts.net';
/** 12:00 UTC: outside the default quiet hours. */
const NOON = Date.parse('2026-12-05T12:00:00Z');
const item = (over: Partial<AttentionItem>): AttentionItem => ({
  key: 'job-failing:shop/sync:1',
  tier: 'urgent',
  kind: 'job-failing',
  project: 'shop',
  title: 'Sync failed',
  url: '/approvals#problems',
  ...over,
});

function make(
  items: AttentionItem[],
  over: { now?: () => number; post?: SlackPost; waiting?: boolean; token?: string | null } = {},
) {
  const store = new Store(':memory:');
  const sent: string[] = [];
  const warnings: string[] = [];
  const attention: Attention = { items, notes: [] };
  const notifier = new Notifier({
    store,
    token: over.token === null ? undefined : (over.token ?? TOKEN),
    channel: 'U0OWNER01',
    dashboardUrl: DASH,
    attention: async () => attention,
    waiting: over.waiting,
    projectTitle: (n) => (n === 'shop' ? 'Shop' : n),
    timeZone: 'UTC',
    log: { ...silent, warn: (m: string) => void warnings.push(m) },
    now: over.now ?? (() => NOON),
    post:
      over.post ??
      (async (token, body) =>
        void sent.push(
          token === TOKEN && body.channel === 'U0OWNER01' ? body.text : `wrong: ${token} ${body.channel}`,
        )),
  });
  return { store, notifier, sent, attention, warnings };
}

describe('Slack alerts', () => {
  it('sends each new urgent and waiting item once, never a quiet health check', async () => {
    const { notifier, sent, attention } = make([item({})]);
    expect(await notifier.tick()).toBe(1);
    expect(sent).toEqual([`*Sync failed*\nShop\n<${DASH}/approvals#problems|Open>`]);
    expect(await notifier.tick()).toBe(0);
    attention.items.push(
      item({
        key: 'approval:1',
        tier: 'waiting',
        kind: 'approval',
        title: 'Approval waiting: Post',
        url: '/approvals#item-1',
      }),
      item({ key: 'health:x:1', tier: 'waiting', kind: 'health', title: 'Skill size has a problem' }),
      item({ key: 'repo-changes:shop:2', tier: 'later', kind: 'repo-changes', title: '2 uncommitted files' }),
    );
    expect(await notifier.tick()).toBe(1);
    expect(sent[1]).toBe(`*Approval waiting: Post*\nShop\n<${DASH}/approvals#item-1|Open>`);
    // Failing again is a new key: sent again.
    attention.items.push(item({ key: 'job-failing:shop/sync:2', title: 'Sync failed 2 times in a row' }));
    expect(await notifier.tick()).toBe(1);
    expect(sent).toHaveLength(3);
  });

  it('sends only urgent items when waiting is off', async () => {
    const { notifier, sent } = make(
      [item({ key: 'approval:1', tier: 'waiting', kind: 'approval', title: 'Card' })],
      {
        waiting: false,
      },
    );
    expect(await notifier.tick()).toBe(0);
    expect(sent).toEqual([]);
  });

  it('lists several new items in one message, each with its link, urgent ones marked', async () => {
    const { notifier, sent } = make([
      item({}),
      item({
        key: 'approval:2',
        tier: 'waiting',
        kind: 'approval',
        title: 'Approval waiting: <b>&co',
        url: '/approvals#item-2',
      }),
    ]);
    expect(await notifier.tick()).toBe(2);
    expect(sent).toEqual([
      `*2 things need you*\n• 🔴 <${DASH}/approvals#problems|Sync failed>\n• <${DASH}/approvals#item-2|Approval waiting: &lt;b&gt;&amp;co>\n<${DASH}/approvals|Open>`,
    ]);
  });

  it('holds items in quiet hours and sends those still open after, as one', async () => {
    let now = Date.parse('2026-12-05T23:30:00Z');
    const { notifier, sent } = make([item({}), item({ key: 'k2', title: 'Backup failed' })], {
      now: () => now,
    });
    expect(await notifier.tick()).toBe(0);
    now = Date.parse('2026-12-06T07:01:00Z');
    expect(await notifier.tick()).toBe(2);
    expect(sent[0]).toMatch(/^\*2 things need you\*/);
  });

  it('tries again when Slack fails, and says why on Health without the token', async () => {
    let fail = true;
    const { notifier, store, warnings } = make([item({})], {
      post: async (token) => {
        if (fail) throw new Error(`call with ${token} failed: not_in_channel`);
      },
    });
    expect(await notifier.tick()).toBe(0);
    expect(store.unpushed(['job-failing:shop/sync:1'])).toHaveLength(1); // tried again next tick
    expect(notifier.status()).toEqual({ error: 'call with <token> failed: not_in_channel', lastAt: NOON });
    expect(warnings.join('\n')).not.toContain('secret');
    fail = false;
    expect(await notifier.tick()).toBe(1);
    expect(notifier.status()).toEqual({ lastAt: NOON });
  });

  it('sends nothing without a token, and Health says so', async () => {
    const { notifier, sent } = make([item({})], { token: null });
    expect(await notifier.tick()).toBe(0);
    expect(await notifier.send({ title: 'x' })).toEqual({ sent: 0, failed: 1 });
    expect(sent).toEqual([]);
    expect(notifier.status().error).toMatch(/TARA_SLACK_BOT_TOKEN/);
  });

  it("escapes text so a title can't make links or mentions", () => {
    expect(slackEscape('<!channel> & <https://x|y>')).toBe('&lt;!channel&gt; &amp; &lt;https://x|y&gt;');
    const { notifier } = make([]);
    expect(notifier.text({ title: '<!here> *now*', body: 'a < b', url: 'https://example.com/x' })).toBe(
      '*&lt;!here&gt; *now**\na &lt; b\n<https://example.com/x|Open>',
    );
  });
});
