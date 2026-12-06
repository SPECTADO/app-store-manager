import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appStats, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAccountRow, StoreAppRow } from '@/db/schema';
import type { AppDb } from '@/lib/db';
import type { AccountHealth } from '@/lib/domain/types';
import { runtime } from '@/lib/runtime';
import type { AppleStore } from '@/lib/stores/apple/interface';
import type { AppleStatsInput } from '@/lib/stores/apple/types';
import { StoreError } from '@/lib/stores/errors';
import type { GoogleStore } from '@/lib/stores/google/interface';
import { adapterCacheKey } from '@/lib/stores/registry';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';
import type { FakeClock } from '@/test/fake-clock';
import { readStats } from './stats-app';
import { STATS_RETRY_SLACK_MS, appleStatsBudgetLow, runStats, runStatsCycle } from './stats-job';

// Hand-built fake stores injected through the registry's adapter cache (no S1/S2 code).

interface Probe {
  /** `${appId}` per fetch, in call order */
  order: string[];
  running: number;
  maxRunning: number;
  error: Record<string, StoreError>;
}

// the real timer, kept when a test fakes setTimeout to fire the catch-up timer
const realSetTimeout = globalThis.setTimeout;
const sleep = (ms: number) => new Promise((r) => realSetTimeout(r, ms));

function appleStore(p: Probe): AppleStore {
  const store = {
    listApps: async () => [],
    async findStatsRequest(appId: string) {
      const e = p.error[appId];
      if (e && e.kind === 'auth') throw e;
      return { id: `req-${appId}`, stoppedDueToInactivity: false };
    },
    ensureStatsSetup: async () => {
      throw new Error('not expected');
    },
    async fetchStats(input: AppleStatsInput) {
      p.running += 1;
      p.maxRunning = Math.max(p.maxRunning, p.running);
      p.order.push(input.appId);
      await sleep(2);
      p.running -= 1;
      const e = p.error[input.appId];
      if (e) throw e;
      const rows = [{ metric: 'apple_first_time_downloads' as const, date: '2026-10-08', value: 5, processingDate: '2026-10-11', source: 'apple_analytics' as const }];
      const ok = { reportId: 'r1', rows, processed: [{ id: 'i1', processingDate: '2026-10-11' }] };
      return { reports: { downloads: ok, sessions: { reportId: 'r2', rows: [], processed: [{ id: 'i2', processingDate: '2026-10-11' }] } }, rateLimit: null };
    },
  };
  return store as unknown as AppleStore;
}

function googleStore(p: Probe): GoogleStore {
  const store = {
    verifyPackage: async () => undefined,
    async fetchStats(input: { pkg: string; months: string[] }) {
      p.running += 1;
      p.maxRunning = Math.max(p.maxRunning, p.running);
      p.order.push(input.pkg);
      await sleep(2);
      p.running -= 1;
      const e = p.error[input.pkg];
      if (e) throw e;
      return { months: input.months.map((month) => ({ month, object: null, file: null, generation: null, changed: false, rows: [] })) };
    },
  };
  return store as unknown as GoogleStore;
}

let database: AppDb;
let clock: FakeClock;
let probe: Probe;

function addAccount(store: 'apple' | 'google', over: Partial<StoreAccountRow> = {}): StoreAccountRow {
  const account = database
    .insert(storeAccounts)
    .values({
      store,
      label: `${store}-${crypto.randomUUID().slice(0, 6)}`,
      keyIdentity: crypto.randomUUID(),
      issuerId: store === 'apple' ? crypto.randomUUID() : null,
      secretEnc: 'unused',
      secretUpdatedAt: new Date(clock.now()),
      ...over,
    })
    .returning()
    .get();
  runtime().adapterCache.set(adapterCacheKey(account), store === 'apple' ? appleStore(probe) : googleStore(probe));
  return account;
}

function addApp(account: StoreAccountRow, ref: string, attemptedAt?: number): StoreAppRow {
  const product = database.insert(products).values({ name: `P-${ref}` }).returning().get();
  const app = database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store: account.store, storeRef: ref, name: ref })
    .returning()
    .get();
  if (attemptedAt !== undefined) {
    database.insert(appStats).values({ storeAppId: app.id, status: 'ok', attemptedAt: new Date(attemptedAt) }).run();
  }
  return app;
}

function setHealth(accountId: string, health: AccountHealth): void {
  database.update(storeAccounts).set({ health }).where(eq(storeAccounts.id, accountId)).run();
}
const healthOf = (id: string) => database.select().from(storeAccounts).where(eq(storeAccounts.id, id)).get()?.health ?? {};

beforeEach(() => {
  database = createTestDb();
  clock = createFakeClock('2026-10-12T04:30:00Z');
  probe = { order: [], running: 0, maxRunning: 0, error: {} };
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.STATS_ENABLED;
});

describe('runStats', () => {
  it('runs every linked app and counts the outcomes by status', async () => {
    const apple = addAccount('apple');
    const google = addAccount('google', { gcsBucketId: 'pubsite_prod_rev_1' });
    const noBucket = addAccount('google');
    addApp(apple, 'a1');
    addApp(google, 'com.acme.g1');
    addApp(noBucket, 'com.acme.g2');
    addAccount('apple'); // no apps: never called
    const counts = await runStats({ now: clock.now });
    expect(counts).toEqual({ ok: 1, pending: 1, needsSetup: 1, error: 0, deferred: 0, skipped: 0 });
    expect(probe.order.sort()).toEqual(['a1', 'com.acme.g1']);
  });

  it('apps of one account run strictly in sequence, oldest attempt first; at most 2 accounts in parallel', async () => {
    const a = addAccount('apple');
    addApp(a, 'fresh', clock.now() - 1_000);
    addApp(a, 'never');
    addApp(a, 'stale', clock.now() - 100_000);
    await runStats({ now: clock.now, concurrency: 1 });
    expect(probe.order).toEqual(['never', 'stale', 'fresh']);
    expect(probe.maxRunning).toBe(1);

    probe.order = [];
    for (let i = 0; i < 4; i += 1) addApp(addAccount('apple'), `x${i}`);
    await runStats({ now: clock.now });
    expect(probe.maxRunning).toBe(2);
  });

  it('auth stops the account: the remaining apps get the same error without calls', async () => {
    const a = addAccount('apple');
    const first = addApp(a, 'a1');
    const second = addApp(a, 'a2');
    probe.error.a1 = new StoreError({ kind: 'auth', store: 'apple', op: 'findStatsRequest', httpStatus: 401 });
    const counts = await runStats({ now: clock.now });
    expect(counts.error).toBe(2);
    expect(probe.order).toEqual([]); // the auth error came from the find call, fetch never ran
    expect(readStats(first.id)).toMatchObject({ status: 'error', reason: 'store_error', error: { kind: 'auth' } });
    expect(readStats(second.id)).toMatchObject({ status: 'error', reason: 'store_error', error: { kind: 'auth' } });
  });

  it('Apple 429 defers the rest of the account (nothing written) and arms one catch-up timer', async () => {
    const a = addAccount('apple');
    const first = addApp(a, 'a1');
    const second = addApp(a, 'a2');
    const other = addAccount('google', { gcsBucketId: 'pubsite_prod_rev_1' });
    addApp(other, 'com.acme.g');
    probe.error.a1 = new StoreError({ kind: 'rate_limited', store: 'apple', op: 'fetchStats', httpStatus: 429 });
    const counts = await runStats({ now: clock.now });
    expect(counts).toMatchObject({ deferred: 2, pending: 1 });
    expect(probe.order).toContain('a1');
    expect(probe.order).not.toContain('a2');
    expect(readStats(first.id)).toBeNull();
    expect(readStats(second.id)).toBeNull();
    expect(healthOf(a.id).deferredUntil).toBe(clock.now() + 15 * 60_000);
    expect(runtime().stats.catchupTimer).not.toBeNull();

    // while deferred: no call
    probe.order = [];
    delete probe.error.a1;
    clock.advance(60_000);
    expect(await runStats({ now: clock.now })).toMatchObject({ deferred: 2 });
    expect(probe.order.filter((r) => r.startsWith('a'))).toEqual([]);

    // the deferral catch-up: only apps not attempted since the deferring run started
    clock.advance(15 * 60_000 + STATS_RETRY_SLACK_MS);
    probe.order = [];
    const retry = await runStats({ now: clock.now, trigger: 'catchup', attemptedBefore: clock.now() - 16 * 60_000 - STATS_RETRY_SLACK_MS });
    expect(probe.order).toEqual(['a1', 'a2']);
    expect(retry).toMatchObject({ ok: 2, skipped: 1 });
  });

  it('a catch-up that defers again arms its retry with its own cutoff (never the whole fleet)', async () => {
    // Date is faked too: the armed retry runs with the default clock (Date.now), which must sit on the fake
    // clock's timeline, not on the real date (the test was otherwise date-dependent)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: clock.now() });
    const a = addAccount('apple');
    addApp(a, 'a1');
    addApp(a, 'a2');
    const g = addAccount('google', { gcsBucketId: 'pubsite_prod_rev_1' });
    addApp(g, 'com.acme.g');
    const lowBudget = () => setHealth(a.id, { rateLimit: { limit: 3600, remaining: 800, at: clock.now() - 60_000 } });

    // S0: the daily run; the Apple account is below the reserve
    lowBudget();
    const s0 = clock.now();
    expect(await runStats({ now: clock.now })).toMatchObject({ deferred: 2, pending: 1 });
    expect(probe.order).toEqual(['com.acme.g']);

    // S1: its catch-up runs only the deferred apps, and the account is still low
    clock.advance(61 * 60_000);
    lowBudget();
    probe.order = [];
    expect(await runStats({ now: clock.now, trigger: 'catchup', attemptedBefore: s0 })).toMatchObject({ deferred: 2, skipped: 1 });
    expect(probe.order).toEqual([]);

    // the retry it armed fires (budget fine by then): only the still-deferred apps, not the Google app
    vi.setSystemTime(clock.now());
    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    expect(runtime().stats.cycle).not.toBeNull();
    await runtime().stats.cycle;
    expect(probe.order.sort()).toEqual(['a1', 'a2']);
    expect(runtime().stats.lastCounts).toMatchObject({ ok: 2, skipped: 1 });
  });

  it('budget reserve: < 25 % of the limit remaining (seen within 60 min) skips the Apple account', async () => {
    const a = addAccount('apple');
    addApp(a, 'a1');
    setHealth(a.id, { rateLimit: { limit: 3600, remaining: 800, at: clock.now() - 10 * 60_000 } });
    expect(await runStats({ now: clock.now })).toMatchObject({ deferred: 1 });
    expect(probe.order).toEqual([]);
    expect(healthOf(a.id).deferredUntil).toBeUndefined(); // the sync is not deferred by the stats reserve

    setHealth(a.id, { rateLimit: { limit: 3600, remaining: 1000, at: clock.now() - 10 * 60_000 } });
    expect(await runStats({ now: clock.now })).toMatchObject({ ok: 1 });
    setHealth(a.id, { rateLimit: { limit: 3600, remaining: 10, at: clock.now() - 61 * 60_000 } });
    expect(await runStats({ now: clock.now })).toMatchObject({ ok: 1 });
  });

  it('appleStatsBudgetLow: the sync guard or the 25 % reserve, only for a fresh observation', () => {
    const now = 10_000_000;
    expect(appleStatsBudgetLow({}, now)).toBeNull();
    expect(appleStatsBudgetLow({ rateLimit: { limit: 3600, remaining: 899, at: now - 1 } }, now)).toBe(now - 1 + 3_600_000);
    expect(appleStatsBudgetLow({ rateLimit: { limit: 3600, remaining: 900, at: now - 1 } }, now)).toBeNull();
    expect(appleStatsBudgetLow({ rateLimit: { limit: 100, remaining: 40, at: now - 1 } }, now)).not.toBeNull(); // < 50
    expect(appleStatsBudgetLow({ rateLimit: { limit: 3600, remaining: 0, at: now - 3_600_000 } }, now)).toBeNull();
  });

  it('catch-up runs only apps never attempted or attempted more than 24 h ago (all fresh → zero calls)', async () => {
    const a = addAccount('apple');
    addApp(a, 'fresh', clock.now() - 23 * 3_600_000);
    addApp(a, 'old', clock.now() - 25 * 3_600_000);
    addApp(a, 'never');
    expect(await runStats({ now: clock.now, trigger: 'catchup' })).toMatchObject({ ok: 2, skipped: 1 });
    expect(probe.order.sort()).toEqual(['never', 'old']);
    probe.order = [];
    expect(await runStats({ now: clock.now, trigger: 'catchup' })).toMatchObject({ ok: 0, skipped: 3 });
    expect(probe.order).toEqual([]);
  });

  it('after shutdown began no app starts', async () => {
    const a = addAccount('apple');
    addApp(a, 'a1');
    addApp(a, 'a2');
    runtime().stop.abort();
    expect(await runStats({ now: clock.now })).toMatchObject({ skipped: 2, ok: 0 });
    expect(probe.order).toEqual([]);
  });
});

describe('runStatsCycle', () => {
  it('records the status on runtime().stats', async () => {
    addApp(addAccount('apple'), 'a1');
    const counts = await runStatsCycle({ now: clock.now });
    expect(counts).toMatchObject({ ok: 1 });
    expect(runtime().stats).toMatchObject({ running: false, lastStart: clock.now(), lastEnd: clock.now(), lastCounts: counts, cycle: null });
  });

  it('skips while a cycle runs, after shutdown, and when STATS_ENABLED=false', async () => {
    addApp(addAccount('apple'), 'a1');
    const first = runStatsCycle({ now: clock.now });
    expect(runtime().stats.cycle).not.toBeNull();
    expect(await runStatsCycle({ now: clock.now })).toBeNull();
    await first;

    process.env.STATS_ENABLED = 'false';
    runtime().env = null;
    expect(await runStatsCycle({ now: clock.now })).toBeNull();
    delete process.env.STATS_ENABLED;
    runtime().env = null;

    runtime().stop.abort();
    expect(await runStatsCycle({ now: clock.now })).toBeNull();
    expect(probe.order).toEqual(['a1']);
  });
});
