import { and, eq } from 'drizzle-orm';
import { appStats } from '@/db/schema';
import type { AppStatsRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { db } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';
import { env } from '@/lib/env';
import { loadStoreApp } from '@/lib/services/common';
import { readStats, refreshStatsOutcome } from '@/lib/sync/stats-app';

/**
 * Manual "Refresh stats" (docs/design/stats.md §5): admin and member, at most once per hour per app (a refresh
 * deferred by a store rate limit reads nothing and does not count). The refresh itself is not audited; a setup
 * POST it triggers is (as the user, ADR-0019). Saving a bucket id or replacing a secret clears the throttle
 * (services/accounts.ts clearStatsThrottle).
 */

export const MANUAL_STATS_THROTTLE_MS = 3_600_000;

export interface ManualStatsResult {
  row: AppStatsRow | null;
  /**
   * the store is rate limited (Apple deferral or 429, Google rate_limited): nothing was read or written and the
   * click is given back (manualAt restored), so the user can retry once the limit clears; otherwise the next
   * scheduled run (or a pending catch-up that selects the app) refreshes it
   */
  deferred: boolean;
}

/** GuardError message of the 1 h throttle. */
export function throttleMessage(manualAt: number, now: number): string {
  const ago = Math.max(0, Math.floor((now - manualAt) / 60_000));
  const wait = Math.max(1, Math.ceil((manualAt + MANUAL_STATS_THROTTLE_MS - now) / 60_000));
  return `Stats were refreshed ${ago} min ago; try again in ${wait} min`;
}

export async function refreshStatsManual(
  actor: Actor,
  storeAppId: string,
  now: () => number = Date.now,
): Promise<ManualStatsResult> {
  if (!env().STATS_ENABLED) throw new GuardError('Usage stats are disabled');
  await loadStoreApp(storeAppId); // GuardError('Store app not found')
  const at = now();
  const current = readStats(storeAppId);
  const manualAt = current?.manualAt?.getTime() ?? null;
  if (manualAt !== null && manualAt > at - MANUAL_STATS_THROTTLE_MS) throw new GuardError(throttleMessage(manualAt, at));
  // set before the run, so a double click is throttled; a first manual run creates the row as "not run yet"
  db()
    .insert(appStats)
    .values({
      storeAppId,
      status: 'pending',
      reason: 'not_run',
      downloadsReason: 'not_run',
      activeReason: 'not_run',
      attemptedAt: new Date(0),
      manualAt: new Date(at),
    })
    .onConflictDoUpdate({ target: appStats.storeAppId, set: { manualAt: new Date(at) } })
    .run();
  const outcome = await refreshStatsOutcome(storeAppId, 'manual', { actor, now });
  if (outcome.deferred) {
    // no store read happened: the throttle must not block the retry (unless a later click already took the slot)
    db()
      .update(appStats)
      .set({ manualAt: current?.manualAt ?? null })
      .where(and(eq(appStats.storeAppId, storeAppId), eq(appStats.manualAt, new Date(at))))
      .run();
    return { row: readStats(storeAppId), deferred: true };
  }
  return { row: outcome.row ?? readStats(storeAppId), deferred: false };
}

/** The stats row of an app (pages read it through queries.ts; this is for actions and tests). */
export function getAppStats(storeAppId: string): AppStatsRow | null {
  return db().select().from(appStats).where(eq(appStats.storeAppId, storeAppId)).get() ?? null;
}
