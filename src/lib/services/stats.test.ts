import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditLog, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAccountRow, StoreAppRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import type { AppDb } from '@/lib/db';
import { runtime } from '@/lib/runtime';
import type { AppleStore } from '@/lib/stores/apple/interface';
import { StoreError } from '@/lib/stores/errors';
import type { GoogleStore } from '@/lib/stores/google/interface';
import { mockGoogleCredentials } from '@/lib/stores/mock/credentials';
import { adapterCacheKey } from '@/lib/stores/registry';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';
import type { FakeClock } from '@/test/fake-clock';
import { createGoogleAccount, replaceSecret, setBucketId } from './accounts';
import { MANUAL_STATS_THROTTLE_MS, getAppStats, refreshStatsManual, throttleMessage } from './stats';

let database: AppDb;
let clock: FakeClock;
let calls: string[];

function fakeGoogle(): GoogleStore {
  return {
    verifyPackage: async () => undefined,
    async fetchStats(input: { months: string[] }) {
      calls.push('google.fetchStats');
      return { months: input.months.map((month) => ({ month, object: null, file: null, generation: null, changed: false, rows: [] })) };
    },
  } as unknown as GoogleStore;
}

function fakeApple(setup: 'ok' | 'forbidden'): AppleStore {
  return {
    listApps: async () => [],
    findStatsRequest: async () => {
      calls.push('apple.find');
      return null;
    },
    ensureStatsSetup: async () => {
      calls.push('apple.setup');
      if (setup === 'forbidden') {
        throw new StoreError({ kind: 'permission', store: 'apple', op: 'ensureStatsSetup', httpStatus: 403 });
      }
      return { id: 'req-9', stoppedDueToInactivity: false };
    },
    fetchStats: async () => {
      calls.push('apple.fetch');
      const empty = { reportId: 'r', rows: [], processed: [] };
      return { reports: { downloads: empty, sessions: empty }, rateLimit: null };
    },
  } as unknown as AppleStore;
}

function addAccount(store: 'apple' | 'google', inject: AppleStore | GoogleStore, over: Partial<StoreAccountRow> = {}) {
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
  runtime().adapterCache.set(adapterCacheKey(account), inject);
  return account;
}

function addApp(account: StoreAccountRow, ref: string): StoreAppRow {
  const product = database.insert(products).values({ name: `P-${ref}` }).returning().get();
  return database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store: account.store, storeRef: ref, name: ref })
    .returning()
    .get();
}

beforeEach(() => {
  database = createTestDb();
  clock = createFakeClock('2026-10-12T09:00:00Z');
  calls = [];
});

afterEach(() => {
  delete process.env.STATS_ENABLED;
});

describe('refreshStatsManual', () => {
  it('runs for a member, then throttles to once per hour per app (manualAt set before the run)', async () => {
    const member = insertMember(database);
    const app = addApp(addAccount('google', fakeGoogle(), { gcsBucketId: 'pubsite_prod_rev_1' }), 'com.acme.t');
    const first = await refreshStatsManual(member, app.id, clock.now);
    expect(first.row).toMatchObject({ status: 'pending', reason: 'no_files', manualAt: new Date(clock.now()) });
    expect(calls).toEqual(['google.fetchStats']);

    clock.advance(10 * 60_000);
    await expect(refreshStatsManual(member, app.id, clock.now)).rejects.toThrow(
      new GuardError('Stats were refreshed 10 min ago; try again in 50 min'),
    );
    expect(calls).toHaveLength(1);
    clock.advance(MANUAL_STATS_THROTTLE_MS - 10 * 60_000);
    await refreshStatsManual(member, app.id, clock.now);
    expect(calls).toHaveLength(2);
    expect(database.select().from(auditLog).all()).toEqual([]); // the refresh itself is not audited
  });

  it('a first manual run that is deferred leaves a "not run" row the catch-up picks up', async () => {
    const admin = insertAdmin(database);
    const account = addAccount('apple', fakeApple('ok'), { health: { deferredUntil: clock.now() + 60_000 } });
    const app = addApp(account, '1500000001');
    const r = await refreshStatsManual(admin, app.id, clock.now);
    expect(r.deferred).toBe(true);
    expect(r.row).toMatchObject({ status: 'pending', reason: 'not_run', attemptedAt: new Date(0) });
    expect(calls).toEqual([]);
  });

  it('a deferred manual refresh reads nothing and gives the click back (no 1 h throttle)', async () => {
    const admin = insertAdmin(database);
    const account = addAccount('apple', fakeApple('ok'), { health: { deferredUntil: clock.now() + 15 * 60_000 } });
    const app = addApp(account, '1500000001');
    const first = await refreshStatsManual(admin, app.id, clock.now);
    expect(first).toMatchObject({ deferred: true, row: { manualAt: null } });

    // a run that did read sets the throttle; a later deferred click keeps that earlier manualAt
    clock.advance(16 * 60_000);
    const ran = await refreshStatsManual(admin, app.id, clock.now);
    expect(ran.deferred).toBe(false);
    expect(calls).toEqual(['apple.find', 'apple.setup', 'apple.fetch']);
    const ranAt = clock.now();
    clock.advance(MANUAL_STATS_THROTTLE_MS);
    database.update(storeAccounts).set({ health: { deferredUntil: clock.now() + 60_000 } }).where(eq(storeAccounts.id, account.id)).run();
    const deferred = await refreshStatsManual(admin, app.id, clock.now);
    expect(deferred.deferred).toBe(true);
    expect(getAppStats(app.id)?.manualAt?.getTime()).toBe(ranAt);
  });

  it('retries a blocked Apple setup, audited as the user', async () => {
    const admin = insertAdmin(database, { email: 'boss@acme.example' });
    const account = addAccount('apple', fakeApple('forbidden'));
    const app = addApp(account, '1500000003');
    await refreshStatsManual(admin, app.id, clock.now);
    expect(getAppStats(app.id)).toMatchObject({ status: 'needs_setup', reason: 'admin_required' });
    expect(database.select().from(auditLog).all()).toMatchObject([
      { action: 'apple.stats.setup', outcome: 'error', userId: admin.id, userEmail: 'boss@acme.example', params: { trigger: 'manual' } },
    ]);
  });

  it('refuses when STATS_ENABLED=false and for an unknown app', async () => {
    const admin = insertAdmin(database);
    await expect(refreshStatsManual(admin, 'nope', clock.now)).rejects.toThrow('Store app not found');
    process.env.STATS_ENABLED = 'false';
    runtime().env = null;
    const app = addApp(addAccount('google', fakeGoogle()), 'com.acme.t');
    await expect(refreshStatsManual(admin, app.id, clock.now)).rejects.toThrow(new GuardError('Usage stats are disabled'));
    expect(calls).toEqual([]);
  });

  it('saving a bucket id clears the throttle of the account’s apps', async () => {
    const admin = insertAdmin(database);
    const account = addAccount('google', fakeGoogle());
    const app = addApp(account, 'com.acme.t');
    expect((await refreshStatsManual(admin, app.id, clock.now)).row?.reason).toBe('bucket_missing');
    await expect(refreshStatsManual(admin, app.id, clock.now)).rejects.toThrow(/try again in 60 min/);
    await setBucketId(admin, account.id, 'gs://pubsite_prod_rev_42/stats/installs');
    runtime().adapterCache.set(adapterCacheKey(account), fakeGoogle());
    expect((await refreshStatsManual(admin, app.id, clock.now)).row?.reason).toBe('no_files');
  });

  it('replacing a secret clears the throttle of the account’s apps', async () => {
    const admin = insertAdmin(database);
    const creds = mockGoogleCredentials();
    const { id } = await createGoogleAccount(admin, { label: 'Play', secret: creds, gcsBucketId: 'pubsite_prod_rev_7' });
    const account = database.select().from(storeAccounts).where(eq(storeAccounts.id, id)).get() as StoreAccountRow;
    runtime().adapterCache.set(adapterCacheKey(account), fakeGoogle());
    const app = addApp(account, 'com.acme.t');
    await refreshStatsManual(admin, app.id, clock.now);
    await expect(refreshStatsManual(admin, app.id, clock.now)).rejects.toThrow(/try again/);
    await replaceSecret(admin, id, { store: 'google', secret: creds });
    expect(getAppStats(app.id)?.manualAt).toBeNull();
  });
});

describe('throttleMessage', () => {
  it('says how long ago and how long to wait (at least 1 min)', () => {
    expect(throttleMessage(0, 59 * 60_000 + 30_000)).toBe('Stats were refreshed 59 min ago; try again in 1 min');
    expect(throttleMessage(0, 0)).toBe('Stats were refreshed 0 min ago; try again in 60 min');
  });
});
