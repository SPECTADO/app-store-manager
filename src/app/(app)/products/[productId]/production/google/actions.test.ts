import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAppRow } from '@/db/schema';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS, type MockWorld, seedFixture } from '@/lib/stores/mock/fixture';
import { createMockWorld } from '@/lib/stores/mock/world';
import { insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { sendPlayBuildToProductionAction, updatePlayRolloutAction } from './actions';

async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return ((e as { digest?: string }).digest ?? '').split(';')[2] ?? '';
  }
  return '';
}

const idle = { ok: true as const, message: '' };
const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};

let database: AppDb;
let world: MockWorld;
const PKG = FIXTURE_IDS.google.tickets;

function addGoogleApp(ref: string): StoreAppRow {
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  database
    .insert(storeAccounts)
    .values({
      id,
      store: 'google',
      label: `google ${ref}`,
      keyIdentity: `${creds.google.clientEmail}-${id.slice(0, 8)}`,
      issuerId: null,
      secretEnc: encryptSecret(creds.google.serviceAccountJson, accountSecretAad(id)),
      secretUpdatedAt: new Date(),
    })
    .run();
  const product = database.insert(products).values({ name: ref }).returning().get();
  return database.insert(storeApps).values({ productId: product.id, storeAccountId: id, store: 'google', storeRef: ref, name: ref }).returning().get();
}

beforeEach(() => {
  jar = {};
  database = createTestDb();
  world = createMockWorld(seedFixture(), { clock: createFakeClock().now });
  jar[sessionCookieName()] = createSession(insertMember(database).id).token;
});

describe('Play production actions', () => {
  it('anonymous callers are redirected to /login before anything runs (both actions)', async () => {
    jar = {};
    const app = addGoogleApp(PKG);
    expect(await redirectOf(sendPlayBuildToProductionAction(idle, form({ storeAppId: app.id, versionCode: '336', mode: 'full', expectSuperseded: '330' })))).toBe('/login');
    expect(await redirectOf(updatePlayRolloutAction(idle, form({ storeAppId: app.id, versionCodes: '330', op: 'halt' })))).toBe('/login');
    expect(database.select().from(auditLog).all()).toHaveLength(0);
    expect(world.calls.filter((c) => c.op === 'promote' || c.op === 'updateRollout')).toHaveLength(0);
  });

  it('zod: an unknown mode, a bad versionCode and a bad release key are field errors, nothing reaches the store', async () => {
    const app = addGoogleApp(PKG);
    const mode = await sendPlayBuildToProductionAction(idle, form({ storeAppId: app.id, versionCode: '336', mode: 'rocket', expectSuperseded: '' }));
    expect(mode).toMatchObject({ ok: false, error: { kind: 'validation', fieldErrors: { mode: expect.any(Array) } } });
    const code = await sendPlayBuildToProductionAction(idle, form({ storeAppId: app.id, versionCode: 'abc', mode: 'full', expectSuperseded: '' }));
    expect(code).toMatchObject({ ok: false, error: { kind: 'validation', fieldErrors: { versionCode: expect.any(Array) } } });
    const key = await sendPlayBuildToProductionAction(idle, form({ storeAppId: app.id, versionCode: '336', mode: 'full', expectSuperseded: 'x;y' }));
    expect(key).toMatchObject({ ok: false, error: { kind: 'validation' } });
    const op = await updatePlayRolloutAction(idle, form({ storeAppId: app.id, versionCodes: '330', op: 'nuke' }));
    expect(op).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(database.select().from(auditLog).all()).toHaveLength(0);
  });

  it('staged mode needs a percentage; a missing build is a field error', async () => {
    const app = addGoogleApp(PKG);
    const r = await sendPlayBuildToProductionAction(idle, form({ storeAppId: app.id, versionCode: '', mode: 'staged', expectSuperseded: '330' }));
    expect(r).toMatchObject({ ok: false, error: { kind: 'validation', fieldErrors: { versionCode: expect.any(Array), percent: expect.any(Array) } } });
    expect(world.calls.filter((c) => c.op === 'promote')).toHaveLength(0);
  });

  it('superseding a release needs the package name; the build is eligible and notes go to every language', async () => {
    const app = addGoogleApp(PKG);
    const bad = await sendPlayBuildToProductionAction(idle, form({ storeAppId: app.id, versionCode: '336', mode: 'full', expectSuperseded: '330' }));
    expect(bad).toMatchObject({ ok: false, error: { kind: 'guard' } });
    const ok = await sendPlayBuildToProductionAction(
      idle,
      form({ storeAppId: app.id, versionCode: '336', notes: 'Hi', mode: 'staged', percent: '12.5', expectSuperseded: '330', confirm: PKG }),
    );
    expect(ok).toEqual({ ok: true, message: 'Release 336 sent for review (staged rollout at 12.5 %); replaced 1 pending release(s)' });
    const prod = world.google[PKG]?.tracks.find((t) => t.track === 'production')?.releases;
    expect(prod?.at(-1)).toMatchObject({ versionCodes: ['336'], status: 'inProgress', userFraction: 0.125 });
    expect(prod?.at(-1)?.releaseNotes.map((n) => n.language)).toEqual(['en-US', 'cs-CZ']);
  });

  it('a build that is not newer than the live release is refused as a guard error', async () => {
    const app = addGoogleApp(PKG);
    const r = await sendPlayBuildToProductionAction(idle, form({ storeAppId: app.id, versionCode: '300', mode: 'full', expectSuperseded: '330', confirm: PKG }));
    expect(r).toMatchObject({ ok: false, error: { kind: 'guard' } });
    expect(world.calls.filter((c) => c.op === 'promote')).toHaveLength(0);
  });

  it('rollout: set_fraction needs a percentage; complete needs the package name', async () => {
    const app = addGoogleApp(PKG);
    const noPct = await updatePlayRolloutAction(idle, form({ storeAppId: app.id, versionCodes: '330', op: 'set_fraction' }));
    expect(noPct).toMatchObject({ ok: false, error: { kind: 'validation', fieldErrors: { percent: expect.any(Array) } } });
    const set = await updatePlayRolloutAction(idle, form({ storeAppId: app.id, versionCodes: '330', op: 'set_fraction', percent: '40' }));
    expect(set).toEqual({ ok: true, message: 'Rollout percentage updated' });
    const noConfirm = await updatePlayRolloutAction(idle, form({ storeAppId: app.id, versionCodes: '330', op: 'complete' }));
    expect(noConfirm).toMatchObject({ ok: false, error: { kind: 'guard' } });
    const done = await updatePlayRolloutAction(idle, form({ storeAppId: app.id, versionCodes: '330', op: 'complete', confirm: PKG }));
    expect(done).toEqual({ ok: true, message: 'Rolled out to 100 %' });
  });
});
