import { describe, expect, it } from 'vitest';
import { aBuild, aGroup, aPhased, aRelease, aSubmission, aSummary, aVersion } from '@/test/builders';
import type { AppleSubmission, AppleVersion } from '@/lib/stores/apple/types';
import type { PlayReleaseSummary, PlayTrackRelease } from '@/lib/stores/google/types';
import {
  allowedAppleActions,
  allowedBuildActions,
  allowedPlayActions,
  appleSendEligibility,
  groupSendRefusal,
  needsBetaReview,
  publicLinkRefusal,
  sendToReviewRefusal,
  canRemoveSubmissionItem,
  deriveAppleStage,
  derivePlayStage,
  isAppleActionAllowed,
  isPlayActionAllowed,
  type AppleStageDetail,
} from './release-stage';
import type { ApplePendingStage, PlayReleaseStage } from './types';

const at = (d: number) => `2026-10-${String(d).padStart(2, '0')}T10:00:00Z`;
const live = aVersion({ id: 'live', state: 'READY_FOR_DISTRIBUTION', createdDate: at(1), build: { id: 'b-1', number: '1' } });
const next = (state: string, over: Partial<AppleVersion> = {}) =>
  aVersion({ id: 'next', versionString: '2.0.0', state, createdDate: at(5), build: { id: 'b-2', number: '2' }, ...over });
const sub = (state: string, over: Partial<AppleSubmission> = {}) =>
  aSubmission({ id: 'rs', state, versionId: 'next', items: [{ id: 'it', state: 'READY_FOR_REVIEW', versionId: 'next' }], ...over });
const stageOf = (versions: AppleVersion[], submissions: AppleSubmission[] = []) => deriveAppleStage({ versions, submissions });

describe('Apple pending stage §5.1', () => {
  const rows: [string, AppleSubmission | null, ApplePendingStage | null][] = [
    ['PREPARE_FOR_SUBMISSION', null, 'draft'],
    ['DEVELOPER_REJECTED', null, 'draft'],
    ['REJECTED', null, 'draft'],
    ['METADATA_REJECTED', null, 'draft'],
    ['INVALID_BINARY', null, 'draft'],
    ['READY_FOR_REVIEW', null, 'ready_for_review'],
    ['PREPARE_FOR_SUBMISSION', sub('READY_FOR_REVIEW'), 'ready_for_review'],
    ['WAITING_FOR_REVIEW', sub('WAITING_FOR_REVIEW'), 'in_review'],
    ['IN_REVIEW', sub('IN_REVIEW'), 'in_review'],
    ['WAITING_FOR_EXPORT_COMPLIANCE', null, 'in_review'],
    ['REJECTED', sub('UNRESOLVED_ISSUES'), 'unresolved'],
    ['METADATA_REJECTED', sub('UNRESOLVED_ISSUES'), 'unresolved'],
    ['INVALID_BINARY', sub('UNRESOLVED_ISSUES'), 'unresolved'],
    // version state lags a resolveAndResubmit: still REJECTED-like while the submission is back in review
    ['REJECTED', sub('WAITING_FOR_REVIEW'), 'in_review'],
    ['REJECTED', sub('IN_REVIEW'), 'in_review'],
    ['METADATA_REJECTED', sub('WAITING_FOR_REVIEW'), 'in_review'],
    ['ACCEPTED', sub('UNRESOLVED_ISSUES', { items: [{ id: 'a', state: 'ACCEPTED', versionId: 'next' }, { id: 'r', state: 'REJECTED', versionId: null }] }), 'unresolved'],
    ['ACCEPTED', null, 'unresolved'],
    ['PENDING_DEVELOPER_RELEASE', null, 'awaiting_release'],
    ['PENDING_APPLE_RELEASE', null, 'releasing'],
    ['PROCESSING_FOR_DISTRIBUTION', null, 'releasing'],
    ['WAITING_FOR_REVIEW', sub('CANCELING'), 'settling'],
    ['PREPARE_FOR_SUBMISSION', sub('CANCELING'), 'settling'],
    ['DEVELOPER_REJECTED', sub('COMPLETING'), 'settling'],
    ['SOMETHING_NEW', null, null],
  ];
  it.each(rows)('%s with submission %o → %s', (state, submission, expected) => {
    expect(stageOf([live, next(state)], submission ? [submission] : []).pending).toBe(expected);
  });

  it('none when only live / replaced versions exist', () => {
    const d = stageOf([live, aVersion({ id: 'old', state: 'REPLACED_WITH_NEW_VERSION', createdDate: at(0) })]);
    expect(d).toMatchObject({ pending: 'none', version: null, submission: null });
    expect(d.live?.id).toBe('live');
  });

  it('settling is checked first, even when the submission belongs to no version', () => {
    expect(stageOf([live], [sub('COMPLETING', { versionId: null, items: [] })]).pending).toBe('settling');
  });

  it('a closed or foreign submission does not change the stage', () => {
    expect(stageOf([live, next('PREPARE_FOR_SUBMISSION')], [sub('COMPLETE')]).pending).toBe('draft');
    expect(stageOf([live, next('PREPARE_FOR_SUBMISSION')], [sub('READY_FOR_REVIEW', { versionId: 'other', items: [] })]).pending).toBe('draft');
  });

  it('a submission holding the version only through an item is found', () => {
    const d = stageOf([live, next('PREPARE_FOR_SUBMISSION')], [sub('READY_FOR_REVIEW', { versionId: null })]);
    expect(d.pending).toBe('ready_for_review');
    expect(d.submission?.id).toBe('rs');
  });

  it('rollout is independent of pending', () => {
    const phasedLive = (state: 'INACTIVE' | 'ACTIVE' | 'PAUSED' | 'COMPLETE') => ({ ...live, phased: aPhased({ state }) });
    expect(stageOf([phasedLive('ACTIVE'), next('IN_REVIEW')], [sub('IN_REVIEW')])).toMatchObject({ pending: 'in_review', rollout: 'ACTIVE' });
    expect(stageOf([phasedLive('PAUSED')])).toMatchObject({ pending: 'none', rollout: 'PAUSED' });
    expect(stageOf([phasedLive('COMPLETE'), next('PREPARE_FOR_SUBMISSION')])).toMatchObject({ pending: 'draft', rollout: 'COMPLETE' });
    expect(stageOf([next('PREPARE_FOR_SUBMISSION')])).toMatchObject({ pending: 'draft', rollout: null });
  });
});

describe('Apple allowed actions', () => {
  const detail = (pending: ApplePendingStage | null, version: AppleVersion | null = next('X'), rollout: AppleStageDetail['rollout'] = null) =>
    ({ pending, rollout, version, submission: null, live }) satisfies AppleStageDetail;

  it('matrix', () => {
    const stages: (ApplePendingStage | null)[] = ['settling', 'none', 'draft', 'ready_for_review', 'in_review', 'unresolved', 'awaiting_release', 'releasing', null];
    const matrix = Object.fromEntries(stages.map((s) => [String(s), allowedAppleActions(detail(s)).join(' ')]));
    expect(matrix).toMatchInlineSnapshot(`
      {
        "awaiting_release": "releaseVersion enablePhased",
        "draft": "saveDraft submitForReview sendToReview",
        "in_review": "cancelReview",
        "none": "saveDraft sendToReview",
        "null": "",
        "ready_for_review": "saveDraft submitForReview sendToReview",
        "releasing": "",
        "settling": "",
        "unresolved": "saveDraft resolveAndResubmit removeSubmissionItem cancelReview",
      }
    `);
    const rollouts = (['INACTIVE', 'ACTIVE', 'PAUSED', 'COMPLETE', null] as const).map((r) => [String(r), allowedAppleActions(detail('releasing', null, r)).join(' ')]);
    expect(Object.fromEntries(rollouts)).toMatchInlineSnapshot(`
      {
        "ACTIVE": "pausePhased completePhased",
        "COMPLETE": "",
        "INACTIVE": "",
        "PAUSED": "resumePhased completePhased",
        "null": "",
      }
    `);
  });

  it('submitForReview needs a build', () => {
    expect(allowedAppleActions(detail('draft', next('PREPARE_FOR_SUBMISSION', { build: null })))).toEqual(['saveDraft', 'sendToReview']);
  });

  it('awaiting_release: enable phased when none, disable only while INACTIVE', () => {
    const withPhased = (state: 'INACTIVE' | 'ACTIVE') => next('PENDING_DEVELOPER_RELEASE', { phased: aPhased({ state }) });
    expect(allowedAppleActions(detail('awaiting_release', withPhased('INACTIVE')))).toEqual(['releaseVersion', 'disablePhased']);
    expect(allowedAppleActions(detail('awaiting_release', withPhased('ACTIVE')))).toEqual(['releaseVersion']);
  });

  it('settling offers nothing over a WAITING_FOR_REVIEW and over a draft version', () => {
    for (const state of ['WAITING_FOR_REVIEW', 'PREPARE_FOR_SUBMISSION']) {
      const d = stageOf([live, next(state)], [sub('CANCELING')]);
      expect(allowedAppleActions(d)).toEqual([]);
      expect(isAppleActionAllowed(d, 'submitForReview')).toBe(false);
    }
  });

  it('pending and rollout actions combine', () => {
    const d = stageOf([{ ...live, phased: aPhased({ state: 'PAUSED' }) }, next('PENDING_DEVELOPER_RELEASE')]);
    expect(allowedAppleActions(d)).toEqual(['releaseVersion', 'enablePhased', 'resumePhased', 'completePhased']);
  });

  it('removeSubmissionItem only targets a REJECTED item', () => {
    const s = sub('UNRESOLVED_ISSUES', { items: [{ id: 'a', state: 'ACCEPTED', versionId: 'next' }, { id: 'r', state: 'REJECTED', versionId: null }] });
    expect(canRemoveSubmissionItem(s, 'r')).toBe(true);
    expect(canRemoveSubmissionItem(s, 'a')).toBe(false);
    expect(canRemoveSubmissionItem(null, 'r')).toBe(false);
  });
});

describe('Google stage §5.2', () => {
  const rel = (vc: string, over: Partial<PlayTrackRelease> = {}) => aRelease({ versionCodes: [vc], ...over });
  const s = (vc: string, lifecycle: PlayReleaseSummary['lifecycle']) => aSummary({ versionCodes: [vc], lifecycle });
  const stage = (releases: PlayTrackRelease[], summaries: PlayReleaseSummary[] | null = null) => derivePlayStage({ releases, summaries }).stage;

  it.each([
    ['no release at all', [], null, 'idle'],
    ['live only', [rel('1')], [s('1', 'PUBLISHED')], 'idle'],
    ['draft in Play Console', [rel('1'), rel('2', { status: 'draft' })], null, 'draft'],
    ['DRAFT lifecycle', [rel('1'), rel('2')], [s('1', 'PUBLISHED'), s('2', 'DRAFT')], 'draft'],
    ['in review (summary only)', [rel('1')], [s('1', 'PUBLISHED'), s('2', 'IN_REVIEW')], 'in_review'],
    ['in review below a halted release', [rel('2', { status: 'halted', userFraction: 0.1 }), rel('1')], [s('2', 'PUBLISHED'), s('1', 'IN_REVIEW')], 'in_review'],
    ['not sent', [rel('1'), rel('2')], [s('1', 'PUBLISHED'), s('2', 'NOT_SENT_FOR_REVIEW')], 'not_sent'],
    ['approved, not published', [rel('1'), rel('2')], [s('1', 'PUBLISHED'), s('2', 'APPROVED_NOT_PUBLISHED')], 'approved_unpublished'],
    ['rejected', [rel('1'), rel('2')], [s('1', 'PUBLISHED'), s('2', 'NOT_APPROVED')], 'rejected'],
    ['rolling out', [rel('1'), rel('2', { status: 'inProgress', userFraction: 0.2 })], [s('1', 'PUBLISHED'), s('2', 'PUBLISHED')], 'rolling_out'],
    ['halted with fraction', [rel('1'), rel('2', { status: 'halted', userFraction: 0.2 })], null, 'halted'],
    ['halted without fraction', [rel('2', { status: 'halted', userFraction: null })], null, 'halted_no_fraction'],
    ['unknown state is not pending', [rel('1'), rel('2', { status: 'statusUnspecified' })], null, 'idle'],
    ['highest pending versionCode wins', [rel('1', { status: 'inProgress', userFraction: 0.5 }), rel('2')], [s('1', 'PUBLISHED'), s('2', 'NOT_APPROVED')], 'rejected'],
  ] as [string, PlayTrackRelease[], PlayReleaseSummary[] | null, PlayReleaseStage][])('%s → %s', (_name, releases, summaries, expected) => {
    expect(stage(releases, summaries)).toBe(expected);
  });

  it('exposes the pending release', () => {
    const d = derivePlayStage({ releases: [rel('1'), rel('2', { status: 'inProgress', userFraction: 0.2 })], summaries: null });
    expect(d.pending?.maxVersionCode).toBe('2');
    expect(derivePlayStage({ releases: [rel('1')], summaries: null }).pending).toBeNull();
  });

  it('allowed actions matrix', () => {
    const stages: PlayReleaseStage[] = ['idle', 'draft', 'in_review', 'not_sent', 'approved_unpublished', 'rejected', 'rolling_out', 'halted', 'halted_no_fraction'];
    expect(Object.fromEntries(stages.map((st) => [st, allowedPlayActions(st).join(' ')]))).toMatchInlineSnapshot(`
      {
        "approved_unpublished": "",
        "draft": "startRelease",
        "halted": "resume complete startRelease",
        "halted_no_fraction": "complete startRelease",
        "idle": "startRelease",
        "in_review": "",
        "not_sent": "",
        "rejected": "startRelease",
        "rolling_out": "setFraction halt complete startRelease",
      }
    `);
  });

  it('resume only with a fraction; supersede in rolling_out / halted; nothing in in_review', () => {
    expect(isPlayActionAllowed('halted', 'resume')).toBe(true);
    expect(isPlayActionAllowed('halted_no_fraction', 'resume')).toBe(false);
    expect(isPlayActionAllowed('rolling_out', 'startRelease')).toBe(true);
    expect(isPlayActionAllowed('halted', 'startRelease')).toBe(true);
    expect(isPlayActionAllowed('halted_no_fraction', 'startRelease')).toBe(true);
    expect(allowedPlayActions('in_review')).toEqual([]);
  });
});

describe('TestFlight build guards §5.3', () => {
  const ext = aGroup({ id: 'ext', isInternal: false });
  const int = aGroup({ id: 'int', isInternal: true });
  const auto = aGroup({ id: 'auto', isInternal: true, hasAccessToAllBuilds: true });
  const groups = [ext, int, auto];

  it('addBuildToGroup: VALID, unexpired, manual group, no INTERNAL_ONLY to external, not already in it', () => {
    expect(allowedBuildActions(aBuild(), ext, { groups })).toContain('addBuildToGroup');
    expect(allowedBuildActions(aBuild({ expired: true }), ext, { groups })).not.toContain('addBuildToGroup');
    expect(allowedBuildActions(aBuild({ processingState: 'PROCESSING' }), ext, { groups })).not.toContain('addBuildToGroup');
    expect(allowedBuildActions(aBuild(), auto, { groups })).not.toContain('addBuildToGroup');
    expect(allowedBuildActions(aBuild({ audience: 'INTERNAL_ONLY' }), ext, { groups })).not.toContain('addBuildToGroup');
    expect(allowedBuildActions(aBuild({ audience: 'INTERNAL_ONLY' }), int, { groups })).toContain('addBuildToGroup');
    expect(allowedBuildActions(aBuild({ groupIds: ['ext'] }), ext, { groups })).not.toContain('addBuildToGroup');
  });

  it('removeBuildFromGroup: in the group and the group is manual', () => {
    expect(allowedBuildActions(aBuild({ groupIds: ['int'] }), int, { groups })).toContain('removeBuildFromGroup');
    expect(allowedBuildActions(aBuild(), int, { groups })).not.toContain('removeBuildFromGroup');
    expect(allowedBuildActions(aBuild({ groupIds: ['auto'] }), auto, { groups })).not.toContain('removeBuildFromGroup');
  });

  it('submitBetaReview: external group ∧ READY_FOR_BETA_SUBMISSION ∧ no precheck blockers', () => {
    const ready = aBuild({ groupIds: ['ext'], externalState: 'READY_FOR_BETA_SUBMISSION' });
    expect(allowedBuildActions(ready, null, { groups })).toEqual(['submitBetaReview']);
    expect(allowedBuildActions(ready, null, { groups, precheckBlockers: [] })).toEqual(['submitBetaReview']);
    expect(allowedBuildActions(ready, null, { groups, precheckBlockers: ['What to Test missing'] })).toEqual([]);
    expect(allowedBuildActions({ ...ready, groupIds: ['int'] }, null, { groups })).toEqual([]);
    expect(allowedBuildActions({ ...ready, externalState: 'IN_BETA_TESTING' }, null, { groups })).toEqual([]);
  });

  it('declareEncryption: either state MISSING_EXPORT_COMPLIANCE', () => {
    expect(allowedBuildActions(aBuild({ internalState: 'MISSING_EXPORT_COMPLIANCE' }), null, { groups })).toEqual(['declareEncryption']);
    expect(allowedBuildActions(aBuild({ externalState: 'MISSING_EXPORT_COMPLIANCE' }), null, { groups })).toEqual(['declareEncryption']);
  });

  it('tester add / remove are group-level, never build actions', () => {
    for (const g of groups) {
      const actions: string[] = allowedBuildActions(aBuild(), g, { groups });
      expect(actions).not.toContain('addTester');
      expect(actions).not.toContain('removeTester');
    }
  });
});

describe('sendToReviewRefusal', () => {
  const detail = (pending: ApplePendingStage | null, version: AppleVersion | null = next('X')) =>
    ({ pending, rollout: null, version, submission: null, live }) satisfies AppleStageDetail;
  it('allows none, draft and ready_for_review (exactly the stages that offer sendToReview)', () => {
    const stages: (ApplePendingStage | null)[] = ['settling', 'none', 'draft', 'ready_for_review', 'in_review', 'unresolved', 'awaiting_release', 'releasing', null];
    for (const s of stages) {
      expect(sendToReviewRefusal(detail(s)) === null).toBe(allowedAppleActions(detail(s)).includes('sendToReview'));
    }
  });
  it('texts', () => {
    expect(sendToReviewRefusal(detail('settling'))).toBe('The previous submission is still settling');
    expect(sendToReviewRefusal(detail('in_review'))).toBe('A version is in review: cancel it first');
    expect(sendToReviewRefusal(detail('unresolved'))).toBe('Resolve the rejected items first');
    expect(sendToReviewRefusal(detail('awaiting_release', next('X', { versionString: '2.0.0' })))).toBe('Version 2.0.0 is approved: release it first');
    expect(sendToReviewRefusal(detail('releasing'))).toBe('A version is going live');
    expect(sendToReviewRefusal(detail(null))).toBe('Unknown state: use App Store Connect');
  });
  it('sendToReview is offered without a build on the version', () => {
    expect(allowedAppleActions(detail('draft', next('PREPARE_FOR_SUBMISSION', { build: null })))).toContain('sendToReview');
  });
});

describe('appleSendEligibility', () => {
  const b = (over = {}) => aBuild({ id: 'b-9', marketingVersion: '3.0.0', ...over });
  const v = (state: string, over: Partial<AppleVersion> = {}) => aVersion({ id: `v-${state}`, versionString: '3.0.0', state, ...over });
  it('first match wins', () => {
    expect(appleSendEligibility(b({ expired: true, processingState: 'PROCESSING' }), [])).toEqual({ reason: 'expired', text: 'Expired' });
    expect(appleSendEligibility(b({ processingState: 'PROCESSING' }), [])).toEqual({ reason: 'processing', text: 'Still processing' });
    for (const processingState of ['FAILED', 'INVALID']) {
      expect(appleSendEligibility(b({ processingState }), [])).toEqual({ reason: 'invalid', text: 'Invalid binary' });
    }
    expect(appleSendEligibility(b({ audience: 'INTERNAL_ONLY' }), [])).toEqual({ reason: 'internal_only', text: 'Internal-only build' });
    expect(appleSendEligibility(b({ marketingVersion: null }), [])).toEqual({ reason: 'no_marketing_version', text: 'The build reports no version' });
  });
  it('is eligible when unused, or used only by an editable / ready / rejected version', () => {
    expect(appleSendEligibility(b(), [])).toBeNull();
    for (const state of ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'READY_FOR_REVIEW', 'REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY']) {
      expect(appleSendEligibility(b(), [v(state, { build: { id: 'b-9', number: '1' } })])).toBeNull();
      expect(appleSendEligibility(b(), [v(state)])).toBeNull();
    }
  });
  it('used_by_version when attached to a version in another state', () => {
    for (const state of ['IN_REVIEW', 'READY_FOR_DISTRIBUTION', 'PENDING_DEVELOPER_RELEASE', 'REPLACED_WITH_NEW_VERSION']) {
      expect(appleSendEligibility(b(), [v(state, { versionString: '2.9.0', build: { id: 'b-9', number: '1' } })])).toEqual({
        reason: 'used_by_version',
        text: 'Used by version 2.9.0',
      });
    }
  });
  it('version_already_used when another build used the version string', () => {
    for (const state of ['READY_FOR_DISTRIBUTION', 'REPLACED_WITH_NEW_VERSION', 'IN_REVIEW', 'PENDING_APPLE_RELEASE', 'REMOVED_FROM_SALE']) {
      expect(appleSendEligibility(b(), [v(state, { build: { id: 'other', number: '2' } })])).toEqual({
        reason: 'version_already_used',
        text: 'Version 3.0.0 was already used: upload a build with a new version number',
      });
    }
    expect(appleSendEligibility(b(), [v('READY_FOR_DISTRIBUTION', { versionString: '2.0.0' })])).toBeNull();
  });
});

describe('groupSendRefusal and needsBetaReview', () => {
  const ext = aGroup({ id: 'ext', isInternal: false });
  const int = aGroup({ id: 'int', isInternal: true });
  it("keeps today's reasons", () => {
    expect(groupSendRefusal(aBuild(), aGroup({ hasAccessToAllBuilds: true }))).toBe('This group receives all builds automatically');
    expect(groupSendRefusal(aBuild({ groupIds: ['ext'] }), ext)).toBe('The build is already in this group');
    expect(groupSendRefusal(aBuild({ audience: 'INTERNAL_ONLY' }), ext)).toMatch(/internal testing only/);
    expect(groupSendRefusal(aBuild({ audience: 'INTERNAL_ONLY' }), int)).toBeNull();
    expect(groupSendRefusal(aBuild({ processingState: 'PROCESSING' }), ext)).toMatch(/expired or not processed/);
    expect(groupSendRefusal(aBuild({ expired: true }), int)).toMatch(/expired or not processed/);
    expect(groupSendRefusal(aBuild(), ext)).toBeNull();
  });
  it('external groups refuse rejected, missing compliance and processing exceptions; internal groups do not', () => {
    expect(groupSendRefusal(aBuild({ externalState: 'BETA_REJECTED' }), ext)).toBe('Rejected in Beta App Review');
    expect(groupSendRefusal(aBuild({ externalState: null, betaReview: { state: 'REJECTED', submittedDate: null } }), ext)).toBe('Rejected in Beta App Review');
    expect(groupSendRefusal(aBuild({ externalState: 'MISSING_EXPORT_COMPLIANCE' }), ext)).toBe('Declare export compliance first');
    expect(groupSendRefusal(aBuild({ externalState: 'PROCESSING_EXCEPTION' }), ext)).toBe('Processing exception');
    for (const externalState of ['BETA_REJECTED', 'MISSING_EXPORT_COMPLIANCE', 'PROCESSING_EXCEPTION']) {
      expect(groupSendRefusal(aBuild({ externalState }), int)).toBeNull();
    }
  });
  it('needsBetaReview is external and READY_FOR_BETA_SUBMISSION with no running review', () => {
    expect(needsBetaReview(aBuild(), ext)).toBe(true);
    expect(needsBetaReview(aBuild(), int)).toBe(false);
    expect(needsBetaReview(aBuild({ externalState: 'IN_BETA_TESTING' }), ext)).toBe(false);
    expect(needsBetaReview(aBuild({ externalState: 'BETA_REJECTED' }), ext)).toBe(false);
    expect(needsBetaReview(aBuild({ betaReview: { state: 'IN_REVIEW', submittedDate: null } }), ext)).toBe(false);
    expect(needsBetaReview(aBuild({ betaReview: { state: 'WAITING_FOR_REVIEW', submittedDate: null } }), ext)).toBe(false);
  });
  it('one build per version in Beta App Review at a time', () => {
    const sibling = aBuild({ id: 'b-2', number: '41', externalState: 'IN_BETA_REVIEW', marketingVersion: '1.0.0' });
    expect(groupSendRefusal(aBuild({ id: 'b-1' }), ext, [sibling])).toBe('Build 41 of version 1.0.0 is already in Beta App Review');
    expect(groupSendRefusal(aBuild({ id: 'b-1' }), int, [sibling])).toBeNull();
    expect(groupSendRefusal(aBuild({ id: 'b-1' }), ext, [{ ...sibling, marketingVersion: '2.0.0' }])).toBeNull();
    expect(groupSendRefusal(aBuild({ id: 'b-1' }), ext, [{ ...sibling, externalState: 'BETA_APPROVED' }])).toBeNull();
    const viaReview = aBuild({ id: 'b-3', externalState: null, betaReview: { state: 'WAITING_FOR_REVIEW', submittedDate: null } });
    expect(groupSendRefusal(aBuild({ id: 'b-1' }), ext, [viaReview])).toMatch(/already in Beta App Review/);
    expect(groupSendRefusal(aBuild({ id: 'b-1' }), ext, [aBuild({ id: 'b-1', externalState: 'IN_BETA_REVIEW' })])).toBeNull();
  });
});

describe('publicLinkRefusal', () => {
  const ext = aGroup({ isInternal: false });
  it('refuses internal groups', () => {
    expect(publicLinkRefusal(aGroup({ isInternal: true }), { enabled: true })).toBe('Internal groups have no public link');
  });
  it('limit must be an integer 1..10000', () => {
    for (const limit of [0, -1, 10001, 1.5, Number.NaN]) {
      expect(publicLinkRefusal(ext, { limitEnabled: true, limit })).toBe('The limit must be 1 to 10,000');
    }
    for (const limit of [1, 10000, 250]) expect(publicLinkRefusal(ext, { limitEnabled: true, limit })).toBeNull();
    expect(publicLinkRefusal(ext, { limit: 0 })).toBe('The limit must be 1 to 10,000');
  });
  it('limitEnabled needs a usable limit; plain toggles are allowed', () => {
    expect(publicLinkRefusal(ext, { limitEnabled: true })).toBe('The limit must be 1 to 10,000');
    expect(publicLinkRefusal(aGroup({ publicLinkLimit: 50 }), { limitEnabled: true })).toBeNull();
    expect(publicLinkRefusal(ext, { limitEnabled: true, limit: null })).toBe('The limit must be 1 to 10,000');
    expect(publicLinkRefusal(ext, { limitEnabled: false, limit: null })).toBeNull();
    expect(publicLinkRefusal(ext, { enabled: true })).toBeNull();
    expect(publicLinkRefusal(ext, {})).toBeNull();
  });
});
