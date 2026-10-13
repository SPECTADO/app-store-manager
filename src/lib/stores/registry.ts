import { z } from 'zod';
import type { StoreAccountRow } from '@/db/schema';
import { SecretKeyMismatch, accountSecretAad, decryptSecret } from '@/lib/crypto/secretbox';
import { env } from '@/lib/env';
import { runtime } from '@/lib/runtime';
import type { AppleStore } from '@/lib/stores/apple/interface';
import { createLiveAppleStore } from '@/lib/stores/apple/live/adapter';
import type { AppleCredentials } from '@/lib/stores/apple/types';
import { StoreError, type StoreName } from '@/lib/stores/errors';
import type { GoogleStore } from '@/lib/stores/google/interface';
import { createLiveGoogleStore } from '@/lib/stores/google/live/adapter';
import type { GoogleCredentials } from '@/lib/stores/google/types';
import { createMockAppleStore } from '@/lib/stores/mock/apple';
import { createMockGoogleStore } from '@/lib/stores/mock/google';

/**
 * Adapter construction (store-adapter.md intro, ADR-0003, ADR-0009). The only module that reads `secretEnc` and
 * calls decryptSecret. MOCK or LIVE by env().STORE_MODE. Instances (with their token / JWT caches) are cached on
 * runtime().adapterCache keyed by `${account.id}:${account.secretUpdatedAt.getTime()}`, so replacing a secret
 * builds a fresh adapter. Mock adapters resolve the runtime world on every call.
 */
export interface StoreRegistry {
  apple(account: StoreAccountRow): AppleStore;
  google(account: StoreAccountRow): GoogleStore;
  /** for "test connection before save" on unsaved credentials; not cached */
  appleFromCredentials(credentials: AppleCredentials): AppleStore;
  googleFromCredentials(credentials: GoogleCredentials): GoogleStore;
}

const applePayloadSchema = z.object({ p8: z.string().min(1) });
const googlePayloadSchema = z.object({ client_email: z.string().min(1) });

export function adapterCacheKey(account: Pick<StoreAccountRow, 'id' | 'secretUpdatedAt'>): string {
  return `${account.id}:${account.secretUpdatedAt.getTime()}`;
}

const isAppleStore = (s: AppleStore | GoogleStore): s is AppleStore => 'listApps' in s;
const isGoogleStore = (s: AppleStore | GoogleStore): s is GoogleStore => 'verifyPackage' in s;

function buildApple(credentials: AppleCredentials): AppleStore {
  return env().STORE_MODE === 'live'
    ? createLiveAppleStore({ credentials })
    : createMockAppleStore({ credentials: { keyId: credentials.keyId } });
}

function buildGoogle(credentials: GoogleCredentials, accountId: string): GoogleStore {
  return env().STORE_MODE === 'live'
    ? createLiveGoogleStore({ credentials, accountId })
    : createMockGoogleStore({ credentials: { clientEmail: credentials.clientEmail }, accountId });
}

/** A stored secret that cannot be used is a credentials problem: surface it as `auth` with a remedy. */
function unusableSecret(store: StoreName, message: string, cause?: unknown): StoreError {
  return new StoreError({ kind: 'auth', store, op: 'registry', message, details: [{ detail: message }], cause });
}

function decrypt(account: StoreAccountRow, store: StoreName): string {
  try {
    return decryptSecret(account.secretEnc, accountSecretAad(account.id));
  } catch (e) {
    if (e instanceof SecretKeyMismatch) {
      throw unusableSecret(
        store,
        'The stored secret was encrypted with a different master key: restore that key or replace the secret',
        e,
      );
    }
    throw unusableSecret(store, 'The stored secret cannot be decrypted: replace the secret', e);
  }
}

function parsePayload<T>(store: StoreName, schema: z.ZodType<T>, plaintext: string): T {
  let json: unknown;
  try {
    json = JSON.parse(plaintext);
  } catch {
    throw unusableSecret(store, 'The stored secret is not valid JSON: replace the secret');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw unusableSecret(store, 'The stored secret is incomplete: replace the secret');
  return parsed.data;
}

function appleCredentials(account: StoreAccountRow): AppleCredentials {
  if (!account.issuerId) throw unusableSecret('apple', 'The Apple account has no Issuer ID: replace the key');
  const { p8 } = parsePayload('apple', applePayloadSchema, decrypt(account, 'apple'));
  return { issuerId: account.issuerId, keyId: account.keyIdentity, p8 };
}

function googleCredentials(account: StoreAccountRow): GoogleCredentials {
  const serviceAccountJson = decrypt(account, 'google');
  const { client_email } = parsePayload('google', googlePayloadSchema, serviceAccountJson);
  return { clientEmail: client_email, serviceAccountJson };
}

function assertStore(account: StoreAccountRow, store: StoreName): void {
  if (account.store !== store) throw new Error(`Store account ${account.id} is a ${account.store} account, not ${store}`);
}

/** Drops cached adapters of an account built from an older secret. */
function evictStale(accountId: string, keep: string): void {
  const cache = runtime().adapterCache;
  for (const key of cache.keys()) if (key.startsWith(`${accountId}:`) && key !== keep) cache.delete(key);
}

export const registry: StoreRegistry = {
  apple(account) {
    assertStore(account, 'apple');
    const key = adapterCacheKey(account);
    const cached = runtime().adapterCache.get(key);
    if (cached && isAppleStore(cached)) return cached;
    const store = buildApple(appleCredentials(account));
    evictStale(account.id, key);
    runtime().adapterCache.set(key, store);
    return store;
  },

  google(account) {
    assertStore(account, 'google');
    const key = adapterCacheKey(account);
    const cached = runtime().adapterCache.get(key);
    if (cached && isGoogleStore(cached)) return cached;
    const store = buildGoogle(googleCredentials(account), account.id);
    evictStale(account.id, key);
    runtime().adapterCache.set(key, store);
    return store;
  },

  appleFromCredentials(credentials) {
    return buildApple(credentials);
  },

  googleFromCredentials(credentials) {
    return buildGoogle(credentials, `unsaved:${credentials.clientEmail}`);
  },
};
