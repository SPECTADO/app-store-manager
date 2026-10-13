import { z } from 'zod';
import { appleVersionState, pendingVersion, sortVersions } from '@/lib/domain/release-stage';
import type { AppleStore } from '@/lib/stores/apple/interface';
import { chooseDraft, holdsVersion, submitRefusal } from '@/lib/stores/apple/submit-plan';
import type {
  AppleAppSummary,
  AppleBetaGroup,
  AppleBuild,
  AppleCredentials,
  AppleLocalization,
  AppleSubmission,
  AppleTester,
  AppleVersion,
  PhasedReleaseState,
} from '@/lib/stores/apple/types';
import { type ProgressFn, StoreError, isStoreError } from '@/lib/stores/errors';
import type { FetchLike } from '@/lib/stores/http';
import { type IconRead, appleIconUrl, downloadIcon } from '@/lib/stores/icon';
import {
  type GetOptions,
  type JsonApiDocument,
  type Resource,
  createAppleClient,
  indexIncluded,
  qs,
  relId,
  relIds,
  seg,
} from './client';
import { unexpectedResponse } from './errors';
import { createAppleStatsMethods } from './stats';

/**
 * LIVE AppleStore over the App Store Connect API (store-adapter.md §1.1; every call is the documented method, path,
 * query and body of docs/research/app-store-connect-api.md). Built only by stores/registry.ts, which caches the
 * instance (with its JWT cache) on runtime().adapterCache per `${accountId}:${secretUpdatedAt}`; credentials stay
 * inside the returned closure (ADR-0003). Pure I/O: no DB, no audit, no classification; throws only StoreError.
 */
export interface LiveAppleOptions {
  credentials: AppleCredentials;
  /** injectable transport for fake-fetch tests; default global fetch */
  fetch?: FetchLike;
  /** ms clock for the JWT (tests) */
  now?: () => number;
  /** backoff sleep (tests) */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

// ── documented queries ─────────────────────────────────────────────────────────────────────────────────────

/** sync.md §3.1 call A (also the first read of getReleaseContext). Not filtered by state: the phased fallback
 * may be REPLACED_WITH_NEW_VERSION. */
const VERSIONS_QUERY =
  'filter[platform]=IOS&limit=20&include=build,appStoreVersionPhasedRelease' +
  '&fields[appStoreVersions]=versionString,platform,appVersionState,appStoreState,releaseType,earliestReleaseDate,createdDate,build,appStoreVersionPhasedRelease' +
  '&fields[builds]=version,uploadedDate,processingState,expired' +
  '&fields[appStoreVersionPhasedReleases]=phasedReleaseState,currentDayNumber,startDate,totalPauseDuration';

/** sync.md §3.1 call B */
const syncBuildsQuery = (appId: string) =>
  qs`filter[app]=${appId}` +
  '&filter[expired]=false&filter[processingState]=VALID&filter[preReleaseVersion.platform]=IOS&sort=-uploadedDate&limit=50' +
  '&include=preReleaseVersion,buildBetaDetail,betaGroups,betaAppReviewSubmission&limit[betaGroups]=50' +
  '&fields[builds]=version,uploadedDate,expirationDate,expired,processingState,buildAudienceType,usesNonExemptEncryption,preReleaseVersion,buildBetaDetail,betaGroups,betaAppReviewSubmission' +
  '&fields[preReleaseVersions]=version,platform' +
  '&fields[buildBetaDetails]=internalBuildState,externalBuildState,autoNotifyEnabled' +
  '&fields[betaGroups]=name,isInternalGroup,publicLinkEnabled,publicLink,hasAccessToAllBuilds' +
  '&fields[betaAppReviewSubmissions]=betaReviewState,submittedDate';

/** store-adapter.md §1.1 getReleaseContext: release candidates */
const releaseBuildsQuery = (appId: string) =>
  qs`filter[app]=${appId}` +
  '&filter[processingState]=VALID&filter[expired]=false&filter[buildAudienceType]=APP_STORE_ELIGIBLE' +
  '&filter[preReleaseVersion.platform]=IOS&sort=-uploadedDate&limit=50&include=preReleaseVersion';

/** readIcon (ADR-0020): the newest processed iOS build; expired builds keep their icon. */
const iconBuildQuery = (appId: string) =>
  qs`filter[app]=${appId}` +
  '&filter[processingState]=VALID&filter[preReleaseVersion.platform]=IOS&sort=-uploadedDate&limit=1&fields[builds]=iconAssetToken';

const OPEN_SUBMISSIONS_QUERY =
  'filter[platform]=IOS&filter[state]=READY_FOR_REVIEW,UNRESOLVED_ISSUES,WAITING_FOR_REVIEW,IN_REVIEW,CANCELING,COMPLETING' +
  '&include=items,appStoreVersionForReview';

const SYNC_BUILD_PAGES = 3;
const SYNC_BUILD_CAP = 150;
/** extra pages are skipped while the remaining hourly budget is under 20 % (sync.md §3.1) */
const EXTRA_PAGE_BUDGET = 0.2;

// ── attribute schemas (sparse fieldsets: everything optional) ──────────────────────────────────────────────

const str = z.string().nullish();
const bool = z.boolean().nullish();
const num = z.number().nullish();

const versionAttrs = z.object({
  versionString: str,
  appVersionState: str,
  appStoreState: str,
  releaseType: str,
  earliestReleaseDate: str,
  createdDate: str,
});
const buildAttrs = z.object({
  version: str,
  uploadedDate: str,
  expirationDate: str,
  expired: bool,
  processingState: str,
  buildAudienceType: str,
  usesNonExemptEncryption: bool,
});
const phasedAttrs = z.object({ phasedReleaseState: str, startDate: str, currentDayNumber: num, totalPauseDuration: num });
const preReleaseAttrs = z.object({ version: str });
const buildBetaDetailAttrs = z.object({ internalBuildState: str, externalBuildState: str });
const betaReviewAttrs = z.object({ betaReviewState: str, submittedDate: str });
const groupAttrs = z.object({ name: str, isInternalGroup: bool, hasAccessToAllBuilds: bool, publicLinkEnabled: bool, publicLink: str });
const testerAttrs = z.object({ email: str, firstName: str, lastName: str, inviteType: str, state: str });
const stateAttrs = z.object({ state: str });
const localizationAttrs = z.object({ locale: str, whatsNew: str });
const appAttrs = z.object({ name: str, bundleId: str, sku: str });
const iconAttrs = z.object({ iconAssetToken: z.object({ templateUrl: z.string() }).nullish() });
const userAttrs = z.object({ username: str });
const betaLocalizationAttrs = z.object({ locale: str, description: str, feedbackEmail: str });
const reviewDetailAttrs = z.object({
  contactFirstName: str,
  contactLastName: str,
  contactPhone: str,
  contactEmail: str,
  demoAccountName: str,
  demoAccountPassword: str,
  demoAccountRequired: bool,
});

function attrs<S extends z.ZodType>(schema: S, r: Resource, op: string): z.output<S> {
  const parsed = schema.safeParse(r.attributes ?? {});
  if (!parsed.success) throw unexpectedResponse(op, `${r.type} ${r.id}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  return parsed.data;
}

function oneOf<T extends string>(value: string | null | undefined, allowed: readonly T[]): T | null {
  return allowed.find((a) => a === value) ?? null;
}

const PHASED_STATES: readonly PhasedReleaseState[] = ['INACTIVE', 'ACTIVE', 'PAUSED', 'COMPLETE'];
const RELEASE_TYPES = ['MANUAL', 'AFTER_APPROVAL', 'SCHEDULED'] as const;
const AUDIENCES = ['INTERNAL_ONLY', 'APP_STORE_ELIGIBLE'] as const;
const TESTABLE_INTERNAL: readonly string[] = ['READY_FOR_BETA_TESTING', 'IN_BETA_TESTING'];
/** states that prove a version was live once (whatsNew allowed) */
const LIVE_HISTORY_STATES: readonly string[] = [
  'READY_FOR_DISTRIBUTION',
  'REPLACED_WITH_NEW_VERSION',
  'REMOVED_FROM_SALE',
  'DEVELOPER_REMOVED_FROM_SALE',
];
const IN_REVIEW_BETA: readonly string[] = ['WAITING_FOR_REVIEW', 'IN_REVIEW', 'APPROVED'];

// ── normalization ──────────────────────────────────────────────────────────────────────────────────────────

type Included = Map<string, Resource>;

const lookup = (inc: Included, type: string, id: string | null) => (id ? inc.get(`${type}:${id}`) : undefined);

function normalizeVersion(r: Resource, inc: Included, op: string): AppleVersion {
  const a = attrs(versionAttrs, r, op);
  const buildId = relId(r, 'build');
  const build = lookup(inc, 'builds', buildId);
  const phasedRes = lookup(inc, 'appStoreVersionPhasedReleases', relId(r, 'appStoreVersionPhasedRelease'));
  let phased: AppleVersion['phased'] = null;
  if (phasedRes) {
    const p = attrs(phasedAttrs, phasedRes, op);
    const state = oneOf(p.phasedReleaseState, PHASED_STATES);
    if (state) {
      phased = {
        id: phasedRes.id,
        state,
        startDate: p.startDate ?? null,
        day: p.currentDayNumber ?? null,
        totalPauseDuration: p.totalPauseDuration ?? null,
      };
    }
  }
  return {
    id: r.id,
    versionString: a.versionString ?? '',
    state: appleVersionState(a.appVersionState, a.appStoreState),
    legacyState: a.appStoreState ?? null,
    releaseType: oneOf(a.releaseType, RELEASE_TYPES),
    earliestReleaseDate: a.earliestReleaseDate ?? null,
    createdDate: a.createdDate ?? '',
    build: buildId ? { id: buildId, number: (build ? attrs(buildAttrs, build, op).version : null) ?? '' } : null,
    phased,
  };
}

function normalizeVersions(doc: JsonApiDocument, op: string): AppleVersion[] {
  const inc = indexIncluded(doc.included);
  return doc.data.map((r) => normalizeVersion(r, inc, op));
}

function normalizeBuild(r: Resource, inc: Included, op: string): AppleBuild {
  const a = attrs(buildAttrs, r, op);
  const pre = lookup(inc, 'preReleaseVersions', relId(r, 'preReleaseVersion'));
  const detailRes = lookup(inc, 'buildBetaDetails', relId(r, 'buildBetaDetail'));
  const reviewRes = lookup(inc, 'betaAppReviewSubmissions', relId(r, 'betaAppReviewSubmission'));
  const detail = detailRes ? attrs(buildBetaDetailAttrs, detailRes, op) : null;
  const review = reviewRes ? attrs(betaReviewAttrs, reviewRes, op) : null;
  return {
    id: r.id,
    number: a.version ?? '',
    marketingVersion: (pre ? attrs(preReleaseAttrs, pre, op).version : null) ?? null,
    uploadedDate: a.uploadedDate ?? '',
    expirationDate: a.expirationDate ?? null,
    expired: a.expired ?? false,
    processingState: a.processingState ?? 'UNKNOWN',
    audience: oneOf(a.buildAudienceType, AUDIENCES),
    usesNonExemptEncryption: a.usesNonExemptEncryption ?? null,
    internalState: detail?.internalBuildState ?? null,
    externalState: detail?.externalBuildState ?? null,
    betaReview: review?.betaReviewState ? { state: review.betaReviewState, submittedDate: review.submittedDate ?? null } : null,
    groupIds: relIds(r, 'betaGroups'),
  };
}

function normalizeBuilds(doc: JsonApiDocument, op: string): AppleBuild[] {
  const inc = indexIncluded(doc.included);
  return doc.data.map((r) => normalizeBuild(r, inc, op));
}

function normalizeGroup(r: Resource, op: string): AppleBetaGroup {
  const a = attrs(groupAttrs, r, op);
  return {
    id: r.id,
    name: a.name ?? '',
    isInternal: a.isInternalGroup ?? false,
    hasAccessToAllBuilds: a.hasAccessToAllBuilds ?? false,
    publicLinkEnabled: a.publicLinkEnabled ?? false,
    publicLink: a.publicLink ?? null,
  };
}

function normalizeTester(r: Resource, op: string): AppleTester {
  const a = attrs(testerAttrs, r, op);
  return {
    id: r.id,
    email: a.email ?? null,
    firstName: a.firstName ?? null,
    lastName: a.lastName ?? null,
    inviteType: a.inviteType ?? null,
    state: a.state ?? null,
  };
}

function normalizeSubmissions(doc: JsonApiDocument, op: string): AppleSubmission[] {
  const inc = indexIncluded(doc.included);
  return doc.data.map((r) => ({
    id: r.id,
    state: attrs(stateAttrs, r, op).state ?? 'unknown',
    versionId: relId(r, 'appStoreVersionForReview'),
    items: relIds(r, 'items').map((id) => {
      const item = lookup(inc, 'reviewSubmissionItems', id);
      return {
        id,
        state: (item ? attrs(stateAttrs, item, op).state : null) ?? 'unknown',
        // Apple sends item → version linkage only when it is included; the submission's
        // appStoreVersionForReview covers the version item (see submit-plan holdsVersion)
        versionId: item ? relId(item, 'appStoreVersion') : null,
      };
    }),
  }));
}

function normalizeLocalizations(doc: JsonApiDocument, op: string): AppleLocalization[] {
  return doc.data.map((r) => {
    const a = attrs(localizationAttrs, r, op);
    return { id: r.id, locale: a.locale ?? '', whatsNew: a.whatsNew ?? null };
  });
}

/** Items of a submission read with `include=appStoreVersion`: a null versionId is a non-version item. */
function normalizeItems(doc: JsonApiDocument, op: string): AppleSubmission['items'] {
  return doc.data.map((item) => ({
    id: item.id,
    state: attrs(stateAttrs, item, op).state ?? 'unknown',
    versionId: relId(item, 'appStoreVersion'),
  }));
}

function first(doc: JsonApiDocument | null, op: string): Resource {
  const r = doc?.data[0];
  if (!r) throw unexpectedResponse(op, 'missing data');
  return r;
}

function conflict(op: string, message: string): StoreError {
  return new StoreError({ kind: 'state_conflict', store: 'apple', op, message, details: [{ detail: message }] });
}

/** Attaches the progress reached so far to a StoreError thrown mid-flow (store-adapter.md §1.1). */
function withProgress(e: unknown, progress: Record<string, unknown>): unknown {
  if (isStoreError(e) && Object.keys(progress).length > 0) e.progress = { ...progress };
  return e;
}

const ref = (type: string, id: string) => ({ type, id });

// ── adapter ────────────────────────────────────────────────────────────────────────────────────────────────

export function createLiveAppleStore(opts: LiveAppleOptions): AppleStore {
  const client = createAppleClient(opts);

  const budgetAllowsExtraPages = (): boolean => {
    const rl = client.rateLimit();
    return !rl || rl.remaining >= rl.limit * EXTRA_PAGE_BUDGET;
  };

  /** Call A; one extra page only when no READY_FOR_DISTRIBUTION version was seen. */
  async function readVersions(op: string, appId: string, o?: GetOptions): Promise<AppleVersion[]> {
    const doc = await client.get(op, `/v1/apps/${seg(appId)}/appStoreVersions`, VERSIONS_QUERY, o);
    const versions = normalizeVersions(doc, op);
    if (doc.next && !versions.some((v) => v.state === 'READY_FOR_DISTRIBUTION') && budgetAllowsExtraPages()) {
      versions.push(...normalizeVersions(await client.getNext(op, doc.next, o), op));
    }
    return sortVersions(versions);
  }

  async function readGroups(op: string, appId: string, o?: GetOptions): Promise<AppleBetaGroup[]> {
    const doc = await client.getAll(op, `/v1/apps/${seg(appId)}/betaGroups`, 'limit=200', o);
    return doc.data.map((r) => normalizeGroup(r, op));
  }

  /** Is the newest build per audience findable in what was read so far? (sync.md §3.1 call B paging) */
  function audiencesDetermined(builds: AppleBuild[], groups: AppleBetaGroup[]): boolean {
    const external = groups.filter((g) => !g.isInternal).map((g) => g.id);
    const internal = groups.filter((g) => g.isInternal);
    const internalIds = internal.map((g) => g.id);
    const publicDone = external.length === 0 || builds.some((b) => b.groupIds.some((id) => external.includes(id)));
    const privateDone =
      internal.length === 0 ||
      builds.some((b) => b.groupIds.some((id) => internalIds.includes(id))) ||
      (internal.some((g) => g.hasAccessToAllBuilds) && builds.some((b) => TESTABLE_INTERNAL.includes(b.internalState ?? '')));
    return publicDone && privateDone;
  }

  const store: AppleStore = {
    ...createAppleStatsMethods(client, { fetch: opts.fetch, now: opts.now, sleep: opts.sleep, random: opts.random }),

    async testConnection() {
      await client.get('testConnection', '/v1/apps', 'limit=1');
    },

    async listApps(): Promise<AppleAppSummary[]> {
      const op = 'listApps';
      const doc = await client.getAll(op, '/v1/apps', 'limit=200&fields[apps]=name,bundleId,sku,primaryLocale');
      return doc.data.map((r) => {
        const a = attrs(appAttrs, r, op);
        return { id: r.id, name: a.name ?? '', bundleId: a.bundleId ?? '', sku: a.sku ?? '' };
      });
    },

    async readAppState(appId) {
      const op = 'readAppState';
      // scheduled sync defers the account on a 429 instead of retrying (store-adapter.md §4)
      const o: GetOptions = { retryRateLimit: false };
      const [versions, firstBuilds, groups] = await Promise.all([
        readVersions(op, appId, o),
        client.get(op, '/v1/builds', syncBuildsQuery(appId), o),
        readGroups(op, appId, o),
      ]);
      const builds = normalizeBuilds(firstBuilds, op);
      let next = firstBuilds.next;
      for (let page = 1; next && page < SYNC_BUILD_PAGES && builds.length < SYNC_BUILD_CAP; page++) {
        if (audiencesDetermined(builds, groups) || !budgetAllowsExtraPages()) break;
        const doc = await client.getNext(op, next, o);
        builds.push(...normalizeBuilds(doc, op));
        next = doc.next;
      }
      return { appId, versions, builds: builds.slice(0, SYNC_BUILD_CAP), groups, rateLimit: client.rateLimit() };
    },

    async getReleaseContext(appId) {
      const op = 'getReleaseContext';
      const [versions, submissionsDoc, buildsDoc] = await Promise.all([
        readVersions(op, appId),
        client.getAll(op, `/v1/apps/${seg(appId)}/reviewSubmissions`, `${OPEN_SUBMISSIONS_QUERY}&limit[items]=50`),
        client.get(op, '/v1/builds', releaseBuildsQuery(appId)),
      ]);
      const editable = pendingVersion(versions);
      const localizations = editable
        ? normalizeLocalizations(
            await client.getAll(op, `/v1/appStoreVersions/${seg(editable.id)}/appStoreVersionLocalizations`, 'limit=200'),
            op,
          )
        : [];
      return {
        versions,
        submissions: normalizeSubmissions(submissionsDoc, op),
        localizations,
        builds: normalizeBuilds(buildsDoc, op),
        hasLiveHistory: versions.some((v) => LIVE_HISTORY_STATES.includes(v.state)),
      };
    },

    async readIcon(appId, knownKey): Promise<IconRead> {
      const op = 'readIcon';
      const doc = await client.get(op, '/v1/builds', iconBuildQuery(appId), { retryRateLimit: false });
      const build = doc.data[0];
      const templateUrl = build ? attrs(iconAttrs, build, op).iconAssetToken?.templateUrl : undefined;
      if (!templateUrl) return { kind: 'none' };
      if (templateUrl === knownKey) return { kind: 'unchanged', key: templateUrl };
      const icon = await downloadIcon(appleIconUrl(templateUrl), templateUrl, {
        op,
        store: 'apple',
        fetch: opts.fetch,
        sleep: opts.sleep,
        random: opts.random,
      });
      return { kind: 'icon', icon };
    },

    async listGroupTesters(groupId) {
      const op = 'listGroupTesters';
      const doc = await client.getAll(op, `/v1/betaGroups/${seg(groupId)}/betaTesters`, 'limit=200');
      return doc.data.map((r) => normalizeTester(r, op));
    },

    async findAscUser(email) {
      const op = 'findAscUser';
      // the /v1/users filter set is UNCONFIRMED (research gap fill b): list and match the username
      const wanted = email.trim().toLowerCase();
      const doc = await client.getAll(op, '/v1/users', 'limit=200');
      for (const r of doc.data) {
        const username = attrs(userAttrs, r, op).username;
        if (username && username.toLowerCase() === wanted) return { id: r.id, username };
      }
      return null;
    },

    async betaReviewPrecheck(appId, buildId) {
      const op = 'betaReviewPrecheck';
      const [appDoc, buildDoc, submissionsDoc] = await Promise.all([
        client.get(op, `/v1/apps/${seg(appId)}`, 'include=betaAppLocalizations,betaAppReviewDetail'),
        client.get(op, '/v1/builds', qs`filter[id]=${buildId}&include=buildBetaDetail`),
        client.get(op, '/v1/betaAppReviewSubmissions', qs`filter[build]=${buildId}`),
      ]);
      const build = buildDoc.data[0];
      if (!build) {
        const message = `There is no build with id '${buildId}'`;
        throw new StoreError({ kind: 'not_found', store: 'apple', op, message, details: [{ detail: message }] });
      }
      let detailRes = appDoc.included.find((r) => r.type === 'betaAppReviewDetails');
      if (!detailRes) {
        detailRes = (await client.get(op, `/v1/apps/${seg(appId)}/betaAppReviewDetail`)).data[0];
      }
      const blockers: string[] = [];

      const b = attrs(buildAttrs, build, op);
      const betaDetailRes = indexIncluded(buildDoc.included).get(`buildBetaDetails:${relId(build, 'buildBetaDetail') ?? ''}`);
      const betaDetail = betaDetailRes ? attrs(buildBetaDetailAttrs, betaDetailRes, op) : null;
      const missingCompliance = [betaDetail?.internalBuildState, betaDetail?.externalBuildState].includes('MISSING_EXPORT_COMPLIANCE');
      if (b.usesNonExemptEncryption == null || missingCompliance) {
        blockers.push('Export compliance: the encryption question is unanswered');
      }

      const localizations = appDoc.included.filter((r) => r.type === 'betaAppLocalizations').map((r) => attrs(betaLocalizationAttrs, r, op));
      if (localizations.length === 0) blockers.push('Test information: the beta app description is missing');
      for (const l of localizations) {
        const locale = l.locale ?? 'unknown locale';
        if (!l.description?.trim()) blockers.push(`Test information (${locale}): the beta app description is missing`);
        if (!l.feedbackEmail?.trim()) blockers.push(`Test information (${locale}): the feedback email is missing`);
      }

      const d = detailRes ? attrs(reviewDetailAttrs, detailRes, op) : null;
      const contact: [string, string | null | undefined][] = [
        ['first name', d?.contactFirstName],
        ['last name', d?.contactLastName],
        ['email', d?.contactEmail],
        ['phone', d?.contactPhone],
      ];
      const missing = contact.filter(([, v]) => !v?.trim()).map(([k]) => k);
      if (missing.length > 0) blockers.push(`Beta App Review contact is incomplete: ${missing.join(', ')} missing`);
      if (d?.demoAccountRequired && (!d.demoAccountName?.trim() || !d.demoAccountPassword?.trim())) {
        blockers.push('Beta App Review: a sign-in is required but the demo account is missing');
      }

      for (const r of submissionsDoc.data) {
        const state = attrs(betaReviewAttrs, r, op).betaReviewState;
        if (state && IN_REVIEW_BETA.includes(state)) {
          blockers.push(`This build was already submitted for beta review (${state})`);
          break;
        }
      }
      return { blockers, warnings: [] };
    },

    async addBuildToGroup(groupId, buildId) {
      await client.send('addBuildToGroup', 'POST', `/v1/betaGroups/${seg(groupId)}/relationships/builds`, {
        data: [ref('builds', buildId)],
      });
    },

    async removeBuildFromGroup(groupId, buildId) {
      await client.send('removeBuildFromGroup', 'DELETE', `/v1/betaGroups/${seg(groupId)}/relationships/builds`, {
        data: [ref('builds', buildId)],
      });
    },

    async submitBetaReview(buildId) {
      const op = 'submitBetaReview';
      const doc = await client.send(op, 'POST', '/v1/betaAppReviewSubmissions', {
        data: { type: 'betaAppReviewSubmissions', relationships: { build: { data: ref('builds', buildId) } } },
      });
      const state = doc?.data[0] ? attrs(betaReviewAttrs, doc.data[0], op).betaReviewState : null;
      return { state: state ?? 'WAITING_FOR_REVIEW' };
    },

    async declareEncryption(buildId, usesNonExemptEncryption) {
      await client.send('declareEncryption', 'PATCH', `/v1/builds/${seg(buildId)}`, {
        data: { type: 'builds', id: buildId, attributes: { usesNonExemptEncryption } },
      });
    },

    async addTester(appId, groupId, input) {
      const op = 'addTester';
      const email = input.email.trim();
      // this app's tester first, then team-wide: one tester resource per email across the account (research §4)
      let found = (await client.get(op, '/v1/betaTesters', qs`filter[email]=${email}&filter[apps]=${appId}&limit=1`)).data[0];
      found ??= (await client.get(op, '/v1/betaTesters', qs`filter[email]=${email}&limit=1`)).data[0];
      if (found) {
        await client.send(op, 'POST', `/v1/betaGroups/${seg(groupId)}/relationships/betaTesters`, {
          data: [ref('betaTesters', found.id)],
        });
        return normalizeTester(found, op);
      }
      const attributes: Record<string, string> = { email };
      if (input.firstName) attributes.firstName = input.firstName;
      if (input.lastName) attributes.lastName = input.lastName;
      const created = await client.send(op, 'POST', '/v1/betaTesters', {
        data: { type: 'betaTesters', attributes, relationships: { betaGroups: { data: [ref('betaGroups', groupId)] } } },
      });
      return normalizeTester(first(created, op), op);
    },

    async removeTester(groupId, testerId) {
      // group membership only: deleting the tester resource would remove them from every app
      await client.send('removeTester', 'DELETE', `/v1/betaGroups/${seg(groupId)}/relationships/betaTesters`, {
        data: [ref('betaTesters', testerId)],
      });
    },

    async createVersion(appId, input) {
      const op = 'createVersion';
      const relationships: Record<string, { data: { type: string; id: string } }> = { app: { data: ref('apps', appId) } };
      if (input.buildId) relationships.build = { data: ref('builds', input.buildId) };
      const doc = await client.send(op, 'POST', '/v1/appStoreVersions', {
        data: {
          type: 'appStoreVersions',
          attributes: { platform: 'IOS', versionString: input.versionString, releaseType: input.releaseType },
          relationships,
        },
      });
      const version = normalizeVersion(first(doc, op), indexIncluded(doc?.included ?? []), op);
      // the response may omit the build linkage; the build number is then unknown until the next read
      if (!version.build && input.buildId) version.build = { id: input.buildId, number: '' };
      return version;
    },

    async updateVersion(versionId, patch) {
      const attributes: Record<string, string> = {};
      if (patch.versionString !== undefined) attributes.versionString = patch.versionString;
      if (patch.releaseType !== undefined) attributes.releaseType = patch.releaseType;
      if (Object.keys(attributes).length === 0) return;
      await client.send('updateVersion', 'PATCH', `/v1/appStoreVersions/${seg(versionId)}`, {
        data: { type: 'appStoreVersions', id: versionId, attributes },
      });
    },

    async setVersionBuild(versionId, buildId) {
      await client.send('setVersionBuild', 'PATCH', `/v1/appStoreVersions/${seg(versionId)}/relationships/build`, {
        data: ref('builds', buildId),
      });
    },

    async setWhatsNew(versionId, text, onProgress?: ProgressFn) {
      const op = 'setWhatsNew';
      const doc = await client.getAll(op, `/v1/appStoreVersions/${seg(versionId)}/appStoreVersionLocalizations`, 'limit=200');
      const done: string[] = [];
      try {
        for (const loc of normalizeLocalizations(doc, op)) {
          // locales that already have the text are skipped, so a re-run is idempotent
          if (loc.whatsNew !== text) {
            await client.send(op, 'PATCH', `/v1/appStoreVersionLocalizations/${seg(loc.id)}`, {
              data: { type: 'appStoreVersionLocalizations', id: loc.id, attributes: { whatsNew: text } },
            });
          }
          done.push(loc.locale);
          await onProgress?.({ locales: [...done] });
        }
      } catch (e) {
        throw withProgress(e, done.length > 0 ? { locales: [...done] } : {});
      }
      return { locales: done };
    },

    async enablePhasedRelease(versionId) {
      const op = 'enablePhasedRelease';
      // no attributes: the initial state is INACTIVE whatever is sent (research gap fill, phased release)
      const doc = await client.send(op, 'POST', '/v1/appStoreVersionPhasedReleases', {
        data: {
          type: 'appStoreVersionPhasedReleases',
          relationships: { appStoreVersion: { data: ref('appStoreVersions', versionId) } },
        },
      });
      return { phasedId: first(doc, op).id };
    },

    async disablePhasedRelease(phasedId) {
      await client.send('disablePhasedRelease', 'DELETE', `/v1/appStoreVersionPhasedReleases/${seg(phasedId)}`);
    },

    async submitForReview(appId, versionId, onProgress?: ProgressFn) {
      const op = 'submitForReview';
      const open = normalizeSubmissions(
        await client.getAll(op, `/v1/apps/${seg(appId)}/reviewSubmissions`, OPEN_SUBMISSIONS_QUERY),
        op,
      );
      const refusal = submitRefusal(open);
      if (refusal) throw conflict(op, refusal);

      // The re-read may not carry each item's version linkage: read the items of every non-empty draft with it,
      // so a draft holding non-version items (submitted along with the version) is never reused.
      const drafts = await Promise.all(
        open
          .filter((s) => s.state === 'READY_FOR_REVIEW')
          .map(async (s) =>
            s.items.length === 0
              ? s
              : {
                  ...s,
                  items: normalizeItems(
                    await client.getAll(op, `/v1/reviewSubmissions/${seg(s.id)}/items`, 'include=appStoreVersion'),
                    op,
                  ),
                },
          ),
      );
      const choice = chooseDraft(drafts, versionId);
      if ('refusal' in choice) throw conflict(op, choice.refusal);
      const { draft } = choice;

      const progress: Record<string, unknown> = {};
      try {
        let submissionId: string;
        if (draft) {
          submissionId = draft.id;
        } else {
          const created = await client.send(op, 'POST', '/v1/reviewSubmissions', {
            data: { type: 'reviewSubmissions', attributes: { platform: 'IOS' }, relationships: { app: { data: ref('apps', appId) } } },
          });
          submissionId = first(created, op).id;
        }
        progress.submissionId = submissionId;
        await onProgress?.({ ...progress });

        if (!draft || !holdsVersion(draft, versionId)) {
          await client.send(op, 'POST', '/v1/reviewSubmissionItems', {
            data: {
              type: 'reviewSubmissionItems',
              relationships: {
                reviewSubmission: { data: ref('reviewSubmissions', submissionId) },
                appStoreVersion: { data: ref('appStoreVersions', versionId) },
              },
            },
          });
          progress.itemCreated = true;
          await onProgress?.({ ...progress });
        }

        await client.send(op, 'PATCH', `/v1/reviewSubmissions/${seg(submissionId)}`, {
          data: { type: 'reviewSubmissions', id: submissionId, attributes: { submitted: true } },
        });
        return { submissionId, reused: draft !== null };
      } catch (e) {
        throw withProgress(e, progress);
      }
    },

    async cancelReview(submissionId) {
      await client.send('cancelReview', 'PATCH', `/v1/reviewSubmissions/${seg(submissionId)}`, {
        data: { type: 'reviewSubmissions', id: submissionId, attributes: { canceled: true } },
      });
    },

    async resolveAndResubmit(submissionId, onProgress?: ProgressFn) {
      const op = 'resolveAndResubmit';
      const items = await client.getAll(op, `/v1/reviewSubmissions/${seg(submissionId)}/items`);
      const resolvedItemIds: string[] = [];
      const progress = () => ({ submissionId, resolvedItemIds: [...resolvedItemIds] });
      try {
        for (const item of items.data) {
          if (attrs(stateAttrs, item, op).state !== 'REJECTED') continue;
          await client.send(op, 'PATCH', `/v1/reviewSubmissionItems/${seg(item.id)}`, {
            data: { type: 'reviewSubmissionItems', id: item.id, attributes: { resolved: true } },
          });
          resolvedItemIds.push(item.id);
          await onProgress?.(progress());
        }
        await client.send(op, 'PATCH', `/v1/reviewSubmissions/${seg(submissionId)}`, {
          data: { type: 'reviewSubmissions', id: submissionId, attributes: { submitted: true } },
        });
      } catch (e) {
        throw withProgress(e, progress());
      }
      return { resolvedItemIds };
    },

    async removeSubmissionItem(itemId) {
      await client.send('removeSubmissionItem', 'PATCH', `/v1/reviewSubmissionItems/${seg(itemId)}`, {
        data: { type: 'reviewSubmissionItems', id: itemId, attributes: { removed: true } },
      });
    },

    async releaseVersion(versionId) {
      // irreversible: client.send never retries
      await client.send('releaseVersion', 'POST', '/v1/appStoreVersionReleaseRequests', {
        data: {
          type: 'appStoreVersionReleaseRequests',
          relationships: { appStoreVersion: { data: ref('appStoreVersions', versionId) } },
        },
      });
    },

    async setPhasedState(phasedId, state) {
      await client.send('setPhasedState', 'PATCH', `/v1/appStoreVersionPhasedReleases/${seg(phasedId)}`, {
        data: { type: 'appStoreVersionPhasedReleases', id: phasedId, attributes: { phasedReleaseState: state } },
      });
    },
  };
  return store;
}
