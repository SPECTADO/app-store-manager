import type { Cron } from 'croner';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type BetterSqlite3 from 'better-sqlite3';
import type * as schema from '@/db/schema';
import type { SnapshotRow } from '@/db/schema';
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
  /** running runStoreAction calls (mutation + post-action refresh); shutdown waits for them */
  actions: Set<Promise<unknown>>;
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
