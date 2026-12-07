import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { emptyState, HANDED_OVER, type HookInput, pagesIn, record, refusal } from '../src/hooks/own-tabs.js';
import { OWN_TABS_HOOK, ownTabsSettings } from '../src/runner/run.js';

const pages = (selected: number, list: Record<number, string>) => [
  {
    type: 'text',
    text: `## Pages\n${Object.entries(list)
      .map(([id, url]) => `${id}: Title (${url})${Number(id) === selected ? ' [selected]' : ''}`)
      .join('\n')}`,
  },
];
const call = (tool: string, input: Record<string, unknown> = {}, response?: unknown): HookInput => ({
  tool_name: `mcp__chrome__${tool}`,
  tool_input: input,
  tool_response: response,
});

describe('own-tabs hook', () => {
  it('reads the page list of a Chrome MCP response', () => {
    expect(pagesIn(pages(2, { 1: 'chrome://new-tab-page/', 2: 'https://jobs.example/apply?x=1' }))).toEqual([
      { id: 1, url: 'chrome://new-tab-page/', selected: false },
      { id: 2, url: 'https://jobs.example/apply?x=1', selected: true },
    ]);
  });

  it('reads addresses with brackets inside, and pages with no title', () => {
    const search = 'https://x.example/search?q=(%22a%22%20OR%20b)%20lang:en&f=top';
    const text = [
      '## Pages',
      '1: New tab (chrome://new-tab-page/)',
      `2: ("a" OR b) lang:en (note: x) (${search})`,
      '3: about:blank [selected]',
      '4: (https://y.example/)',
    ].join('\n');
    expect(pagesIn([{ type: 'text', text }])).toEqual([
      { id: 1, url: 'chrome://new-tab-page/', selected: false },
      { id: 2, url: search, selected: false },
      { id: 3, url: 'about:blank', selected: true },
      { id: 4, url: 'https://y.example/', selected: false },
    ]);
    let state = emptyState('n1');
    state = record(
      state,
      call('new_page', { url: search }, [
        {
          type: 'text',
          text: text.replace(' [selected]', '').replace(`(${search})`, `(${search}) [selected]`),
        },
      ]),
    );
    expect(state.own).toEqual([2]);
    expect(refusal(state, call('evaluate_script', { pageId: 2 }))).toBeUndefined();
    state = record(state, call('new_page', { url: 'about:blank' }, [{ type: 'text', text }]));
    expect(state.own).toEqual([2, 3]);
    expect(refusal(state, call('evaluate_script', { pageId: 3 }))).toBeUndefined();
  });

  it('refuses page tools until the run opens its own tab, then allows them', () => {
    let state = emptyState('n1');
    expect(refusal(state, call('navigate_page', { url: 'https://x.example/' }))).toMatch(/new_page first/);
    expect(refusal(state, call('take_snapshot'))).toMatch(/new_page first/);
    expect(refusal(state, call('list_pages'))).toBeUndefined();
    expect(refusal(state, call('new_page', { url: 'https://x.example/' }))).toBeUndefined();
    state = record(
      state,
      call(
        'new_page',
        {},
        pages(3, { 1: 'chrome://new-tab-page/', 2: 'https://other.example/', 3: 'https://x.example/' }),
      ),
    );
    expect(state.own).toEqual([3]);
    expect(refusal(state, call('click', { uid: '1_2' }))).toBeUndefined();
    expect(refusal(state, call('select_page', { pageId: 2 }))).toMatch(
      /Page 2 is not a tab this session opened/,
    );
    expect(refusal(state, call('close_page', { pageId: 2 }))).toMatch(/close only your own/);
    expect(refusal(state, call('close_page', { pageId: 3 }))).toBeUndefined();
    state = record(
      state,
      call(
        'close_page',
        { pageId: 3 },
        pages(1, { 1: 'chrome://new-tab-page/', 2: 'https://other.example/' }),
      ),
    );
    expect(state.own).toEqual([]);
    expect(refusal(state, call('click', { uid: '1_2' }))).toMatch(/new_page first/); // the selected tab is someone else's now
  });

  it('adopts the sign-in tab vault_sign_in hands over, and no other', () => {
    let state = record(emptyState('n1'), {
      tool_name: 'mcp__tara__vault_sign_in',
      tool_input: { login: 'shop' },
      tool_response: [
        { type: 'text', text: `needs-code: a code.\n${HANDED_OVER}https://shop.example/\nFinish it there.` },
      ],
    });
    state = record(
      state,
      call('list_pages', {}, pages(1, { 1: 'https://other.example/', 2: 'https://shop.example/' })),
    );
    expect(refusal(state, call('select_page', { pageId: 2 }))).toBeUndefined();
    expect(refusal(state, call('select_page', { pageId: 1 }))).toMatch(/not a tab this session opened/);
  });

  it("lets a later turn pick its tab up again by address, never another run's", () => {
    let first = emptyState('n1');
    first = record(
      first,
      call('new_page', {}, pages(2, { 1: 'chrome://new-tab-page/', 2: 'https://x.example/form' })),
    );
    // A new CLI process: new page numbers, the addresses carry over.
    let later = { ...emptyState('n2'), ownUrls: first.ownUrls };
    later = record(
      later,
      call('list_pages', {}, pages(1, { 1: 'https://x.example/form?step=2', 4: 'https://other.example/' })),
    );
    expect(refusal(later, call('select_page', { pageId: 1 }))).toBeUndefined();
    expect(refusal(later, call('select_page', { pageId: 4 }))).toMatch(/not a tab this session opened/);
    later = record(later, call('select_page', { pageId: 1 }));
    expect(refusal(later, call('fill', { uid: 'a', value: 'b' }))).toBeUndefined();
  });

  it('lets a run resumed after a card use its old tab by pageId (Sulekha sign-up, 2026-11-16)', () => {
    let first = emptyState('n1');
    first = record(
      first,
      call(
        'new_page',
        { url: 'https://www.sulekha.com/list-your-business' },
        pages(4, { 1: 'https://chatgpt.com/business-hub', 4: 'https://www.sulekha.com/list-your-business' }),
      ),
    );
    // Same run: page tools with its own pageId pass, another run's tab does not.
    expect(refusal(first, call('evaluate_script', { pageId: 4, function: '() => 1' }))).toBeUndefined();
    expect(refusal(first, call('evaluate_script', { pageId: 1, function: '() => 1' }))).toMatch(
      /Page 1 is not a tab this session opened/,
    );
    // Resumed after the card: new process, renumbered pages, the form moved on to #chooseCategory.
    let later = { ...emptyState('n2'), ownUrls: first.ownUrls };
    expect(refusal(later, call('evaluate_script', { pageId: 2, function: '() => 1' }))).toMatch(
      /Call list_pages first/,
    );
    later = record(
      later,
      call(
        'list_pages',
        {},
        pages(1, {
          1: 'https://chatgpt.com/business-hub',
          2: 'https://www.sulekha.com/list-your-business#chooseCategory',
        }),
      ),
    );
    expect(refusal(later, call('evaluate_script', { pageId: 2, function: '() => 1' }))).toBeUndefined();
    expect(refusal(later, call('evaluate_script', { pageId: 1, function: '() => 1' }))).toMatch(
      /not a tab this session opened.*list_pages/,
    );
    later = record(later, call('evaluate_script', { pageId: 2, function: '() => 1' }));
    expect(later.own).toEqual([2]);
    expect(refusal(later, call('close_page', { pageId: 2 }))).toBeUndefined();
  });

  it('hooks the repo browser MCP servers into a run, and nothing for a repo without one', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tara-tabs-'));
    expect(ownTabsSettings(dir)).toBeUndefined();
    writeFileSync(
      path.join(dir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          chrome: {
            command: 'npx',
            args: ['chrome-devtools-mcp@latest', '--browserUrl=http://127.0.0.1:9223'],
          },
        },
      }),
    );
    const settings = JSON.parse(ownTabsSettings(dir) as string);
    expect(settings.hooks.PreToolUse[0].matcher).toBe('mcp__(chrome)__.*');
    expect(settings.hooks.PostToolUse[0].hooks[0].command).toContain(OWN_TABS_HOOK);
    expect(settings.hooks.PostToolUse[1].matcher).toBe('mcp__tara__vault_sign_in');
    expect(OWN_TABS_HOOK).toMatch(/hooks[/\\]own-tabs\.js$/);
  });
});

describe('threadCards', () => {
  it('tells a chat in a thread of cards which cards it holds, and nothing in a thread without', async () => {
    const { threadCards } = await import('../src/sessions/manager.js');
    const item = {
      id: 'i1',
      title: '🧩 Solve the captcha: Example Shop',
      kind: 'notice',
      status: 'pending',
      body: 'Open in the shared Chrome:\nhttps://shop.example.com/checkout',
    };
    const store = { itemsInThread: (_c: string, ts: string) => (ts === 't1' ? [item] : []) } as never;
    const text = threadCards(store, 'C1', 't1');
    expect(text).toMatch(/^## Cards in this thread\n/);
    expect(text).toContain(
      '- 🧩 Solve the captcha: Example Shop (item i1, notice, pending): Open in the shared Chrome: https://shop.example.com/checkout',
    );
    expect(threadCards(store, 'C1', 't2')).toBe('');
  });
});
