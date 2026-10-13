import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditLog, snapshots, storeApps } from '@/db/schema';
import type { AppDb } from '@/lib/db';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { mockAppleCredentials, mockGoogleCredentials } from '@/lib/stores/mock/credentials';
import { insertAdmin } from '@/test/actors';
import { createTestDb } from '@/test/db';
import * as sync from '@/lib/sync/sync-app';
import { createAppleAccount, createGoogleAccount } from './accounts';
import {
  createProduct,
  deleteProduct,
  getProductSettings,
  linkAppleApp,
  linkGoogleApp,
  renameProduct,
  setManagedPublishing,
  unlinkStoreApp,
} from './products';

let database: AppDb;
let admin: ReturnType<typeof insertAdmin>;
let appleId: string;
let googleId: string;
let refresh: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  database = createTestDb();
  admin = insertAdmin(database);
  appleId = (await createAppleAccount(admin, { label: 'Apple', ...mockAppleCredentials() })).id;
  googleId = (await createGoogleAccount(admin, { label: 'Play', secret: mockGoogleCredentials() })).id;
  refresh = vi.spyOn(sync, 'refreshApp');
});
const audits = () => database.select().from(auditLog).all();
const apps = () => database.select().from(storeApps).all();

describe('products', () => {
  it('creates, renames and deletes with unique names, all audited', async () => {
    const { id } = await createProduct(admin, 'Tickets');
    await expect(createProduct(admin, 'Tickets')).rejects.toThrow(/already exists/);
    await renameProduct(admin, id, 'Tickets 2');
    expect(getProductSettings(id)?.product.name).toBe('Tickets 2');
    await deleteProduct(admin, id);
    expect(getProductSettings(id)).toBeNull();
    expect(audits().map((a) => `${a.action}:${a.outcome}`)).toEqual(
      expect.arrayContaining(['product.create:ok', 'product.create:error', 'product.rename:ok', 'product.delete:ok']),
    );
  });
});

describe('linking', () => {
  it('links an Apple app from listApps, takes name and bundle id from the store and refreshes with trigger link', async () => {
    const { id } = await createProduct(admin, 'Tickets');
    const { storeAppId } = await linkAppleApp(admin, { productId: id, accountId: appleId, appId: FIXTURE_IDS.apple.tickets });
    expect(apps()[0]).toMatchObject({ id: storeAppId, store: 'apple', name: 'Acme Tickets', bundleId: 'com.acme.tickets', storeRef: FIXTURE_IDS.apple.tickets });
    expect(refresh).toHaveBeenCalledWith(storeAppId, 'link');
    expect(database.select().from(snapshots).where(eq(snapshots.storeAppId, storeAppId)).get()?.status).toBe('ok');
    expect(audits().at(-1)).toMatchObject({ action: 'product.link_app', outcome: 'ok', productId: id });
  });

  it('refuses an Apple app that the account cannot see', async () => {
    const { id } = await createProduct(admin, 'Tickets');
    await expect(linkAppleApp(admin, { productId: id, accountId: appleId, appId: '999' })).rejects.toThrow(/not visible/);
    expect(apps()).toHaveLength(0);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('links a Google package via verifyPackage; unknown packages are refused', async () => {
    const { id } = await createProduct(admin, 'Tickets');
    await expect(linkGoogleApp(admin, { productId: id, accountId: googleId, packageName: 'com.nope.app', label: '' })).rejects.toMatchObject({ kind: 'not_found' });
    expect(apps()).toHaveLength(0);
    await linkGoogleApp(admin, { productId: id, accountId: googleId, packageName: FIXTURE_IDS.google.tickets, label: 'Tickets' });
    expect(apps()[0]).toMatchObject({ store: 'google', name: 'Tickets', bundleId: null });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('allows one app per store per product', async () => {
    const { id } = await createProduct(admin, 'Tickets');
    await linkAppleApp(admin, { productId: id, accountId: appleId, appId: FIXTURE_IDS.apple.tickets });
    await expect(
      linkAppleApp(admin, { productId: id, accountId: appleId, appId: FIXTURE_IDS.apple.scanner }),
    ).rejects.toThrow(/already has an Apple app/);
    await linkGoogleApp(admin, { productId: id, accountId: googleId, packageName: FIXTURE_IDS.google.tickets, label: '' });
    expect(apps()).toHaveLength(2);
  });

  it('refuses an app that is already linked to another product', async () => {
    const a = await createProduct(admin, 'A');
    const b = await createProduct(admin, 'B');
    await linkAppleApp(admin, { productId: a.id, accountId: appleId, appId: FIXTURE_IDS.apple.tickets });
    await expect(linkAppleApp(admin, { productId: b.id, accountId: appleId, appId: FIXTURE_IDS.apple.tickets })).rejects.toThrow(/already linked to the product "A"/);
  });

  it('enforces store/account match', async () => {
    const { id } = await createProduct(admin, 'Tickets');
    await expect(linkAppleApp(admin, { productId: id, accountId: googleId, appId: FIXTURE_IDS.apple.tickets })).rejects.toThrow(/google account and cannot hold a apple app/);
    await expect(
      linkGoogleApp(admin, { productId: id, accountId: appleId, packageName: FIXTURE_IDS.google.tickets, label: '' }),
    ).rejects.toThrow(/apple account and cannot hold a google app/);
    expect(audits().filter((a) => a.action === 'product.link_app').every((a) => a.errorKind === 'guard')).toBe(true);
  });
});

describe('unlink and managed publishing', () => {
  it('unlink drops the snapshot and keeps the audit rows', async () => {
    const { id } = await createProduct(admin, 'Tickets');
    const { storeAppId } = await linkAppleApp(admin, { productId: id, accountId: appleId, appId: FIXTURE_IDS.apple.tickets });
    await unlinkStoreApp(admin, storeAppId);
    expect(apps()).toHaveLength(0);
    expect(database.select().from(snapshots).all()).toHaveLength(0);
    const link = audits().find((a) => a.action === 'product.link_app');
    expect(link?.storeAppId).toBeNull(); // FK set null, row kept
    expect(audits().at(-1)).toMatchObject({ action: 'product.unlink_app', outcome: 'ok' });
  });

  it('setManagedPublishing edits Google apps only and audits the value', async () => {
    const { id } = await createProduct(admin, 'Tickets');
    const g = await linkGoogleApp(admin, { productId: id, accountId: googleId, packageName: FIXTURE_IDS.google.tickets, label: '' });
    await setManagedPublishing(admin, g.storeAppId, 'on');
    expect(apps()[0]?.managedPublishing).toBe('on');
    expect(audits().at(-1)).toMatchObject({ action: 'app.managed_publishing_set', params: { value: 'on' } });
    const p2 = await createProduct(admin, 'Scanner');
    const a = await linkAppleApp(admin, { productId: p2.id, accountId: appleId, appId: FIXTURE_IDS.apple.scanner });
    await expect(setManagedPublishing(admin, a.storeAppId, 'on')).rejects.toThrow(/Google Play apps only/);
  });
});
