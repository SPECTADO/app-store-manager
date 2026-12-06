import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAccountRow, StoreAppRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';
import { registry } from '@/lib/stores/registry';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { createMockWorld, injectFault, mockWorld } from '@/lib/stores/mock/world';
import { refreshApp } from '@/lib/sync/sync-app';
import { insertAdmin, insertMember } from '@/test/actors';
import { aBuild } from '@/test/builders';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';
import { NOW_IN_USE, expireAppleBuilds, getAppleBuilds, getPlayBuilds } from './builds';

const T = FIXTURE_IDS.apple.tickets;

let database: AppDb;
let admin: Actor;
let member: Actor;
let app: StoreAppRow;
let account: StoreAccountRow;
let gApp: StoreAppRow;

beforeEach(async () => {
  database = createTestDb();
  createMockWorld(undefined, { clock: createFakeClock().now });
  admin = insertAdmin(database);
  member = insertMember(database);
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  account = database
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
    .returning()
    .get();
  const product = database.insert(products).values({ name: 'Tickets' }).returning().get();
  app = database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store: 'apple', storeRef: T, name: 'Acme Tickets' })
    .returning()
    .get();
  await refreshApp(app.id, 'schedule');
});

const world = () => {
  const a = mockWorld().apple[T];
  if (!a) throw new Error('fixture app missing');
  return a;
};
const auditRows = () => database.select().from(auditLog).all();
const buildOf = (id: string) => {
  const b = world().builds.find((x) => x.id === id);
  if (!b) throw new Error(`fixture build ${id} missing`);
  return b;
};
/** 418 (internal-only, valid) with no group use at all: a freely expirable build. */
function makeFree(id = 'b-t-418') {
  const team = world().groups.find((g) => g.id === 'bg-t-team');
  if (team) team.hasAccessToAllBuilds = false;
  buildOf(id).groupIds = [];
}
const calls = () => mockWorld().calls.filter((c) => c.op === 'expireBuild').length;
const expire = (ids: string[], inUse: string[] = [], actor: Actor = admin, confirm = `expire ${ids.length}`) =>
  expireAppleBuilds(actor, { storeAppId: app.id, buildIds: ids, confirmInUseIds: inUse, confirm });

describe('getAppleBuilds', () => {
  it('reads inventory and release context and marks protection', async () => {
    const { rows, truncated } = await getAppleBuilds(app.id);
    expect(truncated).toBe(false);
    const by = (id: string) => rows.find((r) => r.build.id === id);
    expect(by('b-t-400')?.expire.refusal).toBe('live_version');
    expect(by('b-t-360')?.expire.refusal).toBe('already_expired');
    expect(by('b-t-430')?.expire.refusal).toBe('not_processed');
    expect(by('b-t-420')?.expire.confirmReasons.length).toBeGreaterThan(0);
  });

  it('marks a live build that only the release context knows about', async () => {
    const store = registry.apple(account);
    const real = await store.listBuilds(T);
    vi.spyOn(store, 'listBuilds').mockResolvedValue({
      ...real,
      builds: real.builds.map((b) => ({ ...b, storeVersion: null })),
    });
    const { rows } = await getAppleBuilds(app.id);
    expect(rows.find((r) => r.build.id === 'b-t-400')?.expire.refusal).toBe('live_version');
  });
});

describe('expireAppleBuilds: preconditions', () => {
  it('refuses a member without touching the store or the audit log', async () => {
    const spy = vi.spyOn(registry.apple(account), 'expireBuild');
    makeFree();
    await expect(expire(['b-t-418'], [], member)).rejects.toThrow(/Administrators only/);
    expect(spy).not.toHaveBeenCalled();
    expect(auditRows()).toHaveLength(0);
  });

  it('checks the count, the token and the confirmInUse subset', async () => {
    await expect(expire([])).rejects.toBeInstanceOf(GuardError);
    await expect(expire(Array.from({ length: 51 }, (_, i) => `b-${i}`))).rejects.toThrow(/1 to 50/);
    await expect(expire(['b-t-418'], [], admin, 'expire 2')).rejects.toThrow(/Type expire 1/);
    await expect(expire(['b-t-418'], ['b-t-420'])).rejects.toThrow(/among the selected/);
    await expect(expire(['b-t-418', 'b-t-418'])).rejects.toThrow(/twice/);
    expect(auditRows()).toHaveLength(0);
  });
});

describe('expireAppleBuilds: guard rows', () => {
  async function refusal(id: string): Promise<string> {
    const [r] = await expire([id]);
    expect(r?.status).toBe('refused');
    expect(calls()).toBe(0);
    return r && r.status === 'refused' ? r.message : '';
  }

  it('expires a free build, one audit row with the params', async () => {
    makeFree();
    const [r] = await expire(['b-t-418']);
    expect(r).toMatchObject({ item: 'b-t-418', status: 'ok' });
    expect(buildOf('b-t-418').expired).toBe(true);
    const rows = auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'apple.build.expire', outcome: 'ok', userId: admin.id });
    expect(rows[0]?.params).toEqual({ buildId: 'b-t-418', version: '3.3.1', buildNumber: '418', groups: 0, confirmedInUse: false });
  });

  it('refuses already expired, processing and invalid builds', async () => {
    expect(await refusal('b-t-360')).toBe('Already expired');
    expect(await refusal('b-t-430')).toMatch(/Only processed/);
    expect(await refusal('b-t-355')).toMatch(/Only processed/);
  });

  it('refuses the build of the live version', async () => {
    expect(await refusal('b-t-400')).toMatch(/live version 3\.2\.0/);
  });

  it('refuses a live build that only the release context protects', async () => {
    const store = registry.apple(account);
    const real = await store.listBuilds(T);
    vi.spyOn(store, 'listBuilds').mockResolvedValue({ ...real, builds: real.builds.map((b) => ({ ...b, storeVersion: null })) });
    expect(await refusal('b-t-400')).toMatch(/live version/);
  });

  it('refuses a build of a version in an unknown state', async () => {
    const v = world().versions.find((x) => x.id === 'asv-t-331');
    if (!v) throw new Error('fixture version missing');
    v.state = 'PENDING_CONTRACT';
    expect(await refusal('b-t-420')).toMatch(/PENDING_CONTRACT/);
  });

  it('refuses a build of a version in store review', async () => {
    const v = world().versions.find((x) => x.id === 'asv-t-331');
    if (!v) throw new Error('fixture version missing');
    v.state = 'WAITING_FOR_REVIEW';
    expect(await refusal('b-t-420')).toMatch(/App Store review/);
  });

  it('refuses a build in beta review', async () => {
    makeFree();
    const b = buildOf('b-t-418');
    b.externalState = 'IN_BETA_REVIEW';
    b.betaReview = { state: 'IN_REVIEW', submittedDate: b.uploadedDate };
    expect(await refusal('b-t-418')).toMatch(/Beta App Review/);
  });

  it('refuses the previous version build while the phased release is active', async () => {
    world().builds.push(aBuild({ id: 'b-t-380', number: '380', marketingVersion: '3.1.4', externalState: null, internalState: 'IN_BETA_TESTING' }));
    expect(await refusal('b-t-380')).toMatch(/phased release/);
  });

  it('refuses an unknown id and, on a truncated inventory, a missing id', async () => {
    expect(await refusal('nope')).toBe('Build not found');
    const store = registry.apple(account);
    const real = await store.listBuilds(T);
    vi.spyOn(store, 'listBuilds').mockResolvedValue({ ...real, builds: real.builds.filter((b) => b.id !== 'b-t-420'), truncated: true });
    const [r] = await expire(['b-t-420'], ['b-t-420']);
    expect(r).toMatchObject({ status: 'refused', message: 'Build not found' });
  });
});

describe('expireAppleBuilds: builds in use', () => {
  it('refuses an in-use build that is not in confirmInUseIds', async () => {
    const [r] = await expire(['b-t-415']);
    expect(r).toMatchObject({ status: 'refused', message: NOW_IN_USE });
    expect(buildOf('b-t-415').expired).toBe(false);
  });

  it('expires an in-use build once confirmed and audits confirmedInUse and the group count', async () => {
    const [r] = await expire(['b-t-415'], ['b-t-415']);
    expect(r?.status).toBe('ok');
    expect(buildOf('b-t-415').expired).toBe(true);
    expect(auditRows().at(-1)?.params).toMatchObject({ buildId: 'b-t-415', groups: 3, confirmedInUse: true });
  });

  it('a build that became in use after the page was rendered is refused while its siblings still expire', async () => {
    makeFree();
    buildOf('b-t-418').groupIds = ['bg-t-qa'];
    const results = await expire(['b-t-418', 'b-t-415'], ['b-t-415']);
    expect(results.map((r) => r.status)).toEqual(['refused', 'ok']);
  });

  it('writes one audit row per build, refused ones as kind guard', async () => {
    makeFree();
    await expire(['b-t-418', 'b-t-400', 'b-t-360']);
    const rows = auditRows();
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.outcome)).toEqual(['ok', 'error', 'error']);
    expect(rows.slice(1).every((r) => r.errorKind === 'guard')).toBe(true);
  });
});

describe('expireAppleBuilds: store failures', () => {
  it('stops the batch on a permission failure: the rest is skipped and not audited', async () => {
    makeFree();
    const second = aBuild({ id: 'b-t-extra', number: '999', marketingVersion: '3.9.0', groupIds: [], externalState: null, audience: 'INTERNAL_ONLY' });
    world().builds.push(second);
    injectFault(mockWorld(), { op: 'expireBuild', kind: 'permission' });
    const results = await expire(['b-t-418', 'b-t-extra']);
    expect(results[0]).toMatchObject({ status: 'error', kind: 'permission' });
    expect(results[1]).toMatchObject({ status: 'skipped' });
    expect(auditRows()).toHaveLength(1);
    expect(auditRows()[0]).toMatchObject({ outcome: 'error', errorKind: 'permission' });
  });

  it('a missing app is refused as a whole', async () => {
    await expect(expireAppleBuilds(admin, { storeAppId: 'nope', buildIds: ['x'], confirmInUseIds: [], confirm: 'expire 1' })).rejects.toThrow(/not found/);
  });
});

describe('getPlayBuilds', () => {
  it('lists bundles and APKs with their tracks', async () => {
    const creds = mockCredentials();
    const id = crypto.randomUUID();
    const gAccount = database
      .insert(storeAccounts)
      .values({
        id,
        store: 'google',
        label: 'Play',
        keyIdentity: creds.google.clientEmail,
        secretEnc: encryptSecret(creds.google.serviceAccountJson, accountSecretAad(id)),
        secretUpdatedAt: new Date(),
      })
      .returning()
      .get();
    const product = database.insert(products).values({ name: 'Tickets Play' }).returning().get();
    gApp = database
      .insert(storeApps)
      .values({ productId: product.id, storeAccountId: gAccount.id, store: 'google', storeRef: FIXTURE_IDS.google.tickets, name: 'Tickets' })
      .returning()
      .get();
    await refreshApp(gApp.id, 'schedule');
    const rows = await getPlayBuilds(gApp.id);
    expect(rows.map((r) => r.versionCode)).toContain('336');
    expect(rows.find((r) => r.versionCode === '300')?.type).toBe('apk');
    expect(rows.find((r) => r.versionCode === '331')?.tracks.length).toBeGreaterThan(0);
    await expect(getPlayBuilds(app.id)).rejects.toThrow(/not a Google Play app/);
  });
});
