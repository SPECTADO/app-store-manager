import fs from 'node:fs';
import { and, count, eq, isNotNull, lt, sql } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import pkg from '../../../package.json';
import { appStats, products, snapshots, storeAccounts, storeApps } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { recordAudit } from '@/lib/audit/audit';
import { getTargetView } from '@/lib/backup/target';
import { keyFingerprint } from '@/lib/crypto/secretbox';
import { db } from '@/lib/db';
import { migrationsFolder, pendingMigrationCount } from '@/lib/db/migrate';
import type { AccountHealth, Actor, SnapshotError } from '@/lib/domain/types';
import { env } from '@/lib/env';
import { runtime } from '@/lib/runtime';
import type { SchedulerCounts, StatsCounts } from '@/lib/runtime';
import { refreshApp } from '@/lib/sync/sync-app';
import { type ReviewOutcome, advanceReview } from '@/lib/stores/mock/transitions';
import { mockWorld } from '@/lib/stores/mock/world';

/** Data for /health (screens.md §3) and the mock review controls. Never loads `secretEnc` or any credential. */

export interface SchedulerView {
  enabled: boolean;
  running: boolean;
  lastStart: number | null;
  lastEnd: number | null;
  lastDurationMs: number | null;
  lastCounts: SchedulerCounts | null;
  nextRun: number | null;
}

/**
 * Usage-stats job (stats.md §7 health card): last / next run, counts, stale apps. Structurally a
 * `StatsHealth` (domain/stats/present.ts), the SystemCard `stats` prop.
 */
export interface StatsJobView {
  /** STATS_ENABLED: false hides all stats UI */
  enabled: boolean;
  /** the daily job is scheduled on this process (needs SYNC_ENABLED as well) */
  scheduled: boolean;
  running: boolean;
  lastStart: number | null;
  lastEnd: number | null;
  lastCounts: StatsCounts | null;
  nextRun: number | null;
  /** apps whose last successful computation is older than 7 days (statsView shows them `stale`) */
  staleApps: number;
  /** STATS_CRON (UTC) */
  cron: string;
}

export interface SystemHealth {
  appVersion: string;
  storeMode: 'mock' | 'live';
  nodeEnv: string;
  dbFileBytes: number | null;
  walBytes: number | null;
  migrationsApplied: number;
  migrationsPending: number;
  /** accounts whose secret was encrypted with another master key */
  keyMismatchAccounts: number;
  trustProxyWarning: boolean;
  syncIntervalMinutes: number;
  scheduler: SchedulerView;
  /** scheduled S3 backup (docs/design/backup.md §4) */
  backup: { scheduled: boolean; lastRunAt: number | null; lastStatus: 'ok' | 'error' | null; nextRun: number | null };
}

export interface AccountHealthView {
  id: string;
  label: string;
  store: 'apple' | 'google';
  keyIdentity: string;
  appCount: number;
  lastOkAt: number | null;
  lastError: (SnapshotError & { at: number }) | null;
  rateLimit: AccountHealth['rateLimit'] | null;
  deferredUntil: number | null;
  /** Apple only: calls per hour of the sync at the configured interval (3 per app per cycle) */
  projectedHourlyCalls: number | null;
  projectedHourlyPercent: number | null;
  projectionWarning: boolean;
  keyMismatch: boolean;
}

export interface AppHealthView {
  id: string;
  productId: string;
  productName: string;
  store: 'apple' | 'google';
  name: string;
  accountLabel: string;
  hasSnapshot: boolean;
  status: 'ok' | 'error' | null;
  dataFetchedAt: number | null;
  attemptedAt: number | null;
  durationMs: number | null;
  errorMessage: string | null;
  errorKind: string | null;
}

export interface HealthReport {
  system: SystemHealth;
  /** usage-stats job (the SystemCard `stats` prop) */
  stats: StatsJobView;
  accounts: AccountHealthView[];
  apps: AppHealthView[];
}

const APPLE_DEFAULT_HOURLY_LIMIT = 3500;
const APPLE_CALLS_PER_APP_PER_CYCLE = 3;
const PROJECTION_WARN_RATIO = 0.8;

function fileSize(file: string): number | null {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}

/** Envelope prefix `v1:<keyFp>:` is all that is needed to tell which key wrote a secret; the secret is never loaded. */
function keyPrefix(): string {
  return `v1:${keyFingerprint(env().STORE_MANAGER_MASTER_KEY)}:`;
}

function schedulerView(): SchedulerView {
  const s = runtime().scheduler;
  return {
    enabled: s.enabled,
    running: s.running,
    lastStart: s.lastStart,
    lastEnd: s.lastEnd,
    lastDurationMs: s.lastDurationMs,
    lastCounts: s.lastCounts ? { ...s.lastCounts } : null,
    nextRun: s.nextRun,
  };
}

/** A stats row is stale when its last successful computation is older than this (stats.md §7). */
export const STATS_STALE_MS = 7 * 86_400_000;

export function statsJobView(now: number = Date.now()): StatsJobView {
  const s = runtime().stats;
  const stale =
    db()
      .select({ n: count() })
      .from(appStats)
      .where(and(isNotNull(appStats.computedAt), lt(appStats.computedAt, new Date(now - STATS_STALE_MS))))
      .get()?.n ?? 0;
  const e = env();
  return {
    enabled: e.STATS_ENABLED,
    scheduled: s.enabled,
    running: s.running,
    lastStart: s.lastStart,
    lastEnd: s.lastEnd,
    lastCounts: s.lastCounts ? { ...s.lastCounts } : null,
    nextRun: s.nextRun,
    staleApps: stale,
    cron: e.STATS_CRON,
  };
}

function migrationsApplied(): number {
  const sqlite = db().$client;
  const table = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get();
  if (!table) return 0;
  return (sqlite.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get() as { n: number }).n;
}

function backupView(): SystemHealth['backup'] {
  const t = getTargetView();
  return {
    scheduled: runtime().backup.job !== null,
    lastRunAt: t.lastRunAt,
    lastStatus: t.lastStatus,
    nextRun: runtime().backup.nextRun,
  };
}

export function getSystemHealth(): SystemHealth {
  const e = env();
  const file = e.DATABASE_PATH;
  const memory = file === ':memory:';
  const total = readMigrationFiles({ migrationsFolder: migrationsFolder() }).length;
  const pending = pendingMigrationCount();
  const mismatch =
    db()
      .select({ n: count() })
      .from(storeAccounts)
      .where(sql`substr(${storeAccounts.secretEnc}, 1, ${keyPrefix().length}) <> ${keyPrefix()}`)
      .get()?.n ?? 0;
  return {
    appVersion: pkg.version,
    storeMode: e.STORE_MODE,
    nodeEnv: e.NODE_ENV,
    dbFileBytes: memory ? null : fileSize(file),
    walBytes: memory ? null : fileSize(`${file}-wal`),
    migrationsApplied: Math.min(migrationsApplied(), total),
    migrationsPending: pending,
    keyMismatchAccounts: mismatch,
    trustProxyWarning: e.NODE_ENV === 'production' && !e.TRUST_PROXY,
    syncIntervalMinutes: e.SYNC_INTERVAL_MINUTES,
    scheduler: schedulerView(),
    backup: backupView(),
  };
}

export function getAccountHealth(): AccountHealthView[] {
  const interval = env().SYNC_INTERVAL_MINUTES;
  const prefix = keyPrefix();
  const rows = db()
    .select({
      id: storeAccounts.id,
      label: storeAccounts.label,
      store: storeAccounts.store,
      keyIdentity: storeAccounts.keyIdentity,
      health: storeAccounts.health,
      secretPrefix: sql<string>`substr(${storeAccounts.secretEnc}, 1, ${prefix.length})`,
    })
    .from(storeAccounts)
    .orderBy(storeAccounts.label)
    .all();
  const counts = new Map(
    db()
      .select({ accountId: storeApps.storeAccountId, n: count() })
      .from(storeApps)
      .groupBy(storeApps.storeAccountId)
      .all()
      .map((c) => [c.accountId, c.n]),
  );
  return rows.map((r) => {
    const appCount = counts.get(r.id) ?? 0;
    const apple = r.store === 'apple';
    const hourly = apple ? Math.round(appCount * APPLE_CALLS_PER_APP_PER_CYCLE * (60 / interval)) : null;
    const limit = r.health.rateLimit?.limit ?? APPLE_DEFAULT_HOURLY_LIMIT;
    const percent = hourly === null ? null : Math.round((hourly / limit) * 100);
    return {
      id: r.id,
      label: r.label,
      store: r.store,
      keyIdentity: r.keyIdentity,
      appCount,
      lastOkAt: r.health.lastOkAt ?? null,
      lastError: r.health.lastError ?? null,
      rateLimit: r.health.rateLimit ?? null,
      deferredUntil: r.health.deferredUntil ?? null,
      projectedHourlyCalls: hourly,
      projectedHourlyPercent: percent,
      projectionWarning: hourly !== null && hourly > PROJECTION_WARN_RATIO * limit,
      keyMismatch: r.secretPrefix !== prefix,
    };
  });
}

export function getAppHealth(): AppHealthView[] {
  const rows = db()
    .select({
      id: storeApps.id,
      productId: storeApps.productId,
      productName: products.name,
      store: storeApps.store,
      name: storeApps.name,
      accountLabel: storeAccounts.label,
      status: snapshots.status,
      fetchedAt: snapshots.dataFetchedAt,
      attemptedAt: snapshots.attemptedAt,
      durationMs: snapshots.durationMs,
      error: snapshots.error,
    })
    .from(storeApps)
    .innerJoin(products, eq(storeApps.productId, products.id))
    .innerJoin(storeAccounts, eq(storeApps.storeAccountId, storeAccounts.id))
    .leftJoin(snapshots, eq(snapshots.storeAppId, storeApps.id))
    .orderBy(products.name, storeApps.store)
    .all();
  return rows.map((r) => ({
    id: r.id,
    productId: r.productId,
    productName: r.productName,
    store: r.store,
    name: r.name,
    accountLabel: r.accountLabel,
    hasSnapshot: r.status !== null,
    status: r.status,
    dataFetchedAt: r.fetchedAt?.getTime() ?? null,
    attemptedAt: r.attemptedAt?.getTime() ?? null,
    durationMs: r.durationMs ?? null,
    errorMessage: r.error?.message ?? null,
    errorKind: r.error?.kind ?? null,
  }));
}

export function getHealthReport(): HealthReport {
  return { system: getSystemHealth(), stats: statsJobView(), accounts: getAccountHealth(), apps: getAppHealth() };
}

// ── Mock controls (store-adapter.md §5): `mock.advance_review` ────────────────────────────────────────────

export function mockControlsEnabled(): boolean {
  return env().STORE_MODE === 'mock';
}

/**
 * Applies the next scheduled review transition of the app in the mock world now, audits it, and re-syncs the
 * app. Refused (GuardError) outside mock mode; the action maps that to a 404 before it gets here.
 */
export async function advanceMockReview(
  actor: Actor,
  storeAppId: string,
  outcome?: ReviewOutcome,
): Promise<{ applied: string[] }> {
  if (!mockControlsEnabled()) throw new GuardError('Mock controls are only available when STORE_MODE=mock');
  const row = db()
    .select({ app: storeApps, productName: products.name })
    .from(storeApps)
    .innerJoin(products, eq(storeApps.productId, products.id))
    .where(eq(storeApps.id, storeAppId))
    .get();
  if (!row) throw new GuardError('Store app not found');
  const { app } = row;
  const applied = advanceReview(mockWorld(), app.store, app.storeRef, outcome);
  recordAudit(
    {
      actor,
      action: 'mock.advance_review',
      target: `${row.productName} · ${app.name}`,
      store: app.store,
      productId: app.productId,
      storeAppId: app.id,
      storeAccountId: app.storeAccountId,
      params: { result: outcome ?? 'next', versionId: applied.at(-1) },
    },
    { outcome: 'ok' },
  );
  await refreshApp(app.id, 'action');
  return { applied };
}
