import { asc, eq, sql } from 'drizzle-orm';
import { snapshots, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAccountPublic, StoreAppRow } from '@/db/schema';
import { db } from '@/lib/db';
import { SNAPSHOT_SCHEMA } from '@/lib/domain/types';
import type { AccountHealth, SnapshotError } from '@/lib/domain/types';
import { log, logError } from '@/lib/log';
import { runtime } from '@/lib/runtime';
import type { SchedulerCounts } from '@/lib/runtime';
import { refreshIcons } from '@/lib/sync/icons';
import { refreshApp } from '@/lib/sync/sync-app';

/**
 * One sync cycle (sync.md §2): every account that has linked apps, up to 4 accounts in parallel, the apps of one
 * account strictly in sequence (oldest data first). auth stops an account, permission does not, an Apple 429 or a
 * low remaining budget defers the account. Never throws for store errors; counts go to runtime().scheduler.
 */

export const MAX_PARALLEL_ACCOUNTS = 4;
export const APPLE_DEFERRAL_MS = 15 * 60_000;
export const APPLE_BUDGET_DEFERRAL_MS = 60 * 60_000;
export const APPLE_BUDGET_WINDOW_MS = 60 * 60_000;
const JITTER_MAX_MS = 30_000;

export interface RunAllOptions {
  now?: () => number;
  /** random start offset per account (scheduled cycles); tests pass 0 or a fake sleep */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** upper bound of the per-account start jitter; default 30 s */
  jitterMs?: number;
  concurrency?: number;
}

/** The jitter sleep; shutdown wakes it so a stopping cycle does not hold the shutdown wait for up to 30 s. */
function realSleep(ms: number): Promise<void> {
  const signal = runtime().stop.signal;
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

interface AccountWork {
  account: StoreAccountPublic;
  apps: StoreAppRow[];
}

/** Accounts with at least one linked app; apps ordered by oldest successful data first (never synced first). */
function loadWork(): AccountWork[] {
  const rows = db()
    .select({ app: storeApps, fetchedAt: snapshots.dataFetchedAt })
    .from(storeApps)
    .leftJoin(snapshots, eq(snapshots.storeAppId, storeApps.id))
    .orderBy(asc(sql`coalesce(${snapshots.dataFetchedAt}, 0)`), asc(storeApps.createdAt))
    .all();
  const byAccount = new Map<string, StoreAppRow[]>();
  for (const { app } of rows) byAccount.set(app.storeAccountId, [...(byAccount.get(app.storeAccountId) ?? []), app]);
  const work: AccountWork[] = [];
  for (const [accountId, apps] of byAccount) {
    const account = loadAccount(accountId);
    if (account) work.push({ account, apps });
  }
  return work;
}

/** Explicit columns: secretEnc is never selected outside the registry (ARCHITECTURE.md §4). */
const accountColumns = {
  id: storeAccounts.id,
  store: storeAccounts.store,
  label: storeAccounts.label,
  keyIdentity: storeAccounts.keyIdentity,
  issuerId: storeAccounts.issuerId,
  secretUpdatedAt: storeAccounts.secretUpdatedAt,
  health: storeAccounts.health,
  gcsBucketId: storeAccounts.gcsBucketId,
  createdById: storeAccounts.createdById,
  createdAt: storeAccounts.createdAt,
  updatedAt: storeAccounts.updatedAt,
};

function loadAccount(accountId: string): StoreAccountPublic | undefined {
  return db().select(accountColumns).from(storeAccounts).where(eq(storeAccounts.id, accountId)).get();
}

function patchHealth(accountId: string, patch: (health: AccountHealth) => AccountHealth): void {
  db().transaction((tx) => {
    const row = tx.select({ health: storeAccounts.health }).from(storeAccounts).where(eq(storeAccounts.id, accountId)).get();
    if (!row) return;
    tx.update(storeAccounts).set({ health: patch({ ...row.health }) }).where(eq(storeAccounts.id, accountId)).run();
  });
}

function currentHealth(accountId: string): AccountHealth {
  return db().select({ health: storeAccounts.health }).from(storeAccounts).where(eq(storeAccounts.id, accountId)).get()?.health ?? {};
}

/** Writes the account-level error to an app's snapshot without calling the store; data and fetch time are kept. */
function writeSkippedError(app: StoreAppRow, error: SnapshotError, at: number): void {
  const values = {
    storeAppId: app.id,
    schemaVersion: SNAPSHOT_SCHEMA,
    status: 'error' as const,
    attemptedAt: new Date(at),
    durationMs: 0,
    error: { ...error, at },
    data: null,
  };
  db()
    .insert(snapshots)
    .values(values)
    .onConflictDoUpdate({
      target: snapshots.storeAppId,
      set: { status: 'error', attemptedAt: values.attemptedAt, durationMs: 0, error: values.error },
    })
    .run();
}

/** sync.md §2 budget guard: remaining < max(50, 5 % of limit), observed within the last 60 min. */
export function appleBudgetLow(health: AccountHealth, now: number): boolean {
  const rl = health.rateLimit;
  if (!rl || now - rl.at >= APPLE_BUDGET_WINDOW_MS) return false;
  return rl.remaining < Math.max(50, 0.05 * rl.limit);
}

async function syncAccount(work: AccountWork, now: () => number): Promise<SchedulerCounts> {
  const counts: SchedulerCounts = { ok: 0, error: 0, deferred: 0 };
  const { account, apps } = work;
  const isApple = account.store === 'apple';
  if (isApple && (currentHealth(account.id).deferredUntil ?? 0) > now()) {
    counts.deferred += apps.length;
    return counts;
  }
  for (let i = 0; i < apps.length; i += 1) {
    // shutdown: finish the app being read, start no new one (sync.md §1)
    if (runtime().stop.signal.aborted) return counts;
    const app = apps[i];
    if (!app) continue;
    const remaining = apps.length - i;
    if (isApple) {
      const health = currentHealth(account.id);
      if (appleBudgetLow(health, now())) {
        const at = health.rateLimit?.at ?? now();
        patchHealth(account.id, (h) => ({ ...h, deferredUntil: at + APPLE_BUDGET_DEFERRAL_MS }));
        log.warn('apple rate budget low; account deferred', { accountId: account.id });
        counts.deferred += remaining;
        return counts;
      }
    }
    const row = await refreshApp(app.id, 'schedule', { now });
    if (!row || row.status === 'ok' || !row.error) {
      if (row?.status === 'ok') counts.ok += 1;
      continue;
    }
    counts.error += 1;
    if (row.error.kind === 'auth') {
      // the credentials are rejected: the remaining apps would fail the same way, so no calls
      for (const rest of apps.slice(i + 1)) {
        writeSkippedError(rest, row.error, now());
        counts.error += 1;
      }
      return counts;
    }
    if (row.error.kind === 'rate_limited' && isApple) {
      patchHealth(account.id, (h) => ({ ...h, deferredUntil: now() + APPLE_DEFERRAL_MS }));
      counts.deferred += remaining - 1;
      return counts;
    }
    // permission, not_found, transient, ...: only this app fails
  }
  return counts;
}

/** Runs `tasks` with at most `limit` in flight. */
async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) {
      const item = items[i];
      if (item !== undefined) await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export async function runAll(opts: RunAllOptions = {}): Promise<SchedulerCounts> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const random = opts.random ?? Math.random;
  const jitterMs = opts.jitterMs ?? JITTER_MAX_MS;
  const total: SchedulerCounts = { ok: 0, error: 0, deferred: 0 };
  const work = loadWork();
  await pool(work, opts.concurrency ?? MAX_PARALLEL_ACCOUNTS, async (w) => {
    try {
      if (runtime().stop.signal.aborted) return;
      if (jitterMs > 0) await sleep(Math.floor(random() * jitterMs));
      const c = await syncAccount(w, now);
      total.ok += c.ok;
      total.error += c.error;
      total.deferred += c.deferred;
    } catch (e) {
      // one account must never stop the others
      log.error('sync of an account failed unexpectedly', { accountId: w.account.id, error: e });
      total.error += w.apps.length;
    }
  });
  return total;
}

/** runAll, then the due app icons (sync.md §10); an icon failure never fails the cycle. */
async function syncThenIcons(opts: RunAllOptions): Promise<SchedulerCounts> {
  const counts = await runAll(opts);
  try {
    await refreshIcons({ now: opts.now });
  } catch (e) {
    logError(e, 'icon refresh failed');
  }
  return counts;
}

/** Scheduler-status wrapper: skips when a cycle is already running (the first-cycle timer is not croner-protected). */
export async function runCycle(opts: RunAllOptions = {}): Promise<SchedulerCounts | null> {
  const rt = runtime();
  const status = rt.scheduler;
  if (status.running || rt.stop.signal.aborted) return null;
  const now = opts.now ?? Date.now;
  status.running = true;
  status.lastStart = now();
  try {
    const cycle = syncThenIcons(opts);
    status.cycle = cycle; // shutdown waits for it before closing the DB
    const counts = await cycle;
    status.lastCounts = counts;
    log.info('sync cycle finished', { ...counts });
    return counts;
  } finally {
    status.cycle = null;
    status.running = false;
    status.lastEnd = now();
    status.lastDurationMs = status.lastEnd - (status.lastStart ?? status.lastEnd);
    status.nextRun = status.job?.nextRun()?.getTime() ?? null;
  }
}
