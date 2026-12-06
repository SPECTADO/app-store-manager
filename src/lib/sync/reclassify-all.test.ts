import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { products, snapshots, storeAccounts, storeApps } from '@/db/schema';
import { classifyApple } from '@/lib/domain/classify-apple';
import { classifyGoogle } from '@/lib/domain/classify-google';
import { RECLASSIFY_FAILED_MESSAGE } from '@/lib/domain/reclassify';
import type { StoreSnapshot } from '@/lib/domain/types';
import type { AppDb } from '@/lib/db';
import { FIXTURE_IDS, seedFixture } from '@/lib/stores/mock/fixture';
import { createTestDb } from '@/test/db';
import { reclassifyAll } from './reclassify-all';

let database: AppDb;
const NOW = Date.parse('2026-10-12T10:00:00Z');

function addApp(store: 'apple' | 'google', ref: string, n: number): string {
  const account = database
    .insert(storeAccounts)
    .values({ store, label: `acc${n}`, keyIdentity: `key${n}`, secretEnc: 'x', secretUpdatedAt: new Date(NOW) })
    .returning()
    .get();
  const product = database.insert(products).values({ name: `p${n}` }).returning().get();
  return database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store, storeRef: ref, name: ref })
    .returning({ id: storeApps.id })
    .get().id;
}

function appleSnapshot(id: string): StoreSnapshot {
  const a = seedFixture().apple[FIXTURE_IDS.apple.tickets];
  if (!a) throw new Error('fixture');
  return classifyApple(
    { appId: FIXTURE_IDS.apple.tickets, versions: a.versions, builds: a.builds, groups: a.groups, rateLimit: null },
    { app: { id }, now: NOW },
  );
}

function googleSnapshot(id: string): StoreSnapshot {
  const g = seedFixture().google[FIXTURE_IDS.google.scanner];
  if (!g) throw new Error('fixture');
  return classifyGoogle(
    { packageName: FIXTURE_IDS.google.scanner, tracks: g.tracks, summaries: g.summaries },
    { app: { id }, now: NOW },
  );
}

const put = (storeAppId: string, schemaVersion: number, data: unknown, attention = 0) =>
  database
    .insert(snapshots)
    .values({
      storeAppId,
      schemaVersion,
      status: 'ok',
      dataFetchedAt: new Date(NOW),
      attemptedAt: new Date(NOW),
      data: data as StoreSnapshot,
      attention,
    })
    .run();
const row = (id: string) => database.select().from(snapshots).where(eq(snapshots.storeAppId, id)).get();

beforeEach(() => {
  database = createTestDb();
});

describe('reclassifyAll', () => {
  it('rewrites only older-schemaVersion rows and re-derives entries and attention', async () => {
    const a = addApp('apple', FIXTURE_IDS.apple.tickets, 1);
    const g = addApp('google', FIXTURE_IDS.google.scanner, 2);
    const fresh = appleSnapshot(a);
    const stale = { ...googleSnapshot(g), entries: [], stage: {} } as unknown as StoreSnapshot;
    put(a, 2, { ...fresh, entries: [] }, 7); // current version: must stay untouched, even though it looks wrong
    put(g, 0, stale, 0);

    const r = reclassifyAll(() => NOW);
    expect(r).toEqual({ rewritten: 1, failed: 0 });

    expect(row(a)?.data?.entries).toEqual([]);
    expect(row(a)?.attention).toBe(7);
    const rewritten = row(g);
    expect(rewritten?.schemaVersion).toBe(2);
    expect(rewritten?.data?.entries).toEqual(googleSnapshot(g).entries);
    expect(rewritten?.data?.entries.length).toBeGreaterThan(0);
    expect(rewritten?.status).toBe('ok');
  });

  it('upgrades a stored schema-1 row (no channels) to schema 2 with channels', () => {
    const a = addApp('apple', FIXTURE_IDS.apple.tickets, 1);
    const g = addApp('google', FIXTURE_IDS.google.scanner, 2);
    const old = (s: StoreSnapshot) => JSON.parse(JSON.stringify({ ...s, schema: 1, channels: undefined })) as unknown;
    put(a, 1, old(appleSnapshot(a)), 0);
    put(g, 1, old(googleSnapshot(g)), 0);
    expect(reclassifyAll(() => NOW)).toEqual({ rewritten: 2, failed: 0 });
    for (const id of [a, g]) {
      const r = row(id);
      expect(r?.schemaVersion).toBe(2);
      expect(r?.data?.schema).toBe(2);
      expect((r?.data?.channels ?? []).length).toBeGreaterThan(0);
    }
    expect(row(a)?.data?.channels).toEqual(appleSnapshot(a).channels);
    expect(row(g)?.data?.channels).toEqual(googleSnapshot(g).channels);
  });

  it('an unreadable schema-1 row stays on schema 1 without channels', () => {
    const g = addApp('google', FIXTURE_IDS.google.scanner, 1);
    const broken = { schema: 1, store: 'google', storeAppId: g, appRef: 'x', google: { tracks: 'nope' } };
    put(g, 1, broken, 2);
    expect(reclassifyAll(() => NOW)).toEqual({ rewritten: 0, failed: 1 });
    expect(row(g)?.schemaVersion).toBe(1);
    expect(row(g)?.data?.channels).toBeUndefined();
  });

  it('an unreadable row keeps its data and gets an internal error row', () => {
    const g = addApp('google', FIXTURE_IDS.google.scanner, 1);
    const broken = { schema: 0, store: 'google', storeAppId: g, appRef: 'com.acme.scanner', google: { tracks: 'nope' } };
    put(g, 0, broken, 3);
    const r = reclassifyAll(() => NOW);
    expect(r).toEqual({ rewritten: 0, failed: 1 });
    const after = row(g);
    expect(after?.data).toEqual(broken);
    expect(after?.schemaVersion).toBe(0);
    expect(after?.attention).toBe(3);
    expect(after?.status).toBe('error');
    expect(after?.error).toMatchObject({ kind: 'internal', store: 'google', message: RECLASSIFY_FAILED_MESSAGE, at: NOW });
  });

  it('runs in one transaction: a failure part-way leaves nothing rewritten', () => {
    const a = addApp('apple', FIXTURE_IDS.apple.tickets, 1);
    const g = addApp('google', FIXTURE_IDS.google.scanner, 2);
    put(a, 0, appleSnapshot(a));
    put(g, 0, googleSnapshot(g));
    // make the second update blow up inside the transaction
    database.$client.exec(`CREATE TRIGGER boom BEFORE UPDATE ON snapshots WHEN NEW.store_app_id = '${g}' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    expect(() => reclassifyAll(() => NOW)).toThrow();
    expect(row(a)?.schemaVersion).toBe(0);
  });

  it('skips rows without data and does nothing when everything is current', () => {
    const a = addApp('apple', FIXTURE_IDS.apple.tickets, 1);
    database.insert(snapshots).values({ storeAppId: a, schemaVersion: 0, status: 'error', attemptedAt: new Date(NOW) }).run();
    expect(reclassifyAll()).toEqual({ rewritten: 0, failed: 0 });
    expect(row(a)?.schemaVersion).toBe(0);
  });
});
