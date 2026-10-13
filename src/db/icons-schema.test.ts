import { readFileSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createTestDb } from '@/test/db';
import { appIcons, products, storeAccounts, storeApps } from './schema';

const DRIZZLE = path.resolve(__dirname, '../../drizzle');

describe('migration 0002 (app icons, ADR-0020)', () => {
  it('adds exactly the app_icons table', () => {
    const statements = readFileSync(path.join(DRIZZLE, '0002_app_icons.sql'), 'utf8')
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements.map((s) => /^CREATE TABLE `\w+`/.exec(s)?.[0])).toEqual(['CREATE TABLE `app_icons`']);
  });

  it('stores the bytes as a blob and is deleted with its store app', () => {
    const database = createTestDb();
    const account = database
      .insert(storeAccounts)
      .values({ store: 'google', label: 'Play', keyIdentity: 'sa@proj.iam.gserviceaccount.com', secretEnc: 'v1:x', secretUpdatedAt: new Date() })
      .returning()
      .get();
    const product = database.insert(products).values({ name: 'Acme' }).returning().get();
    const app = database
      .insert(storeApps)
      .values({ productId: product.id, storeAccountId: account.id, store: 'google', storeRef: 'com.acme.tickets', name: 'Acme' })
      .returning()
      .get();
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    database.insert(appIcons).values({ storeAppId: app.id, status: 'ok', sourceKey: 'k', contentType: 'image/png', bytes, fetchedAt: new Date(5), attemptedAt: new Date(5) }).run();
    expect(database.select().from(appIcons).get()).toMatchObject({ bytes, fetchedAt: new Date(5) });
    database.delete(storeApps).where(eq(storeApps.id, app.id)).run();
    expect(database.select().from(appIcons).all()).toEqual([]);
  });
});
