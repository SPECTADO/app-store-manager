import { beforeEach, describe, expect, it, vi } from 'vitest';
import { products, storeApps } from '@/db/schema';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import type { AppDb } from '@/lib/db';
import { createAppleAccount, createGoogleAccount } from '@/lib/services/accounts';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { mockAppleCredentials, mockGoogleCredentials } from '@/lib/stores/mock/credentials';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import ProductSettingsPage from './[productId]/settings/page';
import NewProductPage from './new/page';
import {
  createProductAction,
  deleteProductAction,
  linkAppleAppAction,
  linkGoogleAppAction,
  setManagedPublishingAction,
  unlinkStoreAppAction,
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
let appleId: string;
let googleId: string;
beforeEach(async () => {
  jar = {};
  database = createTestDb();
  const admin = insertAdmin(database);
  jar[sessionCookieName()] = createSession(admin.id).token;
  appleId = (await createAppleAccount(admin, { label: 'Apple', ...mockAppleCredentials() })).id;
  googleId = (await createGoogleAccount(admin, { label: 'Play', secret: mockGoogleCredentials() })).id;
});

async function newProduct(name = 'Tickets'): Promise<string> {
  const url = await redirectOf(createProductAction(idle, form({ name })));
  return url.split('/')[2] ?? '';
}

describe('product actions', () => {
  it('redirect members to /?denied=admin', async () => {
    jar[sessionCookieName()] = createSession(insertMember(database).id).token;
    expect(await redirectOf(createProductAction(idle, form({ name: 'x' })))).toBe('/?denied=admin');
    expect(await redirectOf(setManagedPublishingAction(idle, form({ storeAppId: 'x', value: 'on' })))).toBe('/?denied=admin');
    expect(await redirectOf(NewProductPage())).toBe('/?denied=admin');
    expect(await redirectOf(ProductSettingsPage({ params: Promise.resolve({ productId: 'x' }), searchParams: Promise.resolve({}) }))).toBe('/?denied=admin');
  });

  it('creates a product and goes to its settings; rejects an empty name', async () => {
    expect(await newProduct()).toMatch(/^[\w-]+$/);
    expect(await createProductAction(idle, form({ name: '  ' }))).toMatchObject({ ok: false, error: { kind: 'validation' } });
  });

  it('links, sets managed publishing, unlinks', async () => {
    const productId = await newProduct();
    expect(await linkAppleAppAction(idle, form({ productId, accountId: appleId, appId: FIXTURE_IDS.apple.tickets }))).toMatchObject({ ok: true });
    const bad = await linkGoogleAppAction(idle, form({ productId, accountId: googleId, packageName: 'nodots', label: '' }));
    expect(bad).toMatchObject({ ok: false, error: { kind: 'validation', fieldErrors: { packageName: expect.any(Array) } } });
    expect(await linkGoogleAppAction(idle, form({ productId, accountId: googleId, packageName: FIXTURE_IDS.google.tickets, label: 'T' }))).toMatchObject({ ok: true });
    const google = database.select().from(storeApps).all().find((a) => a.store === 'google');
    expect(await setManagedPublishingAction(idle, form({ storeAppId: google?.id ?? '', value: 'on' }))).toMatchObject({ ok: true });
    expect(await setManagedPublishingAction(idle, form({ storeAppId: google?.id ?? '', value: 'maybe' }))).toMatchObject({ ok: false });
    expect(await unlinkStoreAppAction(idle, form({ storeAppId: google?.id ?? '' }))).toMatchObject({ ok: true });
    expect(database.select().from(storeApps).all()).toHaveLength(1);
  });

  it('delete is C2: the typed name is checked server-side', async () => {
    const productId = await newProduct('Acme Tickets');
    expect(await deleteProductAction(idle, form({ productId, confirm: 'acme tickets' }))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(database.select().from(products).all()).toHaveLength(1);
    expect(await redirectOf(deleteProductAction(idle, form({ productId, confirm: 'Acme Tickets' })))).toBe('/');
    expect(database.select().from(products).all()).toHaveLength(0);
  });
});

describe('settings page', () => {
  it('renders for an admin, loads apps for ?appleAccount and leaks no secret', async () => {
    const productId = await newProduct();
    const tree = await ProductSettingsPage({ params: Promise.resolve({ productId }), searchParams: Promise.resolve({ appleAccount: appleId }) });
    const seen = new WeakSet<object>();
    const json = JSON.stringify(tree, (_k, v: unknown) => {
      if (typeof v === 'function') return undefined;
      if (typeof v === 'object' && v !== null) {
        if (seen.has(v)) return undefined;
        seen.add(v);
      }
      return v;
    });
    expect(json).toContain('Acme Tickets');
    for (const needle of ['secretEnc', 'PRIVATE KEY', 'private_key']) expect(json).not.toContain(needle);
  });

  it('404s for an unknown product', async () => {
    const r = await ProductSettingsPage({ params: Promise.resolve({ productId: 'nope' }), searchParams: Promise.resolve({}) }).catch((e: unknown) => e);
    expect(String((r as { digest?: string }).digest)).toContain('NEXT_HTTP_ERROR_FALLBACK;404');
  });
});
