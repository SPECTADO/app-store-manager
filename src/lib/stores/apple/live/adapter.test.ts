import { generateKeyPairSync } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import appBetaInfoComplete from '@/lib/stores/__fixtures__/apple/app-beta-info-complete.json';
import appBetaInfo from '@/lib/stores/__fixtures__/apple/app-beta-info.json';
import versionsDraftOnly from '@/lib/stores/__fixtures__/apple/app-store-versions-draft-only.json';
import versionsPage2 from '@/lib/stores/__fixtures__/apple/app-store-versions-page2.json';
import versionsFixture from '@/lib/stores/__fixtures__/apple/app-store-versions.json';
import appsPage1 from '@/lib/stores/__fixtures__/apple/apps-page1.json';
import appsPage2 from '@/lib/stores/__fixtures__/apple/apps-page2.json';
import betaReviewDetail from '@/lib/stores/__fixtures__/apple/beta-app-review-detail.json';
import betaReviewSubmissions from '@/lib/stores/__fixtures__/apple/beta-app-review-submissions.json';
import betaGroups from '@/lib/stores/__fixtures__/apple/beta-groups.json';
import testerCreated from '@/lib/stores/__fixtures__/apple/beta-tester-created.json';
import betaTesters from '@/lib/stores/__fixtures__/apple/beta-testers.json';
import buildBetaDetailReady from '@/lib/stores/__fixtures__/apple/build-beta-detail-ready.json';
import buildBetaDetail from '@/lib/stores/__fixtures__/apple/build-beta-detail.json';
import buildsRelease from '@/lib/stores/__fixtures__/apple/builds-release.json';
import buildsSync from '@/lib/stores/__fixtures__/apple/builds-sync.json';
import emptyCollection from '@/lib/stores/__fixtures__/apple/empty-collection.json';
import errorForbidden from '@/lib/stores/__fixtures__/apple/error-forbidden.json';
import errorNotFound from '@/lib/stores/__fixtures__/apple/error-not-found.json';
import errorRateLimit from '@/lib/stores/__fixtures__/apple/error-rate-limit.json';
import errorStateTester from '@/lib/stores/__fixtures__/apple/error-state-tester.json';
import localizations from '@/lib/stores/__fixtures__/apple/localizations.json';
import submissionItems from '@/lib/stores/__fixtures__/apple/review-submission-items.json';
import submissionsDraft from '@/lib/stores/__fixtures__/apple/review-submissions-draft.json';
import submissionsEmptyDraft from '@/lib/stores/__fixtures__/apple/review-submissions-empty-draft.json';
import users from '@/lib/stores/__fixtures__/apple/users.json';
import { StoreError } from '@/lib/stores/errors';
import { createFakeClock } from '@/test/fake-clock';
import { type FakeReply, type FakeRoute, createFakeFetch } from '@/test/fake-fetch';
import { chooseDraft } from '@/lib/stores/apple/submit-plan';
import { createLiveAppleStore } from './adapter';

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const CREDS = {
  issuerId: '57246542-96fe-1a63-e053-0824d011072a',
  keyId: '2X9R4HXF34',
  p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};
const APP = '1000000001';

// Queries copied literally from sync.md §3.1 and store-adapter.md §1.1.
const Q_VERSIONS =
  'filter[platform]=IOS&limit=20&include=build,appStoreVersionPhasedRelease&fields[appStoreVersions]=versionString,platform,appVersionState,appStoreState,releaseType,earliestReleaseDate,createdDate,build,appStoreVersionPhasedRelease&fields[builds]=version,uploadedDate,processingState,expired&fields[appStoreVersionPhasedReleases]=phasedReleaseState,currentDayNumber,startDate,totalPauseDuration';
const Q_SYNC_BUILDS = (id: string) =>
  `filter[app]=${id}&filter[expired]=false&filter[processingState]=PROCESSING,VALID&filter[preReleaseVersion.platform]=IOS&sort=-uploadedDate&limit=50&include=preReleaseVersion,buildBetaDetail,betaGroups,betaAppReviewSubmission&limit[betaGroups]=50&fields[builds]=version,uploadedDate,expirationDate,expired,processingState,buildAudienceType,usesNonExemptEncryption,preReleaseVersion,buildBetaDetail,betaGroups,betaAppReviewSubmission&fields[preReleaseVersions]=version,platform&fields[buildBetaDetails]=internalBuildState,externalBuildState,autoNotifyEnabled&fields[betaGroups]=name,isInternalGroup,publicLinkEnabled,publicLink,hasAccessToAllBuilds,publicLinkId,publicLinkLimitEnabled,publicLinkLimit&fields[betaAppReviewSubmissions]=betaReviewState,submittedDate`;
const Q_RELEASE_BUILDS = (id: string) =>
  `filter[app]=${id}&filter[preReleaseVersion.platform]=IOS&sort=-uploadedDate&limit=50&include=preReleaseVersion&fields[builds]=version,uploadedDate,expirationDate,expired,processingState,buildAudienceType,usesNonExemptEncryption,preReleaseVersion&fields[preReleaseVersions]=version,platform`;
const Q_OPEN_SUBMISSIONS =
  'filter[platform]=IOS&filter[state]=READY_FOR_REVIEW,UNRESOLVED_ISSUES,WAITING_FOR_REVIEW,IN_REVIEW,CANCELING,COMPLETING&include=items,appStoreVersionForReview';

const noBody = (b: unknown) => b === undefined;

/**
 * One scripted call: `target` is the literal path?query. The query must match exactly (same keys, values and
 * order), and the JSON body must deep-equal `body` (or be absent when omitted).
 */
function call(method: string, target: string, reply: FakeReply, body?: unknown): FakeRoute {
  const [path = '', query = ''] = target.split('?');
  const expected = [...new URLSearchParams(query).entries()];
  return {
    method,
    path,
    query: (q) => isDeepStrictEqual([...q.entries()], expected),
    body: body === undefined ? noBody : body,
    reply,
  };
}

const ok = (json: unknown, headers?: Record<string, string>): FakeReply => ({ status: 200, json, headers });
const created = (json: unknown): FakeReply => ({ status: 201, json });
const noContent: FakeReply = { status: 204 };
const fail = (status: number, json: unknown): FakeReply => ({ status, json });
const empty = emptyCollection;
const rel = (type: string, id: string) => ({ data: { type, id } });

function mk(routes: FakeRoute[], opts: { ordered?: boolean } = {}) {
  const ff = createFakeFetch(routes, opts);
  const sleeps: number[] = [];
  const store = createLiveAppleStore({
    credentials: CREDS,
    fetch: ff.fetch,
    now: createFakeClock().now,
    random: () => 0,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { ff, store, sleeps };
}

/** One open submission that includes an app version (appStoreVersionForReview set). */
const submissionsIn = (state: string) => ({
  data: [
    {
      type: 'reviewSubmissions',
      id: 'rs-x',
      attributes: { platform: 'IOS', state },
      relationships: { items: { data: [] }, appStoreVersionForReview: { data: { type: 'appStoreVersions', id: 'asv-330' } } },
    },
  ],
});

/** One open submission holding only a non-version item (e.g. an in-app event): no appStoreVersionForReview. */
const nonVersionSubmissionIn = (state: string, id = 'rs-ev') => ({
  data: [
    {
      type: 'reviewSubmissions',
      id,
      attributes: { platform: 'IOS', state },
      relationships: {
        items: { data: [{ type: 'reviewSubmissionItems', id: `${id}-i` }] },
        appStoreVersionForReview: { data: null },
      },
    },
  ],
  included: [{ type: 'reviewSubmissionItems', id: `${id}-i`, attributes: { state: 'READY_FOR_REVIEW' } }],
});

/** `GET /v1/reviewSubmissions/{sid}/items?include=appStoreVersion` reply: [itemId, linked versionId | null]. */
const itemsWithLinkage = (items: [string, string | null][]) => ({
  data: items.map(([id, versionId]) => ({
    type: 'reviewSubmissionItems',
    id,
    attributes: { state: 'READY_FOR_REVIEW' },
    relationships: { appStoreVersion: { data: versionId ? { type: 'appStoreVersions', id: versionId } : null } },
  })),
});

describe('LIVE AppleStore: reads', () => {
  it('testConnection → GET /v1/apps?limit=1', async () => {
    const { ff, store } = mk([call('GET', '/v1/apps?limit=1', ok(appsPage2))]);
    await expect(store.testConnection()).resolves.toBeUndefined();
    ff.assertDone();
  });

  it('listApps → GET /v1/apps?limit=200&fields[apps]=…, following links.next', async () => {
    const { ff, store } = mk([
      call('GET', '/v1/apps?limit=200&fields[apps]=name,bundleId,sku,primaryLocale', ok(appsPage1)),
      call('GET', '/v1/apps?cursor=Mg.AAA&limit=200&fields[apps]=name,bundleId,sku,primaryLocale', ok(appsPage2)),
    ]);
    expect(await store.listApps()).toEqual([
      { id: '1000000001', name: 'Acme Tickets', bundleId: 'com.acme.tickets', sku: 'ACME-TICKETS' },
      { id: '1000000002', name: 'Acme Scanner', bundleId: 'com.acme.scanner', sku: 'ACME-SCANNER' },
      { id: '1000000003', name: 'Acme Wallet', bundleId: 'com.acme.wallet', sku: 'ACME-WALLET' },
    ]);
    ff.assertDone();
  });

  it('readAppState → calls A, B, C of sync.md §3.1, normalized', async () => {
    const rl = { 'x-rate-limit': 'user-hour-lim:3500;user-hour-rem:3200;' };
    const { ff, store } = mk(
      [
        call('GET', `/v1/apps/${APP}/appStoreVersions?${Q_VERSIONS}`, ok(versionsFixture, rl)),
        call('GET', `/v1/builds?${Q_SYNC_BUILDS(APP)}`, ok(buildsSync, rl)),
        call('GET', `/v1/apps/${APP}/betaGroups?limit=200`, ok(betaGroups, rl)),
      ],
      { ordered: false },
    );
    const state = await store.readAppState(APP);
    ff.assertDone();
    expect(state.appId).toBe(APP);
    expect(state.rateLimit).toEqual({ limit: 3500, remaining: 3200 });
    // newest first by createdDate; the legacy READY_FOR_SALE maps to READY_FOR_DISTRIBUTION
    expect(state.versions.map((v) => [v.id, v.state, v.legacyState])).toEqual([
      ['asv-331', 'PREPARE_FOR_SUBMISSION', 'PREPARE_FOR_SUBMISSION'],
      ['asv-320', 'READY_FOR_DISTRIBUTION', 'READY_FOR_SALE'],
      ['asv-314', 'READY_FOR_DISTRIBUTION', 'READY_FOR_SALE'],
    ]);
    expect(state.versions[1]).toEqual({
      id: 'asv-320',
      versionString: '3.2.0',
      state: 'READY_FOR_DISTRIBUTION',
      legacyState: 'READY_FOR_SALE',
      releaseType: 'AFTER_APPROVAL',
      earliestReleaseDate: null,
      createdDate: '2026-09-20T08:00:00-07:00',
      build: { id: 'b-400', number: '400' },
      phased: { id: 'pr-320', state: 'ACTIVE', startDate: '2026-10-09T00:00:00Z', day: 3, totalPauseDuration: 0 },
    });
    expect(state.versions[2]?.build).toBeNull();
    expect(state.builds).toEqual([
      expect.objectContaining({ id: 'b-421', processingState: 'PROCESSING', audience: null, groupIds: [] }),
      {
        id: 'b-420',
        number: '420',
        marketingVersion: '3.3.1',
        uploadedDate: '2026-10-09T10:00:00-07:00',
        expirationDate: '2027-01-07T10:00:00-08:00',
        expired: false,
        processingState: 'VALID',
        audience: 'APP_STORE_ELIGIBLE',
        usesNonExemptEncryption: false,
        internalState: 'IN_BETA_TESTING',
        externalState: 'READY_FOR_BETA_SUBMISSION',
        betaReview: null,
        groupIds: ['bg-team'],
      },
      expect.objectContaining({
        id: 'b-415',
        marketingVersion: '3.3.0',
        usesNonExemptEncryption: null,
        betaReview: { state: 'APPROVED', submittedDate: '2026-10-02T09:00:00Z' },
        groupIds: ['bg-public'],
      }),
    ]);
    // beta-groups.json: only the public group carries link meta, the others fall back to the defaults
    const linkMeta = { publicLinkId: null, publicLinkLimitEnabled: false, publicLinkLimit: null };
    expect(state.groups).toEqual([
      { id: 'bg-team', name: 'Team', isInternal: true, hasAccessToAllBuilds: true, publicLinkEnabled: false, publicLink: null, ...linkMeta },
      { id: 'bg-qa', name: 'QA', isInternal: true, hasAccessToAllBuilds: false, publicLinkEnabled: false, publicLink: null, ...linkMeta },
      {
        id: 'bg-public',
        name: 'Public Beta',
        isInternal: false,
        hasAccessToAllBuilds: false,
        publicLinkEnabled: true,
        publicLink: 'https://testflight.apple.com/join/AbCdEf12',
        publicLinkId: 'AbCdEf12',
        publicLinkLimitEnabled: true,
        publicLinkLimit: 500,
      },
    ]);
  });

  it('readAppState: call A follows links.next once when no READY_FOR_DISTRIBUTION was seen', async () => {
    const KIOSK = '1000000005';
    const page2WithNext = { ...versionsPage2, links: { next: 'https://api.appstoreconnect.apple.com/v1/apps/1000000005/appStoreVersions?cursor=Mg' } };
    const { ff, store } = mk(
      [
        call('GET', `/v1/apps/${KIOSK}/appStoreVersions?${Q_VERSIONS}`, ok(versionsDraftOnly)),
        call('GET', `/v1/apps/${KIOSK}/appStoreVersions?cursor=MQ&limit=20`, ok(page2WithNext)),
        call('GET', `/v1/builds?${Q_SYNC_BUILDS(KIOSK)}`, ok(empty)),
        call('GET', `/v1/apps/${KIOSK}/betaGroups?limit=200`, ok(empty)),
      ],
      { ordered: false },
    );
    const state = await store.readAppState(KIOSK);
    ff.assertDone();
    expect(state.versions.map((v) => v.id)).toEqual(['asv-k-100', 'asv-k-090']);
    expect(state.rateLimit).toBeNull();
  });

  const extGroups = {
    data: [{ type: 'betaGroups', id: 'bg-ext2', attributes: { name: 'Ext 2', isInternalGroup: false, hasAccessToAllBuilds: false } }],
  };
  const buildPage = (id: string, groups: string[], next?: string) => ({
    data: [
      {
        type: 'builds',
        id,
        attributes: { version: id, uploadedDate: '2026-10-01T00:00:00Z', expired: false, processingState: 'VALID' },
        relationships: { betaGroups: { data: groups.map((g) => ({ type: 'betaGroups', id: g })) } },
      },
    ],
    links: next ? { next } : {},
  });
  const NEXT = (c: string) => `https://api.appstoreconnect.apple.com/v1/builds?cursor=${c}&limit=50`;

  it('readAppState: call B pages while an audience is undetermined (max 2 extra pages)', async () => {
    const { ff, store } = mk(
      [
        call('GET', `/v1/apps/${APP}/appStoreVersions?${Q_VERSIONS}`, ok(versionsFixture)),
        call('GET', `/v1/builds?${Q_SYNC_BUILDS(APP)}`, ok(buildPage('b-3', [], NEXT('Mg')))),
        call('GET', `/v1/apps/${APP}/betaGroups?limit=200`, ok(extGroups)),
        call('GET', '/v1/builds?cursor=Mg&limit=50', ok(buildPage('b-2', [], NEXT('Mw')))),
        call('GET', '/v1/builds?cursor=Mw&limit=50', ok(buildPage('b-1', [], NEXT('NA')))),
      ],
      { ordered: false },
    );
    const state = await store.readAppState(APP);
    ff.assertDone(); // the third `next` (cursor NA) is not followed
    expect(state.builds.map((b) => b.id)).toEqual(['b-3', 'b-2', 'b-1']);
  });

  it('readAppState: call B stops as soon as every audience is determined', async () => {
    const { ff, store } = mk(
      [
        call('GET', `/v1/apps/${APP}/appStoreVersions?${Q_VERSIONS}`, ok(versionsFixture)),
        call('GET', `/v1/builds?${Q_SYNC_BUILDS(APP)}`, ok(buildPage('b-3', [], NEXT('Mg')))),
        call('GET', `/v1/apps/${APP}/betaGroups?limit=200`, ok(extGroups)),
        call('GET', '/v1/builds?cursor=Mg&limit=50', ok(buildPage('b-2', ['bg-ext2'], NEXT('Mw')))),
      ],
      { ordered: false },
    );
    expect((await store.readAppState(APP)).builds).toHaveLength(2);
    ff.assertDone();
  });

  it('readAppState: no extra pages while the hourly budget is under 20 %', async () => {
    const low = { 'x-rate-limit': 'user-hour-lim:3500;user-hour-rem:600;' };
    const { ff, store } = mk(
      [
        call('GET', `/v1/apps/${APP}/appStoreVersions?${Q_VERSIONS}`, ok(versionsFixture, low)),
        call('GET', `/v1/builds?${Q_SYNC_BUILDS(APP)}`, ok(buildPage('b-3', [], NEXT('Mg')), low)),
        call('GET', `/v1/apps/${APP}/betaGroups?limit=200`, ok(extGroups, low)),
      ],
      { ordered: false },
    );
    expect((await store.readAppState(APP)).rateLimit).toEqual({ limit: 3500, remaining: 600 });
    ff.assertDone();
  });

  it('readAppState: a 429 is not retried (the sync defers the account); unknown app → not_found', async () => {
    const a = mk(
      [
        call('GET', `/v1/apps/${APP}/appStoreVersions?${Q_VERSIONS}`, fail(429, errorRateLimit)),
        call('GET', `/v1/builds?${Q_SYNC_BUILDS(APP)}`, ok(empty)),
        call('GET', `/v1/apps/${APP}/betaGroups?limit=200`, ok(empty)),
      ],
      { ordered: false },
    );
    await expect(a.store.readAppState(APP)).rejects.toMatchObject({ kind: 'rate_limited', op: 'readAppState' });
    expect(a.sleeps).toEqual([]);

    const b = mk(
      [
        call('GET', `/v1/apps/0000000000/appStoreVersions?${Q_VERSIONS}`, fail(404, errorNotFound)),
        call('GET', `/v1/builds?${Q_SYNC_BUILDS('0000000000')}`, ok(empty)),
        call('GET', '/v1/apps/0000000000/betaGroups?limit=200', fail(404, errorNotFound)),
      ],
      { ordered: false },
    );
    await expect(b.store.readAppState('0000000000')).rejects.toMatchObject({ kind: 'not_found', code: 'NOT_FOUND' });
  });

  it('getReleaseContext → call A, open submissions, release builds, then localizations of the editable version', async () => {
    const { ff, store } = mk(
      [
        call('GET', `/v1/apps/${APP}/appStoreVersions?${Q_VERSIONS}`, ok(versionsFixture)),
        call('GET', `/v1/apps/${APP}/reviewSubmissions?${Q_OPEN_SUBMISSIONS}&limit[items]=50`, ok(submissionsDraft)),
        // the draft's items are read again with their version linkage (the open-submissions read has none)
        call(
          'GET',
          '/v1/reviewSubmissions/rs-1/items?include=appStoreVersion',
          ok({
            data: [
              {
                type: 'reviewSubmissionItems',
                id: 'rsi-1',
                attributes: { state: 'READY_FOR_REVIEW' },
                relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: 'asv-331' } } },
              },
            ],
            links: { self: 'https://api.appstoreconnect.apple.com/v1/reviewSubmissions/rs-1/items' },
          }),
        ),
        call('GET', `/v1/builds?${Q_RELEASE_BUILDS(APP)}`, ok(buildsRelease)),
        call('GET', '/v1/appStoreVersions/asv-331/appStoreVersionLocalizations?limit=200', ok(localizations)),
      ],
      { ordered: false },
    );
    const rc = await store.getReleaseContext(APP);
    // a draft that holds only this version resumes: its item is a version item, not a foreign one
    expect(chooseDraft(rc.submissions, 'asv-331')).toEqual({ draft: rc.submissions[0] });
    ff.assertDone();
    expect(ff.calls.at(-1)?.path).toBe('/v1/appStoreVersions/asv-331/appStoreVersionLocalizations');
    expect(rc.versions.map((v) => v.id)).toEqual(['asv-331', 'asv-320', 'asv-314']);
    expect(rc.submissions).toEqual([
      { id: 'rs-1', state: 'READY_FOR_REVIEW', versionId: 'asv-331', items: [{ id: 'rsi-1', state: 'READY_FOR_REVIEW', versionId: 'asv-331' }] },
    ]);
    expect(rc.localizations).toEqual([
      { id: 'loc-en', locale: 'en-US', whatsNew: 'Bug fixes' },
      { id: 'loc-cs', locale: 'cs', whatsNew: null },
      { id: 'loc-de', locale: 'de-DE', whatsNew: 'Alt' },
    ]);
    // every state comes through; eligibility is decided in the domain
    expect(rc.builds).toEqual([
      expect.objectContaining({ id: 'b-420', number: '420', marketingVersion: '3.3.1', audience: 'APP_STORE_ELIGIBLE' }),
      expect.objectContaining({ id: 'b-421', processingState: 'PROCESSING', expired: false }),
      expect.objectContaining({ id: 'b-380', expired: true, audience: 'INTERNAL_ONLY', marketingVersion: '3.3.0' }),
    ]);
    expect(rc.hasLiveHistory).toBe(true);
  });

  it('getReleaseContext: no editable version → no localization read; a first version has no live history', async () => {
    const liveOnly = { ...versionsFixture, data: versionsFixture.data.filter((v) => v.id !== 'asv-331') };
    const a = mk(
      [
        call('GET', `/v1/apps/${APP}/appStoreVersions?${Q_VERSIONS}`, ok(liveOnly)),
        call('GET', `/v1/apps/${APP}/reviewSubmissions?${Q_OPEN_SUBMISSIONS}&limit[items]=50`, ok(empty)),
        call('GET', `/v1/builds?${Q_RELEASE_BUILDS(APP)}`, ok(empty)),
      ],
      { ordered: false },
    );
    expect(await a.store.getReleaseContext(APP)).toMatchObject({ localizations: [], submissions: [], builds: [], hasLiveHistory: true });
    a.ff.assertDone();

    const KIOSK = '1000000005';
    const draftOnly = { ...versionsDraftOnly, links: {} };
    const b = mk(
      [
        call('GET', `/v1/apps/${KIOSK}/appStoreVersions?${Q_VERSIONS}`, ok(draftOnly)),
        call('GET', `/v1/apps/${KIOSK}/reviewSubmissions?${Q_OPEN_SUBMISSIONS}&limit[items]=50`, ok(empty)),
        call('GET', `/v1/builds?${Q_RELEASE_BUILDS(KIOSK)}`, ok(empty)),
        call('GET', '/v1/appStoreVersions/asv-k-100/appStoreVersionLocalizations?limit=200', ok(empty)),
      ],
      { ordered: false },
    );
    expect((await b.store.getReleaseContext(KIOSK)).hasLiveHistory).toBe(false);
    b.ff.assertDone();
  });

  it('listGroupTesters → GET /v1/betaGroups/{gid}/betaTesters?limit=200', async () => {
    const { ff, store } = mk([call('GET', '/v1/betaGroups/bg-public/betaTesters?limit=200', ok(betaTesters))]);
    expect(await store.listGroupTesters('bg-public')).toEqual([
      { id: 'bt-1', email: 'dave@acme.example', firstName: 'Dave', lastName: 'Tester', inviteType: 'EMAIL', state: 'ACCEPTED' },
      { id: 'bt-2', email: null, firstName: null, lastName: null, inviteType: 'PUBLIC_LINK', state: 'INSTALLED' },
    ]);
    ff.assertDone();
  });

  it('findAscUser → GET /v1/users?limit=200 (no filter), username matched case-insensitively', async () => {
    const { ff, store } = mk([
      call('GET', '/v1/users?limit=200', ok(users)),
      call('GET', '/v1/users?limit=200', ok(users)),
      call('GET', '/v1/users?limit=200', fail(403, errorForbidden)),
    ]);
    expect(await store.findAscUser(' dave@ACME.example ')).toEqual({ id: 'u-2', username: 'Dave@Acme.example' });
    expect(await store.findAscUser('stranger@example.com')).toBeNull();
    await expect(store.findAscUser('x@y.z')).rejects.toMatchObject({ kind: 'permission', op: 'findAscUser' });
    ff.assertDone();
  });

  it('betaReviewPrecheck → app test info, build beta detail and beta submissions; reports every blocker', async () => {
    const { ff, store } = mk(
      [
        call('GET', `/v1/apps/${APP}?include=betaAppLocalizations,betaAppReviewDetail`, ok(appBetaInfo)),
        call('GET', '/v1/builds?filter[id]=b-415&include=buildBetaDetail', ok(buildBetaDetail)),
        call('GET', '/v1/betaAppReviewSubmissions?filter[build]=b-415', ok(betaReviewSubmissions)),
      ],
      { ordered: false },
    );
    expect(await store.betaReviewPrecheck(APP, 'b-415')).toEqual({
      blockers: [
        'Export compliance: the encryption question is unanswered',
        'Test information (cs): the beta app description is missing',
        'Test information (cs): the feedback email is missing',
        'Beta App Review contact is incomplete: phone missing',
        'Beta App Review: a sign-in is required but the demo account is missing',
        'This build was already submitted for beta review (WAITING_FOR_REVIEW)',
      ],
      warnings: [],
    });
    ff.assertDone();
  });

  it('betaReviewPrecheck falls back to GET /v1/apps/{id}/betaAppReviewDetail; a clean build has no blockers', async () => {
    const { ff, store } = mk(
      [
        call('GET', `/v1/apps/${APP}?include=betaAppLocalizations,betaAppReviewDetail`, ok(appBetaInfoComplete)),
        call('GET', '/v1/builds?filter[id]=b-420&include=buildBetaDetail', ok(buildBetaDetailReady)),
        call('GET', '/v1/betaAppReviewSubmissions?filter[build]=b-420', ok(empty)),
        call('GET', `/v1/apps/${APP}/betaAppReviewDetail`, ok(betaReviewDetail)),
      ],
      { ordered: false },
    );
    expect(await store.betaReviewPrecheck(APP, 'b-420')).toEqual({ blockers: [], warnings: [] });
    ff.assertDone();
  });

  it('betaReviewPrecheck: unknown build → not_found', async () => {
    const { store } = mk(
      [
        call('GET', `/v1/apps/${APP}?include=betaAppLocalizations,betaAppReviewDetail`, ok(appBetaInfoComplete)),
        call('GET', '/v1/builds?filter[id]=nope&include=buildBetaDetail', ok(empty)),
        call('GET', '/v1/betaAppReviewSubmissions?filter[build]=nope', ok(empty)),
      ],
      { ordered: false },
    );
    await expect(store.betaReviewPrecheck(APP, 'nope')).rejects.toMatchObject({ kind: 'not_found' });
  });
});

describe('LIVE AppleStore: TestFlight mutations', () => {
  it('addBuildToGroup / removeBuildFromGroup → POST / DELETE relationships/builds with a linkage list', async () => {
    const body = { data: [{ type: 'builds', id: 'b-420' }] };
    const { ff, store } = mk([
      call('POST', '/v1/betaGroups/bg-qa/relationships/builds', noContent, body),
      call('DELETE', '/v1/betaGroups/bg-qa/relationships/builds', noContent, body),
    ]);
    await store.addBuildToGroup('bg-qa', 'b-420');
    await store.removeBuildFromGroup('bg-qa', 'b-420');
    expect(() => ff.assertDone()).not.toThrow();
  });

  it('submitBetaReview → POST /v1/betaAppReviewSubmissions with relationships.build', async () => {
    const { ff, store } = mk([
      call(
        'POST',
        '/v1/betaAppReviewSubmissions',
        created({ data: { type: 'betaAppReviewSubmissions', id: 'bars-1', attributes: { betaReviewState: 'WAITING_FOR_REVIEW', submittedDate: null } } }),
        { data: { type: 'betaAppReviewSubmissions', relationships: { build: rel('builds', 'b-420') } } },
      ),
    ]);
    expect(await store.submitBetaReview('b-420')).toEqual({ state: 'WAITING_FOR_REVIEW' });
    ff.assertDone();
  });

  it('declareEncryption → PATCH /v1/builds/{bid} attributes.usesNonExemptEncryption', async () => {
    const { ff, store } = mk([
      call('PATCH', '/v1/builds/b-415', ok({ data: { type: 'builds', id: 'b-415', attributes: { usesNonExemptEncryption: false } } }), {
        data: { type: 'builds', id: 'b-415', attributes: { usesNonExemptEncryption: false } },
      }),
    ]);
    await store.declareEncryption('b-415', false);
    expect(() => ff.assertDone()).not.toThrow();
  });

  const testerLink = { data: [{ type: 'betaTesters', id: 'bt-1' }] };
  const dave = { data: [betaTesters.data[0]] };

  it('addTester links this app’s existing tester to the group', async () => {
    const { ff, store } = mk([
      call('GET', `/v1/betaTesters?filter[email]=dave@acme.example&filter[apps]=${APP}&limit=1`, ok(dave)),
      call('POST', '/v1/betaGroups/bg-public/relationships/betaTesters', noContent, testerLink),
    ]);
    expect(await store.addTester(APP, 'bg-public', { email: ' dave@acme.example ' })).toMatchObject({ id: 'bt-1', email: 'dave@acme.example' });
    ff.assertDone();
  });

  it('addTester falls back to the team-wide email lookup before creating', async () => {
    const { ff, store } = mk([
      call('GET', `/v1/betaTesters?filter[email]=dave@acme.example&filter[apps]=${APP}&limit=1`, ok(empty)),
      call('GET', '/v1/betaTesters?filter[email]=dave@acme.example&limit=1', ok(dave)),
      call('POST', '/v1/betaGroups/bg-public/relationships/betaTesters', noContent, testerLink),
    ]);
    expect((await store.addTester(APP, 'bg-public', { email: 'dave@acme.example' })).id).toBe('bt-1');
    ff.assertDone();
  });

  it('addTester creates the tester with the group relationship when nobody has that email', async () => {
    const { ff, store } = mk([
      call('GET', `/v1/betaTesters?filter[email]=erin@example.com&filter[apps]=${APP}&limit=1`, ok(empty)),
      call('GET', '/v1/betaTesters?filter[email]=erin@example.com&limit=1', ok(empty)),
      call('POST', '/v1/betaTesters', created(testerCreated), {
        data: {
          type: 'betaTesters',
          attributes: { email: 'erin@example.com', firstName: 'Erin', lastName: 'New' },
          relationships: { betaGroups: { data: [{ type: 'betaGroups', id: 'bg-public' }] } },
        },
      }),
    ]);
    expect(await store.addTester(APP, 'bg-public', { email: 'erin@example.com', firstName: 'Erin', lastName: 'New' })).toEqual({
      id: 'bt-new',
      email: 'erin@example.com',
      firstName: 'Erin',
      lastName: 'New',
      inviteType: 'EMAIL',
      state: 'NOT_INVITED',
    });
    ff.assertDone();
  });

  it('addTester: Apple’s internal-group refusal surfaces as state_conflict', async () => {
    const { store } = mk([
      call('GET', `/v1/betaTesters?filter[email]=x@example.com&filter[apps]=${APP}&limit=1`, ok(empty)),
      call('GET', '/v1/betaTesters?filter[email]=x@example.com&limit=1', ok(empty)),
      { method: 'POST', path: '/v1/betaTesters', reply: fail(409, errorStateTester) },
    ]);
    await expect(store.addTester(APP, 'bg-qa', { email: 'x@example.com' })).rejects.toMatchObject({
      kind: 'state_conflict',
      code: 'STATE_ERROR',
      message: 'Tester(s) cannot be assigned',
    });
  });

  it('removeTester → DELETE relationships/betaTesters only, never the tester resource itself', async () => {
    const { ff, store } = mk([call('DELETE', '/v1/betaGroups/bg-public/relationships/betaTesters', noContent, testerLink)]);
    await store.removeTester('bg-public', 'bt-1');
    ff.assertDone();
    const deletesTesterResource = ff.calls.some((c) => c.method === 'DELETE' && /^\/v1\/betaTesters\/[^/]+$/.test(c.path));
    expect(deletesTesterResource).toBe(false);
  });
});

describe('LIVE AppleStore: versions', () => {
  const versionResource = (attrs: Record<string, unknown>, relationships: Record<string, unknown> = {}) => ({
    data: { type: 'appStoreVersions', id: 'asv-new', attributes: { platform: 'IOS', ...attrs }, relationships },
  });

  it('createVersion → POST /v1/appStoreVersions with platform, versionString, explicit releaseType, app (+ build)', async () => {
    const { ff, store } = mk([
      call(
        'POST',
        '/v1/appStoreVersions',
        created(versionResource({ versionString: '3.4.0', appVersionState: 'PREPARE_FOR_SUBMISSION', releaseType: 'MANUAL', createdDate: '2026-10-12T10:00:00Z' })),
        {
          data: {
            type: 'appStoreVersions',
            attributes: { platform: 'IOS', versionString: '3.4.0', releaseType: 'MANUAL' },
            relationships: { app: rel('apps', APP), build: rel('builds', 'b-420') },
          },
        },
      ),
      call('POST', '/v1/appStoreVersions', created(versionResource({ versionString: '3.4.1', appVersionState: 'PREPARE_FOR_SUBMISSION', releaseType: 'AFTER_APPROVAL' })), {
        data: {
          type: 'appStoreVersions',
          attributes: { platform: 'IOS', versionString: '3.4.1', releaseType: 'AFTER_APPROVAL' },
          relationships: { app: rel('apps', APP) },
        },
      }),
    ]);
    expect(await store.createVersion(APP, { versionString: '3.4.0', releaseType: 'MANUAL', buildId: 'b-420' })).toEqual({
      id: 'asv-new',
      versionString: '3.4.0',
      state: 'PREPARE_FOR_SUBMISSION',
      legacyState: null,
      releaseType: 'MANUAL',
      earliestReleaseDate: null,
      createdDate: '2026-10-12T10:00:00Z',
      build: { id: 'b-420', number: '' },
      phased: null,
    });
    expect((await store.createVersion(APP, { versionString: '3.4.1', releaseType: 'AFTER_APPROVAL' })).build).toBeNull();
    ff.assertDone();
  });

  it('updateVersion → PATCH /v1/appStoreVersions/{vid} with only the given attributes; nothing to send → no call', async () => {
    const { ff, store } = mk([
      call('PATCH', '/v1/appStoreVersions/asv-331', ok(versionResource({})), {
        data: { type: 'appStoreVersions', id: 'asv-331', attributes: { versionString: '3.3.2', releaseType: 'AFTER_APPROVAL' } },
      }),
      call('PATCH', '/v1/appStoreVersions/asv-331', ok(versionResource({})), {
        data: { type: 'appStoreVersions', id: 'asv-331', attributes: { releaseType: 'MANUAL' } },
      }),
    ]);
    await store.updateVersion('asv-331', { versionString: '3.3.2', releaseType: 'AFTER_APPROVAL' });
    await store.updateVersion('asv-331', { releaseType: 'MANUAL' });
    await store.updateVersion('asv-331', {});
    expect(() => ff.assertDone()).not.toThrow();
  });

  it('setVersionBuild → PATCH /v1/appStoreVersions/{vid}/relationships/build', async () => {
    const { ff, store } = mk([
      call('PATCH', '/v1/appStoreVersions/asv-331/relationships/build', noContent, { data: { type: 'builds', id: 'b-420' } }),
    ]);
    await store.setVersionBuild('asv-331', 'b-420');
    expect(() => ff.assertDone()).not.toThrow();
  });

  const patchLoc = (id: string, text: string) =>
    call('PATCH', `/v1/appStoreVersionLocalizations/${id}`, ok({ data: { type: 'appStoreVersionLocalizations', id } }), {
      data: { type: 'appStoreVersionLocalizations', id, attributes: { whatsNew: text } },
    });
  const listLocs = (json: unknown) => call('GET', '/v1/appStoreVersions/asv-331/appStoreVersionLocalizations?limit=200', ok(json));

  it('setWhatsNew → list localizations, then PATCH each locale sequentially, skipping locales that already have the text', async () => {
    const { ff, store } = mk([listLocs(localizations), patchLoc('loc-cs', 'Bug fixes'), patchLoc('loc-de', 'Bug fixes')]);
    const progress: unknown[] = [];
    expect(await store.setWhatsNew('asv-331', 'Bug fixes', (p) => void progress.push(p))).toEqual({ locales: ['en-US', 'cs', 'de-DE'] });
    expect(progress).toEqual([{ locales: ['en-US'] }, { locales: ['en-US', 'cs'] }, { locales: ['en-US', 'cs', 'de-DE'] }]);
    ff.assertDone();
  });

  it('setWhatsNew failing midway carries progress; the re-run only patches what is left', async () => {
    const a = mk([listLocs(localizations), patchLoc('loc-cs', 'Bug fixes'), { method: 'PATCH', path: '/v1/appStoreVersionLocalizations/loc-de', reply: { status: 500, text: '' } }]);
    const e = await a.store.setWhatsNew('asv-331', 'Bug fixes').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StoreError);
    expect(e).toMatchObject({ kind: 'transient', progress: { locales: ['en-US', 'cs'] } });

    const after = { data: localizations.data.map((l) => (l.id === 'loc-cs' ? { ...l, attributes: { ...l.attributes, whatsNew: 'Bug fixes' } } : l)) };
    const b = mk([listLocs(after), patchLoc('loc-de', 'Bug fixes')]);
    await b.store.setWhatsNew('asv-331', 'Bug fixes');
    b.ff.assertDone();
  });

  it('enablePhasedRelease → POST with no attributes; disablePhasedRelease → DELETE', async () => {
    const { ff, store } = mk([
      call(
        'POST',
        '/v1/appStoreVersionPhasedReleases',
        created({ data: { type: 'appStoreVersionPhasedReleases', id: 'pr-new', attributes: { phasedReleaseState: 'INACTIVE' } } }),
        { data: { type: 'appStoreVersionPhasedReleases', relationships: { appStoreVersion: rel('appStoreVersions', 'asv-331') } } },
      ),
      call('DELETE', '/v1/appStoreVersionPhasedReleases/pr-new', noContent),
    ]);
    expect(await store.enablePhasedRelease('asv-331')).toEqual({ phasedId: 'pr-new' });
    expect(ff.calls[0]?.body).not.toHaveProperty('data.attributes');
    await store.disablePhasedRelease('pr-new');
    ff.assertDone();
  });

  it('releaseVersion → POST /v1/appStoreVersionReleaseRequests, never retried', async () => {
    const body = { data: { type: 'appStoreVersionReleaseRequests', relationships: { appStoreVersion: rel('appStoreVersions', 'asv-190') } } };
    const a = mk([call('POST', '/v1/appStoreVersionReleaseRequests', created({ data: { type: 'appStoreVersionReleaseRequests', id: 'rr-1' } }), body)]);
    await a.store.releaseVersion('asv-190');
    a.ff.assertDone();

    const b = mk([{ method: 'POST', path: '/v1/appStoreVersionReleaseRequests', reply: { status: 503, text: '' } }]);
    await expect(b.store.releaseVersion('asv-190')).rejects.toMatchObject({ kind: 'transient' });
    expect(b.ff.calls).toHaveLength(1);
    expect(b.sleeps).toEqual([]);
  });

  it('setPhasedState → PATCH /v1/appStoreVersionPhasedReleases/{pid} attributes.phasedReleaseState', async () => {
    const { ff, store } = mk(
      (['PAUSED', 'ACTIVE', 'COMPLETE'] as const).map((s) =>
        call('PATCH', '/v1/appStoreVersionPhasedReleases/pr-320', ok({ data: { type: 'appStoreVersionPhasedReleases', id: 'pr-320' } }), {
          data: { type: 'appStoreVersionPhasedReleases', id: 'pr-320', attributes: { phasedReleaseState: s } },
        }),
      ),
    );
    await store.setPhasedState('pr-320', 'PAUSED');
    await store.setPhasedState('pr-320', 'ACTIVE');
    await store.setPhasedState('pr-320', 'COMPLETE');
    expect(() => ff.assertDone()).not.toThrow();
  });
});

describe('LIVE AppleStore: review submissions', () => {
  const reread = (json: unknown) => call('GET', `/v1/apps/${APP}/reviewSubmissions?${Q_OPEN_SUBMISSIONS}`, ok(json));
  const createSubmission = call(
    'POST',
    '/v1/reviewSubmissions',
    created({ data: { type: 'reviewSubmissions', id: 'rs-new', attributes: { platform: 'IOS', state: 'READY_FOR_REVIEW' } } }),
    { data: { type: 'reviewSubmissions', attributes: { platform: 'IOS' }, relationships: { app: rel('apps', APP) } } },
  );
  const addItem = (sid: string) =>
    call('POST', '/v1/reviewSubmissionItems', created({ data: { type: 'reviewSubmissionItems', id: 'rsi-new', attributes: { state: 'READY_FOR_REVIEW' } } }), {
      data: {
        type: 'reviewSubmissionItems',
        relationships: { reviewSubmission: rel('reviewSubmissions', sid), appStoreVersion: rel('appStoreVersions', 'asv-331') },
      },
    });
  const submit = (sid: string, reply: FakeReply = ok({ data: { type: 'reviewSubmissions', id: sid, attributes: { state: 'WAITING_FOR_REVIEW' } } })) =>
    call('PATCH', `/v1/reviewSubmissions/${sid}`, reply, { data: { type: 'reviewSubmissions', id: sid, attributes: { submitted: true } } });

  it('submitForReview with no open submission → re-read, create, add item, submit; reports progress', async () => {
    const { ff, store } = mk([reread(empty), createSubmission, addItem('rs-new'), submit('rs-new')]);
    const progress: unknown[] = [];
    expect(await store.submitForReview(APP, 'asv-331', (p) => void progress.push(p))).toEqual({ submissionId: 'rs-new', reused: false });
    expect(progress).toEqual([{ submissionId: 'rs-new' }, { submissionId: 'rs-new', itemCreated: true }]);
    ff.assertDone();
  });

  const draftItems = (sid: string, items: [string, string | null][]) =>
    call('GET', `/v1/reviewSubmissions/${sid}/items?include=appStoreVersion`, ok(itemsWithLinkage(items)));

  it('submitForReview reuses a READY_FOR_REVIEW draft and skips the item it already holds', async () => {
    const { ff, store } = mk([reread(submissionsDraft), draftItems('rs-1', [['rsi-1', 'asv-331']]), submit('rs-1')]);
    expect(await store.submitForReview(APP, 'asv-331')).toEqual({ submissionId: 'rs-1', reused: true });
    ff.assertDone();
  });

  it('submitForReview reuses an empty draft and adds the item', async () => {
    const { ff, store } = mk([reread(submissionsEmptyDraft), addItem('rs-2'), submit('rs-2')]);
    expect(await store.submitForReview(APP, 'asv-331')).toEqual({ submissionId: 'rs-2', reused: true });
    ff.assertDone();
  });

  it.each([
    ['IN_REVIEW', 'Already in review'],
    ['WAITING_FOR_REVIEW', 'Already in review'],
    ['UNRESOLVED_ISSUES', 'Resolve the rejected items first'],
    ['CANCELING', 'The previous submission is still settling: wait and refresh'],
    ['COMPLETING', 'The previous submission is still settling: wait and refresh'],
  ])('submitForReview refuses while a submission is %s, before any write', async (state, message) => {
    const { ff, store } = mk([reread(submissionsIn(state))]);
    await expect(store.submitForReview(APP, 'asv-331')).rejects.toMatchObject({ kind: 'state_conflict', message, op: 'submitForReview' });
    ff.assertDone();
    expect(ff.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it.each(['WAITING_FOR_REVIEW', 'IN_REVIEW', 'UNRESOLVED_ISSUES'])(
    'submitForReview ignores a %s submission that holds no app version (Apple allows one beside it)',
    async (state) => {
      const { ff, store } = mk([reread(nonVersionSubmissionIn(state)), createSubmission, addItem('rs-new'), submit('rs-new')]);
      expect(await store.submitForReview(APP, 'asv-331')).toEqual({ submissionId: 'rs-new', reused: false });
      ff.assertDone();
    },
  );

  it('submitForReview refuses when a submission holds a version item without appStoreVersionForReview', async () => {
    const doc = {
      ...nonVersionSubmissionIn('IN_REVIEW'),
      included: [{ type: 'reviewSubmissionItems', id: 'rs-ev-i', attributes: { state: 'IN_REVIEW' }, relationships: { appStoreVersion: rel('appStoreVersions', 'asv-330') } }],
    };
    const { ff, store } = mk([reread(doc)]);
    await expect(store.submitForReview(APP, 'asv-331')).rejects.toMatchObject({ kind: 'state_conflict', message: 'Already in review' });
    ff.assertDone();
  });

  it('submitForReview leaves a draft holding only non-version items alone and creates a new submission', async () => {
    const { ff, store } = mk([
      reread(nonVersionSubmissionIn('READY_FOR_REVIEW')),
      draftItems('rs-ev', [['rs-ev-i', null]]),
      createSubmission,
      addItem('rs-new'),
      submit('rs-new'),
    ]);
    expect(await store.submitForReview(APP, 'asv-331')).toEqual({ submissionId: 'rs-new', reused: false });
    ff.assertDone();
    expect(ff.calls.some((c) => c.method !== 'GET' && c.path.includes('rs-ev'))).toBe(false);
  });

  it('submitForReview refuses a draft that holds the version and a non-version item, before any write', async () => {
    const { ff, store } = mk([reread(submissionsDraft), draftItems('rs-1', [['rsi-1', 'asv-331'], ['rsi-ev', null]])]);
    await expect(store.submitForReview(APP, 'asv-331')).rejects.toMatchObject({
      kind: 'state_conflict',
      message: expect.stringContaining('also holds 1 item(s) that are not an app version'),
    });
    ff.assertDone();
    expect(ff.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('a failure after the item was created carries { submissionId, itemCreated } on the StoreError', async () => {
    const conflict = { errors: [{ status: '409', code: 'STATE_ERROR.ENTITY_STATE_INVALID', title: 't', detail: 'Version is not complete' }] };
    const { store } = mk([reread(empty), createSubmission, addItem('rs-new'), submit('rs-new', fail(409, conflict))]);
    const e = await store.submitForReview(APP, 'asv-331').catch((x: unknown) => x);
    expect(e).toMatchObject({ kind: 'state_conflict', progress: { submissionId: 'rs-new', itemCreated: true } });
  });

  it('a failure creating the submission carries no progress', async () => {
    const { store } = mk([reread(empty), { method: 'POST', path: '/v1/reviewSubmissions', reply: fail(409, errorStateTester) }]);
    const e = await store.submitForReview(APP, 'asv-331').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StoreError);
    expect((e as StoreError).progress).toBeUndefined();
  });

  it('cancelReview → PATCH /v1/reviewSubmissions/{sid} attributes.canceled', async () => {
    const { ff, store } = mk([
      call('PATCH', '/v1/reviewSubmissions/rs-1', ok({ data: { type: 'reviewSubmissions', id: 'rs-1', attributes: { state: 'CANCELING' } } }), {
        data: { type: 'reviewSubmissions', id: 'rs-1', attributes: { canceled: true } },
      }),
    ]);
    await store.cancelReview('rs-1');
    expect(() => ff.assertDone()).not.toThrow();
  });

  const resolve = (id: string, reply: FakeReply = ok({ data: { type: 'reviewSubmissionItems', id } })) =>
    call('PATCH', `/v1/reviewSubmissionItems/${id}`, reply, { data: { type: 'reviewSubmissionItems', id, attributes: { resolved: true } } });

  it('resolveAndResubmit → GET items, PATCH resolved:true per REJECTED item, then submitted:true', async () => {
    const { ff, store } = mk([
      call('GET', '/v1/reviewSubmissions/rs-w/items', ok(submissionItems)),
      resolve('rsi-w-1'),
      resolve('rsi-w-3'),
      submit('rs-w'),
    ]);
    const progress: unknown[] = [];
    expect(await store.resolveAndResubmit('rs-w', (p) => void progress.push(p))).toEqual({ resolvedItemIds: ['rsi-w-1', 'rsi-w-3'] });
    expect(progress).toEqual([
      { submissionId: 'rs-w', resolvedItemIds: ['rsi-w-1'] },
      { submissionId: 'rs-w', resolvedItemIds: ['rsi-w-1', 'rsi-w-3'] },
    ]);
    ff.assertDone();
  });

  it('resolveAndResubmit failing midway carries the resolved items', async () => {
    const { store } = mk([
      call('GET', '/v1/reviewSubmissions/rs-w/items', ok(submissionItems)),
      resolve('rsi-w-1'),
      resolve('rsi-w-3', { status: 500, text: '' }),
    ]);
    await expect(store.resolveAndResubmit('rs-w')).rejects.toMatchObject({
      kind: 'transient',
      progress: { submissionId: 'rs-w', resolvedItemIds: ['rsi-w-1'] },
    });
  });

  it('removeSubmissionItem → PATCH /v1/reviewSubmissionItems/{iid} attributes.removed', async () => {
    const { ff, store } = mk([
      call('PATCH', '/v1/reviewSubmissionItems/rsi-p-2', ok({ data: { type: 'reviewSubmissionItems', id: 'rsi-p-2', attributes: { state: 'REMOVED' } } }), {
        data: { type: 'reviewSubmissionItems', id: 'rsi-p-2', attributes: { removed: true } },
      }),
    ]);
    await store.removeSubmissionItem('rsi-p-2');
    expect(() => ff.assertDone()).not.toThrow();
  });
});

describe('LIVE AppleStore: readIcon (ADR-0020)', () => {
  const Q_ICON = `filter[app]=${APP}&filter[processingState]=VALID&filter[preReleaseVersion.platform]=IOS&sort=-uploadedDate&limit=1&fields[builds]=iconAssetToken`;
  const TEMPLATE = 'https://is1-ssl.mzstatic.com/image/thumb/Purple211/v4/ce/d0/AppIcon.png/{w}x{h}bb.{f}';
  const build = (token: unknown) => ({ data: [{ type: 'builds', id: 'b-1', attributes: { iconAssetToken: token } }] });
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

  it('newest processed build → downloads the 128 px PNG from the template, without an Authorization header', async () => {
    const { ff, store } = mk([
      call('GET', `/v1/builds?${Q_ICON}`, ok(build({ templateUrl: TEMPLATE, width: 1024, height: 1024 }))),
      { method: 'GET', path: '/image/thumb/Purple211/v4/ce/d0/AppIcon.png/128x128bb.png', reply: { bytes: PNG } },
    ]);
    const read = await store.readIcon(APP, null);
    ff.assertDone();
    expect(read).toEqual({ kind: 'icon', icon: { key: TEMPLATE, contentType: 'image/png', bytes: PNG } });
    expect(ff.calls[1]?.headers.authorization).toBeUndefined();
  });

  it('same template as knownKey → unchanged, nothing downloaded', async () => {
    const { ff, store } = mk([call('GET', `/v1/builds?${Q_ICON}`, ok(build({ templateUrl: TEMPLATE })))]);
    expect(await store.readIcon(APP, TEMPLATE)).toEqual({ kind: 'unchanged', key: TEMPLATE });
    ff.assertDone();
  });

  it('no build, or a build without an iconAssetToken → none', async () => {
    const { ff, store } = mk([call('GET', `/v1/builds?${Q_ICON}`, ok(empty)), call('GET', `/v1/builds?${Q_ICON}`, ok(build(null)))]);
    expect(await store.readIcon(APP, null)).toEqual({ kind: 'none' });
    expect(await store.readIcon(APP, null)).toEqual({ kind: 'none' });
    ff.assertDone();
  });

  it('a body that is not PNG/JPEG/WebP (e.g. SVG) → StoreError ICON_INVALID', async () => {
    const { store } = mk([
      call('GET', `/v1/builds?${Q_ICON}`, ok(build({ templateUrl: TEMPLATE }))),
      { method: 'GET', path: /128x128bb\.png$/, reply: { text: '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>' } },
    ]);
    await expect(store.readIcon(APP, null)).rejects.toMatchObject({ kind: 'unknown', code: 'ICON_INVALID' });
  });

  it('a 429 is not retried', async () => {
    const { ff, store, sleeps } = mk([call('GET', `/v1/builds?${Q_ICON}`, fail(429, errorRateLimit))]);
    await expect(store.readIcon(APP, null)).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(sleeps).toEqual([]);
    ff.assertDone();
  });
});
