import { and, eq, gte, inArray } from 'drizzle-orm';
import { auditLog, snapshots } from '@/db/schema';
import { GuardError, isGuardError } from '@/lib/actions/result';
import { db } from '@/lib/db';
import { testflightBuildSlot } from '@/lib/domain/channels';
import {
  allowedBuildActions,
  groupSendRefusal,
  needsBetaReview,
  publicLinkRefusal,
} from '@/lib/domain/release-stage';
import type { TestFlightBuildAction } from '@/lib/domain/types';
import type { AppleStore } from '@/lib/stores/apple/interface';
import type {
  AppleAppState,
  AppleBetaGroup,
  AppleBuild,
  AppleInventoryBuild,
  ApplePublicLinkPatch,
  AppleTeamUser,
  AppleTester,
  AppleTesterInput,
} from '@/lib/stores/apple/types';
import { isStoreError, storeErrorMessage, StoreError } from '@/lib/stores/errors';
import type { Actor, AppleSnapshotState, ChannelRow, ChannelSlot } from '@/lib/domain/types';
import { assertAllowed, loadStoreApp, runStoreAction, runStoreBatch, storeFor } from './common';
import type { BatchItemResult, LoadedStoreApp } from './common';

/**
 * TestFlight services (screens.md §3, domain-model.md §5.3). Every mutation re-reads the app from the store,
 * re-checks `allowedBuildActions` on that fresh state and runs through runStoreAction (audited).
 */

const BETA_REVIEW_OPEN = ['WAITING_FOR_BETA_REVIEW', 'IN_BETA_REVIEW', 'WAITING_FOR_REVIEW', 'IN_REVIEW'];
/** Apple's per-app limit of beta review submissions per 24 h (store-adapter.md §1.1). */
export const BETA_SUBMISSIONS_PER_DAY = 6;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface BetaReviewInfo {
  /** adapter precheck blockers: disable the submit button */
  blockers: string[];
  /** adapter warnings + snapshot warnings + audit-log warnings: shown, do not block */
  warnings: string[];
}

/** Pure part of the warnings: other builds of the same marketing version in review, and the 24 h submission count. */
export function betaReviewWarnings(
  builds: readonly AppleBuild[],
  build: AppleBuild,
  submissionsLast24h: number,
): string[] {
  const out: string[] = [];
  if (build.marketingVersion) {
    const others = builds.filter(
      (b) =>
        b.id !== build.id &&
        b.marketingVersion === build.marketingVersion &&
        (BETA_REVIEW_OPEN.includes(b.externalState ?? '') || BETA_REVIEW_OPEN.includes(b.betaReview?.state ?? '')),
    );
    if (others.length > 0) {
      out.push(
        `Build ${others.map((b) => b.number).join(', ')} of version ${build.marketingVersion} is already in beta review: Apple may reject or queue a second build of the same version`,
      );
    }
  }
  if (submissionsLast24h >= BETA_SUBMISSIONS_PER_DAY) {
    out.push(
      `${submissionsLast24h} beta review submissions for this app in the last 24 h (Apple allows ${BETA_SUBMISSIONS_PER_DAY} per app per day)`,
    );
  }
  return out;
}

function snapshotApple(storeAppId: string): AppleSnapshotState | null {
  const row = db().select().from(snapshots).where(eq(snapshots.storeAppId, storeAppId)).get();
  return row?.data?.apple ?? null;
}

/**
 * Beta review submissions of the last 24 h: a successful 'apple.tf.beta_review_submit', or an 'apple.tf.build_add'
 * (sendBuildToGroup) whose progress shows the submit step done.
 */
function submissionsLast24h(storeAppId: string, now: number): number {
  return db()
    .select({ action: auditLog.action, outcome: auditLog.outcome, progress: auditLog.progress })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.storeAppId, storeAppId),
        inArray(auditLog.action, ['apple.tf.beta_review_submit', 'apple.tf.build_add']),
        gte(auditLog.at, new Date(now - DAY_MS)),
      ),
    )
    .all()
    .filter((r) => {
      if (r.action === 'apple.tf.beta_review_submit') return r.outcome === 'ok';
      const done = r.progress?.done;
      return Array.isArray(done) && done.includes('submitBetaReview');
    }).length;
}

function appleStoreOf(loaded: LoadedStoreApp): AppleStore {
  if (loaded.app.store !== 'apple') throw new GuardError('This is not an Apple app');
  return storeFor({ ...loaded, app: { ...loaded.app, store: 'apple' } });
}

/** Precheck blockers of the adapter merged with the snapshot and audit-log warnings (store-adapter.md §1.1). */
export async function betaReviewInfo(
  storeAppId: string,
  buildId: string,
  now: () => number = Date.now,
): Promise<BetaReviewInfo> {
  const loaded = await loadStoreApp(storeAppId);
  const precheck = await appleStoreOf(loaded).betaReviewPrecheck(loaded.app.storeRef, buildId);
  const builds = snapshotApple(storeAppId)?.builds ?? [];
  const build = builds.find((b) => b.id === buildId);
  const local = build ? betaReviewWarnings(builds, build, submissionsLast24h(storeAppId, now())) : [];
  return { blockers: [...precheck.blockers], warnings: [...precheck.warnings, ...local] };
}

interface Located {
  state: AppleAppState;
  build: AppleBuild;
  group: AppleBetaGroup | null;
}

function locate(state: AppleAppState, buildId: string, groupId?: string): Located {
  const build = state.builds.find((b) => b.id === buildId);
  if (!build) throw new GuardError('This build no longer exists in App Store Connect');
  if (groupId === undefined) return { state, build, group: null };
  const group = state.groups.find((g) => g.id === groupId);
  if (!group) throw new GuardError('This TestFlight group no longer exists');
  return { state, build, group };
}

/** Human names from the last snapshot, for the audit target (the fresh read decides, this only labels). */
function labels(storeAppId: string, buildId: string, groupId?: string) {
  const apple = snapshotApple(storeAppId);
  const build = apple?.builds.find((b) => b.id === buildId);
  const group = groupId ? apple?.groups.find((g) => g.id === groupId) : undefined;
  return {
    build: build ? `${build.marketingVersion ?? '?'} (${build.number})` : `build ${buildId}`,
    version: build?.marketingVersion ?? undefined,
    buildNumber: build?.number,
    group: group?.name ?? groupId,
  };
}

type Names = ReturnType<typeof labels>;

/** The fresh build replaces the snapshot labels (a build outside the sync window is not in the snapshot). */
function nameBuild(names: Names, params: Record<string, unknown>, build: AppleBuild): void {
  names.build = `${build.marketingVersion ?? '?'} (${build.number})`;
  names.version = build.marketingVersion ?? undefined;
  names.buildNumber = build.number;
  params.version = names.version;
  params.buildNumber = names.buildNumber;
}

export const BUILD_NOT_FOUND = 'Build not found among the newest 200 builds or in this TestFlight group';

/**
 * One build read the way the channel page reads it (design v2-rework §4.5): from the builds of `groupId` when given
 * (any age, expired or not), else from the newest 200. Never from readAppState, which holds only the sync window.
 */
async function freshBuild(
  store: AppleStore,
  appId: string,
  buildId: string,
  groupId?: string,
): Promise<{ build: AppleInventoryBuild; groups: AppleBetaGroup[] }> {
  if (groupId) {
    const inGroup = await store.listBuilds(appId, { groupId });
    const build = inGroup.builds.find((b) => b.id === buildId);
    if (build) return { build, groups: inGroup.groups };
  }
  const newest = await store.listBuilds(appId, { maxPages: 1 });
  const build = newest.builds.find((b) => b.id === buildId);
  if (!build) throw new GuardError(BUILD_NOT_FOUND);
  return { build, groups: newest.groups };
}

function refuse(action: TestFlightBuildAction, l: Pick<Located, 'build' | 'group'>): string {
  switch (action) {
    case 'addBuildToGroup':
      if (l.group?.hasAccessToAllBuilds) return 'This group receives all builds automatically';
      if (l.build.groupIds.includes(l.group?.id ?? '')) return 'The build is already in this group';
      if (l.build.audience === 'INTERNAL_ONLY' && l.group && !l.group.isInternal) {
        return 'This build is for internal testing only and cannot be added to an external group';
      }
      return 'The build is expired or not processed yet, so it cannot be added to a group';
    case 'removeBuildFromGroup':
      return l.group?.hasAccessToAllBuilds
        ? 'This group receives all builds automatically: the build cannot be removed'
        : 'The build is not in this group';
    case 'submitBetaReview':
      return 'The build is not ready for beta review (it must be in an external group, ready for submission, with no precheck blockers)';
    case 'declareEncryption':
      return 'This build does not need an export compliance answer';
    default:
      return 'This action is not available in the current state';
  }
}

export interface BuildGroupInput {
  storeAppId: string;
  buildId: string;
  groupId: string;
}

async function buildGroupAction(
  actor: Actor,
  input: BuildGroupInput,
  kind: 'addBuildToGroup' | 'removeBuildFromGroup',
): Promise<void> {
  const names = labels(input.storeAppId, input.buildId, input.groupId);
  const params: Record<string, unknown> = {
    buildId: input.buildId,
    version: names.version,
    buildNumber: names.buildNumber,
    groupId: input.groupId,
    groupName: names.group,
  };
  await runStoreAction({
    actor,
    storeAppId: input.storeAppId,
    store: 'apple',
    action: kind === 'addBuildToGroup' ? 'apple.tf.build_add' : 'apple.tf.build_remove',
    target: (l) => `${l.product.name} · TestFlight '${names.group}' ${kind === 'addBuildToGroup' ? '←' : '✕'} ${names.build}`,
    params,
    async check({ loaded, store }) {
      if (kind === 'removeBuildFromGroup') {
        // the same read as the channel page: every build of the group, of any age, expired or not
        const inventory = await store.listBuilds(loaded.app.storeRef, { groupId: input.groupId });
        const group = inventory.groups.find((g) => g.id === input.groupId);
        if (!group) throw new GuardError('This TestFlight group no longer exists');
        names.group = group.name;
        params.groupName = group.name;
        const build = inventory.builds.find((b) => b.id === input.buildId);
        if (!build) {
          throw new GuardError(
            group.hasAccessToAllBuilds
              ? 'This group receives all builds automatically: the build cannot be removed'
              : 'The build is not in this group',
          );
        }
        nameBuild(names, params, build);
        assertAllowed(allowedBuildActions(build, group, { groups: inventory.groups }), kind, refuse(kind, { build, group }));
        return;
      }
      const state = await store.readAppState(loaded.app.storeRef);
      const located = locate(state, input.buildId, input.groupId);
      const allowed = allowedBuildActions(located.build, located.group, { groups: state.groups });
      assertAllowed(allowed, kind, refuse(kind, located));
    },
    run: async ({ store }) =>
      kind === 'addBuildToGroup'
        ? store.addBuildToGroup(input.groupId, input.buildId)
        : store.removeBuildFromGroup(input.groupId, input.buildId),
  });
}

export const addBuildToGroup = (actor: Actor, input: BuildGroupInput) => buildGroupAction(actor, input, 'addBuildToGroup');
export const removeBuildFromGroup = (actor: Actor, input: BuildGroupInput) =>
  buildGroupAction(actor, input, 'removeBuildFromGroup');

/** `groupId`: the group page the build was opened from, so a build older than the newest 200 is still found. */
export async function submitBetaReview(
  actor: Actor,
  input: { storeAppId: string; buildId: string; groupId?: string | undefined },
): Promise<void> {
  const names = labels(input.storeAppId, input.buildId);
  const params: Record<string, unknown> = { buildId: input.buildId, version: names.version, buildNumber: names.buildNumber };
  await runStoreAction({
    actor,
    storeAppId: input.storeAppId,
    store: 'apple',
    action: 'apple.tf.beta_review_submit',
    target: (l) => `${l.product.name} · Beta App Review ← ${names.build}`,
    params,
    async check({ loaded, store }) {
      const fresh = await freshBuild(store, loaded.app.storeRef, input.buildId, input.groupId);
      nameBuild(names, params, fresh.build);
      const l = { build: fresh.build, group: null };
      const precheck = await store.betaReviewPrecheck(loaded.app.storeRef, input.buildId);
      const allowed = allowedBuildActions(l.build, null, { groups: fresh.groups, precheckBlockers: precheck.blockers });
      if (precheck.blockers.length > 0) {
        throw new GuardError(`Beta review is blocked: ${precheck.blockers.join('; ')}`);
      }
      assertAllowed(allowed, 'submitBetaReview', refuse('submitBetaReview', l));
    },
    run: async ({ store }) => store.submitBetaReview(input.buildId),
  });
}

export async function declareEncryption(
  actor: Actor,
  input: { storeAppId: string; buildId: string; usesNonExemptEncryption: boolean; groupId?: string | undefined },
): Promise<void> {
  const names = labels(input.storeAppId, input.buildId);
  const params: Record<string, unknown> = {
    buildId: input.buildId,
    version: names.version,
    buildNumber: names.buildNumber,
    usesNonExemptEncryption: input.usesNonExemptEncryption,
  };
  await runStoreAction({
    actor,
    storeAppId: input.storeAppId,
    store: 'apple',
    action: 'apple.tf.encryption_declare',
    target: (l) => `${l.product.name} · Export compliance ← ${names.build}`,
    params,
    async check({ loaded, store }) {
      const fresh = await freshBuild(store, loaded.app.storeRef, input.buildId, input.groupId);
      nameBuild(names, params, fresh.build);
      const l = { build: fresh.build, group: null };
      assertAllowed(allowedBuildActions(l.build, null, { groups: fresh.groups }), 'declareEncryption', refuse('declareEncryption', l));
    },
    run: async ({ store }) => store.declareEncryption(input.buildId, input.usesNonExemptEncryption),
  });
}

export const NOT_AN_ASC_USER = 'Not an App Store Connect user: invite them in Users and Access first';

/** Single-tester add (kept for the old callers): one `addTesters` batch of one, a non-ok result thrown. */
export async function addTester(
  actor: Actor,
  input: { storeAppId: string; groupId: string; email: string; firstName?: string; lastName?: string },
): Promise<void> {
  const { storeAppId, groupId, ...tester } = input;
  const [result] = await addTesters(actor, { storeAppId, groupId, testers: [tester] });
  if (!result || result.status === 'ok') return;
  if (result.status === 'error' && result.kind !== 'internal') {
    throw new StoreError({ kind: result.kind, store: 'apple', op: 'addTester', message: result.message });
  }
  if (result.status === 'error') throw new Error(result.message);
  throw new GuardError(result.message);
}

export async function removeTester(
  actor: Actor,
  input: { storeAppId: string; groupId: string; testerId: string },
): Promise<void> {
  const group = snapshotApple(input.storeAppId)?.groups.find((g) => g.id === input.groupId);
  // The audit target names the tester from the fresh read in `check`, never from the caller (the target is
  // resolved again after `check`); a tester without an email (joined by public link) is named by its id.
  let tester = input.testerId;
  await runStoreAction({
    actor,
    storeAppId: input.storeAppId,
    store: 'apple',
    action: 'apple.tf.tester_remove',
    target: (l) => `${l.product.name} · TestFlight '${group?.name ?? input.groupId}' ✕ ${tester}`,
    params: { groupId: input.groupId, groupName: group?.name, testerId: input.testerId },
    async check({ loaded, store }) {
      const groups = await store.listBetaGroups(loaded.app.storeRef);
      if (!groups.some((g) => g.id === input.groupId)) throw new GuardError('This TestFlight group no longer exists');
      const found = (await store.listGroupTesters(input.groupId)).find((t) => t.id === input.testerId);
      if (!found) throw new GuardError('This tester is not in this group');
      tester = found.email || input.testerId;
    },
    run: async ({ store }) => store.removeTester(input.groupId, input.testerId),
  });
}

/** Testers of one group, read on demand (never cached). The group must belong to this app. */
export async function listGroupTesters(storeAppId: string, groupId: string): Promise<AppleTester[]> {
  const loaded = await loadStoreApp(storeAppId);
  const group = snapshotApple(storeAppId)?.groups.find((g) => g.id === groupId);
  if (!group) throw new GuardError('Unknown TestFlight group for this app');
  return appleStoreOf(loaded).listGroupTesters(groupId);
}

/** Per build: the group ids it may be added to, and whether Beta App Review / export compliance apply. */
export interface BuildRowActions {
  addTo: AppleBetaGroup[];
  removeFrom: AppleBetaGroup[];
  submitBetaReview: boolean;
  declareEncryption: boolean;
}

export function buildRowActions(
  build: AppleBuild,
  groups: readonly AppleBetaGroup[],
  precheckBlockers?: readonly string[],
): BuildRowActions {
  const ctx = { groups, ...(precheckBlockers ? { precheckBlockers } : {}) };
  const addTo: AppleBetaGroup[] = [];
  const removeFrom: AppleBetaGroup[] = [];
  for (const g of groups) {
    const allowed = allowedBuildActions(build, g, ctx);
    if (allowed.includes('addBuildToGroup')) addTo.push(g);
    if (allowed.includes('removeBuildFromGroup')) removeFrom.push(g);
  }
  const general = allowedBuildActions(build, null, ctx);
  return {
    addTo,
    removeFrom,
    submitBetaReview: general.includes('submitBetaReview'),
    declareEncryption: general.includes('declareEncryption'),
  };
}

/**
 * C2 token of declareEncryption: the build number, from the last snapshot, else from a fresh read (a build outside
 * the sync window is listed on the channel page but is not in the snapshot); null when the build is unknown.
 */
export async function encryptionConfirmToken(storeAppId: string, buildId: string, groupId?: string): Promise<string | null> {
  const known = snapshotApple(storeAppId)?.builds.find((b) => b.id === buildId)?.number;
  if (known) return known;
  try {
    const loaded = await loadStoreApp(storeAppId);
    return (await freshBuild(appleStoreOf(loaded), loaded.app.storeRef, buildId, groupId)).build.number;
  } catch (e) {
    if (isGuardError(e)) return null;
    throw e;
  }
}


// ── Channels, testers and public link (design v2-rework §4.5) ──────────────────────────────────────────────

export const NEWEST_BUILDS_ONLY = 'Build not found among the newest 200 uploads: an older build has to be added in App Store Connect';
/** Candidates whose adapter precheck the channel page runs (3 store calls each); the action checks again. */
const PRECHECK_LIMIT = 8;

export interface AppleChannelListView {
  /** false = the app has no snapshot yet */
  synced: boolean;
  /** every Apple row of `snapshot.channels ?? []`, production first */
  rows: ChannelRow[];
}

/** The channel list: read from the stored snapshot, no store call. */
export function getAppleChannelList(storeAppId: string): AppleChannelListView {
  const row = db().select().from(snapshots).where(eq(snapshots.storeAppId, storeAppId)).get();
  return { synced: !!row?.data, rows: (row?.data?.channels ?? []).filter((r) => r.store === 'apple') };
}

export type GroupSendStep = 'addBuildToGroup' | 'submitBetaReview';

/**
 * What sending a build to a group does: the steps (add unless already in the group, plus Beta App Review when the
 * build needs it) or the reason it is refused. A build already in the group that still needs its review plans only
 * the submit (resume after a failed submit). Pure.
 */
export function planGroupSend(
  build: AppleBuild,
  group: AppleBetaGroup,
  siblings: readonly AppleBuild[],
): { steps: GroupSendStep[]; refusal: string | null } {
  const inGroup = build.groupIds.includes(group.id);
  const probe = inGroup ? { ...build, groupIds: build.groupIds.filter((id) => id !== group.id) } : build;
  const refusal = groupSendRefusal(probe, group, siblings);
  if (refusal) return { steps: [], refusal };
  const steps: GroupSendStep[] = [];
  if (!inGroup) steps.push('addBuildToGroup');
  if (needsBetaReview(build, group)) steps.push('submitBetaReview');
  return steps.length === 0 ? { steps, refusal: 'Already in this group' } : { steps, refusal: null };
}

export interface ChannelBuildRow {
  build: AppleBuild;
  slot: ChannelSlot;
  /** expired builds stay listed (they can still be removed from the group) and are shown as "Expired" */
  expired: boolean;
}

export interface SendCandidate {
  build: AppleBuild;
  steps: GroupSendStep[];
  /** null = can be sent */
  refusal: string | null;
  /** precheck of the planned beta review; null = not planned or not read */
  review: BetaReviewInfo | null;
}

export interface AppleChannelView {
  group: AppleBetaGroup;
  /** the builds in the group with their state in it */
  builds: ChannelBuildRow[];
  /** the newest 200 builds with what sending each to this group would do; empty for an all-builds group */
  candidates: SendCandidate[];
  /** null + testersError = the read failed */
  testers: AppleTester[] | null;
  testersError: string | null;
}

/** Fresh read of one beta group: its builds, its testers, and the "Send a build" picker (newest 200 builds). */
export async function getAppleChannel(
  storeAppId: string,
  groupId: string,
  now: () => number = Date.now,
): Promise<AppleChannelView> {
  const loaded = await loadStoreApp(storeAppId);
  const store = appleStoreOf(loaded);
  const appId = loaded.app.storeRef;
  const [inGroup, testers] = await Promise.all([
    store.listBuilds(appId, { groupId }),
    store.listGroupTesters(groupId).then(
      (t) => ({ list: t, error: null }),
      (e: unknown) => ({
        list: null,
        error: isStoreError(e) ? storeErrorMessage(e.toJSON()) : 'Could not read the testers',
      }),
    ),
  ]);
  const group = inGroup.groups.find((g) => g.id === groupId);
  if (!group) throw new GuardError('Unknown TestFlight group for this app');

  const newest = await store.listBuilds(appId, { maxPages: 1 });
  const slotsOf = (builds: readonly AppleBuild[]): ChannelBuildRow[] =>
    builds.map((build) => ({ build, slot: testflightBuildSlot(build, group), expired: build.expired }));
  if (group.hasAccessToAllBuilds) {
    const members = newest.builds.filter(
      (b) => !b.expired && (b.processingState === 'PROCESSING' || b.processingState === 'VALID'),
    );
    return { group, builds: slotsOf(members), candidates: [], testers: testers.list, testersError: testers.error };
  }

  const submissions = submissionsLast24h(storeAppId, now());
  const candidates: SendCandidate[] = newest.builds.map((build) => ({
    build,
    ...planGroupSend(build, group, newest.builds),
    review: null,
  }));
  const reviewable = candidates.filter((c) => c.steps.includes('submitBetaReview')).slice(0, PRECHECK_LIMIT);
  await Promise.all(
    reviewable.map(async (c) => {
      try {
        const precheck = await store.betaReviewPrecheck(appId, c.build.id);
        c.review = {
          blockers: [...precheck.blockers],
          warnings: [...precheck.warnings, ...betaReviewWarnings(newest.builds, c.build, submissions)],
        };
      } catch {
        // not checked: the action runs the precheck again before any write
      }
    }),
  );
  return { group, builds: slotsOf(inGroup.builds), candidates, testers: testers.list, testersError: testers.error };
}

/**
 * One action for "send this build to this group": add it (unless it is there) and, for an external group that needs
 * it, submit it for Beta App Review. Every refusal (including the precheck blockers of the review) comes before the
 * first write; calling it again after a failed submit plans only the submit.
 */
export async function sendBuildToGroup(
  actor: Actor,
  input: BuildGroupInput,
): Promise<{ betaReview: 'submitted' | 'not_needed' }> {
  const names = labels(input.storeAppId, input.buildId, input.groupId);
  let steps: GroupSendStep[] = [];
  const params: Record<string, unknown> = {
    buildId: input.buildId,
    version: names.version,
    buildNumber: names.buildNumber,
    groupId: input.groupId,
    groupName: names.group,
  };
  return runStoreAction({
    actor,
    storeAppId: input.storeAppId,
    store: 'apple',
    action: 'apple.tf.build_add',
    target: (l) => `${l.product.name} · TestFlight '${names.group}' ← ${names.build}`,
    params,
    async check({ loaded, store }) {
      const inventory = await store.listBuilds(loaded.app.storeRef, { maxPages: 1 });
      const build = inventory.builds.find((b) => b.id === input.buildId);
      if (!build) throw new GuardError(NEWEST_BUILDS_ONLY);
      const group = inventory.groups.find((g) => g.id === input.groupId);
      if (!group) throw new GuardError('This TestFlight group no longer exists');
      const plan = planGroupSend(build, group, inventory.builds);
      if (plan.refusal) throw new GuardError(plan.refusal);
      if (plan.steps.includes('submitBetaReview')) {
        const precheck = await store.betaReviewPrecheck(loaded.app.storeRef, input.buildId);
        if (precheck.blockers.length > 0) {
          throw new GuardError(`Beta review is blocked: ${precheck.blockers.join('; ')}`);
        }
      }
      steps = plan.steps;
      params.steps = steps;
      params.betaReview = steps.includes('submitBetaReview') ? 'submitted' : 'not_needed';
      params.version = build.marketingVersion ?? params.version;
      params.buildNumber = build.number;
    },
    async run({ store, onProgress }) {
      const planned = [...steps];
      const done: GroupSendStep[] = [];
      for (const step of planned) {
        try {
          if (step === 'addBuildToGroup') await store.addBuildToGroup(input.groupId, input.buildId);
          else await store.submitBetaReview(input.buildId);
        } catch (e) {
          await onProgress({ planned, done: [...done], failedStep: step });
          throw e;
        }
        done.push(step);
        await onProgress({ planned, done: [...done] });
      }
      return { betaReview: planned.includes('submitBetaReview') ? ('submitted' as const) : ('not_needed' as const) };
    },
  });
}

/** ASC users that may be added to an internal group: a team user with access to the app. Unknown = Apple decides. */
function canJoinInternalGroup(users: readonly AppleTeamUser[], email: string, appId: string): boolean {
  const user = users.find((u) => u.username.toLowerCase() === email.toLowerCase());
  if (!user) return false;
  if (user.allAppsVisible || user.visibleApps.some((a) => a.id === appId)) return true;
  return user.visibleAppsTruncated; // only the first 50 apps are known: not provably without access
}

interface TesterBatch {
  group: AppleBetaGroup;
  appId: string;
  /** null = no precheck (external group, or the key may not list users) */
  users: AppleTeamUser[] | null;
}

/** Adds testers to a group: one audit row per email, internal groups prechecked against the team users. */
export function addTesters(
  actor: Actor,
  input: { storeAppId: string; groupId: string; testers: AppleTesterInput[] },
): Promise<BatchItemResult<AppleTesterInput, AppleTester>[]> {
  const names = labels(input.storeAppId, '', input.groupId);
  return runStoreBatch<'apple', AppleTesterInput, TesterBatch, AppleTester>({
    actor,
    storeAppId: input.storeAppId,
    store: 'apple',
    action: 'apple.tf.tester_add',
    items: input.testers,
    async prepare({ loaded, store }) {
      const appId = loaded.app.storeRef;
      const group = (await store.listBetaGroups(appId)).find((g) => g.id === input.groupId);
      if (!group) throw new GuardError('This TestFlight group no longer exists');
      if (!group.isInternal) return { group, appId, users: null };
      try {
        return { group, appId, users: await store.listTeamUsers() };
      } catch (e) {
        // A key without Users and Access permission cannot run the precheck: rely on Apple's mapped 409 instead.
        if (isStoreError(e) && e.kind === 'permission') return { group, appId, users: null };
        throw e;
      }
    },
    guard: (item, p) =>
      p.group.isInternal && p.users && !canJoinInternalGroup(p.users, item.email, p.appId) ? NOT_AN_ASC_USER : null,
    target: (item, l, p) => `${l.product.name} · TestFlight '${p.group.name}' ← ${item.email}`,
    params: (_item, p) => ({ groupId: p.group.id, groupName: p.group.name || names.group }),
    run: (item, { loaded, store }) =>
      store.addTester(loaded.app.storeRef, input.groupId, {
        email: item.email,
        ...(item.firstName ? { firstName: item.firstName } : {}),
        ...(item.lastName ? { lastName: item.lastName } : {}),
      }),
  });
}

/** Enable / disable the public link of an external group, or change its tester limit. */
export async function setPublicLink(
  actor: Actor,
  input: { storeAppId: string; groupId: string; patch: ApplePublicLinkPatch },
): Promise<void> {
  const names = labels(input.storeAppId, '', input.groupId);
  const { patch } = input;
  await runStoreAction({
    actor,
    storeAppId: input.storeAppId,
    store: 'apple',
    action: 'apple.tf.public_link_set',
    target: (l) => `${l.product.name} · TestFlight '${names.group}' public link`,
    params: {
      groupId: input.groupId,
      groupName: names.group,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.limitEnabled !== undefined ? { limitEnabled: patch.limitEnabled } : {}),
      ...(patch.limit !== undefined ? { limit: patch.limit } : {}),
    },
    async check({ loaded, store }) {
      const group = (await store.listBetaGroups(loaded.app.storeRef)).find((g) => g.id === input.groupId);
      if (!group) throw new GuardError('This TestFlight group no longer exists');
      const refusal = publicLinkRefusal(group, patch);
      if (refusal) throw new GuardError(refusal);
    },
    run: async ({ store }) => {
      await store.updateGroupPublicLink(input.groupId, patch);
    },
  });
}
