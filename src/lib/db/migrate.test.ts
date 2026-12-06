import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '@/test/db';
import { insertAdmin } from '@/test/actors';
import { db, openDatabase } from '@/lib/db';
import { products, storeAccounts, storeApps } from '@/db/schema';
import { pendingMigrationCount, runMigrations } from './migrate';

const TABLES = [
  'app_icons',
  'app_stats',
  'app_stats_daily',
  'audit_log',
  'backup_target',
  'invites',
  'play_join_links',
  'products',
  'sessions',
  'snapshots',
  'store_accounts',
  'store_apps',
  'users',
];
const INDEXES = [
  'app_stats_attempted_idx',
  'app_stats_daily_date_idx',
  'audit_action_idx',
  'audit_at_idx',
  'audit_outcome_idx',
  'audit_product_at_idx',
  'audit_user_at_idx',
  'invites_user_idx',
  'products_name_uq',
  'sessions_expires_idx',
  'sessions_user_idx',
  'store_accounts_identity_uq',
  'store_accounts_label_uq',
  'store_apps_account_idx',
  'store_apps_account_ref_uq',
  'store_apps_product_store_uq',
  'users_email_uq',
];

describe('migrations', () => {
  it('the in-memory DB migrates to the 13 tables and indexes of db-schema.md + stats.md + backup.md + v2-rework.md', () => {
    const database = createTestDb();
    const names = (type: string) =>
      (database.$client
        .prepare(`SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%' ORDER BY name`)
        .all(type) as { name: string }[]).map((r) => r.name);
    expect(names('table')).toEqual(TABLES);
    expect(names('index')).toEqual(INDEXES);
    expect(db()).toBe(database);
  });

  it('reports pending migrations and is idempotent', () => {
    const fresh = openDatabase(':memory:');
    expect(pendingMigrationCount(fresh)).toBeGreaterThan(0);
    runMigrations(fresh);
    expect(pendingMigrationCount(fresh)).toBe(0);
    runMigrations(fresh);
    expect(pendingMigrationCount(fresh)).toBe(0);
    fresh.$client.close();
  });

  it('applies the pragmas: foreign keys on (restrict on accounts, cascade on products)', () => {
    const database = createTestDb();
    expect(database.$client.pragma('foreign_keys', { simple: true })).toBe(1);
    const admin = insertAdmin(database);
    const account = database
      .insert(storeAccounts)
      .values({ store: 'apple', label: 'Team', keyIdentity: 'ABCDE12345', issuerId: crypto.randomUUID(), secretEnc: 'v1:x', secretUpdatedAt: new Date(), createdById: admin.id })
      .returning()
      .get();
    expect(account.health).toEqual({});
    const product = database.insert(products).values({ name: 'Acme' }).returning().get();
    database
      .insert(storeApps)
      .values({ productId: product.id, storeAccountId: account.id, store: 'apple', storeRef: '1500000001', bundleId: 'com.acme', name: 'Acme' })
      .run();
    expect(() => database.delete(storeAccounts).where(eq(storeAccounts.id, account.id)).run()).toThrow(/FOREIGN KEY/);
    database.delete(products).where(eq(products.id, product.id)).run();
    expect(database.select().from(storeApps).all()).toHaveLength(0);
  });
});
