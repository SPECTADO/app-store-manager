import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStatsDaily, invites, products, sessions, storeAccounts, storeApps } from '@/db/schema';
import { runtime } from '@/lib/runtime';
import { insertAdmin } from '@/test/actors';
import { createTestDb } from '@/test/db';
import {
  FIRST_CYCLE_DELAY_MS,
  STATS_CATCHUP_DELAY_MS,
  runHousekeeping,
  shutdown,
  startScheduler,
  startStatsJob,
  stopScheduler,
} from './scheduler';

afterEach(() => {
  vi.useRealTimers();
});

describe('startScheduler', () => {
  beforeEach(() => {
    createTestDb();
    vi.useFakeTimers({ now: new Date('2026-10-12T10:00:00Z'), toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  it('stores the jobs and status on the runtime and runs the first cycle after 15 s', async () => {
    const run = vi.fn(async () => {});
    startScheduler({ run, intervalMinutes: 10 });
    const s = runtime().scheduler;
    expect(s.enabled).toBe(true);
    expect(s.job).not.toBeNull();
    expect(s.housekeepingJob).not.toBeNull();
    expect(s.nextRun).toBe(Date.parse('2026-10-12T10:10:00Z'));
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(FIRST_CYCLE_DELAY_MS - 1);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('is idempotent', () => {
    startScheduler({ run: async () => {}, intervalMinutes: 10 });
    const job = runtime().scheduler.job;
    startScheduler({ run: async () => {}, intervalMinutes: 5 });
    expect(runtime().scheduler.job).toBe(job);
  });

  it('protect: a tick never starts while the previous cycle is still running', async () => {
    let release: () => void = () => {};
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    startScheduler({ run, intervalMinutes: 1, firstCycleDelayMs: 3_600_000 });
    await vi.advanceTimersByTimeAsync(60_000); // tick 1 starts and hangs
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(180_000); // ticks 2-4 are skipped
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(60_000); // the next tick runs again
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('stopScheduler cancels the jobs and the first-cycle timer', async () => {
    const run = vi.fn(async () => {});
    startScheduler({ run, intervalMinutes: 1 });
    stopScheduler();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(run).not.toHaveBeenCalled();
    expect(runtime().scheduler).toMatchObject({ enabled: false, job: null, nextRun: null });
  });

  it('a failing cycle does not stop the schedule', async () => {
    const run = vi.fn(async () => {
      throw new Error('boom');
    });
    startScheduler({ run, intervalMinutes: 1, firstCycleDelayMs: 3_600_000 });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('usage stats job (stats.md §5)', () => {
  beforeEach(() => {
    createTestDb();
    vi.useFakeTimers({ now: new Date('2026-10-12T04:00:00Z'), toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    delete process.env.STATS_ENABLED;
    delete process.env.STATS_CRON;
  });

  it('starts with the sync: STATS_CRON in UTC, plus one catch-up 2 minutes after boot', async () => {
    process.env.STATS_CRON = '30  4 * * *';
    runtime().env = null;
    const run = vi.fn(async (trigger: string) => trigger);
    startScheduler({ run: async () => {}, intervalMinutes: 10, firstCycleDelayMs: 36_000_000, stats: { run } });
    const s = runtime().stats;
    expect(s.enabled).toBe(true);
    expect(s.job?.getPattern()).toBe('30 4 * * *');
    expect(s.nextRun).toBe(Date.parse('2026-10-12T04:30:00Z'));
    expect(s.catchupTimer).not.toBeNull();
    await vi.advanceTimersByTimeAsync(STATS_CATCHUP_DELAY_MS - 1);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledWith('catchup');
    expect(s.catchupTimer).toBeNull();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(run).toHaveBeenLastCalledWith('schedule');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('protect: a daily tick never overlaps a running stats cycle', async () => {
    let release: () => void = () => {};
    const run = vi.fn((trigger: string) =>
      trigger === 'schedule'
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : Promise.resolve(),
    );
    startStatsJob({ run, pattern: '* * * * *' });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(run.mock.calls.filter(([t]) => t === 'schedule')).toHaveLength(1);
    release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.mock.calls.filter(([t]) => t === 'schedule')).toHaveLength(2);
  });

  it('is idempotent (one job per process) and stopScheduler stops the job and the catch-up timer', async () => {
    const run = vi.fn(async () => {});
    startStatsJob({ run });
    const job = runtime().stats.job;
    startStatsJob({ run });
    expect(runtime().stats.job).toBe(job);
    stopScheduler();
    await vi.advanceTimersByTimeAsync(STATS_CATCHUP_DELAY_MS * 2);
    expect(run).not.toHaveBeenCalled();
    expect(runtime().stats).toMatchObject({ enabled: false, job: null, catchupTimer: null, nextRun: null });
  });

  it('STATS_ENABLED=false: the sync starts, the stats job does not', () => {
    process.env.STATS_ENABLED = 'false';
    runtime().env = null;
    const run = vi.fn(async () => {});
    startScheduler({ run: async () => {}, intervalMinutes: 10, stats: { run } });
    expect(runtime().scheduler.job).not.toBeNull();
    expect(runtime().stats).toMatchObject({ enabled: false, job: null, catchupTimer: null });
  });
});

describe('runHousekeeping', () => {
  it('deletes usage-stats daily rows dated more than 400 days ago (UTC)', () => {
    const db = createTestDb();
    const account = db
      .insert(storeAccounts)
      .values({ store: 'google', label: 'G', keyIdentity: 'g@x', secretEnc: 'x', secretUpdatedAt: new Date() })
      .returning()
      .get();
    const product = db.insert(products).values({ name: 'P' }).returning().get();
    const app = db
      .insert(storeApps)
      .values({ productId: product.id, storeAccountId: account.id, store: 'google', storeRef: 'com.acme', name: 'A' })
      .returning()
      .get();
    const row = (date: string) =>
      db
        .insert(appStatsDaily)
        .values({ storeAppId: app.id, metric: 'play_user_installs', date, value: 1, processingDate: 'g', source: 'play_overview', fetchedAt: new Date() })
        .run();
    row('2025-09-07'); // 400 days before 2026-10-12: kept
    row('2025-09-06'); // 401 days: deleted
    row('2024-01-01');
    expect(runHousekeeping(() => Date.parse('2026-10-12T03:15:00Z')).statsDaily).toBe(2);
    expect(db.select({ date: appStatsDaily.date }).from(appStatsDaily).all()).toEqual([{ date: '2025-09-07' }]);
  });

  it('deletes expired sessions and long-expired invites, keeps the rest', () => {
    const db = createTestDb();
    const user = insertAdmin(db);
    const now = Date.parse('2026-10-12T10:00:00Z');
    const day = 86_400_000;
    const session = (id: string, expires: number, absolute: number) =>
      db
        .insert(sessions)
        .values({
          id,
          userId: user.id,
          lastSeenAt: new Date(now),
          expiresAt: new Date(expires),
          absoluteExpiresAt: new Date(absolute),
        })
        .run();
    session('live', now + day, now + 10 * day);
    session('idle-expired', now - 1, now + 10 * day);
    session('absolute-expired', now + day, now - 1);
    const invite = (id: string, expires: number) =>
      db.insert(invites).values({ id, userId: user.id, expiresAt: new Date(expires) }).run();
    invite('fresh', now + day);
    invite('expired-3d', now - 3 * day);
    invite('expired-8d', now - 8 * day);

    expect(runHousekeeping(() => now)).toEqual({ sessions: 2, invites: 1, statsDaily: 0 });
    expect(db.select().from(sessions).all().map((s) => s.id)).toEqual(['live']);
    expect(db.select().from(invites).all().map((i) => i.id).sort()).toEqual(['expired-3d', 'fresh']);
  });
});

describe('shutdown', () => {
  it('waits for in-flight syncs (bounded), stops the jobs and closes the DB', async () => {
    createTestDb();
    const rt = runtime();
    let done = false;
    rt.inflight.set('a', {
      promise: new Promise((resolve) =>
        setTimeout(() => {
          done = true;
          resolve(null);
        }, 20),
      ),
    });
    startScheduler({ run: async () => {}, intervalMinutes: 10 });
    await shutdown(1000);
    expect(done).toBe(true);
    expect(rt.scheduler.job).toBeNull();
    expect(rt.db).toBeNull();
  });

  it('also waits for the running cycle and running store actions, including work queued while it waited', async () => {
    createTestDb();
    const rt = runtime();
    const order: string[] = [];
    const later = (ms: number, name: string) =>
      new Promise<null>((resolve) =>
        setTimeout(() => {
          order.push(name);
          resolve(null);
        }, ms),
      );
    rt.scheduler.cycle = later(10, 'cycle');
    const action = later(15, 'action').then(() => {
      // a post-action refresh registered after shutdown took its first look
      rt.inflight.set('b', { promise: later(10, 'refresh') });
    });
    rt.actions.add(action);
    void action.then(() => rt.actions.delete(action));
    await shutdown(1000);
    order.push('closed');
    expect(order).toEqual(['cycle', 'action', 'refresh', 'closed']);
    expect(rt.stop.signal.aborted).toBe(true);
    expect(rt.db).toBeNull();
  });

  it('waits for the running stats cycle and in-flight stats runs, and stops the stats job', async () => {
    createTestDb();
    const rt = runtime();
    const order: string[] = [];
    const later = (ms: number, name: string) =>
      new Promise<null>((resolve) =>
        setTimeout(() => {
          order.push(name);
          resolve(null);
        }, ms),
      );
    startStatsJob({ run: async () => {} });
    rt.stats.cycle = later(10, 'stats-cycle');
    rt.stats.inflight.set('app', later(20, 'stats-app'));
    await shutdown(1000);
    order.push('closed');
    expect(order).toEqual(['stats-cycle', 'stats-app', 'closed']);
    expect(rt.stats.job).toBeNull();
    expect(rt.db).toBeNull();
  });

  it('gives up after the wait budget', async () => {
    createTestDb();
    const rt = runtime();
    rt.inflight.set('a', { promise: new Promise(() => {}) });
    const t0 = Date.now();
    await shutdown(30);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(rt.db).toBeNull();
  });
});
