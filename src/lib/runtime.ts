import type { Cron } from 'croner';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type BetterSqlite3 from 'better-sqlite3';
import type * as schema from '@/db/schema';
import type { AppStatsRow, SnapshotRow } from '@/db/schema';
import type { Env } from '@/lib/env';
import type { AppleStore } from '@/lib/stores/apple/interface';
import type { GoogleStore } from '@/lib/stores/google/interface';
import type { MockWorld } from '@/lib/stores/mock/fixture';

/**
 * The runtime seam (ARCHITECTURE.md §4, ADR-0011). Next.js bundles instrumentation.ts separately from route code,
 * so module-level variables are not shared between the scheduler and server actions. Every piece of process-wide
 * mutable state lives on this one object at globalThis.__sm. Nothing else in src/lib keeps mutable module state.
 */

export type AppDb = BetterSQLite3Database<typeof schema> & { $client: BetterSqlite3.Database };

/** Per-store-account FIFO mutex state (google/edit-lock.ts). */
export interface EditLockState {
  held: boolean;
  /** FIFO queue; each entry hands the lock to the next waiter */
  waiters: (() => void)[];
}

/** refreshApp in-flight entry (sync.md §3). */
export interface InflightEntry {
  promise: Promise<SnapshotRow | null>;
  /** the single shared post-mutation re-run */
  rerun?: Promise<SnapshotRow | null>;
}

export interface SchedulerCounts {
  ok: number;
  error: number;
  deferred: number;
}

export interface SchedulerStatus {
  enabled: boolean;
  running: boolean;
  lastStart: number | null;
  lastEnd: number | null;
  lastDurationMs: number | null;
  lastCounts: SchedulerCounts | null;
  nextRun: number | null;
  job: Cron | null;
  housekeepingJob: Cron | null;
  /** the running cycle's runAll() promise (shutdown waits for it), null between cycles */
  cycle: Promise<unknown> | null;
}

/** Per-run outcome counts of the usage-stats job (docs/design/stats.md §5). */
export interface StatsCounts {
  ok: number;
  pending: number;
  needsSetup: number;
  error: number;
  /** Apple account deferred (rate limit / budget reserve): row not written, retried by the catch-up timer */
  deferred: number;
  /** catch-up: row fresh (< 24 h); or the run was stopped */
  skipped: number;
}

/** Usage-stats job status (sync/stats-job.ts; the health card reads it). */
export interface StatsJobStatus {
  /** SYNC_ENABLED and STATS_ENABLED */
  enabled: boolean;
  running: boolean;
  lastStart: number | null;
  lastEnd: number | null;
  lastCounts: StatsCounts | null;
  nextRun: number | null;
  /** the daily STATS_CRON job */
  job: Cron | null;
  /** the one pending catch-up timer (boot catch-up, or deferredUntil + 60 s for deferred apps) */
  catchupTimer: NodeJS.Timeout | null;
  /** the running cycle's promise (shutdown waits for it), null between cycles */
  cycle: Promise<unknown> | null;
  /** refreshStats in flight per storeAppId: a second caller joins the running one */
  inflight: Map<string, Promise<AppStatsRow | null>>;
}

/** Backup job and restore lock (docs/design/backup.md §4). */
export interface BackupJobStatus {
  /** the scheduled S3 backup (backup_target.cron, UTC); null when disabled or not configured */
  job: Cron | null;
  nextRun: number | null;
  /** the running S3 backup's promise (shutdown and restore wait for it), null otherwise */
  cycle: Promise<unknown> | null;
  /** true while a restore pauses the jobs and swaps the DB file: store actions and other restores are refused */
  restoring: boolean;
  /** the running restore; shutdown waits for it (the restore's own drain does not) */
  restore: Promise<unknown> | null;
}

/** Fixed-window login counter (auth/rate-limit.ts). */
export interface RateLimitCounter {
  count: number;
  windowStart: number;
}

export interface Runtime {
  /** lazily opened by db() */
  db: AppDb | null;
  /** cached env() result */
  env: Env | null;
  editLocks: Map<string, EditLockState>;
  inflight: Map<string, InflightEntry>;
  scheduler: SchedulerStatus;
  /** usage-stats job (docs/design/stats.md §5) */
  stats: StatsJobStatus;
  /** backup job + restore lock (docs/design/backup.md) */
  backup: BackupJobStatus;
  /** mock mode only; built from the seed on first use */
  mockWorld: MockWorld | null;
  /** adapter instances (with their token/JWT caches), keyed by `${accountId}:${secretUpdatedAt}` */
  adapterCache: Map<string, AppleStore | GoogleStore>;
  /** keyed by e.g. `email:<addr>` / `ip:<addr>` / `invite-ip:<addr>` */
  rateLimits: Map<string, RateLimitCounter>;
  /** delayed timers (e.g. the +20 s post-action refresh); cleared by resetRuntime */
  timers: Set<NodeJS.Timeout>;
  /**
   * aborted by shutdown(): no new cycle, no new app in a running cycle, no new store read; wakes the per-account
   * start jitter of a running cycle (sync.md §1)
   */
  stop: AbortController;
  /** running runStoreAction calls (mutation + post-action refresh) and manual backup work; shutdown waits for them */
  actions: Set<Promise<unknown>>;
  /** set by shutdown(): a restore must not restart the jobs afterwards */
  shuttingDown: boolean;
}

type RuntimeHost = { __sm?: Runtime };

function host(): RuntimeHost {
  return globalThis as RuntimeHost;
}

export function createRuntime(init: Partial<Runtime> = {}): Runtime {
  return {
    db: null,
    env: null,
    editLocks: new Map(),
    inflight: new Map(),
    scheduler: {
      enabled: false,
      running: false,
      lastStart: null,
      lastEnd: null,
      lastDurationMs: null,
      lastCounts: null,
      nextRun: null,
      job: null,
      housekeepingJob: null,
      cycle: null,
    },
    stats: {
      enabled: false,
      running: false,
      lastStart: null,
      lastEnd: null,
      lastCounts: null,
      nextRun: null,
      job: null,
      catchupTimer: null,
      cycle: null,
      inflight: new Map(),
    },
    backup: { job: null, nextRun: null, cycle: null, restoring: false, restore: null },
    shuttingDown: false,
    mockWorld: null,
    adapterCache: new Map(),
    rateLimits: new Map(),
    timers: new Set(),
    stop: new AbortController(),
    actions: new Set(),
    ...init,
  };
}

/** The process-wide runtime object (created on first use). */
export function runtime(): Runtime {
  const h = host();
  h.__sm ??= createRuntime();
  return h.__sm;
}

/**
 * Replaces the runtime with a fresh one (tests: in beforeEach). Stops scheduler jobs and timers of the previous
 * runtime and closes its DB unless the same handle is passed in `init`.
 */
export function resetRuntime(init: Partial<Runtime> = {}): Runtime {
  const h = host();
  const prev = h.__sm;
  if (prev) {
    prev.scheduler.job?.stop();
    prev.scheduler.housekeepingJob?.stop();
    prev.stats.job?.stop();
    prev.backup.job?.stop();
    if (prev.stats.catchupTimer) clearTimeout(prev.stats.catchupTimer);
    for (const t of prev.timers) clearTimeout(t);
    prev.timers.clear();
    if (prev.db && prev.db !== init.db) {
      try {
        prev.db.$client.close();
      } catch {
        // already closed
      }
    }
  }
  h.__sm = createRuntime(init);
  return h.__sm;
}
