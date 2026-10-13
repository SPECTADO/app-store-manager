import { beforeEach, describe, expect, it, vi } from 'vitest';
import { appStats, auditLog, products, snapshots, storeAccounts, storeApps } from '@/db/schema';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import { resetRuntime, runtime } from '@/lib/runtime';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { createMockWorld } from '@/lib/stores/mock/world';
import { insertAdmin } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { GuardError } from '@/lib/actions/result';
import { STATS_STALE_MS, advanceMockReview, getHealthReport, statsJobView } from './health';

let database: AppDb;

function addAccount(store: 'apple' | 'google', label: string, key?: Buffer) {
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  const secret = store === 'apple' ? JSON.stringify({ p8: creds.apple.p8 }) : creds.google.serviceAccountJson;
  return database
    .insert(storeAccounts)
    .values({
      id,
      store,
      label,
      keyIdentity: `${store === 'apple' ? creds.apple.keyId : creds.google.clientEmail}-${id.slice(0, 6)}`,
      issuerId: store === 'apple' ? creds.apple.issuerId : null,
      secretEnc: encryptSecret(secret, accountSecretAad(id), key),
      secretUpdatedAt: new Date(),
    })
    .returning()
    .get();
}

function addApp(account: { id: string; store: 'apple' | 'google' }, ref: string, name: string) {
  const product = database.insert(products).values({ name }).returning().get();
  return database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store: account.store, storeRef: ref, name })
    .returning()
    .get();
}

beforeEach(() => {
  database = createTestDb();
});

describe('getHealthReport', () => {
  it('reports system, scheduler, accounts and apps without any secret', () => {
    const apple = addAccount('apple', 'Apple A');
    const google = addAccount('google', 'Google A');
    const app = addApp(apple, FIXTURE_IDS.apple.tickets, 'Tickets');
    addApp(google, FIXTURE_IDS.google.tickets, 'Tickets G');
    database
      .update(storeAccounts)
      .set({
        health: {
          lastOkAt: 1000,
          rateLimit: { limit: 3500, remaining: 3000, at: 1000 },
          lastError: { kind: 'permission', store: 'apple', op: 'sync', message: 'no', details: [], at: 2000 },
        },
      })
      .run();
    database
      .insert(snapshots)
      .values({ storeAppId: app.id, schemaVersion: 1, status: 'error', attemptedAt: new Date(5000), durationMs: 42, error: { kind: 'transient', store: 'apple', op: 'sync', message: 'down', details: [], at: 5000 } })
      .run();
    runtime().scheduler.enabled = true;
    runtime().scheduler.lastCounts = { ok: 1, error: 1, deferred: 0 };

    const report = getHealthReport();
    expect(report.system).toMatchObject({
      storeMode: 'mock',
      keyMismatchAccounts: 0,
      migrationsPending: 0,
      dbFileBytes: null,
      trustProxyWarning: false,
      syncIntervalMinutes: 10,
      scheduler: { enabled: true, lastCounts: { ok: 1, error: 1, deferred: 0 } },
    });
    expect(report.system.migrationsApplied).toBeGreaterThan(0);
    const a = report.accounts.find((x) => x.label === 'Apple A');
    expect(a).toMatchObject({ appCount: 1, lastOkAt: 1000, projectedHourlyCalls: 18, projectedHourlyPercent: 1, projectionWarning: false });
    expect(a?.lastError?.kind).toBe('permission');
    expect(report.accounts.find((x) => x.label === 'Google A')).toMatchObject({ projectedHourlyCalls: null });
    expect(report.apps.find((x) => x.id === app.id)).toMatchObject({ status: 'error', errorKind: 'transient', durationMs: 42 });
    expect(report.apps.find((x) => x.name === 'Tickets G')).toMatchObject({ hasSnapshot: false, status: null });
    const json = JSON.stringify(report);
    expect(json).not.toContain('secret_enc');
    expect(json).not.toContain('v1:');
    expect(json).not.toContain('PRIVATE KEY');
  });

  it('counts accounts encrypted with a different master key', () => {
    addAccount('google', 'Good');
    addAccount('google', 'Foreign', Buffer.alloc(32, 7));
    const report = getHealthReport();
    expect(report.system.keyMismatchAccounts).toBe(1);
    expect(report.accounts.find((a) => a.label === 'Foreign')?.keyMismatch).toBe(true);
    expect(report.accounts.find((a) => a.label === 'Good')?.keyMismatch).toBe(false);
  });

  it('warns when an Apple account projects over 80 % of its hourly budget', () => {
    const apple = addAccount('apple', 'Big');
    for (let i = 0; i < 50; i += 1) addApp(apple, `15000${i}`, `P${i}`); // 50 apps * 3 * 6 = 900/h of 3500 = 26 %
    expect(getHealthReport().accounts[0]).toMatchObject({ projectedHourlyCalls: 900, projectedHourlyPercent: 26, projectionWarning: false });
    database
      .update(storeAccounts)
      .set({ health: { rateLimit: { limit: 1000, remaining: 900, at: 1 } } })
      .run();
    expect(getHealthReport().accounts[0]?.projectionWarning).toBe(true);
  });

  it('warns about TRUST_PROXY only in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      resetRuntime({ db: database });
      expect(getHealthReport().system.trustProxyWarning).toBe(true);
      vi.stubEnv('TRUST_PROXY', 'true');
      resetRuntime({ db: database });
      expect(getHealthReport().system.trustProxyWarning).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('advanceMockReview', () => {
  it('advances the mock world, audits it and refreshes the app', async () => {
    createMockWorld();
    const apple = addAccount('apple', 'Apple A');
    const app = addApp(apple, FIXTURE_IDS.apple.promo, 'Promo'); // build 121 WAITING_FOR_BETA_REVIEW
    const adminActor = insertAdmin(database);
    const { applied } = await advanceMockReview(adminActor, app.id, 'reject');
    expect(applied.length).toBeGreaterThan(0);
    const row = database.select().from(auditLog).get();
    expect(row).toMatchObject({ action: 'mock.advance_review', outcome: 'ok', userEmail: adminActor.email, storeAppId: app.id });
    expect(row?.params).toMatchObject({ result: 'reject' });
    expect(database.select().from(snapshots).get()?.status).toBe('ok');
  });

  it('refuses outside mock mode and for an unknown app', async () => {
    createMockWorld();
    const adminActor = insertAdmin(database);
    await expect(advanceMockReview(adminActor, 'nope')).rejects.toBeInstanceOf(GuardError);
    process.env.STORE_MODE = 'live';
    resetRuntime({ db: database });
    try {
      await expect(advanceMockReview(adminActor, 'nope')).rejects.toThrow(/STORE_MODE=mock/);
    } finally {
      process.env.STORE_MODE = 'mock';
    }
  });
});

describe('statsJobView (stats health card)', () => {
  it('reports the job status, STATS_CRON and the apps not computed for over 7 days', () => {
    const google = addAccount('google', 'G');
    const now = Date.parse('2026-10-12T10:00:00Z');
    const apps = ['a', 'b', 'c', 'd'].map((n) => addApp(google, `com.acme.${n}`, n));
    const stats = (i: number, computedAt: number | null) =>
      database
        .insert(appStats)
        .values({ storeAppId: apps[i]!.id, status: 'ok', attemptedAt: new Date(now), computedAt: computedAt === null ? null : new Date(computedAt) })
        .run();
    stats(0, now - STATS_STALE_MS - 1); // stale
    stats(1, now - STATS_STALE_MS + 60_000); // fresh
    stats(2, null); // never computed: pending, not stale
    runtime().stats.enabled = true;
    runtime().stats.lastCounts = { ok: 1, pending: 1, needsSetup: 0, error: 0, deferred: 0, skipped: 0 };
    expect(statsJobView(now)).toEqual({
      enabled: true,
      scheduled: true,
      running: false,
      lastStart: null,
      lastEnd: null,
      lastCounts: { ok: 1, pending: 1, needsSetup: 0, error: 0, deferred: 0, skipped: 0 },
      nextRun: null,
      staleApps: 1,
      cron: '30 4 * * *',
    });
    expect(getHealthReport().stats).toMatchObject({ enabled: true, cron: '30 4 * * *' });
  });
});
