import { expect, it } from 'vitest';

it('starts every console line with its ISO time, keeping format strings working', async () => {
  const out: unknown[][] = [];
  console.log = (...args: unknown[]) => out.push(args);
  console.error = (...args: unknown[]) => out.push(args);
  await import('../packages/kit/src/log-time.js');
  await import('../packages/kit/src/log-time.js');
  console.log('%s done', 'sync');
  console.error(new Error('boom'));
  expect(out[0]?.[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z %s done$/);
  expect(out[0]?.[1]).toBe('sync');
  expect(out[1]?.[0]).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  expect(out[1]?.[1]).toBeInstanceOf(Error);
});
