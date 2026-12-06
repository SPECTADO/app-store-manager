import { beforeEach, describe, expect, it, vi } from 'vitest';
import { appStats, products, snapshots, storeAccounts, storeApps } from '@/db/schema';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import type { Store } from '@/lib/domain/types';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { createMockWorld } from '@/lib/stores/mock/world';
import { refreshApp } from '@/lib/sync/sync-app';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';
import { resetRuntime } from '@/lib/runtime';
import { getDashboard, getProductView, hasAnyProduct } from './queries';

let database: AppDb;

function account(store: Store) {
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  return database
    .insert(storeAccounts)
    .values({
      id,
      store,
      label: `${store} account`,
      keyIdentity: store === 'apple' ? creds.apple.keyId : creds.google.clientEmail,
      issuerId: store === 'apple' ? creds.apple.issuerId : null,
      secretEnc: encryptSecret(
        store === 'apple' ? JSON.stringify({ p8: creds.apple.p8 }) : creds.google.serviceAccountJson,
        accountSecretAad(id),
      ),
      secretUpdatedAt: new Date(),
    })
    .returning()
    .get();
}

function link(productName: string, apple: string | null, google: string | null, accounts: { apple: string; google: string }) {
  const product = database.insert(products).values({ name: productName }).returning().get();
  const make = (store: Store, ref: string, accountId: string) =>
    database
      .insert(storeApps)
      .values({ productId: product.id, storeAccountId: accountId, store, storeRef: ref, name: `${productName} ${store}` })
      .returning()
      .get();
  return {
    product,
    apple: apple ? make('apple', apple, accounts.apple) : null,
    google: google ? make('google', google, accounts.google) : null,
  };
}

beforeEach(() => {
  database = createTestDb();
  createMockWorld(undefined, { clock: createFakeClock().now });
});

describe('getDashboard with the seeded mock data', () => {
  it('shows all six buckets, sync data and sorts by attention desc then name', async () => {
    const accounts = { apple: account('apple').id, google: account('google').id };
    const ids = FIXTURE_IDS;
    const linked = [
      link('Tickets', ids.apple.tickets, ids.google.tickets, accounts),
      link('Scanner', ids.apple.scanner, ids.google.scanner, accounts),
      link('Wallet', ids.apple.wallet, ids.google.wallet, accounts),
      link('Promo', ids.apple.promo, null, accounts),
      link('Kiosk', ids.apple.kiosk, ids.google.kiosk, accounts),
    ];
    for (const l of linked) for (const a of [l.apple, l.google]) if (a) await refreshApp(a.id, 'schedule');

    const rows = getDashboard(Date.now());
    expect(rows).toHaveLength(5);

    const seen = new Set<string>();
    for (const row of rows) {
      for (const cell of [row.apple, row.google]) {
        if (!cell) continue;
        for (const c of cell.channels) seen.add(c.state);
        if (cell.needsAction.length) seen.add('needs_action');
        if (cell.rejected.length) seen.add('rejected');
      }
    }
    expect([...seen]).toEqual(expect.arrayContaining(['available', 'in_review', 'needs_action', 'rejected', 'rolling_out']));

    // attention desc, then name
    const attention = rows.map((r) => r.attention);
    expect(attention).toEqual([...attention].sort((a, b) => b - a));
    expect(rows.some((r) => r.attention > 0)).toBe(true);
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1];
      const cur = rows[i];
      if (prev && cur && prev.attention === cur.attention) expect(prev.name.localeCompare(cur.name)).toBeLessThanOrEqual(0);
    }
    // freshly synced → every linked cell is fresh
    for (const row of rows) for (const cell of [row.apple, row.google]) if (cell) expect(cell.freshness.kind).toBe('fresh');
    // a product without a Google app has no Google cell
    expect(rows.find((r) => r.name === 'Promo')?.google).toBeNull();
  });

  it('filters to products with attention and reports "waiting" for an unsynced app', async () => {
    const accounts = { apple: account('apple').id, google: account('google').id };
    const quiet = link('Quiet', FIXTURE_IDS.apple.kiosk, null, accounts);
    expect(getDashboard(Date.now())[0]?.apple?.freshness.kind).toBe('waiting');
    expect(getDashboard(Date.now(), { attentionOnly: true })).toHaveLength(0);
    const loud = link('Loud', FIXTURE_IDS.apple.wallet, FIXTURE_IDS.google.wallet, accounts);
    for (const a of [loud.apple, loud.google]) if (a) await refreshApp(a.id, 'schedule');
    const filtered = getDashboard(Date.now(), { attentionOnly: true });
    expect(filtered.map((r) => r.name)).toEqual(['Loud']);
    expect(quiet.product.name).toBe('Quiet');
  });
});

describe('getProductView', () => {
  it('returns both panes without any secret and null for an unknown product', async () => {
    const accounts = { apple: account('apple').id, google: account('google').id };
    const l = link('Tickets', FIXTURE_IDS.apple.tickets, FIXTURE_IDS.google.tickets, accounts);
    if (l.apple) await refreshApp(l.apple.id, 'schedule');
    const view = getProductView(l.product.id);
    expect(view?.apple?.snapshot?.data?.entries.length).toBeGreaterThan(0);
    expect(view?.google?.snapshot).toBeNull();
    expect(JSON.stringify(view)).not.toContain('secretEnc');
    expect(JSON.stringify(view)).not.toContain('"v1:');
    expect(getProductView('nope')).toBeNull();
    expect(hasAnyProduct()).toBe(true);
  });
});

describe('channel rows from snapshots only', () => {
  it('carries snapshot.channels to the dashboard cell and the product view after a sync', async () => {
    const accounts = { apple: account('apple').id, google: account('google').id };
    const l = link('Tickets', FIXTURE_IDS.apple.tickets, FIXTURE_IDS.google.tickets, accounts);
    for (const a of [l.apple, l.google]) if (a) await refreshApp(a.id, 'schedule');
    const cell = getDashboard(Date.now())[0];
    expect(cell?.apple?.channels.length).toBeGreaterThan(0);
    expect(cell?.apple?.channels[0]?.key).toBe('apple:production');
    expect(cell?.google?.channels.length).toBeGreaterThan(0);
    expect(getProductView(l.product.id)?.apple?.snapshot?.data?.channels?.length).toBe(cell?.apple?.channels.length);
  });

  it('reads a schema-1 error row without channels as an empty list', () => {
    const accounts = { apple: account('apple').id, google: account('google').id };
    const l = link('Old', FIXTURE_IDS.apple.kiosk, null, accounts);
    const at = new Date();
    database
      .insert(snapshots)
      .values({
        storeAppId: l.apple!.id,
        status: 'error',
        schemaVersion: 1,
        data: { schema: 1, store: 'apple', storeAppId: l.apple!.id, appRef: '1', fetchedAt: at.toISOString(), durationMs: 1, entries: [], stage: {} },
        dataFetchedAt: at,
        attemptedAt: at,
        error: { message: 'boom', details: [] },
      } as never)
      .run();
    const cell = getDashboard(Date.now())[0]?.apple;
    expect(cell?.channels).toEqual([]);
    expect(cell?.snapshot?.status).toBe('error');
    expect(getProductView(l.product.id)?.apple?.snapshot?.data?.channels ?? []).toEqual([]);
  });
});

describe('usage stats join (stats.md §7)', () => {
  const statsRow = (storeAppId: string, over: Partial<typeof appStats.$inferInsert> = {}) =>
    database
      .insert(appStats)
      .values({
        storeAppId,
        status: 'ok',
        downloads30d: 12345,
        downloadsDays: 30,
        downloadsAsOf: '2026-10-11',
        redownloads30d: 5,
        activeDevices: 400,
        activeDays: 29,
        activeAsOf: '2026-10-08',
        source: 'apple_analytics',
        computedAt: new Date(),
        attemptedAt: new Date(),
        ...over,
      })
      .run();

  it('shows n/a pending (not_run) without a stats row and the stored numbers with one', () => {
    const accounts = { apple: account('apple').id, google: account('google').id };
    const l = link('Tickets', FIXTURE_IDS.apple.tickets, FIXTURE_IDS.google.tickets, accounts);
    const now = Date.now();
    let cell = getDashboard(now)[0];
    expect(cell?.apple?.stats).toMatchObject({ enabled: true, status: 'pending', reason: 'not_run' });
    expect(cell?.apple?.stats?.downloads.value).toBe('n/a');
    if (l.apple) statsRow(l.apple.id);
    cell = getDashboard(now)[0];
    expect(cell?.apple?.stats).toMatchObject({ status: 'ok', redownloads: '5' });
    expect(cell?.apple?.stats?.downloads).toMatchObject({ value: '12,345', asOfText: 'Oct 11' });
    expect(cell?.apple?.stats?.active.daysNote).toBe('(29 of 30 days)');
    expect(cell?.google?.stats?.reason).toBe('not_run');
    expect(getProductView(l.product.id, now)?.apple?.stats.downloads.value).toBe('12,345');
  });

  it('marks the views disabled when STATS_ENABLED is off', () => {
    vi.stubEnv('STATS_ENABLED', 'false');
    try {
      resetRuntime({ db: database });
      const accounts = { apple: account('apple').id, google: account('google').id };
      link('Tickets', FIXTURE_IDS.apple.tickets, null, accounts);
      expect(getDashboard(Date.now())[0]?.apple?.stats?.enabled).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      resetRuntime({ db: database });
    }
  });
});
