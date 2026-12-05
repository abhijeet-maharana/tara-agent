import { describe, expect, it } from 'vitest';
import { serverContext } from '../src/http/context.js';
import type { ActivityEvent } from '../src/runner/activity.js';
import type { RateLimit } from '../src/runner/stream.js';
import type { Scheduler } from '../src/scheduler/scheduler.js';
import { Store } from '../src/store/store.js';

/** 2026-11-17 12:00 UTC. */
const NOON = Date.UTC(2026, 10, 17, 12, 0);
const HOUR = 3_600_000;
const silent = { info: () => {}, warn: () => {}, error: () => {} };

/** A CLI report: 5-hour window at 40 % resetting at 14:00, 7-day at 20 % resetting in 3 days (seconds). */
const report: RateLimit = {
  status: 'allowed',
  window: 'five_hour',
  utilization: 0.4,
  resetsAt: (NOON + 2 * HOUR) / 1000,
  windows: {
    five_hour: { utilization: 0.4, resetsAt: (NOON + 2 * HOUR) / 1000 },
    seven_day: { utilization: 0.2, resetsAt: (NOON + 72 * HOUR) / 1000 },
  },
};

/** One tara-agent process: its own Activity (memory only), sharing the database file. */
function process(store: Store) {
  let last: RateLimit | undefined;
  const listeners = new Set<(e: ActivityEvent) => void>();
  const activity = {
    tasks: () => [],
    usage: () => last,
    stop: () => false,
    subscribe: (l: (e: ActivityEvent) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  const c = serverContext({
    bind: '127.0.0.1',
    port: 0,
    scheduler: { list: () => [] } as unknown as Scheduler,
    store,
    projects: [],
    log: silent,
    now: () => NOON,
    activity,
  });
  const report = (r: RateLimit) => {
    last = r;
    for (const l of listeners) l({ type: 'usage', usage: r });
  };
  return { usageNow: c.usageNow, report };
}

describe('Claude usage across a restart', () => {
  it('keeps the 7-day window and the reset times from the last report', () => {
    const store = new Store(':memory:');
    process(store).report(report);
    const after = process(store); // restarted: nothing in memory yet
    expect(after.usageNow(NOON + HOUR)).toMatchObject({
      share: 0.4,
      resetsAt: NOON + 2 * HOUR,
      week: { share: 0.2, resetsAt: NOON + 72 * HOUR },
    });
  });

  it('prefers a newer report from this process', () => {
    const store = new Store(':memory:');
    process(store).report(report);
    const after = process(store);
    after.report({ ...report, utilization: 0.6 });
    expect(after.usageNow(NOON)?.share).toBe(0.6);
    expect(process(store).usageNow(NOON)?.share).toBe(0.6); // and saves it for the next restart
  });

  it('drops a saved window once its reset time has passed', () => {
    const store = new Store(':memory:');
    process(store).report(report);
    const later = process(store).usageNow(NOON + 3 * HOUR); // 5-hour window over, no run since
    expect(later?.resetsAt).toBeUndefined();
    expect(process(store).usageNow(NOON + 80 * HOUR)).toBeUndefined(); // both windows over
  });
});
