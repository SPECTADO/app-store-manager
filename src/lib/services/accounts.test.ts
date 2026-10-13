import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditLog, storeAccounts, storeApps, products } from '@/db/schema';
import { accountSecretAad, decryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import { registry } from '@/lib/stores/registry';
import { MOCK_BAD_APPLE_KEY_ID } from '@/lib/stores/mock/fixture';
import { mockAppleCredentials, mockGoogleCredentials } from '@/lib/stores/mock/credentials';
import { insertAdmin } from '@/test/actors';
import { createTestDb } from '@/test/db';
import {
  appleSecretSchema,
  createAppleAccount,
  createGoogleAccount,
  deleteAccount,
  getAccount,
  googleSecretSchema,
  listAccounts,
  renameAccount,
  replaceSecret,
  testConnection,
} from './accounts';

let database: AppDb;
beforeEach(() => {
  database = createTestDb();
});
const audits = () => database.select().from(auditLog).all();

describe('secret validation (security.md §2)', () => {
  const good = mockAppleCredentials();
  const parse = (o: Partial<typeof good>) => appleSecretSchema.safeParseAsync({ ...good, ...o });

  it('accepts a valid Apple key', async () => {
    expect((await parse({})).success).toBe(true);
  });
  it('rejects a bad Issuer ID, Key ID, non-PEM and a non-ES256 key', async () => {
    expect((await parse({ issuerId: 'nope' })).success).toBe(false);
    expect((await parse({ keyId: 'abc' })).success).toBe(false);
    expect((await parse({ p8: 'hello' })).success).toBe(false);
    const rsa = mockGoogleCredentials().serviceAccountJson;
    const rsaPem = (JSON.parse(rsa) as { private_key: string }).private_key;
    expect((await parse({ p8: rsaPem })).success).toBe(false);
  });
  it('rejects a .p8 over 4 KB', async () => {
    expect((await parse({ p8: `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(5000)}\n-----END PRIVATE KEY-----` })).success).toBe(false);
  });
  it('validates the Google JSON', () => {
    const good = mockGoogleCredentials();
    expect(googleSecretSchema.safeParse(good.serviceAccountJson)).toMatchObject({ success: true, data: { clientEmail: good.clientEmail } });
    expect(googleSecretSchema.safeParse('{').success).toBe(false);
    expect(googleSecretSchema.safeParse(JSON.stringify({ type: 'user', client_email: 'a', private_key: 'b' })).success).toBe(false);
    expect(googleSecretSchema.safeParse(JSON.stringify({ type: 'service_account', client_email: 'a' })).success).toBe(false);
    expect(googleSecretSchema.safeParse(`{"type":"service_account","client_email":"a","private_key":"${'x'.repeat(17000)}"}`).success).toBe(false);
  });
});

describe('createAppleAccount / createGoogleAccount', () => {
  it('tests the connection, encrypts with the account AAD and audits without the secret', async () => {
    const admin = insertAdmin(database);
    const creds = mockAppleCredentials();
    const { id } = await createAppleAccount(admin, { label: 'Acme', ...creds });
    const row = database.select().from(storeAccounts).where(eq(storeAccounts.id, id)).get();
    expect(row).toMatchObject({ store: 'apple', keyIdentity: 'MOCK000001', issuerId: creds.issuerId });
    expect(row?.secretEnc).not.toContain('PRIVATE KEY');
    expect(JSON.parse(decryptSecret(row?.secretEnc ?? '', accountSecretAad(id)))).toEqual({ p8: creds.p8 });
    const a = audits();
    expect(a).toMatchObject([{ action: 'account.create', outcome: 'ok', params: { store: 'apple', label: 'Acme', keyIdentity: 'MOCK000001' } }]);
    expect(JSON.stringify(a)).not.toContain('PRIVATE KEY');
    // the stored secret is usable through the registry
    await registry.apple(row as NonNullable<typeof row>).testConnection();
  });

  it('stores nothing when the connection test fails', async () => {
    const admin = insertAdmin(database);
    await expect(createAppleAccount(admin, { label: 'Bad', ...mockAppleCredentials(), keyId: MOCK_BAD_APPLE_KEY_ID })).rejects.toMatchObject({ kind: 'auth' });
    expect(database.select().from(storeAccounts).all()).toHaveLength(0);
    expect(audits()).toMatchObject([{ outcome: 'error', errorKind: 'auth' }]);
    const g = mockGoogleCredentials();
    await expect(
      createGoogleAccount(admin, { label: 'BadG', secret: { ...g, clientEmail: 'bad@x.iam.gserviceaccount.com' } }),
    ).rejects.toMatchObject({ kind: 'auth' });
    expect(database.select().from(storeAccounts).all()).toHaveLength(0);
  });

  it('creates a Google account and refuses duplicate label or identity', async () => {
    const admin = insertAdmin(database);
    const g = mockGoogleCredentials();
    await createGoogleAccount(admin, { label: 'Play', secret: g });
    await expect(createGoogleAccount(admin, { label: 'Other', secret: g })).rejects.toThrow(/already connected as "Play"/);
    await expect(createAppleAccount(admin, { label: 'Play', ...mockAppleCredentials() })).rejects.toThrow(/already exists/);
  });
});

describe('replaceSecret', () => {
  it('replaces with the same key identity and bumps secretUpdatedAt', async () => {
    const admin = insertAdmin(database);
    const first = mockAppleCredentials();
    const { id } = await createAppleAccount(admin, { label: 'Acme', ...first });
    const before = database.select().from(storeAccounts).get();
    const next = mockAppleCredentials();
    await replaceSecret(admin, id, { store: 'apple', ...next });
    const after = database.select().from(storeAccounts).get();
    expect(after?.secretUpdatedAt.getTime()).toBeGreaterThan(before?.secretUpdatedAt.getTime() ?? 0);
    expect(JSON.parse(decryptSecret(after?.secretEnc ?? '', accountSecretAad(id)))).toEqual({ p8: next.p8 });
    expect(audits().at(-1)).toMatchObject({ action: 'account.secret_replace', outcome: 'ok' });
  });

  it('refuses a different key identity (Apple and Google) and keeps the old secret', async () => {
    const admin = insertAdmin(database);
    const { id } = await createAppleAccount(admin, { label: 'Acme', ...mockAppleCredentials() });
    const before = database.select().from(storeAccounts).get()?.secretEnc;
    await expect(replaceSecret(admin, id, { store: 'apple', ...mockAppleCredentials(), keyId: 'OTHERKEY01' })).rejects.toThrow(/different key is a different account/);
    expect(database.select().from(storeAccounts).get()?.secretEnc).toBe(before);
    expect(audits().at(-1)).toMatchObject({ outcome: 'error', errorKind: 'guard' });

    const g = await createGoogleAccount(admin, { label: 'Play', secret: mockGoogleCredentials() });
    await expect(
      replaceSecret(admin, g.id, { store: 'google', secret: { ...mockGoogleCredentials(), clientEmail: 'someone-else@x.iam.gserviceaccount.com' } }),
    ).rejects.toThrow(/different key is a different account/);
  });
});

describe('rename, test connection, delete', () => {
  it('renames with uniqueness check', async () => {
    const admin = insertAdmin(database);
    const a = await createAppleAccount(admin, { label: 'A', ...mockAppleCredentials() });
    await createGoogleAccount(admin, { label: 'B', secret: mockGoogleCredentials() });
    await renameAccount(admin, a.id, 'A2');
    expect(getAccount(a.id)?.label).toBe('A2');
    await expect(renameAccount(admin, a.id, 'B')).rejects.toThrow(/already exists/);
    expect(audits().filter((x) => x.action === 'account.rename')).toHaveLength(2);
  });

  it('testConnection updates health and writes no audit row', async () => {
    const admin = insertAdmin(database);
    const a = await createAppleAccount(admin, { label: 'A', ...mockAppleCredentials() });
    const n = audits().length;
    await testConnection(a.id, () => 5000);
    expect(getAccount(a.id)?.health.lastOkAt).toBe(5000);
    expect(audits()).toHaveLength(n);
  });

  it('refuses to delete an account with linked apps and deletes an unlinked one', async () => {
    const admin = insertAdmin(database);
    const a = await createAppleAccount(admin, { label: 'A', ...mockAppleCredentials() });
    const p = database.insert(products).values({ name: 'P' }).returning({ id: products.id }).get();
    database.insert(storeApps).values({ productId: p.id, storeAccountId: a.id, store: 'apple', storeRef: '1', name: 'x' }).run();
    await expect(deleteAccount(admin, a.id)).rejects.toThrow(/still linked/);
    expect(getAccount(a.id)).not.toBeNull();
    database.delete(storeApps).run();
    await deleteAccount(admin, a.id);
    expect(getAccount(a.id)).toBeNull();
    expect(audits().filter((x) => x.action === 'account.delete').map((x) => x.outcome)).toEqual(['error', 'ok']);
  });
});

describe('read models never carry the secret (security.md §2)', () => {
  it('listAccounts / getAccount contain no secretEnc, PEM or private_key', async () => {
    const admin = insertAdmin(database);
    const apple = mockAppleCredentials();
    const google = mockGoogleCredentials();
    const a = await createAppleAccount(admin, { label: 'A', ...apple });
    await createGoogleAccount(admin, { label: 'G', secret: google });
    const secretEnc = database.select().from(storeAccounts).get()?.secretEnc ?? 'unreachable';
    const json = JSON.stringify([listAccounts(), getAccount(a.id)]);
    for (const needle of ['secretEnc', 'secret_enc', 'PRIVATE KEY', 'private_key', secretEnc, apple.p8.slice(40, 80)]) {
      expect(json).not.toContain(needle);
    }
    expect(listAccounts()[0]).not.toHaveProperty('secretEnc');
  });
});
