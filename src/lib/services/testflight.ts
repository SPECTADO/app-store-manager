import { and, eq, gte } from 'drizzle-orm';
import { auditLog, snapshots } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { db } from '@/lib/db';
import { allowedBuildActions } from '@/lib/domain/release-stage';
import type { TestFlightBuildAction } from '@/lib/domain/types';
import type { AppleStore } from '@/lib/stores/apple/interface';
import type { AppleAppState, AppleBetaGroup, AppleBuild, AppleTester } from '@/lib/stores/apple/types';
import { isStoreError } from '@/lib/stores/errors';
import type { Actor, AppleSnapshotState } from '@/lib/domain/types';
import { assertAllowed, loadStoreApp, runStoreAction, storeFor } from './common';
import type { LoadedStoreApp } from './common';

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

function submissionsLast24h(storeAppId: string, now: number): number {
  return db()
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.storeAppId, storeAppId),
        eq(auditLog.action, 'apple.tf.beta_review_submit'),
        eq(auditLog.outcome, 'ok'),
        gte(auditLog.at, new Date(now - DAY_MS)),
      ),
    )
    .all().length;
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

function refuse(action: TestFlightBuildAction, l: Located): string {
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
  await runStoreAction({
    actor,
    storeAppId: input.storeAppId,
    store: 'apple',
    action: kind === 'addBuildToGroup' ? 'apple.tf.build_add' : 'apple.tf.build_remove',
    target: (l) => `${l.product.name} · TestFlight '${names.group}' ${kind === 'addBuildToGroup' ? '←' : '✕'} ${names.build}`,
    params: { buildId: input.buildId, version: names.version, buildNumber: names.buildNumber, groupId: input.groupId, groupName: names.group },
    async check({ loaded, store }) {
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

export async function submitBetaReview(actor: Actor, input: { storeAppId: string; buildId: string }): Promise<void> {
  const names = labels(input.storeAppId, input.buildId);
  await runStoreAction({
    actor,
    storeAppId: input.storeAppId,
    store: 'apple',
    action: 'apple.tf.beta_review_submit',
    target: (l) => `${l.product.name} · Beta App Review ← ${names.build}`,
    params: { buildId: input.buildId, version: names.version, buildNumber: names.buildNumber },
    async check({ loaded, store }) {
      const state = await store.readAppState(loaded.app.storeRef);
      const l = locate(state, input.buildId);
      const precheck = await store.betaReviewPrecheck(loaded.app.storeRef, input.buildId);
      const allowed = allowedBuildActions(l.build, null, { groups: state.groups, precheckBlockers: precheck.blockers });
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
  input: { storeAppId: string; buildId: string; usesNonExemptEncryption: boolean },
): Promise<void> {
  const names = labels(input.storeAppId, input.buildId);
  await runStoreAction({
    actor,
    storeAppId: input.storeAppId,
    store: 'apple',
    action: 'apple.tf.encryption_declare',
    target: (l) => `${l.product.name} · Export compliance ← ${names.build}`,
    params: {
      buildId: input.buildId,
      version: names.version,
      buildNumber: names.buildNumber,
      usesNonExemptEncryption: input.usesNonExemptEncryption,
    },
    async check({ loaded, store }) {
      const state = await store.readAppState(loaded.app.storeRef);
      const l = locate(state, input.buildId);
      assertAllowed(allowedBuildActions(l.build, null, { groups: state.groups }), 'declareEncryption', refuse('declareEncryption', l));
    },
    run: async ({ store }) => store.declareEncryption(input.buildId, input.usesNonExemptEncryption),
  });
}

export const NOT_AN_ASC_USER = 'Not an App Store Connect user: invite them in Users and Access first';

export async function addTester(
  actor: Actor,
  input: { storeAppId: string; groupId: string; email: string; firstName?: string; lastName?: string },
): Promise<void> {
  const group = snapshotApple(input.storeAppId)?.groups.find((g) => g.id === input.groupId);
  await runStoreAction({
    actor,
    storeAppId: input.storeAppId,
    store: 'apple',
    action: 'apple.tf.tester_add',
    target: (l) => `${l.product.name} · TestFlight '${group?.name ?? input.groupId}' ← ${input.email}`,
    params: { groupId: input.groupId, groupName: group?.name },
    async check({ loaded, store }) {
      const state = await store.readAppState(loaded.app.storeRef);
      const g = state.groups.find((x) => x.id === input.groupId);
      if (!g) throw new GuardError('This TestFlight group no longer exists');
      if (g.isInternal) {
        try {
          if ((await store.findAscUser(input.email)) === null) throw new GuardError(NOT_AN_ASC_USER);
        } catch (e) {
          // A key without Users and Access permission cannot run the precheck: rely on Apple's mapped 409 instead.
          if (!(isStoreError(e) && e.kind === 'permission')) throw e;
        }
      }
    },
    run: async ({ loaded, store }) =>
      store.addTester(loaded.app.storeRef, input.groupId, {
        email: input.email,
        ...(input.firstName ? { firstName: input.firstName } : {}),
        ...(input.lastName ? { lastName: input.lastName } : {}),
      }),
  });
}

export async function removeTester(
  actor: Actor,
  input: { storeAppId: string; groupId: string; testerId: string; email?: string },
): Promise<void> {
  const group = snapshotApple(input.storeAppId)?.groups.find((g) => g.id === input.groupId);
  await runStoreAction({
    actor,
    storeAppId: input.storeAppId,
    store: 'apple',
    action: 'apple.tf.tester_remove',
    target: (l) => `${l.product.name} · TestFlight '${group?.name ?? input.groupId}' ✕ ${input.email ?? input.testerId}`,
    params: { groupId: input.groupId, groupName: group?.name, testerId: input.testerId },
    async check({ loaded, store }) {
      const state = await store.readAppState(loaded.app.storeRef);
      if (!state.groups.some((g) => g.id === input.groupId)) throw new GuardError('This TestFlight group no longer exists');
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

/** C2 token of declareEncryption: the build number, from the last snapshot; null when the build is unknown. */
export function encryptionConfirmToken(storeAppId: string, buildId: string): string | null {
  return snapshotApple(storeAppId)?.builds.find((b) => b.id === buildId)?.number ?? null;
}
