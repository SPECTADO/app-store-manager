import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditLog, storeAccounts, storeApps, products } from '@/db/schema';
import { accountSecretAad, decryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import { registry } from '@/lib/stores/registry';
import { MOCK_BAD_APPLE_KEY_ID } from '@/lib/stores/mock/fixture';
import { mockAppleCredentials, mockGoogleCredentials } from '@/lib/stores/mock/credentials';
import { patchAccountHealth } from '@/lib/sync/account-health';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import {
  appleSecretSchema,
  bucketIdSchema,
  createAppleAccount,
  createGoogleAccountSchema,
  createGoogleAccount,
  deleteAccount,
  getAccount,
  googleSecretSchema,
  listAccounts,
  renameAccount,
  normalizeBucketId,
  replaceSecret,
  setBucketId,
  setDeveloperId,
  developerIdSchema,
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
    await replaceSecret(admin, id, { store: 'apple', issuerId: first.issuerId, keyId: first.keyId, p8: next.p8 });
    const after = database.select().from(storeAccounts).get();
    expect(after?.secretUpdatedAt.getTime()).toBeGreaterThan(before?.secretUpdatedAt.getTime() ?? 0);
    expect(JSON.parse(decryptSecret(after?.secretEnc ?? '', accountSecretAad(id)))).toEqual({ p8: next.p8 });
    expect(audits().at(-1)).toMatchObject({ action: 'account.secret_replace', outcome: 'ok' });
  });

  it('rotates an Apple key to a new Key ID of the same team and records both ids', async () => {
    const admin = insertAdmin(database);
    const first = mockAppleCredentials();
    const { id } = await createAppleAccount(admin, { label: 'Acme', ...first });
    const next = mockAppleCredentials();
    await replaceSecret(admin, id, { store: 'apple', issuerId: first.issuerId, keyId: 'ADMINKEY01', p8: next.p8 });
    const row = database.select().from(storeAccounts).get();
    expect(row?.keyIdentity).toBe('ADMINKEY01');
    expect(row?.issuerId).toBe(first.issuerId);
    expect(JSON.parse(decryptSecret(row?.secretEnc ?? '', accountSecretAad(id)))).toEqual({ p8: next.p8 });
    expect(audits().at(-1)).toMatchObject({ action: 'account.secret_replace', outcome: 'ok' });
    expect(getAccount(id)?.keyIdentity).toBe('ADMINKEY01');
  });

  it('refuses a Key ID already connected as another account', async () => {
    const admin = insertAdmin(database);
    const first = mockAppleCredentials();
    const { id } = await createAppleAccount(admin, { label: 'Acme', ...first });
    await createAppleAccount(admin, { label: 'Other', ...mockAppleCredentials(), keyId: 'TAKENKEY01' });
    await expect(replaceSecret(admin, id, { store: 'apple', issuerId: first.issuerId, keyId: 'TAKENKEY01', p8: first.p8 })).rejects.toThrow(/already connected/);
  });

  it('refuses another team (Apple) or another service account (Google) and keeps the old secret', async () => {
    const admin = insertAdmin(database);
    const first = mockAppleCredentials();
    const { id } = await createAppleAccount(admin, { label: 'Acme', ...first });
    const before = database.select().from(storeAccounts).get()?.secretEnc;
    await expect(replaceSecret(admin, id, { store: 'apple', ...mockAppleCredentials(), keyId: first.keyId })).rejects.toThrow(/different team is a different account/);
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

describe('Play statistics bucket (stats.md §6)', () => {
  it('normalises a bucket id or a gs:// URI and validates pubsite_prod_rev_<digits>', () => {
    expect(normalizeBucketId('  pubsite_prod_rev_0123 ')).toBe('pubsite_prod_rev_0123');
    expect(normalizeBucketId('gs://pubsite_prod_rev_0123/stats/installs/')).toBe('pubsite_prod_rev_0123');
    expect(normalizeBucketId('GS://pubsite_prod_rev_9')).toBe('pubsite_prod_rev_9');
    expect(normalizeBucketId('   ')).toBeNull();
    expect(bucketIdSchema.parse('gs://pubsite_prod_rev_1/x')).toBe('pubsite_prod_rev_1');
    expect(bucketIdSchema.parse('')).toBeNull();
    for (const bad of ['pubsite_prod_rev_', 'pubsite_prod_rev_12a', 'my-bucket', 'gs://other/pubsite_prod_rev_1']) {
      expect(bucketIdSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('create: the bucket is optional on the Google form, normalised and audited', async () => {
    const admin = insertAdmin(database);
    const g = mockGoogleCredentials();
    const parsed = await createGoogleAccountSchema.parseAsync({ label: 'Play', secret: g.serviceAccountJson, gcsBucketId: 'gs://pubsite_prod_rev_5/' });
    expect(parsed.gcsBucketId).toBe('pubsite_prod_rev_5');
    expect((await createGoogleAccountSchema.parseAsync({ label: 'P', secret: g.serviceAccountJson })).gcsBucketId).toBeNull();
    const { id } = await createGoogleAccount(admin, parsed);
    expect(getAccount(id)?.gcsBucketId).toBe('pubsite_prod_rev_5');
    expect(audits().at(-1)).toMatchObject({ action: 'account.create', params: { gcsBucketId: 'pubsite_prod_rev_5' } });
  });

  it('setBucketId: sets, clears, audits { from, to }; refused for Apple and for an invalid id', async () => {
    const admin = insertAdmin(database);
    const { id } = await createGoogleAccount(admin, { label: 'Play', secret: mockGoogleCredentials() });
    expect(await setBucketId(admin, id, 'gs://pubsite_prod_rev_77/stats')).toEqual({ bucketId: 'pubsite_prod_rev_77' });
    expect(listAccounts()[0]?.gcsBucketId).toBe('pubsite_prod_rev_77');
    await setBucketId(admin, id, '');
    expect(getAccount(id)?.gcsBucketId).toBeNull();
    expect(audits().filter((a) => a.action === 'account.bucket_set')).toMatchObject([
      { outcome: 'ok', storeAccountId: id, params: { from: null, to: 'pubsite_prod_rev_77' } },
      { outcome: 'ok', params: { from: 'pubsite_prod_rev_77', to: null } },
    ]);
    await expect(setBucketId(admin, id, 'nope')).rejects.toThrow();
    const apple = await createAppleAccount(admin, { label: 'Acme', ...mockAppleCredentials() });
    await expect(setBucketId(admin, apple.id, 'pubsite_prod_rev_1')).rejects.toThrow('Only Google accounts');
  });
});

describe('setDeveloperId (design v2-rework §4.8)', () => {
  const healthOf = (id: string) => database.select().from(storeAccounts).where(eq(storeAccounts.id, id)).get()?.health;

  it('validates: 5 to 25 digits or empty', () => {
    for (const ok of ['12345', ' 1234567890123456789 ', '1'.repeat(25), '']) expect(developerIdSchema.safeParse(ok).success).toBe(true);
    for (const bad of ['1234', '1'.repeat(26), '12a45', 'https://play.google.com/console/developers/123456']) {
      expect(developerIdSchema.safeParse(bad).success).toBe(false);
    }
    expect(developerIdSchema.parse('')).toBeNull();
    expect(developerIdSchema.parse(' 12345 ')).toBe('12345');
  });

  it('sets and clears, audits { from, to } with target "<account> · Developer ID"', async () => {
    const admin = insertAdmin(database);
    const { id } = await createGoogleAccount(admin, { label: 'Play', secret: mockGoogleCredentials() });
    await setDeveloperId(admin, id, '4976000000000000001');
    expect(getAccount(id)?.developerId).toBe('4976000000000000001');
    await setDeveloperId(admin, id, '');
    expect(getAccount(id)?.developerId).toBeNull();
    expect(audits().filter((a) => a.action === 'account.developer_id_set')).toMatchObject([
      { outcome: 'ok', storeAccountId: id, target: 'Play · Developer ID', params: { from: null, to: '4976000000000000001' } },
      { outcome: 'ok', params: { from: '4976000000000000001', to: null } },
    ]);
  });

  it('a member actor gets GuardError "Administrators only" and nothing changes', async () => {
    const admin = insertAdmin(database);
    const { id } = await createGoogleAccount(admin, { label: 'Play', secret: mockGoogleCredentials(), developerId: '11111' });
    const member = insertMember(database);
    await expect(setDeveloperId(member, id, '22222')).rejects.toThrow('Administrators only');
    expect(getAccount(id)?.developerId).toBe('11111');
    expect(audits().filter((a) => a.action === 'account.developer_id_set')).toHaveLength(0);
  });

  it('refuses an invalid id and an Apple account; stores nothing', async () => {
    const admin = insertAdmin(database);
    const { id } = await createGoogleAccount(admin, { label: 'Play', secret: mockGoogleCredentials() });
    await expect(setDeveloperId(admin, id, 'abc')).rejects.toThrow();
    expect(getAccount(id)?.developerId).toBeNull();
    const apple = await createAppleAccount(admin, { label: 'Acme', ...mockAppleCredentials() });
    await expect(setDeveloperId(admin, apple.id, '12345')).rejects.toThrow('Only Google accounts');
  });

  it('createGoogleAccount stores an optional Developer ID', async () => {
    const admin = insertAdmin(database);
    const { id } = await createGoogleAccount(admin, { label: 'Play', secret: mockGoogleCredentials(), developerId: '98765' });
    expect(getAccount(id)?.developerId).toBe('98765');
  });

  it('replaceSecret clears usersAccess (and keeps the rest of the health)', async () => {
    const admin = insertAdmin(database);
    const g = mockGoogleCredentials();
    const { id } = await createGoogleAccount(admin, { label: 'Play', secret: g });
    patchAccountHealth(id, (h) => ({ ...h, usersAccess: { status: 'forbidden', at: 7 } }));
    expect(healthOf(id)?.usersAccess).toEqual({ status: 'forbidden', at: 7 });
    await replaceSecret(admin, id, { store: 'google', secret: g });
    const after = healthOf(id);
    expect(after?.usersAccess).toBeUndefined();
    expect(after?.lastOkAt).toBeTypeOf('number');
  });
});
