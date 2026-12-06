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

import { releaseAppleVersionAction, sendAppleBuildAction, setApplePhasedStateAction } from './actions';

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

describe('Apple production actions', () => {
  it('anonymous callers are redirected to /login before anything runs', async () => {
    jar = {};
    const app = addAppleApp(FIXTURE_IDS.apple.tickets);
    expect(await redirectOf(sendAppleBuildAction(idle, form({ storeAppId: app.id, buildId: 'b-t-420', releaseType: 'MANUAL' })))).toBe('/login');
    expect(database.select().from(auditLog).all()).toHaveLength(0);
  });

  it('send validates the input with zod: no version string is read, the release type and ids are checked', async () => {
    const app = addAppleApp(FIXTURE_IDS.apple.tickets);
    const bad = await sendAppleBuildAction(idle, form({ storeAppId: app.id, buildId: '', releaseType: 'SOON', whatsNew: 'x'.repeat(4001) }));
    expect(bad).toMatchObject({
      ok: false,
      error: { kind: 'validation', fieldErrors: { buildId: expect.any(Array), releaseType: expect.any(Array), whatsNew: expect.any(Array) } },
    });
    expect(database.select().from(auditLog).all()).toHaveLength(0);
  });

  it('send: one audited send; an input versionString is ignored (the build decides)', async () => {
    const app = addAppleApp(FIXTURE_IDS.apple.tickets);
    const r = await sendAppleBuildAction(idle, form({ storeAppId: app.id, buildId: 'b-t-420', releaseType: 'MANUAL', phased: 'true', versionString: '9.9.9' }));
    expect(r).toEqual({ ok: true, message: 'Sent to review' });
    const rows = database.select().from(auditLog).orderBy(asc(auditLog.id)).all();
    expect(rows.map((x) => [x.action, x.outcome])).toEqual([['apple.release.send', 'ok']]);
    expect(rows[0]?.params).toMatchObject({ versionString: '3.3.1', buildId: 'b-t-420', phased: true, steps: ['enablePhasedRelease', 'submit'] });
  });

  it('send: a stage or build refusal comes back as a guard result, with nothing written', async () => {
    const app = addAppleApp(FIXTURE_IDS.apple.scanner);
    const r = await sendAppleBuildAction(idle, form({ storeAppId: app.id, buildId: 'b-s-1', releaseType: 'MANUAL' }));
    expect(r).toMatchObject({ ok: false, error: { kind: 'guard', message: expect.stringContaining('approved: release it first') } });
    const t = addAppleApp(FIXTURE_IDS.apple.tickets);
    const r2 = await sendAppleBuildAction(idle, form({ storeAppId: t.id, buildId: 'b-t-400', releaseType: 'MANUAL' }));
    expect(r2).toMatchObject({ ok: false, error: { kind: 'guard', message: expect.stringContaining('Used by version 3.2.0') } });
    expect(database.select().from(auditLog).all().map((x) => x.errorKind)).toEqual(['guard', 'guard']);
  });

  it('release (C2): a crafted POST without the typed version is refused; the right token releases', async () => {
    const app = addAppleApp(FIXTURE_IDS.apple.scanner);
    const noToken = await releaseAppleVersionAction(idle, form({ storeAppId: app.id, versionId: 'asv-s-190' }));
    expect(noToken).toMatchObject({ ok: false, error: { kind: 'guard', message: 'Type "1.9.0" exactly to confirm' } });
    expect((await releaseAppleVersionAction(idle, form({ storeAppId: app.id, versionId: 'asv-s-190', confirm: '1.9.0' }))).ok).toBe(true);
  });

  it('phased state is validated', async () => {
    const app = addAppleApp(FIXTURE_IDS.apple.wallet);
    const bad = await setApplePhasedStateAction(idle, form({ storeAppId: app.id, phasedId: 'x', state: 'STOPPED' }));
    expect(bad).toMatchObject({ ok: false, error: { kind: 'validation' } });
  });
});
