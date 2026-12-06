import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAppRow } from '@/db/schema';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS, seedFixture } from '@/lib/stores/mock/fixture';
import { createMockWorld, mockWorld } from '@/lib/stores/mock/world';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { expireBuildsAction } from './actions';

const idle = { ok: true as const, message: '' };
function form(o: { storeAppId: string; buildIds?: string[]; confirmInUseIds?: string[]; confirm?: string }): FormData {
  const f = new FormData();
  f.set('storeAppId', o.storeAppId);
  for (const b of o.buildIds ?? []) f.append('buildIds', b);
  for (const b of o.confirmInUseIds ?? []) f.append('confirmInUseIds', b);
  if (o.confirm !== undefined) f.set('confirm', o.confirm);
  return f;
}
async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return ((e as { digest?: string }).digest ?? '').split(';')[2] ?? '';
  }
  return '';
}

let database: AppDb;
let app: StoreAppRow;

beforeEach(() => {
  jar = {};
  database = createTestDb();
  createMockWorld(seedFixture(), { clock: createFakeClock().now });
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  database
    .insert(storeAccounts)
    .values({
      id,
      store: 'apple',
      label: 'apple',
      keyIdentity: creds.apple.keyId,
      issuerId: creds.apple.issuerId,
      secretEnc: encryptSecret(JSON.stringify({ p8: creds.apple.p8 }), accountSecretAad(id)),
      secretUpdatedAt: new Date(),
    })
    .run();
  const product = database.insert(products).values({ name: 'Tickets' }).returning().get();
  app = database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: id, store: 'apple', storeRef: FIXTURE_IDS.apple.tickets, name: 'Tickets' })
    .returning()
    .get();
  jar[sessionCookieName()] = createSession(insertAdmin(database).id).token;
});

const rows = () => database.select().from(auditLog).all();

describe('expireBuildsAction', () => {
  it('redirects anonymous callers to /login and members to the denied page, before anything runs', async () => {
    jar = {};
    expect(await redirectOf(expireBuildsAction(idle, form({ storeAppId: app.id, buildIds: ['b-t-418'], confirm: 'expire 1' })))).toBe('/login');
    jar[sessionCookieName()] = createSession(insertMember(database).id).token;
    expect(await redirectOf(expireBuildsAction(idle, form({ storeAppId: app.id, buildIds: ['b-t-418'], confirm: 'expire 1' })))).toBe('/?denied=admin');
    expect(rows()).toHaveLength(0);
  });

  it('rejects a wrong token and a count mismatch', async () => {
    const r = await expireBuildsAction(idle, form({ storeAppId: app.id, buildIds: ['b-t-418', 'b-t-415'], confirm: 'expire 1' }));
    expect(r).toMatchObject({ ok: false, error: { kind: 'validation', message: 'Type expire 2 to confirm' } });
    expect((await expireBuildsAction(idle, form({ storeAppId: app.id, buildIds: ['b-t-418'] }))).ok).toBe(false);
    expect(rows()).toHaveLength(0);
  });

  it('accepts 1..50 ids only', async () => {
    expect((await expireBuildsAction(idle, form({ storeAppId: app.id, buildIds: [], confirm: 'expire 0' }))).ok).toBe(false);
    const many = Array.from({ length: 51 }, (_, i) => `b-${i}`);
    const r = await expireBuildsAction(idle, form({ storeAppId: app.id, buildIds: many, confirm: 'expire 51' }));
    expect(r).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(rows()).toHaveLength(0);
  });

  it('rejects confirmInUseIds outside the selection', async () => {
    const r = await expireBuildsAction(idle, form({ storeAppId: app.id, buildIds: ['b-t-418'], confirmInUseIds: ['b-t-415'], confirm: 'expire 1' }));
    expect(r.ok).toBe(false);
  });

  it('expires builds and returns one item per build', async () => {
    const team = mockWorld().apple[FIXTURE_IDS.apple.tickets]?.groups.find((g) => g.id === 'bg-t-team');
    if (team) team.hasAccessToAllBuilds = false;
    const r = await expireBuildsAction(
      idle,
      form({ storeAppId: app.id, buildIds: ['b-t-418', 'b-t-400', 'b-t-415'], confirmInUseIds: ['b-t-415'], confirm: 'expire 3' }),
    );
    expect(r).toMatchObject({ ok: true, message: '2 of 3 builds expired' });
    if (!r.ok) throw new Error('unreachable');
    expect(r.items?.map((i) => [i.label, i.status])).toEqual([
      ['b-t-418', 'ok'],
      ['b-t-400', 'refused'],
      ['b-t-415', 'ok'],
    ]);
    expect(r.items?.[1]?.message).toMatch(/live version/);
    expect(rows().filter((x) => x.action === 'apple.build.expire')).toHaveLength(3);
  });
});
