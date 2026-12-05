import { describe, expect, it } from 'vitest';
import { answerProject, type PickCandidate, pickerPrompt, pickProject } from '../src/web/picker.js';

const candidates: PickCandidate[] = [
  {
    name: 'shop',
    title: 'Shop',
    about: 'the online store: orders, ads',
    jobs: [{ id: 'amazon-ads', name: 'Amazon Ads' }],
  },
  { name: 'garden', title: 'Garden', jobs: [{ id: 'water', name: 'Daily Watering' }] },
  { name: 'home', title: 'Home', jobs: [] },
];
const model = { url: 'http://127.0.0.1:1/v1/chat/completions', models: ['fast-a', 'fast-b'] };

/** A fake completions endpoint: answers per model, and records what each was asked. */
function fakeFetch(answers: Record<string, string | number>) {
  const asked: Array<{ model: string; prompt: string }> = [];
  const impl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { model: string; messages: Array<{ content: string }> };
    asked.push({ model: body.model, prompt: body.messages[0]?.content ?? '' });
    const answer = answers[body.model];
    if (typeof answer === 'number') return new Response('no', { status: answer });
    return Response.json({ choices: [{ message: { content: answer ?? '' } }] });
  }) as unknown as typeof fetch;
  return { impl, asked };
}

describe('project picker', () => {
  it('takes the only project without asking', async () => {
    const { impl, asked } = fakeFetch({});
    const [first] = candidates;
    expect(await pickProject('hi', [first as PickCandidate], model, impl)).toEqual({
      project: 'shop',
      how: 'only',
    });
    expect(asked).toEqual([]);
  });

  it('sends "run <job>" to the one project with that job, without a model', async () => {
    const { impl, asked } = fakeFetch({});
    expect(await pickProject('run amazon ads', candidates, model, impl)).toEqual({
      project: 'shop',
      how: 'job',
    });
    expect(asked).toEqual([]);
  });

  it('asks the model with titles, about lines and job names, and tries the next model on failure', async () => {
    const { impl, asked } = fakeFetch({ 'fast-a': 500, 'fast-b': '`garden`' });
    expect(await pickProject('are the tomatoes ripe?', candidates, model, impl)).toEqual({
      project: 'garden',
      how: 'model',
    });
    expect(asked.map((a) => a.model)).toEqual(['fast-a', 'fast-b']);
    const prompt = asked[0]?.prompt ?? '';
    expect(prompt).toContain('- shop (Shop): the online store: orders, ads');
    expect(prompt).toContain('Jobs: Daily Watering');
    expect(prompt).toContain('are the tomatoes ripe?');
  });

  it('falls back to the first project when no model answers with a project', async () => {
    const { impl } = fakeFetch({ 'fast-a': 'not sure', 'fast-b': 503 });
    expect(await pickProject('hello', candidates, model, impl)).toEqual({ project: 'shop', how: 'default' });
    expect(await pickProject('hello', candidates, undefined, impl)).toEqual({
      project: 'shop',
      how: 'default',
    });
  });

  it('reads a name out of a short answer, but not an unclear one', () => {
    expect(answerProject('Home.', candidates)).toBe('home');
    expect(answerProject('The project is garden', candidates)).toBe('garden');
    expect(answerProject('shop or home', candidates)).toBeUndefined();
    expect(answerProject('nothing', candidates)).toBeUndefined();
  });

  it('cuts a long message in the prompt', () => {
    expect(pickerPrompt('x'.repeat(10_000), candidates).length).toBeLessThan(5_000);
  });
});
