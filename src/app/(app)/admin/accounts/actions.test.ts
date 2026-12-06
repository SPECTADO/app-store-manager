import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, storeAccounts } from '@/db/schema';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import type { AppDb } from '@/lib/db';
import { runtime } from '@/lib/runtime';
import { mockAppleCredentials, mockGoogleCredentials } from '@/lib/stores/mock/credentials';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import AccountDetailPage from './[accountId]/page';
import AccountsPage from './page';
import NewAccountPage from './new/page';
import {
  createAppleAccountAction,
  createGoogleAccountAction,
  deleteAccountAction,
  mockCredentialsAction,
  renameAccountAction,
  replaceSecretAction,
  setBucketIdAction,
  setDeveloperIdAction,
  testConnectionAction,
} from './actions';

const idle = { ok: true as const, message: '' };
const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return ((e as { digest?: string }).digest ?? '').split(';')[2] ?? '';
  }
  return '';
}

let database: AppDb;
beforeEach(() => {
  jar = {};
  database = createTestDb();
  jar[sessionCookieName()] = createSession(insertAdmin(database).id).token;
});

async function createApple(label = 'Acme') {
  const c = mockAppleCredentials();
  const url = await redirectOf(createAppleAccountAction(idle, form({ label, issuerId: c.issuerId, keyId: c.keyId, p8: c.p8 })));
  return { url, id: url.split('/').pop() ?? '', creds: c };
}

describe('account actions', () => {
  it('redirect members to /?denied=admin', async () => {
    jar[sessionCookieName()] = createSession(insertMember(database).id).token;
    expect(await redirectOf(createAppleAccountAction(idle, form({})))).toBe('/?denied=admin');
    expect(await redirectOf(deleteAccountAction(idle, form({ accountId: 'x', confirm: 'x' })))).toBe('/?denied=admin');
    expect(await redirectOf(testConnectionAction(idle, form({ accountId: 'x' })))).toBe('/?denied=admin');
    expect(await redirectOf(replaceSecretAction(idle, form({ accountId: 'x' })))).toBe('/?denied=admin');
    expect(await redirectOf(renameAccountAction(idle, form({ accountId: 'x', label: 'y' })))).toBe('/?denied=admin');
    expect(await redirectOf(NewAccountPage({ searchParams: Promise.resolve({}) }))).toBe('/?denied=admin');
    expect(await redirectOf(AccountsPage())).toBe('/?denied=admin');
  });

  it('creates an Apple account and redirects to its detail page; bad input gives field errors', async () => {
    const { url } = await createApple();
    expect(url).toMatch(/^\/admin\/accounts\/[\w-]+$/);
    const bad = await createAppleAccountAction(idle, form({ label: '', issuerId: 'x', keyId: 'y', p8: 'z' }));
    expect(bad).toMatchObject({ ok: false, error: { kind: 'validation', fieldErrors: { label: expect.any(Array), issuerId: expect.any(Array) } } });
  });

  it('shows a store error verbatim and stores nothing when the test fails', async () => {
    const c = mockAppleCredentials();
    const r = await createAppleAccountAction(idle, form({ label: 'Bad', issuerId: c.issuerId, keyId: 'MOCKBAD000', p8: c.p8 }));
    expect(r).toMatchObject({ ok: false, error: { kind: 'auth' } });
    expect(database.select().from(storeAccounts).all()).toHaveLength(0);
  });

  it('creates a Google account from pasted JSON', async () => {
    const g = mockGoogleCredentials();
    expect(await redirectOf(createGoogleAccountAction(idle, form({ label: 'Play', secret: g.serviceAccountJson })))).toMatch(/^\/admin\/accounts\//);
    expect(await createGoogleAccountAction(idle, form({ label: 'P2', secret: '{' }))).toMatchObject({ ok: false });
  });

  it('replace requires the same team; the Key ID may rotate', async () => {
    const { id, creds } = await createApple();
    const other = mockAppleCredentials();
    const refused = await replaceSecretAction(idle, form({ accountId: id, issuerId: other.issuerId, keyId: creds.keyId, p8: other.p8 }));
    expect(refused).toMatchObject({ ok: false, error: { kind: 'guard' } });
    const ok = await replaceSecretAction(idle, form({ accountId: id, issuerId: creds.issuerId, keyId: 'ADMINKEY01', p8: other.p8 }));
    expect(ok.ok).toBe(true);
    expect(database.select().from(storeAccounts).get()?.keyIdentity).toBe('ADMINKEY01');
  });

  it('delete is C2: the typed label is checked server-side', async () => {
    const { id } = await createApple('Acme Team');
    const wrong = await deleteAccountAction(idle, form({ accountId: id, confirm: 'acme team' }));
    expect(wrong).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(database.select().from(storeAccounts).all()).toHaveLength(1);
    expect(await redirectOf(deleteAccountAction(idle, form({ accountId: id, confirm: 'Acme Team' })))).toBe('/admin/accounts');
    expect(database.select().from(storeAccounts).all()).toHaveLength(0);
    expect(database.select().from(auditLog).all().some((a) => a.action === 'account.delete' && a.outcome === 'ok')).toBe(true);
  });

  it('mock fill works in mock mode and is refused in live mode', async () => {
    expect(await mockCredentialsAction()).toMatchObject({ ok: true });
    process.env.STORE_MODE = 'live';
    runtime().env = null;
    try {
      expect(await mockCredentialsAction()).toMatchObject({ ok: false });
    } finally {
      process.env.STORE_MODE = 'mock';
      runtime().env = null;
    }
  });
});

describe('page props carry no secret (security.md §2)', () => {
  it('list, new and both detail pages (Apple and Google)', async () => {
    const { id: appleId, creds } = await createApple();
    const g = mockGoogleCredentials();
    const googleUrl = await redirectOf(createGoogleAccountAction(idle, form({ label: 'Play', secret: g.serviceAccountJson })));
    expect(googleUrl).toMatch(/^\/admin\/accounts\/[\w-]+$/);
    const googleId = googleUrl.split('/').pop() ?? '';
    const secretEncOf = (id: string) => {
      const enc = database.select({ secretEnc: storeAccounts.secretEnc }).from(storeAccounts).where(eq(storeAccounts.id, id)).get()?.secretEnc;
      expect(enc, `account ${id} has a stored secret`).toBeTruthy();
      return enc ?? 'unreachable';
    };
    const googleKey = (JSON.parse(g.serviceAccountJson) as { private_key: string; private_key_id: string });
    const trees = [
      await AccountsPage(),
      await NewAccountPage({ searchParams: Promise.resolve({ store: 'google' }) }),
      await AccountDetailPage({ params: Promise.resolve({ accountId: appleId }) }),
      await AccountDetailPage({ params: Promise.resolve({ accountId: googleId }) }),
    ];
    const seen = new WeakSet<object>();
    const json = JSON.stringify(trees, (_k, v: unknown) => {
      if (typeof v === 'function') return undefined;
      if (typeof v === 'object' && v !== null) {
        if (seen.has(v)) return undefined;
        seen.add(v);
      }
      return v;
    });
    // The Google detail page really rendered that account (guards against a silently empty tree).
    expect(json).toContain(googleId);
    const needles = [
      'secretEnc',
      'secret_enc',
      'serviceAccountJson',
      'PRIVATE KEY',
      'private_key',
      secretEncOf(appleId),
      secretEncOf(googleId),
      creds.p8.slice(40, 80),
      googleKey.private_key.slice(40, 80),
      googleKey.private_key_id,
    ];
    for (const needle of needles) expect(json).not.toContain(needle);
  });
});

describe('Play statistics bucket actions (stats.md §6)', () => {
  it('Google create accepts an optional bucket (gs:// URI normalised) and rejects a bad one', async () => {
    const g = mockGoogleCredentials();
    const bad = await createGoogleAccountAction(idle, form({ label: 'Play', secret: g.serviceAccountJson, gcsBucketId: 'my-bucket' }));
    expect(bad).toMatchObject({ ok: false, error: { kind: 'validation', fieldErrors: { gcsBucketId: expect.any(Array) } } });
    const url = await redirectOf(
      createGoogleAccountAction(idle, form({ label: 'Play', secret: g.serviceAccountJson, gcsBucketId: 'gs://pubsite_prod_rev_12/stats' })),
    );
    const id = url.split('/').pop() ?? '';
    expect(database.select().from(storeAccounts).where(eq(storeAccounts.id, id)).get()?.gcsBucketId).toBe('pubsite_prod_rev_12');
  });

  it('setBucketIdAction: admin only, validated, audited, empty clears', async () => {
    const g = mockGoogleCredentials();
    const url = await redirectOf(createGoogleAccountAction(idle, form({ label: 'Play', secret: g.serviceAccountJson })));
    const id = url.split('/').pop() ?? '';
    expect(await setBucketIdAction(idle, form({ accountId: id, gcsBucketId: 'gs://pubsite_prod_rev_99/' }))).toEqual({
      ok: true,
      message: 'Bucket saved: pubsite_prod_rev_99',
    });
    expect(await setBucketIdAction(idle, form({ accountId: id, gcsBucketId: 'pubsite_prod_rev_x' }))).toMatchObject({
      ok: false,
      error: { kind: 'validation', fieldErrors: { gcsBucketId: expect.any(Array) } },
    });
    expect(await setBucketIdAction(idle, form({ accountId: id, gcsBucketId: '' }))).toEqual({ ok: true, message: 'Bucket cleared' });
    expect(database.select().from(auditLog).all().filter((a) => a.action === 'account.bucket_set').map((a) => a.params)).toEqual([
      { from: null, to: 'pubsite_prod_rev_99' },
      { from: 'pubsite_prod_rev_99', to: null },
    ]);
    const { id: appleId } = await createApple();
    expect(await setBucketIdAction(idle, form({ accountId: appleId, gcsBucketId: 'pubsite_prod_rev_1' }))).toMatchObject({
      ok: false,
      error: { kind: 'guard', message: 'Only Google accounts have a Cloud Storage bucket' },
    });
    jar[sessionCookieName()] = createSession(insertMember(database).id).token;
    expect(await redirectOf(setBucketIdAction(idle, form({ accountId: id, gcsBucketId: 'pubsite_prod_rev_1' })))).toBe('/?denied=admin');
  });
});

describe('Developer ID actions (design v2-rework §4.8)', () => {
  it('Google create accepts an optional Developer ID and rejects a bad one', async () => {
    const g = mockGoogleCredentials();
    const bad = await createGoogleAccountAction(idle, form({ label: 'Play', secret: g.serviceAccountJson, developerId: '12' }));
    expect(bad).toMatchObject({ ok: false, error: { kind: 'validation', fieldErrors: { developerId: expect.any(Array) } } });
    const url = await redirectOf(createGoogleAccountAction(idle, form({ label: 'Play', secret: g.serviceAccountJson, developerId: '123456' })));
    const id = url.split('/').pop() ?? '';
    expect(database.select().from(storeAccounts).where(eq(storeAccounts.id, id)).get()?.developerId).toBe('123456');
  });

  it('setDeveloperIdAction: validated, audited, empty clears, Apple refused, members redirected', async () => {
    const g = mockGoogleCredentials();
    const url = await redirectOf(createGoogleAccountAction(idle, form({ label: 'Play', secret: g.serviceAccountJson })));
    const id = url.split('/').pop() ?? '';
    expect(await setDeveloperIdAction(idle, form({ accountId: id, developerId: '4976000000000000001' }))).toEqual({
      ok: true,
      message: 'Developer ID saved: 4976000000000000001',
    });
    expect(await setDeveloperIdAction(idle, form({ accountId: id, developerId: '12ab' }))).toMatchObject({
      ok: false,
      error: { kind: 'validation', fieldErrors: { developerId: expect.any(Array) } },
    });
    expect(await setDeveloperIdAction(idle, form({ accountId: id, developerId: '' }))).toEqual({ ok: true, message: 'Developer ID cleared' });
    expect(database.select().from(auditLog).all().filter((a) => a.action === 'account.developer_id_set').map((a) => a.params)).toEqual([
      { from: null, to: '4976000000000000001' },
      { from: '4976000000000000001', to: null },
    ]);
    const { id: appleId } = await createApple();
    expect(await setDeveloperIdAction(idle, form({ accountId: appleId, developerId: '12345' }))).toMatchObject({
      ok: false,
      error: { kind: 'guard', message: 'Only Google accounts have a Developer ID' },
    });
    jar[sessionCookieName()] = createSession(insertMember(database).id).token;
    expect(await redirectOf(setDeveloperIdAction(idle, form({ accountId: id, developerId: '12345' })))).toBe('/?denied=admin');
  });
});
