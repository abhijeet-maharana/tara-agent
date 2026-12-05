import { describe, expect, it } from 'vitest';
import { Store } from '../src/store/store.js';
import { chatNamer, cleanTitle, namePrompt } from '../src/web/namer.js';

const model = { url: 'http://127.0.0.1:1/v1/chat/completions', models: ['fast'] };

function fakeFetch(answer: string) {
  const asked: string[] = [];
  const impl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { messages: Array<{ content: string }> };
    asked.push(body.messages[0]?.content ?? '');
    return Response.json({ choices: [{ message: { content: answer } }] });
  }) as unknown as typeof fetch;
  return { impl, asked };
}

const chat = (store: Store, reply?: string) => {
  store.addWebMessage({
    channel: 'web-home',
    threadTs: '1.0',
    ts: '1.0',
    kind: 'text',
    user: 'dashboard',
    text: 'https://youtu.be/x',
  });
  if (reply)
    store.addWebMessage({ channel: 'web-home', threadTs: '1.0', ts: '1.1', kind: 'stream', text: reply });
  return 'web-home:1.0';
};

describe('chat namer', () => {
  it('cleans the answer into a title', () => {
    expect(cleanTitle('**Title:** "Fixing the Inbox layout".\nmore')).toBe('Fixing the Inbox layout');
    expect(cleanTitle('  \n')).toBeUndefined();
    expect(namePrompt('hi', 'hello')).toContain('Start of the reply:\nhello');
  });

  it('names a chat once its reply is in, from the message and the reply', async () => {
    const store = new Store(':memory:');
    const { impl, asked } = fakeFetch('Video on sourdough baking');
    const name = chatNamer({ store, model, fetchImpl: impl });
    const key = chat(store);
    await name(key);
    expect(asked).toHaveLength(0);
    store.addWebMessage({
      channel: 'web-home',
      threadTs: '1.0',
      ts: '1.1',
      kind: 'stream',
      text: 'The video shows sourdough',
    });
    await name(key);
    expect(asked[0]).toContain('https://youtu.be/x');
    expect(asked[0]).toContain('The video shows sourdough');
    expect(store.threadTitle(key)).toEqual({ title: 'Video on sourdough baking', by: 'auto' });
    await name(key);
    expect(asked).toHaveLength(1);
  });

  it("never replaces the owner's name, and the owner's replaces the namer's", async () => {
    const store = new Store(':memory:');
    const key = chat(store, 'A reply');
    store.setThreadTitle(key, 'Mine', 'owner');
    const { impl, asked } = fakeFetch('Auto name');
    await chatNamer({ store, model, fetchImpl: impl })(key);
    expect(asked).toHaveLength(0);
    store.setThreadTitle(key, 'Auto name', 'auto');
    expect(store.threadTitle(key)?.title).toBe('Mine');
    store.setThreadTitle(key, undefined, 'owner');
    expect(store.threadTitle(key)).toBeUndefined();
  });

  it('does nothing without a model', async () => {
    const store = new Store(':memory:');
    const key = chat(store, 'A reply');
    await chatNamer({ store })(key);
    expect(store.threadTitle(key)).toBeUndefined();
  });
});

describe('chat namer, a thread without dashboard messages', () => {
  it('is named from what the caller read: its first prompt and last reply', async () => {
    const store = new Store(':memory:');
    const { impl, asked } = fakeFetch('Order count today');
    await chatNamer({ store, model, fetchImpl: impl })('C123:1.0', () => ({
      message: 'how many orders?',
      reply: '12 orders',
    }));
    expect(asked[0]).toContain('how many orders?');
    expect(store.threadTitle('C123:1.0')?.title).toBe('Order count today');
  });
});
