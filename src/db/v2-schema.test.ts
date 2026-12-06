import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '@/lib/db';
import type { AppDb } from '@/lib/db';
import { accountPublicColumns } from '@/lib/services/accounts';
import { pendingMigrationCount, runMigrations } from '@/lib/db/migrate';
import { createTestDb } from '@/test/db';
import { playJoinLinks, products, storeAccounts, storeApps, users } from './schema';

/** Migration 0004 (design v2-rework §5): store_accounts.developer_id and play_join_links. */

const DRIZZLE = path.resolve(__dirname, '../../drizzle');

interface Journal {
  version: string;
  dialect: string;
  entries: { idx: number; tag: string; when: number }[];
}

const readJournal = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'meta/_journal.json'), 'utf8')) as Journal;

describe('migration 0004 files', () => {
  it('is the last journal entry: idx 4, tag 0004_v2_rework', () => {
    const journal = readJournal(DRIZZLE);
    expect(journal.entries.at(-1)).toMatchObject({ idx: 4, tag: '0004_v2_rework' });
  });

  it('adds exactly the play_join_links table and the developer_id column', () => {
    const statements = fs
      .readFileSync(path.join(DRIZZLE, '0004_v2_rework.sql'), 'utf8')
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    const kinds = statements.map((s) => /^(CREATE TABLE `\w+`|CREATE INDEX `\w+`|ALTER TABLE `\w+` ADD `\w+`)/.exec(s)?.[1]);
    expect(kinds.sort()).toEqual(['ALTER TABLE `store_accounts` ADD `developer_id`', 'CREATE TABLE `play_join_links`']);
  });
});

describe('migration 0004 on a schema-3 database with rows', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-v2-schema-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** A copy of drizzle/ that ends at 0003 (journal trimmed, 0004 files left out). */
  function folderUpTo0003(): string {
    const dir = path.join(tmp, 'drizzle');
    fs.mkdirSync(path.join(dir, 'meta'), { recursive: true });
    const journal = readJournal(DRIZZLE);
    const kept = journal.entries.filter((e) => e.idx <= 3);
    for (const e of kept) {
      fs.copyFileSync(path.join(DRIZZLE, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`));
      const n = e.tag.slice(0, 4);
      fs.copyFileSync(path.join(DRIZZLE, `meta/${n}_snapshot.json`), path.join(dir, `meta/${n}_snapshot.json`));
    }
    fs.writeFileSync(path.join(dir, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: kept }));
    return dir;
  }

  it('keeps every existing row, adds a null developer_id and an empty play_join_links', () => {
    const database = openDatabase(':memory:');
    try {
      runMigrations(database, folderUpTo0003());
      const sqlite = database.$client;
      const columns = () => (sqlite.prepare('PRAGMA table_info(store_accounts)').all() as { name: string }[]).map((c) => c.name);
      expect(columns()).not.toContain('developer_id');
      sqlite
        .prepare(
          `INSERT INTO store_accounts (id, store, label, key_identity, issuer_id, secret_enc, secret_updated_at, health, gcs_bucket_id, created_at, updated_at)
           VALUES ('acc-g', 'google', 'Play', 'sa@proj.iam.gserviceaccount.com', NULL, 'v1:x', 1, '{"lastOkAt":5}', 'pubsite_prod_rev_1', 1, 1)`,
        )
        .run();
      sqlite.prepare(`INSERT INTO products (id, name, created_at, updated_at) VALUES ('p-1', 'Acme', 1, 1)`).run();
      sqlite
        .prepare(
          `INSERT INTO store_apps (id, product_id, store_account_id, store, store_ref, name, managed_publishing, created_at)
           VALUES ('app-1', 'p-1', 'acc-g', 'google', 'com.acme.tickets', 'Acme', 'unknown', 1)`,
        )
        .run();
      expect(pendingMigrationCount(database)).toBe(1);

      runMigrations(database);
      expect(pendingMigrationCount(database)).toBe(0);
      expect(columns()).toContain('developer_id');
      const account = database.select(accountPublicColumns).from(storeAccounts).where(eq(storeAccounts.id, 'acc-g')).get();
      expect(account).toMatchObject({ label: 'Play', gcsBucketId: 'pubsite_prod_rev_1', developerId: null, health: { lastOkAt: 5 } });
      expect(database.select().from(storeApps).all()).toHaveLength(1);
      expect(database.select().from(playJoinLinks).all()).toEqual([]);
    } finally {
      database.$client.close();
    }
  });
});

describe('play_join_links and developer_id on the migrated DB', () => {
  let database: AppDb;
  let appId: string;
  let accountId: string;

  beforeEach(() => {
    database = createTestDb();
    accountId = database
      .insert(storeAccounts)
      .values({
        store: 'google',
        label: 'Play',
        keyIdentity: 'sa@proj.iam.gserviceaccount.com',
        secretEnc: 'v1:x',
        secretUpdatedAt: new Date(),
        developerId: '4700000000000000001',
      })
      .returning()
      .get().id;
    const productId = database.insert(products).values({ name: 'Acme' }).returning().get().id;
    appId = database
      .insert(storeApps)
      .values({ productId, storeAccountId: accountId, store: 'google', storeRef: 'com.acme.tickets', name: 'Acme' })
      .returning()
      .get().id;
  });

  it('stores the Developer ID as a public column', () => {
    const account = database.select(accountPublicColumns).from(storeAccounts).where(eq(storeAccounts.id, accountId)).get();
    expect(account?.developerId).toBe('4700000000000000001');
    expect(account).not.toHaveProperty('secretEnc');
  });

  it('stores one link per track: the primary key rejects a second link for the same track', () => {
    const row = database.insert(playJoinLinks).values({ storeAppId: appId, track: 'alpha', url: 'https://play.google.com/apps/testing/com.acme.tickets' }).returning().get();
    expect(row.updatedAt).toBeInstanceOf(Date);
    expect(row.updatedById).toBeNull();
    database.insert(playJoinLinks).values({ storeAppId: appId, track: 'internal', url: 'https://example.com/i' }).run();
    expect(() => database.insert(playJoinLinks).values({ storeAppId: appId, track: 'alpha', url: 'https://example.com/other' }).run()).toThrow(
      /UNIQUE constraint failed/,
    );
    expect(database.select().from(playJoinLinks).all()).toHaveLength(2);
  });

  it('cascades with the store app and nulls the author when the user is deleted', () => {
    const user = database
      .insert(users)
      .values({ email: 'admin@acme.example', role: 'admin', status: 'active' })
      .returning()
      .get();
    database.insert(playJoinLinks).values({ storeAppId: appId, track: 'alpha', url: 'https://example.com/a', updatedById: user.id }).run();
    database.delete(users).where(eq(users.id, user.id)).run();
    expect(database.select().from(playJoinLinks).get()?.updatedById).toBeNull();
    database.delete(storeApps).where(eq(storeApps.id, appId)).run();
    expect(database.select().from(playJoinLinks).all()).toEqual([]);
  });
});
