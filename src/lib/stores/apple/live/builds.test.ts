import { generateKeyPairSync } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import betaGroups from '@/lib/stores/__fixtures__/apple/beta-groups.json';
import groupPatched from '@/lib/stores/__fixtures__/apple/beta-group-patched.json';
import buildExpired from '@/lib/stores/__fixtures__/apple/build-expired.json';
import inventoryGroup from '@/lib/stores/__fixtures__/apple/builds-inventory-group.json';
import inventoryPage2 from '@/lib/stores/__fixtures__/apple/builds-inventory-page2.json';
import inventory from '@/lib/stores/__fixtures__/apple/builds-inventory.json';
import errorConflict from '@/lib/stores/__fixtures__/apple/error-conflict.json';
import errorForbidden from '@/lib/stores/__fixtures__/apple/error-forbidden.json';
import { createFakeClock } from '@/test/fake-clock';
import { type FakeReply, type FakeRoute, createFakeFetch } from '@/test/fake-fetch';
import { createLiveAppleStore } from './adapter';

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const CREDS = { issuerId: 'issuer', keyId: 'KEY1234567', p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
const APP = '1000000001';
const ALL_STATE = 'filter[preReleaseVersion.platform]=IOS&sort=-uploadedDate&limit=200';
const REST =
  '&include=preReleaseVersion,buildBetaDetail,betaGroups,appStoreVersion,betaAppReviewSubmission&limit[betaGroups]=50&fields[builds]=version,uploadedDate,expirationDate,expired,processingState,buildAudienceType,usesNonExemptEncryption,preReleaseVersion,buildBetaDetail,betaGroups,appStoreVersion,betaAppReviewSubmission&fields[preReleaseVersions]=version,platform&fields[buildBetaDetails]=internalBuildState,externalBuildState,autoNotifyEnabled&fields[betaGroups]=name,isInternalGroup,publicLinkEnabled,publicLink,hasAccessToAllBuilds,publicLinkId,publicLinkLimitEnabled,publicLinkLimit&fields[betaAppReviewSubmissions]=betaReviewState,submittedDate&fields[appStoreVersions]=versionString,appVersionState,appStoreState';
const Q_INVENTORY = (id: string, groupId?: string) =>
  `filter[app]=${id}${groupId ? `&filter[betaGroups]=${groupId}` : ''}&${ALL_STATE}${REST}`;
const NEXT = 'https://api.appstoreconnect.apple.com/v1/builds?cursor=Mg.AAA&limit=200';

function call(method: string, target: string, reply: FakeReply, body?: unknown): FakeRoute {
  const [path = '', query = ''] = target.split('?');
  const expected = [...new URLSearchParams(query).entries()];
  return {
    method,
    path,
    query: (q) => isDeepStrictEqual([...q.entries()], expected),
    body: body === undefined ? (b: unknown) => b === undefined : body,
    reply,
  };
}
const ok = (json: unknown): FakeReply => ({ status: 200, json });
const fail = (status: number, json: unknown): FakeReply => ({ status, json });

function mk(routes: FakeRoute[]) {
  const ff = createFakeFetch(routes, { ordered: false });
  const store = createLiveAppleStore({ credentials: CREDS, fetch: ff.fetch, now: createFakeClock().now, random: () => 0, sleep: async () => {} });
  return { ff, store };
}

/** a page of `n` plain builds that links to another page */
const pageOf = (n: number, next: string | null, offset = 0) => ({
  data: Array.from({ length: n }, (_, i) => ({
    type: 'builds',
    id: `b-p${offset + i}`,
    attributes: { version: String(offset + i), processingState: 'VALID', expired: false },
  })),
  links: next ? { next } : {},
});

describe('listBuilds', () => {
  it('reads every state across pages and the groups in parallel; storeVersion comes from include=appStoreVersion', async () => {
    const { ff, store } = mk([
      call('GET', `/v1/builds?${Q_INVENTORY(APP)}`, ok(inventory)),
      call('GET', `/v1/builds?cursor=Mg.AAA&limit=200`, ok(inventoryPage2)),
      call('GET', `/v1/apps/${APP}/betaGroups?limit=200`, ok(betaGroups)),
    ]);
    const inv = await store.listBuilds(APP);
    ff.assertDone();
    expect(inv.truncated).toBe(false);
    expect(inv.builds.map((b) => [b.id, b.processingState, b.expired])).toEqual([
      ['b-420', 'VALID', false],
      ['b-415', 'VALID', false],
      ['b-380', 'VALID', true],
      ['b-370', 'INVALID', true],
    ]);
    expect(inv.builds[0]).toMatchObject({
      marketingVersion: '3.3.1',
      groupIds: ['bg-team'],
      internalState: 'IN_BETA_TESTING',
      storeVersion: { id: 'asv-331', versionString: '3.3.1', state: 'PREPARE_FOR_SUBMISSION' },
    });
    // appVersionState wins over the legacy appStoreState
    expect(inv.builds[1]?.storeVersion).toEqual({ id: 'asv-320', versionString: '3.2.0', state: 'READY_FOR_DISTRIBUTION' });
    expect(inv.builds[2]?.storeVersion).toBeNull();
    expect(inv.groups.map((g) => g.id)).toEqual(['bg-team', 'bg-qa', 'bg-public']);
    expect(inv.groups[2]).toMatchObject({ publicLinkId: 'AbCdEf12', publicLinkLimitEnabled: true, publicLinkLimit: 500 });
    // never filtered by state or expiry
    expect(ff.calls.every((c) => !c.query.has('filter[expired]') && !c.query.has('filter[processingState]'))).toBe(true);
  });

  it('opts.groupId adds filter[betaGroups]', async () => {
    const { ff, store } = mk([
      call('GET', `/v1/builds?${Q_INVENTORY(APP, 'bg-public')}`, ok(inventoryGroup)),
      call('GET', `/v1/apps/${APP}/betaGroups?limit=200`, ok(betaGroups)),
    ]);
    const inv = await store.listBuilds(APP, { groupId: 'bg-public' });
    ff.assertDone();
    expect(inv.builds.map((b) => b.id)).toEqual(['b-415']);
    expect(inv.builds[0]?.groupIds).toEqual(['bg-team', 'bg-public']);
  });

  it('stops after 5 pages by default and reports truncated', async () => {
    const routes = [
      call('GET', `/v1/builds?${Q_INVENTORY(APP)}`, ok(pageOf(2, NEXT))),
      call('GET', '/v1/builds?cursor=Mg.AAA&limit=200', { ...ok(pageOf(2, NEXT, 2)) }),
      call('GET', `/v1/apps/${APP}/betaGroups?limit=200`, ok(betaGroups)),
    ];
    routes[1] = { ...routes[1]!, times: 4 };
    const { ff, store } = mk(routes);
    const inv = await store.listBuilds(APP);
    ff.assertDone();
    expect(ff.calls.filter((c) => c.path === '/v1/builds')).toHaveLength(5);
    expect(inv.builds).toHaveLength(10);
    expect(inv.truncated).toBe(true);
  });

  it('opts.maxPages lowers the cap; it is not truncated when the last page has no next link', async () => {
    const a = mk([
      call('GET', `/v1/builds?${Q_INVENTORY(APP)}`, ok(pageOf(2, NEXT))),
      call('GET', `/v1/apps/${APP}/betaGroups?limit=200`, ok(betaGroups)),
    ]);
    const capped = await a.store.listBuilds(APP, { maxPages: 1 });
    a.ff.assertDone();
    expect(capped).toMatchObject({ truncated: true });
    expect(capped.builds).toHaveLength(2);

    const b = mk([
      call('GET', `/v1/builds?${Q_INVENTORY(APP)}`, ok(pageOf(2, NEXT))),
      call('GET', '/v1/builds?cursor=Mg.AAA&limit=200', ok(pageOf(1, null, 2))),
      call('GET', `/v1/apps/${APP}/betaGroups?limit=200`, ok(betaGroups)),
    ]);
    expect((await b.store.listBuilds(APP, { maxPages: 2 })).truncated).toBe(false);
  });

  it('a 403 is a permission StoreError carrying the op', async () => {
    const { store } = mk([
      call('GET', `/v1/builds?${Q_INVENTORY(APP)}`, fail(403, errorForbidden)),
      call('GET', `/v1/apps/${APP}/betaGroups?limit=200`, ok(betaGroups)),
    ]);
    await expect(store.listBuilds(APP)).rejects.toMatchObject({ kind: 'permission', op: 'listBuilds' });
  });
});

describe('listBetaGroups', () => {
  it('is sync call C alone', async () => {
    const { ff, store } = mk([call('GET', `/v1/apps/${APP}/betaGroups?limit=200`, ok(betaGroups))]);
    expect((await store.listBetaGroups(APP)).map((g) => g.name)).toEqual(['Team', 'QA', 'Public Beta']);
    ff.assertDone();
  });
});

describe('expireBuild', () => {
  it('PATCHes expired=true and nothing else', async () => {
    const { ff, store } = mk([call('PATCH', '/v1/builds/b-380', ok(buildExpired), { data: { type: 'builds', id: 'b-380', attributes: { expired: true } } })]);
    await expect(store.expireBuild('b-380')).resolves.toBeUndefined();
    ff.assertDone();
  });

  it('maps 409 to state_conflict and 422 to validation, never retrying', async () => {
    const body = { data: { type: 'builds', id: 'b-1', attributes: { expired: true } } };
    const a = mk([call('PATCH', '/v1/builds/b-1', fail(409, errorConflict), body)]);
    await expect(a.store.expireBuild('b-1')).rejects.toMatchObject({ kind: 'state_conflict', httpStatus: 409, op: 'expireBuild' });
    a.ff.assertDone();
    const b = mk([call('PATCH', '/v1/builds/b-1', fail(422, { errors: [{ status: '422', code: 'UNPROCESSABLE', detail: 'x' }] }), body)]);
    await expect(b.store.expireBuild('b-1')).rejects.toMatchObject({ kind: 'validation', httpStatus: 422 });
    b.ff.assertDone();
  });
});

describe('updateGroupPublicLink', () => {
  it('sends only the keys of the patch and returns the group as Apple reports it', async () => {
    const body = { data: { type: 'betaGroups', id: 'bg-public', attributes: { publicLinkLimitEnabled: true, publicLinkLimit: 250 } } };
    const { ff, store } = mk([call('PATCH', '/v1/betaGroups/bg-public', ok(groupPatched), body)]);
    const g = await store.updateGroupPublicLink('bg-public', { limitEnabled: true, limit: 250 });
    ff.assertDone();
    expect(g).toEqual({
      id: 'bg-public',
      name: 'Public Beta',
      isInternal: false,
      hasAccessToAllBuilds: false,
      publicLinkEnabled: true,
      publicLink: 'https://testflight.apple.com/join/AbCdEf12',
      publicLinkId: 'AbCdEf12',
      publicLinkLimitEnabled: true,
      publicLinkLimit: 250,
    });
  });

  it('can switch the link off and clear the limit', async () => {
    const body = { data: { type: 'betaGroups', id: 'bg-public', attributes: { publicLinkEnabled: false, publicLinkLimit: null } } };
    const { ff, store } = mk([call('PATCH', '/v1/betaGroups/bg-public', ok(groupPatched), body)]);
    await store.updateGroupPublicLink('bg-public', { enabled: false, limit: null });
    expect(() => ff.assertDone()).not.toThrow();
  });

  it('an empty answer is an unexpected response', async () => {
    const { store } = mk([
      call('PATCH', '/v1/betaGroups/bg-public', { status: 204 }, { data: { type: 'betaGroups', id: 'bg-public', attributes: { publicLinkEnabled: true } } }),
    ]);
    await expect(store.updateGroupPublicLink('bg-public', { enabled: true })).rejects.toMatchObject({ kind: 'unknown' });
  });
});
