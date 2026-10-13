import { asc, eq, sql } from 'drizzle-orm';
import { appStats, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAppRow } from '@/db/schema';
import { db } from '@/lib/db';
import type { AccountHealth, SnapshotError } from '@/lib/domain/types';
import { env } from '@/lib/env';
import { log, logError } from '@/lib/log';
import { runtime } from '@/lib/runtime';
import type { StatsCounts } from '@/lib/runtime';
import { APPLE_BUDGET_WINDOW_MS, appleBudgetLow } from '@/lib/sync/run-all';
import { recordStatsError, refreshStatsOutcome } from '@/lib/sync/stats-app';
import type { AppStatsRow } from '@/db/schema';

/**
 * The daily usage-stats cycle (docs/design/stats.md §5): every account with linked apps, at most 2 accounts in
 * parallel, the apps of one account strictly in sequence (oldest attempt first), the stop signal checked before
 * each app. Apple accounts keep a 25 % rate-limit reserve for the 10-minute sync; a 429 defers the account (like
 * sync), `auth` stops it. Deferred apps are not written; one catch-up timer retries them. Never throws for store
 * errors; counts go to the log and runtime().stats.
 */

export const MAX_PARALLEL_STATS_ACCOUNTS = 2;
/** catch-up runs only apps whose last attempt is older than this (or that never ran) */
export const STATS_CATCHUP_AGE_MS = 24 * 3_600_000;
/** the deferred-apps catch-up starts this long after the deferral ends */
export const STATS_RETRY_SLACK_MS = 60_000;
/** stats stop an Apple account when less than this share of the hourly limit remains (sync keeps the rest) */
export const STATS_APPLE_RESERVE = 0.25;
/** Google rate limit: retry after this long (Apple uses the account's deferredUntil) */
const GOOGLE_RETRY_MS = 15 * 60_000;

export type StatsCycleTrigger = 'schedule' | 'catchup';

export interface RunStatsOptions {
  /** 'catchup' processes only apps whose attemptedAt is null or older than 24 h; default 'schedule' */
  trigger?: StatsCycleTrigger;
  /** catch-up only: process apps not attempted since this time (ms) instead of the 24 h rule (deferral retries) */
  attemptedBefore?: number;
  now?: () => number;
  concurrency?: number;
}

const emptyCounts = (): StatsCounts => ({ ok: 0, pending: 0, needsSetup: 0, error: 0, deferred: 0, skipped: 0 });

function add(total: StatsCounts, c: StatsCounts): void {
  total.ok += c.ok;
  total.pending += c.pending;
  total.needsSetup += c.needsSetup;
  total.error += c.error;
  total.deferred += c.deferred;
  total.skipped += c.skipped;
}

function countRow(counts: StatsCounts, row: AppStatsRow | null): void {
  if (!row) return;
  if (row.status === 'ok') counts.ok += 1;
  else if (row.status === 'pending') counts.pending += 1;
  else if (row.status === 'needs_setup') counts.needsSetup += 1;
  else counts.error += 1;
}

interface AccountWork {
  accountId: string;
  store: 'apple' | 'google';
  apps: StoreAppRow[];
}

/** Accounts with linked apps; apps ordered by oldest attempt first (never attempted first). */
function loadWork(trigger: StatsCycleTrigger, cutoff: number, counts: StatsCounts): AccountWork[] {
  const rows = db()
    .select({ app: storeApps, attemptedAt: appStats.attemptedAt, store: storeAccounts.store })
    .from(storeApps)
    .innerJoin(storeAccounts, eq(storeApps.storeAccountId, storeAccounts.id))
    .leftJoin(appStats, eq(appStats.storeAppId, storeApps.id))
    .orderBy(asc(sql`coalesce(${appStats.attemptedAt}, 0)`), asc(storeApps.createdAt))
    .all();
  const byAccount = new Map<string, AccountWork>();
  for (const { app, attemptedAt, store } of rows) {
    if (trigger === 'catchup' && attemptedAt && attemptedAt.getTime() >= cutoff) {
      counts.skipped += 1;
      continue;
    }
    const work = byAccount.get(app.storeAccountId) ?? { accountId: app.storeAccountId, store, apps: [] };
    work.apps.push(app);
    byAccount.set(app.storeAccountId, work);
  }
  return [...byAccount.values()];
}

function health(accountId: string): AccountHealth {
  return (
    db().select({ health: storeAccounts.health }).from(storeAccounts).where(eq(storeAccounts.id, accountId)).get()
      ?.health ?? {}
  );
}

/**
 * Apple budget guard (stats.md §5): the sync's own guard, or less than 25 % of the limit remaining, observed within
 * the last hour. Returns when the observation expires (the retry time), or null when the budget is fine.
 */
export function appleStatsBudgetLow(h: AccountHealth, now: number): number | null {
  const rl = h.rateLimit;
  if (!rl || now - rl.at >= APPLE_BUDGET_WINDOW_MS) return null;
  if (appleBudgetLow(h, now) || rl.remaining < STATS_APPLE_RESERVE * rl.limit) return rl.at + APPLE_BUDGET_WINDOW_MS;
  return null;
}

/**
 * One pending catch-up timer at most (on runtime()): a later request replaces an earlier one, because the catch-up
 * re-runs every app not attempted since `attemptedBefore` (the deferring run's own cutoff: its start for a scheduled
 * run, the cutoff it selected with for a catch-up), which includes the earlier deferrals.
 */
export function scheduleStatsCatchup(at: number, attemptedBefore: number, now: () => number = Date.now): void {
  const s = runtime().stats;
  if (s.catchupTimer) clearTimeout(s.catchupTimer);
  const timer = setTimeout(() => {
    if (runtime().stats.catchupTimer === timer) runtime().stats.catchupTimer = null;
    runStatsCycle({ trigger: 'catchup', attemptedBefore }).catch((e) => logError(e, 'stats catch-up failed'));
  }, Math.max(0, at - now()));
  timer.unref();
  s.catchupTimer = timer;
}

async function statsAccount(
  work: AccountWork,
  trigger: StatsCycleTrigger,
  now: () => number,
  retryAt: (at: number) => void,
): Promise<StatsCounts> {
  const counts = emptyCounts();
  const { apps, store } = work;
  const isApple = store === 'apple';
  for (let i = 0; i < apps.length; i += 1) {
    const app = apps[i];
    if (!app) continue;
    const remaining = apps.length - i;
    // shutdown: start no new app (the one in flight finishes)
    if (runtime().stop.signal.aborted) {
      counts.skipped += remaining;
      return counts;
    }
    if (isApple) {
      const h = health(work.accountId);
      const deferredUntil = h.deferredUntil ?? 0;
      if (deferredUntil > now()) {
        counts.deferred += remaining;
        retryAt(deferredUntil + STATS_RETRY_SLACK_MS);
        return counts;
      }
      const budgetUntil = appleStatsBudgetLow(h, now());
      if (budgetUntil !== null) {
        log.warn('apple rate budget below the stats reserve; account skipped for this run', { accountId: work.accountId });
        counts.deferred += remaining;
        retryAt(budgetUntil + STATS_RETRY_SLACK_MS);
        return counts;
      }
    }
    const outcome = await refreshStatsOutcome(app.id, trigger, { now });
    if (outcome.deferred) {
      counts.deferred += remaining;
      const until = isApple ? (health(work.accountId).deferredUntil ?? now() + GOOGLE_RETRY_MS) : now() + GOOGLE_RETRY_MS;
      retryAt(until + STATS_RETRY_SLACK_MS);
      return counts;
    }
    countRow(counts, outcome.row);
    if (outcome.stopAccount && outcome.error) {
      const error: SnapshotError = outcome.error;
      // the credentials are rejected: the remaining apps would fail the same way, so no calls
      for (const rest of apps.slice(i + 1)) countRow(counts, recordStatsError(rest.id, error, now));
      return counts;
    }
  }
  return counts;
}

/** Runs `fn` over `items` with at most `limit` in flight. */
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

/** One stats run over every linked app (no status bookkeeping; runStatsCycle wraps it). */
export async function runStats(opts: RunStatsOptions = {}): Promise<StatsCounts> {
  const now = opts.now ?? Date.now;
  const trigger = opts.trigger ?? 'schedule';
  const total = emptyCounts();
  const startedAt = now();
  // the apps this run selects; a catch-up skips every app attempted since its cutoff
  const cutoff = trigger === 'catchup' ? (opts.attemptedBefore ?? startedAt - STATS_CATCHUP_AGE_MS) : startedAt;
  const work = loadWork(trigger, cutoff, total);
  const retry: { at: number | null } = { at: null };
  const retryAt = (at: number) => {
    retry.at = retry.at === null ? at : Math.max(retry.at, at);
  };
  await pool(work, opts.concurrency ?? MAX_PARALLEL_STATS_ACCOUNTS, async (w) => {
    try {
      add(total, await statsAccount(w, trigger, now, retryAt));
    } catch (e) {
      // one account must never stop the others
      log.error('usage stats of an account failed unexpectedly', { accountId: w.accountId, error: e });
      total.error += w.apps.length;
    }
  });
  // the retry selects with this run's own cutoff: a deferred app is not attempted since then, and an app this run
  // skipped as fresh stays skipped (a catch-up that defers again never widens into a full fleet run)
  if (retry.at !== null && !runtime().stop.signal.aborted) scheduleStatsCatchup(retry.at, cutoff, now);
  log.info('usage stats run finished', { trigger, ...total });
  return total;
}

/**
 * Status wrapper used by the scheduler and the catch-up timer: skips (null) while a stats cycle runs, after
 * shutdown began, or when STATS_ENABLED is false.
 */
export async function runStatsCycle(opts: RunStatsOptions = {}): Promise<StatsCounts | null> {
  const rt = runtime();
  const status = rt.stats;
  if (status.running || rt.stop.signal.aborted || !env().STATS_ENABLED) return null;
  const now = opts.now ?? Date.now;
  status.running = true;
  status.lastStart = now();
  try {
    const cycle = runStats(opts);
    status.cycle = cycle; // shutdown waits for it before closing the DB
    const counts = await cycle;
    status.lastCounts = counts;
    return counts;
  } finally {
    status.cycle = null;
    status.running = false;
    status.lastEnd = now();
    status.nextRun = status.job?.nextRun()?.getTime() ?? null;
  }
}
