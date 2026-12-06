import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, products, storeAccounts, storeApps } from '@/db/schema';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import type { AppDb } from '@/lib/db';
import { resetRuntime } from '@/lib/runtime';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { createMockWorld, mockWorld } from '@/lib/stores/mock/world';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { mockAdvanceReviewAction, mockSetUserManagementAction } from './actions';

const idle = { ok: true as const, message: '' };
const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
const digestOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return (e as { digest?: string }).digest ?? String(e);
  }
  return '';
};

let database: AppDb;
let appId: string;

function seedApp(): string {
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  database
    .insert(storeAccounts)
    .values({
      id,
      store: 'apple',
      label: 'Apple',
      keyIdentity: creds.apple.keyId,
      issuerId: creds.apple.issuerId,
      secretEnc: encryptSecret(JSON.stringify({ p8: creds.apple.p8 }), accountSecretAad(id)),
      secretUpdatedAt: new Date(),
    })
    .run();
  const product = database.insert(products).values({ name: 'Promo' }).returning().get();
  return database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: id, store: 'apple', storeRef: FIXTURE_IDS.apple.promo, name: 'Promo' })
    .returning()
    .get().id;
}

beforeEach(() => {
  jar = {};
  database = createTestDb();
  createMockWorld();
  appId = seedApp();
});

describe('mockAdvanceReviewAction', () => {
  it('is admin-only', async () => {
    const member = insertMember(database);
    expect(await digestOf(mockAdvanceReviewAction(idle, form({ storeAppId: appId })))).toContain('/login');
    jar[sessionCookieName()] = createSession(member.id).token;
    expect(await digestOf(mockAdvanceReviewAction(idle, form({ storeAppId: appId })))).toContain('/?denied=admin');
    expect(database.select().from(auditLog).all()).toHaveLength(0);
  });

  it('advances the mock review for an admin and audits it', async () => {
    const admin = insertAdmin(database);
    jar[sessionCookieName()] = createSession(admin.id).token;
    const res = await mockAdvanceReviewAction(idle, form({ storeAppId: appId, outcome: '' }));
    expect(res).toMatchObject({ ok: true });
    expect(database.select().from(auditLog).get()).toMatchObject({ action: 'mock.advance_review', outcome: 'ok' });
  });

  it('validates input', async () => {
    const admin = insertAdmin(database);
    jar[sessionCookieName()] = createSession(admin.id).token;
    expect(await mockAdvanceReviewAction(idle, form({ storeAppId: appId, outcome: 'boom' }))).toMatchObject({
      ok: false,
      error: { kind: 'validation' },
    });
    expect(await mockAdvanceReviewAction(idle, form({}))).toMatchObject({ ok: false });
  });

  it('is a 404 in live mode, even for an admin', async () => {
    const admin = insertAdmin(database);
    jar[sessionCookieName()] = createSession(admin.id).token;
    process.env.STORE_MODE = 'live';
    resetRuntime({ db: database });
    try {
      expect(await digestOf(mockAdvanceReviewAction(idle, form({ storeAppId: appId })))).toContain('NEXT_HTTP_ERROR_FALLBACK;404');
    } finally {
      process.env.STORE_MODE = 'mock';
    }
    expect(database.select().from(auditLog).all()).toHaveLength(0);
  });
});

describe('mockSetUserManagementAction', () => {
  it('is admin-only and changes nothing for a member', async () => {
    const member = insertMember(database);
    expect(await digestOf(mockSetUserManagementAction(idle, form({ store: 'apple', enabled: 'false' })))).toContain('/login');
    jar[sessionCookieName()] = createSession(member.id).token;
    expect(await digestOf(mockSetUserManagementAction(idle, form({ store: 'apple', enabled: 'false' })))).toContain('/?denied=admin');
    expect(mockWorld().appleTeam.canManageUsers).toBe(true);
  });

  it('flips the mock flags per store for an admin', async () => {
    const admin = insertAdmin(database);
    jar[sessionCookieName()] = createSession(admin.id).token;
    expect(await mockSetUserManagementAction(idle, form({ store: 'apple', enabled: 'false' }))).toMatchObject({ ok: true });
    expect(mockWorld().appleTeam.canManageUsers).toBe(false);
    expect(mockWorld().playDeveloper.canManageUsers).toBe(true);
    await mockSetUserManagementAction(idle, form({ store: 'google', enabled: 'false' }));
    expect(mockWorld().playDeveloper.canManageUsers).toBe(false);
    await mockSetUserManagementAction(idle, form({ store: 'apple', enabled: 'true' }));
    expect(mockWorld().appleTeam.canManageUsers).toBe(true);
  });

  it('validates input', async () => {
    const admin = insertAdmin(database);
    jar[sessionCookieName()] = createSession(admin.id).token;
    expect(await mockSetUserManagementAction(idle, form({ store: 'nope', enabled: 'true' }))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(await mockSetUserManagementAction(idle, form({ store: 'apple', enabled: 'maybe' }))).toMatchObject({ ok: false });
  });

  it('is a 404 in live mode, even for an admin', async () => {
    const admin = insertAdmin(database);
    jar[sessionCookieName()] = createSession(admin.id).token;
    process.env.STORE_MODE = 'live';
    resetRuntime({ db: database });
    try {
      expect(await digestOf(mockSetUserManagementAction(idle, form({ store: 'apple', enabled: 'false' })))).toContain('NEXT_HTTP_ERROR_FALLBACK;404');
    } finally {
      process.env.STORE_MODE = 'mock';
    }
  });
});
