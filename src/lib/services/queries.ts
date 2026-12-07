import { asc, eq } from 'drizzle-orm';
import { appIcons, appStats, products, snapshots, storeAccounts, storeApps } from '@/db/schema';
import type { SnapshotRow, StoreAppRow } from '@/db/schema';
import { db } from '@/lib/db';
import { type DashboardOptions, type DashboardProductInput, type DashboardRow, buildDashboard } from '@/lib/domain/dashboard';
import { type StatsRowInput, type StatsView, statsView } from '@/lib/domain/stats/present';
import type { AccountHealth, Store } from '@/lib/domain/types';
import { env } from '@/lib/env';

/**
 * Read-only page queries (screens.md §3). Rows leave this module without `secretEnc`: accounts are selected
 * column by column, only `health` is read from them.
 */

export type SnapshotPick = Pick<SnapshotRow, 'status' | 'data' | 'dataFetchedAt' | 'attemptedAt' | 'error' | 'durationMs'>;

export interface ProductAppView {
  app: StoreAppRow;
  accountLabel: string;
  accountHealth: AccountHealth;
  snapshot: SnapshotPick | null;
  /** usage stats from `app_stats` only (never a store call); `stats.enabled` is false when STATS_ENABLED is off */
  stats: StatsView;
  /** cached store icon (`app_icons`), versioned by its download time; null = none yet */
  iconUrl: string | null;
}

/** The icon route (app/icons/[storeAppId]/route.ts); `v` busts the browser cache when a new icon is downloaded. */
export const iconUrl = (storeAppId: string, fetchedAt: Date) => `/icons/${encodeURIComponent(storeAppId)}?v=${fetchedAt.getTime()}`;

export interface ProductView {
  id: string;
  name: string;
  apple: ProductAppView | null;
  google: ProductAppView | null;
}

function appViews(now: number, productId?: string): { productId: string; view: ProductAppView }[] {
  const rows = db()
    .select({
      app: storeApps,
      accountLabel: storeAccounts.label,
      accountHealth: storeAccounts.health,
      snapshot: {
        status: snapshots.status,
        data: snapshots.data,
        dataFetchedAt: snapshots.dataFetchedAt,
        attemptedAt: snapshots.attemptedAt,
        error: snapshots.error,
        durationMs: snapshots.durationMs,
      },
      snapshotAttempted: snapshots.attemptedAt,
      // every column but the never-queried `cursor`
      stats: {
        status: appStats.status,
        reason: appStats.reason,
        downloadsReason: appStats.downloadsReason,
        activeReason: appStats.activeReason,
        downloads30d: appStats.downloads30d,
        downloadsDays: appStats.downloadsDays,
        downloadsAsOf: appStats.downloadsAsOf,
        redownloads30d: appStats.redownloads30d,
        activeDevices: appStats.activeDevices,
        activeDays: appStats.activeDays,
        activeAsOf: appStats.activeAsOf,
        source: appStats.source,
        error: appStats.error,
        computedAt: appStats.computedAt,
        attemptedAt: appStats.attemptedAt,
      },
      statsAttempted: appStats.attemptedAt,
      // set only while bytes are stored ('none' clears it; 'error' keeps the earlier icon)
      iconFetchedAt: appIcons.fetchedAt,
    })
    .from(storeApps)
    .innerJoin(storeAccounts, eq(storeApps.storeAccountId, storeAccounts.id))
    .leftJoin(snapshots, eq(snapshots.storeAppId, storeApps.id))
    .leftJoin(appStats, eq(appStats.storeAppId, storeApps.id))
    .leftJoin(appIcons, eq(appIcons.storeAppId, storeApps.id))
    .where(productId ? eq(storeApps.productId, productId) : undefined)
    .all();
  const statsEnabled = env().STATS_ENABLED;
  return rows.map((r) => ({
    productId: r.app.productId,
    view: {
      app: r.app,
      accountLabel: r.accountLabel,
      accountHealth: r.accountHealth,
      // a left join without a snapshot row yields all-null columns (attemptedAt is NOT NULL when a row exists)
      snapshot: r.snapshotAttempted ? (r.snapshot as SnapshotPick) : null,
      // same for app_stats (attemptedAt is NOT NULL when a row exists); no row = "n/a · pending" (not_run)
      stats: statsView(r.statsAttempted ? (r.stats as StatsRowInput) : null, r.app.store, statsEnabled, now),
      iconUrl: r.iconFetchedAt ? iconUrl(r.app.id, r.iconFetchedAt) : null,
    },
  }));
}

/** Dashboard rows (attention desc, then name). `now` is a parameter: the page passes the wall clock. */
export function getDashboard(now: number, opts: DashboardOptions = {}): DashboardRow[] {
  const views = appViews(now);
  const inputs: DashboardProductInput[] = db()
    .select()
    .from(products)
    .orderBy(asc(products.name))
    .all()
    .map((p) => ({
      id: p.id,
      name: p.name,
      apps: views
        .filter((v) => v.productId === p.id)
        .map(({ view }) => ({
          storeAppId: view.app.id,
          store: view.app.store,
          name: view.app.name,
          snapshot: view.snapshot,
          accountHealth: view.accountHealth,
          stats: view.stats,
          iconUrl: view.iconUrl,
        })),
    }));
  return buildDashboard(inputs, now, opts);
}

/** One product with both store panes, or null. */
export function getProductView(productId: string, now: number = Date.now()): ProductView | null {
  const product = db().select().from(products).where(eq(products.id, productId)).get();
  if (!product) return null;
  const views = appViews(now, productId).map((v) => v.view);
  const of = (store: Store) => views.find((v) => v.app.store === store) ?? null;
  return { id: product.id, name: product.name, apple: of('apple'), google: of('google') };
}

export function hasAnyProduct(): boolean {
  return db().select({ id: products.id }).from(products).limit(1).get() !== undefined;
}

export function hasAnyAccount(): boolean {
  return db().select({ id: storeAccounts.id }).from(storeAccounts).limit(1).get() !== undefined;
}

export const APPLE_CONSOLE_URL = (appId: string) => `https://appstoreconnect.apple.com/apps/${encodeURIComponent(appId)}`;
export const PLAY_CONSOLE_URL = 'https://play.google.com/console';

/** Icon bytes for the icon route; null when none is stored. */
export function getIcon(storeAppId: string): { contentType: string; bytes: Buffer } | null {
  const row = db()
    .select({ contentType: appIcons.contentType, bytes: appIcons.bytes })
    .from(appIcons)
    .where(eq(appIcons.storeAppId, storeAppId))
    .get();
  return row?.contentType && row.bytes ? { contentType: row.contentType, bytes: row.bytes } : null;
}
