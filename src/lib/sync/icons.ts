import { eq } from 'drizzle-orm';
import { appIcons, storeAccounts, storeApps } from '@/db/schema';
import type { AppIconRow, StoreAccountRow, StoreAppRow } from '@/db/schema';
import { db } from '@/lib/db';
import { log } from '@/lib/log';
import { runtime } from '@/lib/runtime';
import { isStoreError } from '@/lib/stores/errors';
import type { IconRead } from '@/lib/stores/icon';
import { registry } from '@/lib/stores/registry';

/**
 * App icon refresh (ADR-0020, sync.md §10): runs after each sync cycle for the apps whose icon is due (no row yet;
 * ok/none attempted ≥ 24 h ago; error attempted ≥ 1 h ago). One store read per app, sequential; a download happens
 * only when the store's icon key changed. Failures never touch snapshots and keep earlier bytes. An auth or
 * rate_limited error stops that account for this run; a deferred Apple account is skipped.
 */

export const ICON_REFRESH_MS = 24 * 60 * 60_000;
export const ICON_RETRY_MS = 60 * 60_000;

export interface IconCounts {
  downloaded: number;
  unchanged: number;
  none: number;
  error: number;
}

interface Due {
  app: StoreAppRow;
  account: StoreAccountRow;
  icon: Pick<AppIconRow, 'status' | 'sourceKey' | 'attemptedAt'> | null;
}

function isDue(icon: Due['icon'], now: number): boolean {
  if (!icon) return true;
  const wait = icon.status === 'error' ? ICON_RETRY_MS : ICON_REFRESH_MS;
  return icon.attemptedAt.getTime() <= now - wait;
}

/** Due apps grouped by account; bytes are never selected here. */
function loadDue(now: number): Due[][] {
  const rows = db()
    .select({
      app: storeApps,
      account: storeAccounts,
      status: appIcons.status,
      sourceKey: appIcons.sourceKey,
      attemptedAt: appIcons.attemptedAt,
    })
    .from(storeApps)
    .innerJoin(storeAccounts, eq(storeApps.storeAccountId, storeAccounts.id))
    .leftJoin(appIcons, eq(appIcons.storeAppId, storeApps.id))
    .all();
  const byAccount = new Map<string, Due[]>();
  for (const r of rows) {
    const icon = r.status && r.attemptedAt ? { status: r.status, sourceKey: r.sourceKey, attemptedAt: r.attemptedAt } : null;
    if (!isDue(icon, now)) continue;
    byAccount.set(r.account.id, [...(byAccount.get(r.account.id) ?? []), { app: r.app, account: r.account, icon }]);
  }
  return [...byAccount.values()];
}

function read(d: Due): Promise<IconRead> {
  const known = d.icon?.sourceKey ?? null;
  return d.app.store === 'apple'
    ? registry.apple(d.account).readIcon(d.app.storeRef, known)
    : registry.google(d.account).readIcon(d.app.storeRef, known);
}

function write(storeAppId: string, result: IconRead | 'error', at: Date): void {
  const set =
    result === 'error'
      ? { status: 'error' as const, attemptedAt: at }
      : result.kind === 'none'
        ? { status: 'none' as const, sourceKey: null, contentType: null, bytes: null, fetchedAt: null, attemptedAt: at }
        : result.kind === 'unchanged'
          ? { status: 'ok' as const, attemptedAt: at }
          : {
              status: 'ok' as const,
              sourceKey: result.icon.key,
              contentType: result.icon.contentType,
              bytes: Buffer.from(result.icon.bytes),
              fetchedAt: at,
              attemptedAt: at,
            };
  db()
    .insert(appIcons)
    .values({ storeAppId, ...set })
    .onConflictDoUpdate({ target: appIcons.storeAppId, set })
    .run();
}

export async function refreshIcons(opts: { now?: () => number } = {}): Promise<IconCounts> {
  const now = opts.now ?? Date.now;
  const counts: IconCounts = { downloaded: 0, unchanged: 0, none: 0, error: 0 };
  for (const apps of loadDue(now())) {
    const account = apps[0]?.account;
    if (account?.store === 'apple' && (account.health.deferredUntil ?? 0) > now()) continue;
    for (const d of apps) {
      if (runtime().stop.signal.aborted) return counts;
      try {
        const result = await read(d);
        write(d.app.id, result, new Date(now()));
        counts[result.kind === 'icon' ? 'downloaded' : result.kind] += 1;
      } catch (e) {
        if (!isStoreError(e)) log.error('icon refresh failed with an unexpected error', { storeAppId: d.app.id, error: e });
        else log.warn('icon refresh failed', { storeAppId: d.app.id, kind: e.kind, message: e.message });
        write(d.app.id, 'error', new Date(now()));
        counts.error += 1;
        if (isStoreError(e) && (e.kind === 'auth' || e.kind === 'rate_limited')) break;
      }
    }
  }
  if (counts.downloaded + counts.error > 0) log.info('icon refresh finished', { ...counts });
  return counts;
}
