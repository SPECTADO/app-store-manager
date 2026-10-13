import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAppRow } from '@/db/schema';
import { idleResult } from '@/lib/actions/result';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { createMockWorld, mockWorld } from '@/lib/stores/mock/world';
import { refreshApp } from '@/lib/sync/sync-app';
import { runtime } from '@/lib/runtime';
import type { GoogleStore } from '@/lib/stores/google/interface';
import { adapterCacheKey } from '@/lib/stores/registry';
import { eq } from 'drizzle-orm';
import { insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { refreshAppAction, refreshStatsAction } from './actions';
import { addTesterAction, declareEncryptionAction } from './apple/actions';
import { promoteToTrackAction } from './google/actions';

const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};

let database: AppDb;
let apple: StoreAppRow;
let google: StoreAppRow;

beforeEach(async () => {
  jar = {};
  database = createTestDb();
  createMockWorld(undefined, { clock: createFakeClock().now });
  const creds = mockCredentials();
  const mk = (store: 'apple' | 'google', ref: string) => {
    const id = crypto.randomUUID();
    const acc = database
      .insert(storeAccounts)
      .values({
        id,
        store,
        label: store,
        keyIdentity: store === 'apple' ? creds.apple.keyId : creds.google.clientEmail,
        issuerId: store === 'apple' ? creds.apple.issuerId : null,
        secretEnc: encryptSecret(store === 'apple' ? JSON.stringify({ p8: creds.apple.p8 }) : creds.google.serviceAccountJson, accountSecretAad(id)),
        secretUpdatedAt: new Date(),
      })
      .returning()
      .get();
    const product = database.insert(products).values({ name: store }).returning().get();
    return database.insert(storeApps).values({ productId: product.id, storeAccountId: acc.id, store, storeRef: ref, name: store }).returning().get();
  };
  apple = mk('apple', FIXTURE_IDS.apple.tickets);
  google = mk('google', FIXTURE_IDS.google.tickets);
  await refreshApp(apple.id, 'schedule');
  await refreshApp(google.id, 'schedule');
  const user = insertMember(database);
  jar[sessionCookieName()] = createSession(user.id).token;
});

async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return ((e as { digest?: string }).digest ?? '').split(';')[2] ?? '';
  }
  return '';
}

describe('refreshAppAction', () => {
  it('requires a session', async () => {
    jar = {};
    expect(await redirectOf(refreshAppAction(idleResult, form({ storeAppId: apple.id })))).toBe('/login');
  });

  it('refreshes (throttled), validates and reports an unknown app', async () => {
    expect(await refreshAppAction(idleResult, form({ storeAppId: apple.id }))).toMatchObject({ ok: true });
    expect(await refreshAppAction(idleResult, form({}))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(await refreshAppAction(idleResult, form({ storeAppId: 'nope' }))).toMatchObject({ ok: false, error: { kind: 'guard' } });
  });
});

describe('apple actions', () => {
  it('checks the C2 build number on the server before declaring encryption', async () => {
    const b = mockWorld().apple[FIXTURE_IDS.apple.tickets]?.builds.find((x) => x.id === 'b-t-420');
    if (!b) throw new Error('fixture build missing');
    b.internalState = 'MISSING_EXPORT_COMPLIANCE';
    b.usesNonExemptEncryption = null;
    const base = { storeAppId: apple.id, buildId: 'b-t-420', uses: 'false' };
    expect(await declareEncryptionAction(idleResult, form(base))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(await declareEncryptionAction(idleResult, form({ ...base, confirm: '421' }))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(database.select().from(auditLog).all()).toHaveLength(0);
    const okRes = await declareEncryptionAction(idleResult, form({ ...base, confirm: '420' }));
    expect(okRes).toMatchObject({ ok: true });
    expect(database.select().from(auditLog).all()[0]).toMatchObject({ action: 'apple.tf.encryption_declare', outcome: 'ok' });
  });

  it('shows the inline "not an App Store Connect user" refusal and validates the email', async () => {
    const bad = await addTesterAction(idleResult, form({ storeAppId: apple.id, groupId: FIXTURE_IDS.appleGroups.ticketsQa, email: 'nope' }));
    expect(bad).toMatchObject({ ok: false, error: { kind: 'validation' } });
    const refused = await addTesterAction(
      idleResult,
      form({ storeAppId: apple.id, groupId: FIXTURE_IDS.appleGroups.ticketsQa, email: 'stranger@example.com' }),
    );
    expect(refused).toMatchObject({ ok: false, error: { kind: 'guard', message: expect.stringContaining('Not an App Store Connect user') } });
  });
});

describe('promoteToTrackAction', () => {
  it('validates input, passes expectSuperseded and maps a stale list to state_conflict', async () => {
    const base = { storeAppId: google.id, versionCode: '336', track: 'alpha' };
    expect(await promoteToTrackAction(idleResult, form({ ...base, versionCode: 'x' }))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(await promoteToTrackAction(idleResult, form({ ...base, notes: 'x'.repeat(501) }))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(await promoteToTrackAction(idleResult, form({ ...base, expectSuperseded: 'not json' }))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(await promoteToTrackAction(idleResult, form({ ...base, expectSuperseded: '[]' }))).toMatchObject({
      ok: false,
      error: { kind: 'state_conflict' },
    });
    expect(await promoteToTrackAction(idleResult, form({ ...base, expectSuperseded: '["334"]' }))).toMatchObject({ ok: true });
  });
});

describe('refreshStatsAction', () => {
  /** A hand-built Google stats store (no S2 code): one empty month list. */
  function injectGoogleStats(calls: string[]): void {
    database.update(storeAccounts).set({ gcsBucketId: 'pubsite_prod_rev_1' }).where(eq(storeAccounts.id, google.storeAccountId)).run();
    const account = database.select().from(storeAccounts).where(eq(storeAccounts.id, google.storeAccountId)).get();
    if (!account) throw new Error('account missing');
    const fake = {
      verifyPackage: async () => undefined,
      fetchStats: async (input: { months: string[] }) => {
        calls.push('fetchStats');
        return { months: input.months.map((month) => ({ month, object: null, file: null, generation: null, changed: false, rows: [] })) };
      },
    };
    runtime().adapterCache.set(adapterCacheKey(account), fake as unknown as GoogleStore);
  }

  it('requires a session; a member may refresh; a second click within the hour is throttled', async () => {
    const calls: string[] = [];
    injectGoogleStats(calls);
    const signedIn = { ...jar };
    jar = {};
    expect(await redirectOf(refreshStatsAction(idleResult, form({ storeAppId: google.id })))).toBe('/login');
    jar = signedIn;
    expect(await refreshStatsAction(idleResult, form({ storeAppId: google.id }))).toEqual({ ok: true, message: 'Stats refreshed. No data yet' });
    expect(await refreshStatsAction(idleResult, form({ storeAppId: google.id }))).toMatchObject({
      ok: false,
      error: { kind: 'guard', message: expect.stringMatching(/^Stats were refreshed 0 min ago; try again in 60 min$/) },
    });
    expect(calls).toEqual(['fetchStats']);
    expect(database.select().from(auditLog).all()).toHaveLength(0);
  });

  it('reports setup needed, validates input and refuses an unknown app', async () => {
    expect(await refreshStatsAction(idleResult, form({ storeAppId: google.id }))).toMatchObject({
      ok: true,
      message: expect.stringContaining('Setup needed: Enter the Cloud Storage bucket id'),
    });
    expect(await refreshStatsAction(idleResult, form({}))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(await refreshStatsAction(idleResult, form({ storeAppId: 'nope' }))).toMatchObject({ ok: false, error: { kind: 'guard' } });
  });
});
