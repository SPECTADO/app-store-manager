import { z } from 'zod';
import type { AppleStore } from '@/lib/stores/apple/interface';
import { chooseDraft, submitRefusal } from '@/lib/stores/apple/submit-plan';
import type {
  AppleAppState,
  AppleBuild,
  AppleCreateVersionInput,
  AppleReleaseContext,
  AppleSubmission,
  AppleTeamUser,
  AppleTester,
  AppleTesterInput,
  AppleUpdateVersionInput,
  AppleVersion,
} from '@/lib/stores/apple/types';
import type { ProgressFn, StoreErrorKind } from '@/lib/stores/errors';
import { createMockAppleBuildMethods } from './apple-builds';
import { createMockAppleStatsMethods } from './apple-stats';
import { createMockAppleUserMethods } from './apple-users';
import { mockIconRead } from './icon';
import { MOCK_BAD_APPLE_KEY_ID, type MockAppleApp, type MockWorld } from './fixture';
import {
  APPLE_CLOSED_STATES,
  APPLE_REJECTED_STATES,
  applyDue,
  completeSubmission,
  schedule,
  scheduleAppleReview,
  scheduleBetaReview,
  unschedule,
} from './transitions';
import {
  type MockErrorInit,
  type WorldSource,
  clone,
  mockError,
  nextId,
  nowIso,
  recordCall,
  resolveWorld,
  throwFault,
} from './world';

/**
 * MOCK AppleStore (store-adapter.md §5). Same interface and StoreErrors as LIVE; rules are pessimistic where the
 * research is UNCONFIRMED. Every call first applies due review transitions, then injected faults.
 */

export interface MockAppleOptions {
  /** only keyId matters: MOCKBAD000 → auth on every call */
  credentials: { keyId: string };
  /** explicit world (tests) or omitted: the runtime world, resolved on every call */
  world?: WorldSource;
}

/** Versions in these states can be edited (and submitted). */
const EDITABLE_STATES: readonly string[] = ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'READY_FOR_REVIEW', ...APPLE_REJECTED_STATES];
const OPEN_SUBMISSION_STATES: readonly string[] = [
  'READY_FOR_REVIEW',
  'WAITING_FOR_REVIEW',
  'IN_REVIEW',
  'UNRESOLVED_ISSUES',
  'CANCELING',
  'COMPLETING',
];
const SETTLING_STATES: readonly string[] = ['CANCELING', 'COMPLETING'];

const RATE_LIMIT = { limit: 3500, remaining: 3500 };
const emailSchema = z.email();

export function createMockAppleStore(opts: MockAppleOptions): AppleStore {
  const fail = (op: string, kind: StoreErrorKind, message: string, init?: MockErrorInit) =>
    mockError('apple', op, kind, message, init);

  /** Shared preamble: call log, credentials, due transitions, injected faults. */
  function begin(op: string, args: unknown[]): MockWorld {
    const w = resolveWorld(opts.world);
    recordCall(w, 'apple', op, args);
    if (opts.credentials.keyId === MOCK_BAD_APPLE_KEY_ID) {
      throw fail(op, 'auth', 'Authentication credentials are missing or invalid.', { code: 'NOT_AUTHORIZED' });
    }
    applyDue(w);
    throwFault(w, 'apple', op);
    return w;
  }

  // ── lookups (not_found mirrors a 404 PATH_ERROR / NOT_FOUND) ───────────────────────────────────────────────
  const appOf = (w: MockWorld, op: string, appId: string): MockAppleApp => {
    const app = w.apple[appId];
    if (!app) throw fail(op, 'not_found', `There is no app with id '${appId}'`, { code: 'NOT_FOUND' });
    return app;
  };
  function find<T extends { id: string }>(
    w: MockWorld,
    op: string,
    what: string,
    id: string,
    list: (app: MockAppleApp) => T[],
  ): { app: MockAppleApp; item: T } {
    for (const app of Object.values(w.apple)) {
      const item = list(app).find((x) => x.id === id);
      if (item) return { app, item };
    }
    throw fail(op, 'not_found', `There is no ${what} with id '${id}'`, { code: 'NOT_FOUND' });
  }
  const versionById = (w: MockWorld, op: string, id: string) => find(w, op, 'appStoreVersion', id, (a) => a.versions);
  const buildById = (w: MockWorld, op: string, id: string) => find(w, op, 'build', id, (a) => a.builds);
  const groupById = (w: MockWorld, op: string, id: string) => find(w, op, 'betaGroup', id, (a) => a.groups);
  const submissionById = (w: MockWorld, op: string, id: string) =>
    find(w, op, 'reviewSubmission', id, (a) => a.submissions);
  const itemById = (w: MockWorld, op: string, id: string) => {
    for (const app of Object.values(w.apple)) {
      for (const submission of app.submissions) {
        const item = submission.items.find((i) => i.id === id);
        if (item) return { app, submission, item };
      }
    }
    throw fail(op, 'not_found', `There is no reviewSubmissionItem with id '${id}'`, { code: 'NOT_FOUND' });
  };
  const phasedById = (w: MockWorld, op: string, id: string) => {
    const { app, item } = find(w, op, 'appStoreVersionPhasedRelease', id, (a) =>
      a.versions.flatMap((v) => (v.phased ? [{ id: v.phased.id, version: v }] : [])),
    );
    return { app, version: item.version };
  };

  const hasLiveHistory = (app: MockAppleApp) =>
    app.hasLiveHistory ||
    app.versions.some((v) => v.state === 'READY_FOR_DISTRIBUTION' || v.state === 'REPLACED_WITH_NEW_VERSION');
  const openVersion = (app: MockAppleApp) =>
    newestFirst(app.versions).find((v) => !APPLE_CLOSED_STATES.includes(v.state)) ?? null;
  const openSubmissions = (app: MockAppleApp) => app.submissions.filter((s) => OPEN_SUBMISSION_STATES.includes(s.state));
  /** Team users by username, case-insensitive (design v2-rework §2.5: the former per-app ascUsers). */
  const teamUser = (w: MockWorld, email: string): AppleTeamUser | undefined => {
    const wanted = email.trim().toLowerCase();
    return w.appleTeam.users.find((u) => u.username.toLowerCase() === wanted);
  };
  /** An App Store Connect user of an app = a team user with allAppsVisible or the app in visibleApps. */
  const isAppUser = (u: AppleTeamUser, appId: string) => u.allAppsVisible || u.visibleApps.some((a) => a.id === appId);

  function requireEditable(op: string, v: AppleVersion): void {
    if (!EDITABLE_STATES.includes(v.state)) {
      throw fail(op, 'state_conflict', `Version ${v.versionString} cannot be edited in state ${v.state}`, {
        code: 'STATE_ERROR',
      });
    }
  }

  function requireReleasableBuild(op: string, app: MockAppleApp, buildId: string): AppleBuild {
    const b = app.builds.find((x) => x.id === buildId);
    if (!b) throw fail(op, 'not_found', `There is no build with id '${buildId}' for this app`, { code: 'NOT_FOUND' });
    if (b.processingState !== 'VALID' || b.expired) {
      throw fail(op, 'validation', `Build ${b.number} is not valid for release`, { code: 'ENTITY_ERROR.RELATIONSHIP.INVALID' });
    }
    if (b.audience === 'INTERNAL_ONLY') {
      throw fail(op, 'validation', `Build ${b.number} is for internal testing only`, { code: 'ENTITY_ERROR.RELATIONSHIP.INVALID' });
    }
    return b;
  }

  /** Version train (as LIVE): a build attaches only to the version whose string is the build's marketing version. */
  function requireTrain(op: string, versionString: string, b: AppleBuild): void {
    if (b.marketingVersion !== null && b.marketingVersion !== versionString) {
      throw fail(
        op,
        'validation',
        `The build's version does not match: build ${b.number} is ${b.marketingVersion}, the version is ${versionString}`,
        { code: 'ENTITY_ERROR.RELATIONSHIP.INVALID' },
      );
    }
  }

  function requireUniqueVersionString(op: string, app: MockAppleApp, versionString: string, self?: AppleVersion): void {
    if (app.versions.some((v) => v !== self && v.versionString === versionString)) {
      throw fail(op, 'validation', `The version number ${versionString} has already been used`, {
        code: 'ENTITY_ERROR.ATTRIBUTE.INVALID.DUPLICATE',
      });
    }
  }

  function manualGroup(op: string, w: MockWorld, groupId: string) {
    const found = groupById(w, op, groupId);
    if (found.item.hasAccessToAllBuilds) {
      throw fail(op, 'state_conflict', `Group '${found.item.name}' automatically gets every build`, { code: 'STATE_ERROR' });
    }
    return found;
  }

  return {
    ...createMockAppleStatsMethods(begin),
    ...createMockAppleBuildMethods(begin),
    ...createMockAppleUserMethods(begin),

    async testConnection() {
      begin('testConnection', []);
    },

    async listApps() {
      const w = begin('listApps', []);
      return Object.values(w.apple).map((a) => clone(a.summary));
    },

    async readAppState(appId): Promise<AppleAppState> {
      const w = begin('readAppState', [appId]);
      const app = appOf(w, 'readAppState', appId);
      return {
        appId,
        versions: clone(newestFirst(app.versions).slice(0, 20)),
        builds: clone(syncBuilds(app.builds).slice(0, 50)),
        groups: clone(app.groups),
        rateLimit: { ...RATE_LIMIT },
      };
    },

    async readIcon(appId, knownKey) {
      const w = begin('readIcon', [appId]);
      appOf(w, 'readIcon', appId);
      return mockIconRead('apple', appId, knownKey);
    },

    async getReleaseContext(appId): Promise<AppleReleaseContext> {
      const w = begin('getReleaseContext', [appId]);
      const app = appOf(w, 'getReleaseContext', appId);
      const editable = openVersion(app);
      return {
        versions: clone(newestFirst(app.versions).slice(0, 20)),
        submissions: clone(openSubmissions(app)),
        localizations: clone(editable ? (app.localizations[editable.id] ?? []) : []),
        builds: clone(newestBuilds(app.builds).slice(0, 50)), // every state: eligibility is decided in the domain
        hasLiveHistory: hasLiveHistory(app),
      };
    },

    async listGroupTesters(groupId): Promise<AppleTester[]> {
      const w = begin('listGroupTesters', [groupId]);
      const { app } = groupById(w, 'listGroupTesters', groupId);
      return clone(app.testers[groupId] ?? []);
    },

    async findAscUser(email) {
      const w = begin('findAscUser', [email]);
      const user = teamUser(w, email);
      return user ? { id: user.id, username: user.username } : null;
    },

    async betaReviewPrecheck(appId, buildId) {
      const w = begin('betaReviewPrecheck', [appId, buildId]);
      const app = appOf(w, 'betaReviewPrecheck', appId);
      const b = app.builds.find((x) => x.id === buildId);
      if (!b) throw fail('betaReviewPrecheck', 'not_found', `There is no build with id '${buildId}'`, { code: 'NOT_FOUND' });
      const blockers: string[] = [];
      if (b.usesNonExemptEncryption === null) blockers.push('Export compliance: the encryption question is unanswered');
      if (!app.betaInfoComplete) {
        blockers.push('Test information is incomplete: beta description, feedback email or review contact missing');
      }
      return { blockers, warnings: [] };
    },

    async addBuildToGroup(groupId, buildId) {
      const op = 'addBuildToGroup';
      const w = begin(op, [groupId, buildId]);
      const { app, item: group } = manualGroup(op, w, groupId);
      const b = app.builds.find((x) => x.id === buildId);
      if (!b) throw fail(op, 'not_found', `There is no build with id '${buildId}' for this app`, { code: 'NOT_FOUND' });
      if (b.processingState !== 'VALID' || b.expired) {
        throw fail(op, 'validation', `Build ${b.number} is not valid for testing`, { code: 'ENTITY_ERROR.RELATIONSHIP.INVALID' });
      }
      if (!group.isInternal && b.audience === 'INTERNAL_ONLY') {
        throw fail(op, 'validation', `Build ${b.number} is for internal testing only and cannot be added to an external group`, {
          code: 'ENTITY_ERROR.RELATIONSHIP.INVALID',
        });
      }
      if (b.groupIds.includes(groupId)) return;
      b.groupIds.push(groupId);
      if (group.isInternal && b.internalState === 'READY_FOR_BETA_TESTING') b.internalState = 'IN_BETA_TESTING';
      if (!group.isInternal && b.externalState === 'BETA_APPROVED') b.externalState = 'IN_BETA_TESTING';
    },

    async removeBuildFromGroup(groupId, buildId) {
      const op = 'removeBuildFromGroup';
      const w = begin(op, [groupId, buildId]);
      const { app, item: group } = manualGroup(op, w, groupId);
      const b = app.builds.find((x) => x.id === buildId);
      if (!b) throw fail(op, 'not_found', `There is no build with id '${buildId}' for this app`, { code: 'NOT_FOUND' });
      b.groupIds = b.groupIds.filter((g) => g !== groupId);
      const external = app.groups.filter((g) => !g.isInternal).map((g) => g.id);
      if (!group.isInternal && b.externalState === 'IN_BETA_TESTING' && !b.groupIds.some((g) => external.includes(g))) {
        b.externalState = b.betaReview?.state === 'APPROVED' ? 'BETA_APPROVED' : 'READY_FOR_BETA_SUBMISSION';
      }
    },

    async submitBetaReview(buildId) {
      const op = 'submitBetaReview';
      const w = begin(op, [buildId]);
      const { app, item: b } = buildById(w, op, buildId);
      const external = app.groups.filter((g) => !g.isInternal).map((g) => g.id);
      if (!b.groupIds.some((g) => external.includes(g))) {
        throw fail(op, 'state_conflict', 'Add the build to an external group before submitting it for beta review', {
          code: 'STATE_ERROR',
        });
      }
      if (b.externalState !== 'READY_FOR_BETA_SUBMISSION') {
        throw fail(op, 'state_conflict', `Build ${b.number} cannot be submitted in state ${b.externalState ?? 'unknown'}`, {
          code: 'STATE_ERROR',
        });
      }
      if (b.usesNonExemptEncryption === null || !app.betaInfoComplete) {
        throw fail(op, 'validation', 'Beta App Review information or export compliance is missing', {
          code: 'ENTITY_ERROR.ATTRIBUTE.REQUIRED',
        });
      }
      b.externalState = 'WAITING_FOR_BETA_REVIEW';
      b.betaReview = { state: 'WAITING_FOR_REVIEW', submittedDate: nowIso(w) };
      scheduleBetaReview(w, app.summary.id, b.id);
      return { state: 'WAITING_FOR_REVIEW' };
    },

    async declareEncryption(buildId, usesNonExemptEncryption) {
      const op = 'declareEncryption';
      const w = begin(op, [buildId, usesNonExemptEncryption]);
      const { item: b } = buildById(w, op, buildId);
      if (b.usesNonExemptEncryption !== null) {
        throw fail(op, 'state_conflict', `Export compliance of build ${b.number} is already declared`, { code: 'STATE_ERROR' });
      }
      b.usesNonExemptEncryption = usesNonExemptEncryption;
      if (b.internalState === 'MISSING_EXPORT_COMPLIANCE') b.internalState = 'READY_FOR_BETA_TESTING';
      if (b.externalState === 'MISSING_EXPORT_COMPLIANCE') b.externalState = 'READY_FOR_BETA_SUBMISSION';
    },

    async addTester(appId, groupId, input: AppleTesterInput): Promise<AppleTester> {
      const op = 'addTester';
      const w = begin(op, [appId, groupId, input]);
      const app = appOf(w, op, appId);
      const group = app.groups.find((g) => g.id === groupId);
      if (!group) throw fail(op, 'not_found', `There is no betaGroup with id '${groupId}' for this app`, { code: 'NOT_FOUND' });
      const email = input.email.trim().toLowerCase();
      if (!emailSchema.safeParse(email).success) {
        throw fail(op, 'validation', `'${input.email}' is not a valid email address`, { code: 'ENTITY_ERROR.ATTRIBUTE.INVALID' });
      }
      const ascUser = teamUser(w, email);
      if (group.isInternal && !(ascUser && isAppUser(ascUser, appId))) {
        throw fail(op, 'state_conflict', 'Tester(s) cannot be assigned: internal groups accept only App Store Connect users', {
          code: 'STATE_ERROR',
        });
      }
      const list = (app.testers[groupId] ??= []);
      const inGroup = list.find((t) => t.email?.toLowerCase() === email);
      if (inGroup) return clone(inGroup);
      // one tester record per email across the account's apps: link it, never duplicate
      const known = Object.values(w.apple)
        .flatMap((a) => Object.values(a.testers).flat())
        .find((t) => t.email?.toLowerCase() === email);
      const tester: AppleTester = known
        ? clone(known)
        : {
            id: nextId(w),
            email,
            firstName: input.firstName ?? null,
            lastName: input.lastName ?? null,
            inviteType: 'EMAIL',
            state: 'INVITED',
          };
      list.push(tester);
      return clone(tester);
    },

    async removeTester(groupId, testerId) {
      const op = 'removeTester';
      const w = begin(op, [groupId, testerId]);
      const { app } = groupById(w, op, groupId);
      const list = app.testers[groupId] ?? [];
      const i = list.findIndex((t) => t.id === testerId);
      if (i < 0) throw fail(op, 'not_found', `Tester '${testerId}' is not in this group`, { code: 'NOT_FOUND' });
      list.splice(i, 1);
    },

    async createVersion(appId, input: AppleCreateVersionInput): Promise<AppleVersion> {
      const op = 'createVersion';
      const w = begin(op, [appId, input]);
      const app = appOf(w, op, appId);
      const open = openVersion(app);
      if (open) {
        throw fail(op, 'state_conflict', `Version ${open.versionString} is already in preparation or review`, {
          code: 'STATE_ERROR',
        });
      }
      requireUniqueVersionString(op, app, input.versionString);
      const b = input.buildId ? requireReleasableBuild(op, app, input.buildId) : null;
      if (b) requireTrain(op, input.versionString, b);
      const v: AppleVersion = {
        id: nextId(w),
        versionString: input.versionString,
        state: 'PREPARE_FOR_SUBMISSION',
        legacyState: null,
        releaseType: input.releaseType,
        earliestReleaseDate: null,
        createdDate: nowIso(w),
        build: b ? { id: b.id, number: b.number } : null,
        phased: null,
      };
      app.versions.push(v);
      app.localizations[v.id] = localesFor(app).map((locale) => ({ id: nextId(w), locale, whatsNew: null }));
      return clone(v);
    },

    async updateVersion(versionId, patch: AppleUpdateVersionInput) {
      const op = 'updateVersion';
      const w = begin(op, [versionId, patch]);
      const { app, item: v } = versionById(w, op, versionId);
      requireEditable(op, v);
      if (patch.versionString !== undefined) {
        requireUniqueVersionString(op, app, patch.versionString, v);
        const held = v.build ? app.builds.find((x) => x.id === v.build?.id) : undefined;
        if (held) requireTrain(op, patch.versionString, held);
        v.versionString = patch.versionString;
      }
      if (patch.releaseType !== undefined) v.releaseType = patch.releaseType;
    },

    async setVersionBuild(versionId, buildId) {
      const op = 'setVersionBuild';
      const w = begin(op, [versionId, buildId]);
      const { app, item: v } = versionById(w, op, versionId);
      requireEditable(op, v);
      const b = requireReleasableBuild(op, app, buildId);
      requireTrain(op, v.versionString, b);
      v.build = { id: b.id, number: b.number };
    },

    async setWhatsNew(versionId, text, onProgress?: ProgressFn) {
      const op = 'setWhatsNew';
      const w = begin(op, [versionId, text]);
      const { app, item: v } = versionById(w, op, versionId);
      if (!hasLiveHistory(app)) {
        throw fail(op, 'validation', "What's New cannot be set on the first version of an app", {
          code: 'ENTITY_ERROR.ATTRIBUTE.INVALID',
        });
      }
      requireEditable(op, v);
      const locales = app.localizations[v.id] ?? [];
      const done: string[] = [];
      for (const loc of locales) {
        throwFault(w, 'apple', `${op}.locale`, { locales: [...done] });
        if (loc.whatsNew !== text) loc.whatsNew = text; // a re-run skips locales that already have the text
        done.push(loc.locale);
        await onProgress?.({ locales: [...done] });
      }
      return { locales: done };
    },

    async enablePhasedRelease(versionId) {
      const op = 'enablePhasedRelease';
      const w = begin(op, [versionId]);
      const { item: v } = versionById(w, op, versionId);
      if (v.phased) throw fail(op, 'state_conflict', 'A phased release already exists for this version', { code: 'STATE_ERROR' });
      if (!EDITABLE_STATES.includes(v.state) && v.state !== 'PENDING_DEVELOPER_RELEASE') {
        throw fail(op, 'state_conflict', `Phased release cannot be enabled in state ${v.state}`, { code: 'STATE_ERROR' });
      }
      v.phased = { id: nextId(w), state: 'INACTIVE', startDate: null, day: null, totalPauseDuration: null };
      return { phasedId: v.phased.id };
    },

    async disablePhasedRelease(phasedId) {
      const op = 'disablePhasedRelease';
      const w = begin(op, [phasedId]);
      const { version } = phasedById(w, op, phasedId);
      if (version.phased?.state !== 'INACTIVE') {
        throw fail(op, 'state_conflict', 'A phased release can only be removed before it starts', { code: 'STATE_ERROR' });
      }
      version.phased = null;
    },

    async submitForReview(appId, versionId, onProgress?: ProgressFn) {
      const op = 'submitForReview';
      const w = begin(op, [appId, versionId]);
      const app = appOf(w, op, appId);
      const v = app.versions.find((x) => x.id === versionId);
      if (!v) throw fail(op, 'not_found', `There is no appStoreVersion with id '${versionId}' for this app`, { code: 'NOT_FOUND' });
      const open = openSubmissions(app);
      const refusal = submitRefusal(open);
      if (refusal) throw fail(op, 'state_conflict', refusal, { code: 'STATE_ERROR' });
      requireEditable(op, v);
      if (!v.build) {
        throw fail(op, 'validation', 'Choose a build before submitting for review', { code: 'ENTITY_ERROR.RELATIONSHIP.REQUIRED' });
      }
      const choice = chooseDraft(open, v.id);
      if ('refusal' in choice) throw fail(op, 'state_conflict', choice.refusal, { code: 'STATE_ERROR' });

      let sub: AppleSubmission | undefined = choice.draft ?? undefined;
      const reused = sub !== undefined;
      if (!sub) {
        throwFault(w, 'apple', `${op}.create`);
        sub = { id: nextId(w), state: 'READY_FOR_REVIEW', versionId: null, items: [] };
        app.submissions.push(sub);
      }
      const progress: Record<string, unknown> = { submissionId: sub.id };
      await onProgress?.({ ...progress });
      if (!sub.items.some((i) => i.versionId === v.id && i.state !== 'REMOVED')) {
        throwFault(w, 'apple', `${op}.addItem`, progress);
        sub.items.push({ id: nextId(w), state: 'READY_FOR_REVIEW', versionId: v.id });
        sub.versionId = v.id;
        v.state = 'READY_FOR_REVIEW';
        progress.itemCreated = true;
        await onProgress?.({ ...progress });
      }
      throwFault(w, 'apple', `${op}.submit`, progress);
      sub.state = 'WAITING_FOR_REVIEW';
      v.state = 'WAITING_FOR_REVIEW';
      scheduleAppleReview(w, appId, sub.id);
      return { submissionId: sub.id, reused };
    },

    async cancelReview(submissionId) {
      const op = 'cancelReview';
      const w = begin(op, [submissionId]);
      const { app, item: sub } = submissionById(w, op, submissionId);
      if (SETTLING_STATES.includes(sub.state)) {
        throw fail(op, 'state_conflict', 'The previous submission is still settling: wait and refresh', { code: 'STATE_ERROR' });
      }
      if (!OPEN_SUBMISSION_STATES.includes(sub.state)) {
        throw fail(op, 'state_conflict', `The submission is already ${sub.state}`, { code: 'STATE_ERROR' });
      }
      sub.state = 'CANCELING'; // the version keeps its state (e.g. WAITING_FOR_REVIEW) until the cancel completes
      unschedule(w, `asr:${sub.id}:`);
      schedule(w, 'apple', app.summary.id, 1, `asr:${sub.id}:CANCELED`);
    },

    async resolveAndResubmit(submissionId, onProgress?: ProgressFn) {
      const op = 'resolveAndResubmit';
      const w = begin(op, [submissionId]);
      const { app, item: sub } = submissionById(w, op, submissionId);
      if (sub.state !== 'UNRESOLVED_ISSUES') {
        throw fail(op, 'state_conflict', `Only a submission with unresolved issues can be resubmitted (it is ${sub.state})`, {
          code: 'STATE_ERROR',
        });
      }
      const resolvedItemIds: string[] = [];
      for (const item of sub.items.filter((i) => i.state === 'REJECTED')) {
        throwFault(w, 'apple', `${op}.resolve`, { submissionId, resolvedItemIds: [...resolvedItemIds] });
        item.state = 'READY_FOR_REVIEW';
        resolvedItemIds.push(item.id);
        await onProgress?.({ submissionId, resolvedItemIds: [...resolvedItemIds] });
      }
      throwFault(w, 'apple', `${op}.submit`, { submissionId, resolvedItemIds: [...resolvedItemIds] });
      sub.state = 'WAITING_FOR_REVIEW';
      for (const item of sub.items) {
        const v = app.versions.find((x) => x.id === item.versionId);
        if (v && item.state === 'READY_FOR_REVIEW' && APPLE_REJECTED_STATES.includes(v.state)) v.state = 'WAITING_FOR_REVIEW';
      }
      scheduleAppleReview(w, app.summary.id, sub.id);
      return { resolvedItemIds };
    },

    async removeSubmissionItem(itemId) {
      const op = 'removeSubmissionItem';
      const w = begin(op, [itemId]);
      const { app, submission, item } = itemById(w, op, itemId);
      if (submission.state !== 'UNRESOLVED_ISSUES' && submission.state !== 'READY_FOR_REVIEW') {
        throw fail(op, 'state_conflict', `Items cannot be removed while the submission is ${submission.state}`, {
          code: 'STATE_ERROR',
        });
      }
      if (item.state === 'REMOVED') throw fail(op, 'state_conflict', 'The item was already removed', { code: 'STATE_ERROR' });
      item.state = 'REMOVED';
      const v = app.versions.find((x) => x.id === item.versionId);
      if (v && (EDITABLE_STATES.includes(v.state) || v.state === 'ACCEPTED')) v.state = 'DEVELOPER_REJECTED';
      // removing every rejected item completes the submission; accepted items then proceed
      if (submission.state === 'UNRESOLVED_ISSUES' && !submission.items.some((i) => i.state === 'REJECTED')) {
        completeSubmission(w, app, submission.id);
      }
    },

    async releaseVersion(versionId) {
      const op = 'releaseVersion';
      const w = begin(op, [versionId]);
      const { app, item: v } = versionById(w, op, versionId);
      if (v.state !== 'PENDING_DEVELOPER_RELEASE') {
        throw fail(op, 'state_conflict', `Version ${v.versionString} cannot be released in state ${v.state}`, {
          code: 'STATE_ERROR',
        });
      }
      v.state = 'PROCESSING_FOR_DISTRIBUTION';
      schedule(w, 'apple', app.summary.id, 1, `asv:${v.id}:READY_FOR_DISTRIBUTION`);
    },

    async setPhasedState(phasedId, state) {
      const op = 'setPhasedState';
      const w = begin(op, [phasedId, state]);
      const { version } = phasedById(w, op, phasedId);
      const phased = version.phased;
      if (!phased) throw fail(op, 'not_found', `There is no phased release with id '${phasedId}'`, { code: 'NOT_FOUND' });
      if (version.state !== 'READY_FOR_DISTRIBUTION') {
        throw fail(op, 'state_conflict', 'The phased release can only change once the version is live', { code: 'STATE_ERROR' });
      }
      const allowed =
        (phased.state === 'ACTIVE' && (state === 'PAUSED' || state === 'COMPLETE')) ||
        (phased.state === 'PAUSED' && (state === 'ACTIVE' || state === 'COMPLETE'));
      if (!allowed) {
        throw fail(op, 'state_conflict', `The phased release cannot change from ${phased.state} to ${state}`, {
          code: 'STATE_ERROR',
        });
      }
      phased.state = state;
    },
  };
}

function newestFirst(versions: AppleVersion[]): AppleVersion[] {
  return [...versions].sort((a, b) => b.createdDate.localeCompare(a.createdDate));
}

function newestBuilds(builds: AppleBuild[]): AppleBuild[] {
  return [...builds].sort((a, b) => b.uploadedDate.localeCompare(a.uploadedDate));
}

/** What the sync read (call B) returns: processing and valid builds that are not expired, newest upload first. */
function syncBuilds(builds: AppleBuild[]): AppleBuild[] {
  return newestBuilds(builds).filter((b) => (b.processingState === 'PROCESSING' || b.processingState === 'VALID') && !b.expired);
}

/** Locales of a new version: those of the newest version that has localizations, else en-US. */
function localesFor(app: MockAppleApp): string[] {
  for (const v of newestFirst(app.versions)) {
    const locs = app.localizations[v.id];
    if (locs?.length) return locs.map((l) => l.locale);
  }
  return ['en-US'];
}
