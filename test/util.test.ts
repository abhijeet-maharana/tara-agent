import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeyedQueue, Locks, Semaphore, Throttle } from '../src/util/concurrency.js';
import { formatDuration, textBlock } from '../src/web/format.js';

describe('textBlock', () => {
  it('is a markdown block, cut to the limit', () => {
    expect(textBlock('**Done**', 100)).toEqual({ type: 'markdown', text: '**Done**' });
    expect((textBlock('x'.repeat(500), 100).text as string).length).toBeLessThanOrEqual(100);
  });
});

describe('formatDuration', () => {
  it.each([
    [4_200, '4s'],
    [125_000, '2m 5s'],
    [3_780_000, '1h 3m'],
  ])('%d ms', (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});

describe('Semaphore', () => {
  it('limits concurrency and hands slots over in order', async () => {
    const sem = new Semaphore(1);
    const order: string[] = [];
    const releaseA = await sem.acquire();
    expect(sem.busy).toBe(true);
    const b = sem.acquire().then((release) => {
      order.push('b');
      release();
    });
    const c = sem.acquire().then((release) => {
      order.push('c');
      release();
    });
    order.push('a');
    releaseA();
    releaseA(); // double release is a no-op
    await Promise.all([b, c]);
    expect(order).toEqual(['a', 'b', 'c']);
    expect(sem.busy).toBe(false);
  });
});

describe('Semaphore and Locks with a signal', () => {
  it('gives up waiting when the signal aborts, without taking or losing a place', async () => {
    const sem = new Semaphore(1);
    const release = await sem.acquire();
    const stop = new AbortController();
    const waiting = sem.acquire(stop.signal);
    stop.abort(new Error('paused'));
    await expect(waiting).rejects.toThrow('paused');
    release();
    expect(sem.busy).toBe(false); // the aborted waiter didn't get the place
    const again = await sem.acquire();
    again();
  });

  it('gives back the locks it took when it gives up on the next one', async () => {
    const locks = new Locks();
    const holdB = await locks.acquire(['b']);
    const stop = new AbortController();
    const both = locks.acquire(['a', 'b'], stop.signal);
    await new Promise((r) => setImmediate(r));
    expect(locks.held(['a'])).toEqual(['a']);
    stop.abort();
    await expect(both).rejects.toBeTruthy();
    expect(locks.held(['a', 'b'])).toEqual(['b']);
    holdB();
  });
});

describe('KeyedQueue', () => {
  it('forgets a key once its tasks are done', async () => {
    const q = new KeyedQueue();
    await Promise.all([q.run('a', async () => {}), q.run('b', async () => {}), q.run('a', async () => {})]);
    expect(q.keys).toBe(0);
  });

  it('serialises per key and keeps going after a failure', async () => {
    const q = new KeyedQueue();
    const log: string[] = [];
    const task =
      (name: string, ms: number, fail = false) =>
      async () => {
        await new Promise((r) => setTimeout(r, ms));
        log.push(name);
        if (fail) throw new Error(name);
      };
    const a1 = q.run('a', task('a1', 30, true));
    const a2 = q.run('a', task('a2', 1));
    const b1 = q.run('b', task('b1', 5));
    expect(q.size('a')).toBe(2);
    await expect(a1).rejects.toThrow('a1');
    await Promise.all([a2, b1]);
    expect(log).toEqual(['b1', 'a1', 'a2']);
    expect(q.size('a')).toBe(0);
  });
});

describe('Throttle', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends the latest value at most once per interval and flushes on demand', async () => {
    const sent: number[] = [];
    const t = new Throttle<number>(
      1000,
      async (v) => void sent.push(v),
      () => Date.now(),
    );
    t.push(1);
    await vi.advanceTimersByTimeAsync(0);
    t.push(2);
    t.push(3);
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toEqual([1]);
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toEqual([1, 3]);
    t.push(4);
    await t.flush();
    expect(sent).toEqual([1, 3, 4]);
    t.push(5);
    t.cancel();
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent).toEqual([1, 3, 4]);
  });
});
