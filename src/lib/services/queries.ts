import { asc, eq } from 'drizzle-orm';
import { products, snapshots, storeAccounts, storeApps } from '@/db/schema';
import type { SnapshotRow, StoreAppRow } from '@/db/schema';
import { db } from '@/lib/db';
import { type DashboardProductInput, type DashboardRow, buildDashboard } from '@/lib/domain/dashboard';
import type { AccountHealth, Store } from '@/lib/domain/types';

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
}

export interface ProductView {
  id: string;
  name: string;
  apple: ProductAppView | null;
  google: ProductAppView | null;
}

function appViews(productId?: string): { productId: string; view: ProductAppView }[] {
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
    })
    .from(storeApps)
    .innerJoin(storeAccounts, eq(storeApps.storeAccountId, storeAccounts.id))
    .leftJoin(snapshots, eq(snapshots.storeAppId, storeApps.id))
    .where(productId ? eq(storeApps.productId, productId) : undefined)
    .all();
  return rows.map((r) => ({
    productId: r.app.productId,
    view: {
      app: r.app,
      accountLabel: r.accountLabel,
      accountHealth: r.accountHealth,
      // a left join without a snapshot row yields all-null columns (attemptedAt is NOT NULL when a row exists)
      snapshot: r.snapshotAttempted ? (r.snapshot as SnapshotPick) : null,
    },
  }));
}

/** Dashboard rows (attention desc, then name). `now` is a parameter: the page passes the wall clock. */
export function getDashboard(now: number, opts: { attentionOnly?: boolean } = {}): DashboardRow[] {
  const views = appViews();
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
        })),
    }));
  return buildDashboard(inputs, now, opts);
}

/** One product with both store panes, or null. */
export function getProductView(productId: string): ProductView | null {
  const product = db().select().from(products).where(eq(products.id, productId)).get();
  if (!product) return null;
  const views = appViews(productId).map((v) => v.view);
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
