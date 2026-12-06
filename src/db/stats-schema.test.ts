import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AppDb } from '@/lib/db';
import type { StatsDailyRow } from '@/lib/domain/stats/types';
import { createTestDb } from '@/test/db';
import { appStats, appStatsDaily, products, storeAccounts, storeApps } from './schema';

const DRIZZLE = path.resolve(__dirname, '../../drizzle');

describe('migration 0001 (usage stats, stats.md §2)', () => {
  it('adds exactly 2 tables, their 2 indexes and 1 column', () => {
    const files = readdirSync(DRIZZLE).filter((f) => f.endsWith('.sql')).sort();
    expect(files).toEqual([
      '0000_init.sql',
      '0001_usage_stats.sql',
      '0002_app_icons.sql',
      '0003_backup_target.sql',
      '0004_v2_rework.sql',
    ]);
    const statements = readFileSync(path.join(DRIZZLE, '0001_usage_stats.sql'), 'utf8')
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    const kinds = statements.map((s) => /^(CREATE TABLE `\w+`|CREATE INDEX `\w+`|ALTER TABLE `\w+` ADD `\w+`)/.exec(s)?.[1]);
    expect(kinds.sort()).toEqual([
      'ALTER TABLE `store_accounts` ADD `gcs_bucket_id`',
      'CREATE INDEX `app_stats_attempted_idx`',
      'CREATE INDEX `app_stats_daily_date_idx`',
      'CREATE TABLE `app_stats_daily`',
      'CREATE TABLE `app_stats`',
    ]);
  });

  it('keeps the drizzle journal consistent with the SQL files and snapshots', () => {
    const journal = JSON.parse(readFileSync(path.join(DRIZZLE, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string; when: number }[];
    };
    expect(journal.entries.map((e) => [e.idx, e.tag])).toEqual([
      [0, '0000_init'],
      [1, '0001_usage_stats'],
      [2, '0002_app_icons'],
      [3, '0003_backup_target'],
      [4, '0004_v2_rework'],
    ]);
    expect(journal.entries[1]!.when).toBeGreaterThan(journal.entries[0]!.when);
    expect(journal.entries[2]!.when).toBeGreaterThan(journal.entries[1]!.when);
    const snap = (n: string) => JSON.parse(readFileSync(path.join(DRIZZLE, `meta/${n}_snapshot.json`), 'utf8')) as { id: string; prevId: string };
    expect(snap('0001').prevId).toBe(snap('0000').id);
    expect(journal.entries[3]!.when).toBeGreaterThan(journal.entries[2]!.when);
    expect(snap('0002').prevId).toBe(snap('0001').id);
    expect(snap('0003').prevId).toBe(snap('0002').id);
    expect(journal.entries[4]!.when).toBeGreaterThan(journal.entries[3]!.when);
    expect(snap('0004').prevId).toBe(snap('0003').id);
  });
});

describe('app_stats / app_stats_daily on the migrated in-memory DB', () => {
  let database: AppDb;
  let appId: string;
  let productId: string;

  beforeEach(() => {
    database = createTestDb();
    const account = database
      .insert(storeAccounts)
      .values({
        store: 'google',
        label: 'Play',
        keyIdentity: 'sa@proj.iam.gserviceaccount.com',
        secretEnc: 'v1:x',
        secretUpdatedAt: new Date(),
        gcsBucketId: 'pubsite_prod_rev_0123456789',
      })
      .returning()
      .get();
    expect(account.gcsBucketId).toBe('pubsite_prod_rev_0123456789');
    productId = database.insert(products).values({ name: 'Acme' }).returning().get().id;
    appId = database
      .insert(storeApps)
      .values({ productId, storeAccountId: account.id, store: 'google', storeRef: 'com.acme.tickets', name: 'Acme' })
      .returning()
      .get().id;
  });

  it('defaults: cursor {} and duration 0; gcs_bucket_id is nullable', () => {
    const row = database.insert(appStats).values({ storeAppId: appId, status: 'pending', reason: 'not_run', attemptedAt: new Date(1000) }).returning().get();
    expect(row).toMatchObject({ cursor: {}, durationMs: 0, downloads30d: null, computedAt: null, error: null, source: null });
    const apple = database
      .insert(storeAccounts)
      .values({ store: 'apple', label: 'Team', keyIdentity: 'ABCDE12345', issuerId: 'iss', secretEnc: 'v1:y', secretUpdatedAt: new Date() })
      .returning()
      .get();
    expect(apple.gcsBucketId).toBeNull();
  });

  it('daily upsert: latest processingDate wins per date (>=), an older instance never overwrites', () => {
    const upsert = (r: StatsDailyRow) =>
      database
        .insert(appStatsDaily)
        .values({ storeAppId: appId, ...r, fetchedAt: new Date() })
        .onConflictDoUpdate({
          target: [appStatsDaily.storeAppId, appStatsDaily.metric, appStatsDaily.date],
          set: { value: r.value, processingDate: r.processingDate, source: r.source, fetchedAt: new Date() },
          setWhere: sql`excluded.processing_date >= ${appStatsDaily.processingDate}`,
        })
        .run();
    const base = { metric: 'apple_first_time_downloads', date: '2026-10-09', source: 'apple_analytics' } as const;
    upsert({ ...base, value: 90, processingDate: '2026-10-10' }); // provisional
    upsert({ ...base, value: 100, processingDate: '2026-10-11' }); // final
    upsert({ ...base, value: 50, processingDate: '2026-10-10' }); // older instance seen later
    upsert({ ...base, value: 101, processingDate: '2026-10-11' }); // same-date republish replaces
    const rows = database
      .select()
      .from(appStatsDaily)
      .where(and(eq(appStatsDaily.storeAppId, appId), eq(appStatsDaily.metric, 'apple_first_time_downloads')))
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ value: 101, processingDate: '2026-10-11' });
  });

  it('cascades: deleting the product removes its stats rows', () => {
    database.insert(appStats).values({ storeAppId: appId, status: 'ok', attemptedAt: new Date() }).run();
    database
      .insert(appStatsDaily)
      .values({ storeAppId: appId, metric: 'play_user_installs', date: '2026-09-01', value: 5, processingDate: 'g1', source: 'play_overview', fetchedAt: new Date() })
      .run();
    database.delete(products).where(eq(products.id, productId)).run();
    expect(database.select().from(appStats).all()).toHaveLength(0);
    expect(database.select().from(appStatsDaily).all()).toHaveLength(0);
  });
});
