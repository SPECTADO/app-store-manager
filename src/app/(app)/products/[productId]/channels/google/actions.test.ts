import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, playJoinLinks, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAppRow } from '@/db/schema';
import { idleResult } from '@/lib/actions/result';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { createMockWorld } from '@/lib/stores/mock/world';
import { refreshApp } from '@/lib/sync/sync-app';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { promoteToTrackAction, setPlayJoinLinkAction } from './actions';

const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};

let database: AppDb;
let google: StoreAppRow;
const URL1 = 'https://play.google.com/apps/testing/com.acme.tickets';

async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return ((e as { digest?: string }).digest ?? '').split(';')[2] ?? '';
  }
  return '';
}

beforeEach(async () => {
  jar = {};
  database = createTestDb();
  createMockWorld(undefined, { clock: createFakeClock().now });
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  const acc = database
    .insert(storeAccounts)
    .values({
      id,
      store: 'google',
      label: 'google',
      keyIdentity: creds.google.clientEmail,
      secretEnc: encryptSecret(creds.google.serviceAccountJson, accountSecretAad(id)),
      secretUpdatedAt: new Date(),
    })
    .returning()
    .get();
  const product = database.insert(products).values({ name: 'google' }).returning().get();
  google = database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: acc.id, store: 'google', storeRef: FIXTURE_IDS.google.tickets, name: 'google' })
    .returning()
    .get();
  await refreshApp(google.id, 'schedule');
});

const signIn = (user: { id: string }) => {
  jar[sessionCookieName()] = createSession(user.id).token;
};

describe('promoteToTrackAction', () => {
  it('validates input, passes expectSuperseded and maps a stale list to state_conflict', async () => {
    signIn(insertMember(database));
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

  it('requires a session', async () => {
    expect(await redirectOf(promoteToTrackAction(idleResult, form({ storeAppId: google.id, versionCode: '336', track: 'alpha' })))).toBe('/login');
  });
});

describe('setPlayJoinLinkAction', () => {
  it('requires an administrator: anonymous goes to login, a member is denied, nothing is written', async () => {
    const fields = { storeAppId: google.id, track: 'alpha', url: URL1 };
    expect(await redirectOf(setPlayJoinLinkAction(idleResult, form(fields)))).toBe('/login');
    signIn(insertMember(database));
    expect(await redirectOf(setPlayJoinLinkAction(idleResult, form(fields)))).toBe('/?denied=admin');
    expect(database.select().from(playJoinLinks).all()).toHaveLength(0);
    expect(database.select().from(auditLog).all()).toHaveLength(0);
  });

  it('validates the link and stores, then removes it, for an admin', async () => {
    signIn(insertAdmin(database));
    const fields = { storeAppId: google.id, track: 'alpha' };
    expect(await setPlayJoinLinkAction(idleResult, form({ ...fields, url: 'x'.repeat(501) }))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(await setPlayJoinLinkAction(idleResult, form({ ...fields, url: 'https://evil.example/x' }))).toMatchObject({ ok: false, error: { kind: 'guard' } });
    expect(await setPlayJoinLinkAction(idleResult, form({ ...fields, url: URL1 }))).toMatchObject({ ok: true });
    expect(database.select().from(playJoinLinks).all()).toHaveLength(1);
    expect(await setPlayJoinLinkAction(idleResult, form({ ...fields, url: '' }))).toMatchObject({ ok: true });
    expect(database.select().from(playJoinLinks).all()).toHaveLength(0);
    expect(database.select().from(auditLog).all().map((r) => r.action)).toEqual(['google.link.set', 'google.link.set']);
  });
});
