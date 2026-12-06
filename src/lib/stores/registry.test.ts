import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoreAccountRow } from '@/db/schema';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import { resetRuntime, runtime } from '@/lib/runtime';
import { StoreError } from '@/lib/stores/errors';
import { FIXTURE_IDS, MOCK_BAD_APPLE_KEY_ID } from '@/lib/stores/mock/fixture';
import { adapterCacheKey, registry } from './registry';

const live = vi.hoisted(() => ({
  apple: vi.fn((opts: unknown) => ({ kind: 'live-apple', opts, listApps: () => Promise.resolve([]) })),
  google: vi.fn((opts: unknown) => ({ kind: 'live-google', opts, verifyPackage: () => Promise.resolve() })),
}));
vi.mock('@/lib/stores/apple/live/adapter', () => ({ createLiveAppleStore: live.apple }));
vi.mock('@/lib/stores/google/live/adapter', () => ({ createLiveGoogleStore: live.google }));

const P8 = '-----BEGIN PRIVATE KEY-----\nMOCK\n-----END PRIVATE KEY-----\n';
const SA = JSON.stringify({ type: 'service_account', client_email: 'sa@proj.iam.gserviceaccount.com', private_key: 'x' });

function account(over: Partial<StoreAccountRow> & Pick<StoreAccountRow, 'store'>, plaintext?: string, key?: Buffer): StoreAccountRow {
  const id = over.id ?? `acc-${over.store}`;
  const apple = over.store === 'apple';
  return {
    id,
    label: `${over.store} account`,
    keyIdentity: apple ? 'ABCDE12345' : 'sa@proj.iam.gserviceaccount.com',
    issuerId: apple ? '6a0e3c1e-1111-4a6b-9a39-1f0c9a1d2b3c' : null,
    secretUpdatedAt: new Date('2026-10-01T00:00:00Z'),
    health: {},
    gcsBucketId: null,
    developerId: null,
    createdById: null,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    updatedAt: new Date('2026-10-01T00:00:00Z'),
    ...over,
    secretEnc: over.secretEnc ?? encryptSecret(plaintext ?? (apple ? JSON.stringify({ p8: P8 }) : SA), accountSecretAad(id), key),
  };
}

describe('store registry (mock mode)', () => {
  it('builds a mock AppleStore over the runtime world and caches it per account and secret version', async () => {
    const acc = account({ store: 'apple' });
    const store = registry.apple(acc);
    expect(registry.apple(acc)).toBe(store);
    expect(runtime().adapterCache.get(adapterCacheKey(acc))).toBe(store);
    expect((await store.listApps()).map((a) => a.id)).toContain(FIXTURE_IDS.apple.tickets);
    expect(runtime().mockWorld).not.toBeNull(); // built from the seed on first use

    const replaced = { ...acc, secretUpdatedAt: new Date('2026-10-05T00:00:00Z') };
    const fresh = registry.apple(replaced);
    expect(fresh).not.toBe(store);
    expect([...runtime().adapterCache.keys()]).toEqual([adapterCacheKey(replaced)]); // stale entry evicted
  });

  it('mock adapters see the current runtime world (a reset gives a fresh seed)', async () => {
    const store = registry.google(account({ store: 'google' }));
    await store.promote(FIXTURE_IDS.google.tickets, { track: 'beta', versionCode: '335', status: 'completed', expectSuperseded: ['331'] });
    const beta = async () =>
      (await store.readAppState(FIXTURE_IDS.google.tickets)).tracks.find((t) => t.track === 'beta')?.releases[0]?.versionCodes;
    expect(await beta()).toEqual(['335']);
    resetRuntime();
    expect(await beta()).toEqual(['331']);
  });

  it('the mock rejects the bad Apple Key ID with auth', async () => {
    const store = registry.apple(account({ store: 'apple', keyIdentity: MOCK_BAD_APPLE_KEY_ID }));
    await expect(store.testConnection()).rejects.toMatchObject({ kind: 'auth' });
  });

  it('refuses an account of the other store', () => {
    expect(() => registry.google(account({ store: 'apple' }))).toThrow(/apple account/);
  });

  it('a secret encrypted with another master key → StoreError auth with the remedy', () => {
    const acc = account({ store: 'apple' }, undefined, Buffer.alloc(32, 7));
    try {
      registry.apple(acc);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(StoreError);
      expect(e).toMatchObject({ kind: 'auth', store: 'apple' });
      expect((e as StoreError).message).toMatch(/different master key/);
    }
  });

  it('an unreadable secret payload → StoreError auth, never the plaintext', () => {
    try {
      registry.google(account({ store: 'google' }, '{"private_key":"secret-material"}'));
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ kind: 'auth' });
      expect(JSON.stringify((e as StoreError).toJSON())).not.toContain('secret-material');
    }
  });

  it('fromCredentials builds uncached adapters', async () => {
    const apple = registry.appleFromCredentials({ issuerId: 'i', keyId: 'MOCK000001', p8: P8 });
    await expect(apple.testConnection()).resolves.toBeUndefined();
    const google = registry.googleFromCredentials({ clientEmail: 'bad@x.iam.gserviceaccount.com', serviceAccountJson: '{}' });
    await expect(google.testConnection()).rejects.toMatchObject({ kind: 'auth' });
    expect(runtime().adapterCache.size).toBe(0);
  });
});

describe('store registry (live mode)', () => {
  afterEach(() => {
    process.env.STORE_MODE = 'mock';
    resetRuntime();
  });

  it('passes decrypted credentials to the LIVE factories', () => {
    process.env.STORE_MODE = 'live';
    resetRuntime();
    const apple = registry.apple(account({ store: 'apple' }));
    expect(apple).toMatchObject({ kind: 'live-apple' });
    expect(live.apple).toHaveBeenCalledWith({
      credentials: { issuerId: '6a0e3c1e-1111-4a6b-9a39-1f0c9a1d2b3c', keyId: 'ABCDE12345', p8: P8 },
    });
    registry.google(account({ store: 'google' }));
    expect(live.google).toHaveBeenCalledWith({
      credentials: { clientEmail: 'sa@proj.iam.gserviceaccount.com', serviceAccountJson: SA },
      accountId: 'acc-google',
    });
    registry.googleFromCredentials({ clientEmail: 'x@y', serviceAccountJson: SA });
    expect(live.google).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: 'unsaved:x@y' }));
  });
});
