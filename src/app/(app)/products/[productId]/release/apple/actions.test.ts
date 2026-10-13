import { asc } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAppRow } from '@/db/schema';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS, seedFixture } from '@/lib/stores/mock/fixture';
import { createMockWorld } from '@/lib/stores/mock/world';
import { insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { releaseAppleVersionAction, saveAppleDraftAction, setApplePhasedStateAction, submitAppleReviewAction } from './actions';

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

function addAppleApp(ref: string): StoreAppRow {
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  database
    .insert(storeAccounts)
    .values({
      id,
      store: 'apple',
      label: `apple ${ref}`,
      keyIdentity: `${creds.apple.keyId}-${id.slice(0, 8)}`,
      issuerId: creds.apple.issuerId,
      secretEnc: encryptSecret(JSON.stringify({ p8: creds.apple.p8 }), accountSecretAad(id)),
      secretUpdatedAt: new Date(),
    })
    .run();
  const product = database.insert(products).values({ name: ref }).returning().get();
  return database.insert(storeApps).values({ productId: product.id, storeAccountId: id, store: 'apple', storeRef: ref, name: ref }).returning().get();
}

beforeEach(() => {
  jar = {};
  database = createTestDb();
  createMockWorld(seedFixture(), { clock: createFakeClock().now });
  jar[sessionCookieName()] = createSession(insertMember(database).id).token;
});

describe('Apple release actions', () => {
  it('anonymous callers are redirected to /login before anything runs', async () => {
    jar = {};
    const app = addAppleApp(FIXTURE_IDS.apple.scanner);
    expect(await redirectOf(releaseAppleVersionAction(idle, form({ storeAppId: app.id, versionId: 'asv-s-190', confirm: '1.9.0' })))).toBe('/login');
    expect(database.select().from(auditLog).all()).toHaveLength(0);
  });

  it('saveDraft validates the version string and the What’s New length', async () => {
    const app = addAppleApp(FIXTURE_IDS.apple.tickets);
    const bad = await saveAppleDraftAction(idle, form({ storeAppId: app.id, versionString: 'v3', releaseType: 'MANUAL', whatsNew: 'x'.repeat(4001) }));
    expect(bad).toMatchObject({ ok: false, error: { kind: 'validation', fieldErrors: { versionString: expect.any(Array), whatsNew: expect.any(Array) } } });
    const ok = await saveAppleDraftAction(
      idle,
      form({ storeAppId: app.id, versionString: '3.3.1', releaseType: 'MANUAL', buildId: 'b-t-420', whatsNew: 'Fixes', phased: 'on' }),
    );
    expect(ok).toEqual({ ok: true, message: "Draft saved (setWhatsNew, enablePhasedRelease). What's New copied to 2 locales: en-US, cs" });
  });

  it('release (C2): a crafted POST without the typed version is refused; the right token releases', async () => {
    const app = addAppleApp(FIXTURE_IDS.apple.scanner);
    const noToken = await releaseAppleVersionAction(idle, form({ storeAppId: app.id, versionId: 'asv-s-190' }));
    expect(noToken).toMatchObject({ ok: false, error: { kind: 'guard', message: 'Type "1.9.0" exactly to confirm' } });
    const ok = await releaseAppleVersionAction(idle, form({ storeAppId: app.id, versionId: 'asv-s-190', confirm: '1.9.0' }));
    expect(ok.ok).toBe(true);
    const rows = database.select().from(auditLog).orderBy(asc(auditLog.id)).all();
    expect(rows.map((r) => [r.action, r.outcome, r.errorKind])).toEqual([
      ['apple.release.release', 'error', 'guard'],
      ['apple.release.release', 'ok', null],
    ]);
  });

  it('store errors and stage refusals come back as ActionResult errors', async () => {
    const app = addAppleApp(FIXTURE_IDS.apple.wallet);
    const r = await submitAppleReviewAction(idle, form({ storeAppId: app.id, versionId: 'asv-w-200' }));
    expect(r).toMatchObject({ ok: false, error: { kind: 'guard', message: expect.stringContaining('Resolve the rejected items') } });
    const bad = await setApplePhasedStateAction(idle, form({ storeAppId: app.id, phasedId: 'x', state: 'STOPPED' }));
    expect(bad).toMatchObject({ ok: false, error: { kind: 'validation' } });
  });
});
