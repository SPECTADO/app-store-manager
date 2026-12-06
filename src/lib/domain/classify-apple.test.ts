import { describe, expect, it } from 'vitest';
import { aBuild, aGroup, anAppleState, aPhased, aVersion } from '@/test/builders';
import type { AppleBuild, AppleVersion } from '@/lib/stores/apple/types';
import { PHASED_PREVIOUS_HINT, appleBuildEntries, appleVersionEntries, classifyApple } from './classify-apple';
import { appleVersionState } from './release-stage';
import type { SnapshotEntry } from './types';

const pick = (e: SnapshotEntry) => ({ bucket: e.bucket, key: e.key, hint: e.hint, liveRole: e.liveRole });
const at = (d: number) => `2026-10-${String(d).padStart(2, '0')}T10:00:00Z`;

describe('classifyApple §3.1 version rows', () => {
  const live = aVersion({ id: 'live', versionString: '1.0.0', state: 'READY_FOR_DISTRIBUTION', createdDate: at(1) });
  const rows: [string, SnapshotEntry['bucket'], string | undefined][] = [
    ['WAITING_FOR_REVIEW', 'pending_review', undefined],
    ['IN_REVIEW', 'pending_review', undefined],
    ['WAITING_FOR_EXPORT_COMPLIANCE', 'pending_review', 'Export compliance review'],
    ['PENDING_APPLE_RELEASE', 'pending_review', 'Held until the matching OS release'],
    ['PROCESSING_FOR_DISTRIBUTION', 'pending_review', 'Going live (up to 24 h)'],
    ['READY_FOR_REVIEW', 'needs_action', 'Assembled, not submitted'],
    ['PENDING_DEVELOPER_RELEASE', 'needs_action', 'Approved: release when ready'],
    ['ACCEPTED', 'needs_action', 'Partially accepted: another item in the submission was rejected. Resolve or remove it.'],
    ['DEVELOPER_REJECTED', 'needs_action', 'Removed from review by developer'],
    ['REJECTED', 'rejected', 'Rejected: see Resolution Center in App Store Connect, then resolve in the release wizard'],
    ['METADATA_REJECTED', 'rejected', 'Rejected: see Resolution Center in App Store Connect, then resolve in the release wizard'],
    ['INVALID_BINARY', 'rejected', 'Rejected: see Resolution Center in App Store Connect, then resolve in the release wizard'],
    ['PREPARE_FOR_SUBMISSION', 'draft', undefined],
    ['DEVELOPER_REMOVED_FROM_SALE', 'needs_action', 'Removed from sale'],
    ['REMOVED_FROM_SALE', 'needs_action', 'Removed from sale'],
    ['PENDING_CONTRACT', 'needs_action', 'Pending contract'],
    ['SOME_NEW_STATE', 'needs_action', 'Unknown state SOME_NEW_STATE'],
  ];
  it.each(rows)('%s → %s', (state, bucket, hint) => {
    const v = aVersion({ id: 'next', versionString: '1.1.0', state, createdDate: at(5), build: { id: 'b-2', number: '2' } });
    const entries = appleVersionEntries([v, live]);
    const e = entries.find((x) => x.refs.versionId === 'next');
    expect(e).toMatchObject({ bucket, key: 'asv:next', label: '1.1.0 (2)', version: '1.1.0', build: '2', rawState: state });
    expect(e?.hint).toBe(hint);
    expect(entries.find((x) => x.refs.versionId === 'live')).toMatchObject({ bucket: 'live', liveRole: 'current' });
  });

  it('REPLACED_WITH_NEW_VERSION and older READY_FOR_DISTRIBUTION are ignored without a phased rollout', () => {
    const entries = appleVersionEntries([
      aVersion({ id: 'new', state: 'READY_FOR_DISTRIBUTION', createdDate: at(5) }),
      aVersion({ id: 'old', state: 'READY_FOR_DISTRIBUTION', createdDate: at(3) }),
      aVersion({ id: 'rep', state: 'REPLACED_WITH_NEW_VERSION', createdDate: at(1) }),
    ]);
    expect(entries.map(pick)).toEqual([{ bucket: 'live', key: 'asv:new', liveRole: 'current', hint: undefined }]);
  });

  it('emits only the newest version per row and sorts by createdDate (input order is irrelevant)', () => {
    const entries = appleVersionEntries([
      aVersion({ id: 'r-old', state: 'REJECTED', createdDate: at(2) }),
      aVersion({ id: 'r-new', state: 'METADATA_REJECTED', createdDate: at(4) }),
      aVersion({ id: 'w', state: 'WAITING_FOR_REVIEW', createdDate: at(3) }),
      aVersion({ id: 'i', state: 'IN_REVIEW', createdDate: at(1) }),
    ]);
    expect(entries.map((e) => e.key)).toEqual(['asv:r-new', 'asv:w']);
  });

  it('PENDING_DEVELOPER_RELEASE with an INACTIVE phased release is "armed"', () => {
    const [e] = appleVersionEntries([aVersion({ state: 'PENDING_DEVELOPER_RELEASE', phased: aPhased({ id: 'pr-9' }) })]);
    expect(e?.hint).toBe('Approved: release when ready. Phased release armed');
    expect(e?.refs).toEqual({ versionId: 'asv-1', phasedId: 'pr-9' });
  });

  it('uses the deprecated appStoreState when appVersionState is missing', () => {
    expect(appleVersionState(null, 'READY_FOR_SALE')).toBe('READY_FOR_DISTRIBUTION');
    expect(appleVersionState(null, 'PREORDER_READY_FOR_SALE')).toBe('READY_FOR_DISTRIBUTION');
    expect(appleVersionState(null, 'PROCESSING_FOR_APP_STORE')).toBe('PROCESSING_FOR_DISTRIBUTION');
    expect(appleVersionState(null, 'DEVELOPER_REMOVED_FROM_SALE')).toBe('DEVELOPER_REMOVED_FROM_SALE');
    expect(appleVersionState('IN_REVIEW', 'WAITING_FOR_REVIEW')).toBe('IN_REVIEW');
    expect(appleVersionState(null, null)).toBe('UNKNOWN');
    const entries = appleVersionEntries([
      aVersion({ id: 'sale', state: '', legacyState: 'READY_FOR_SALE', createdDate: at(2) }),
      aVersion({ id: 'proc', state: '', legacyState: 'PROCESSING_FOR_APP_STORE', createdDate: at(3) }),
      aVersion({ id: 'gone', state: '', legacyState: 'PENDING_CONTRACT', createdDate: at(1) }),
    ]);
    expect(entries.map((e) => [e.key, e.bucket, e.rawState])).toEqual([
      ['asv:sale', 'live', 'READY_FOR_SALE'],
      ['asv:proc', 'pending_review', 'PROCESSING_FOR_APP_STORE'],
      ['asv:gone', 'needs_action', 'PENDING_CONTRACT'],
    ]);
  });
});

describe('classifyApple §3.2 phased release', () => {
  const phasedLive = (state: 'INACTIVE' | 'ACTIVE' | 'PAUSED' | 'COMPLETE') =>
    aVersion({
      id: 'v2',
      versionString: '2.0.0',
      state: 'READY_FOR_DISTRIBUTION',
      createdDate: at(5),
      build: { id: 'b-20', number: '20' },
      phased: aPhased({ id: 'pr-2', state, day: 3, totalPauseDuration: 2 }),
    });
  const prev = (state: string): AppleVersion =>
    aVersion({ id: 'v1', versionString: '1.0.0', state, createdDate: at(1), build: { id: 'b-10', number: '10' } });

  it.each(['READY_FOR_DISTRIBUTION', 'REPLACED_WITH_NEW_VERSION'])('ACTIVE: rolling_out over the previous version (%s)', (prevState) => {
    const entries = appleVersionEntries([prev(prevState), phasedLive('ACTIVE')]);
    expect(entries.map(pick)).toEqual([
      { bucket: 'live', key: 'asv:v2', liveRole: 'rolling_out', hint: undefined },
      { bucket: 'live', key: 'asv:v1', liveRole: 'current', hint: PHASED_PREVIOUS_HINT },
    ]);
    expect(entries[0]?.rollout).toEqual({ kind: 'phased', state: 'ACTIVE', day: 3, pauseDays: 2 });
  });

  it('prefers an older READY_FOR_DISTRIBUTION over a newer REPLACED version as the fallback', () => {
    const entries = appleVersionEntries([
      phasedLive('ACTIVE'),
      aVersion({ id: 'rep', state: 'REPLACED_WITH_NEW_VERSION', createdDate: at(4) }),
      prev('READY_FOR_DISTRIBUTION'),
    ]);
    expect(entries.filter((e) => e.liveRole === 'current').map((e) => e.key)).toEqual(['asv:v1']);
  });

  it('PAUSED: same as ACTIVE plus a needs_action entry', () => {
    const entries = appleVersionEntries([prev('REPLACED_WITH_NEW_VERSION'), phasedLive('PAUSED')]);
    expect(entries.map(pick)).toEqual([
      { bucket: 'live', key: 'asv:v2', liveRole: 'rolling_out', hint: undefined },
      { bucket: 'live', key: 'asv:v1', liveRole: 'current', hint: PHASED_PREVIOUS_HINT },
      { bucket: 'needs_action', key: 'asv:v2', liveRole: undefined, hint: 'Phased release paused (day 3)' },
    ]);
  });

  it.each(['INACTIVE', 'COMPLETE'] as const)('%s: live current, no rollout, previous ignored', (state) => {
    const entries = appleVersionEntries([prev('REPLACED_WITH_NEW_VERSION'), phasedLive(state)]);
    expect(entries.map(pick)).toEqual([{ bucket: 'live', key: 'asv:v2', liveRole: 'current', hint: undefined }]);
    expect(entries[0]?.rollout).toBeUndefined();
  });

  it('first release with a phased rollout has no current entry', () => {
    expect(appleVersionEntries([phasedLive('ACTIVE')]).map((e) => e.liveRole)).toEqual(['rolling_out']);
  });

  it('a paused entry key stays unique in the snapshot', () => {
    const snap = classifyApple(anAppleState({ versions: [prev('REPLACED_WITH_NEW_VERSION'), phasedLive('PAUSED')] }), {
      app: { id: 'sa' },
      now: 0,
    });
    expect(snap.entries.map((e) => e.key)).toEqual(['asv:v2', 'asv:v1', 'asv:v2:needs_action']);
  });
});

describe('classifyApple §3.3 TestFlight builds', () => {
  const ext = aGroup({ id: 'ext', name: 'Public', isInternal: false });
  const ext2 = aGroup({ id: 'ext2', name: 'Friends', isInternal: false });
  const int = aGroup({ id: 'int', name: 'QA', isInternal: true });
  const all = aGroup({ id: 'all', name: 'Team', isInternal: true, hasAccessToAllBuilds: true });
  const groups = [ext, ext2, int, all];
  const b = (n: number, over: Partial<AppleBuild> = {}) =>
    aBuild({
      id: `b${n}`,
      number: String(n),
      marketingVersion: '1.0.0',
      uploadedDate: at(n),
      internalState: 'PROCESSING',
      externalState: 'NOT_APPLICABLE',
      ...over,
    });
  const only = (builds: AppleBuild[], gs = groups) =>
    appleBuildEntries(builds, gs).map((e) => ({ bucket: e.bucket, key: e.key, raw: e.rawState, hint: e.hint, channel: e.channel }));

  it('carries the group that manages the build in the refs (the attention chip links to its page)', () => {
    const refs = (builds: AppleBuild[]) => appleBuildEntries(builds, groups).map((e) => e.refs);
    // external first: Beta App Review lives there
    expect(refs([b(1, { groupIds: ['int', 'ext'], externalState: 'BETA_REJECTED' })])).toEqual([{ buildId: 'b1', groupId: 'ext' }]);
    expect(refs([b(2, { groupIds: ['int'], internalState: 'MISSING_EXPORT_COMPLIANCE' })])).toEqual([{ buildId: 'b2', groupId: 'int' }]);
    // in no group: no group id, the link falls back to the channel list
    expect(refs([b(3, { internalState: 'PROCESSING_EXCEPTION' })])).toEqual([{ buildId: 'b3' }]);
  });

  it.each(['IN_BETA_TESTING', 'READY_FOR_BETA_TESTING', 'BETA_APPROVED'])('public_testing: external group ∧ %s', (state) => {
    expect(only([b(1, { groupIds: ['ext', 'ext2'], externalState: state })])).toEqual([
      { bucket: 'public_testing', key: 'build:b1', raw: state, hint: undefined, channel: 'Public, Friends' },
    ]);
  });

  it.each(['IN_BETA_TESTING', 'READY_FOR_BETA_TESTING'])('private_testing: internal group ∧ %s', (state) => {
    expect(only([b(1, { groupIds: ['int'], internalState: state })], [ext, int])).toEqual([
      { bucket: 'private_testing', key: 'build:b1', raw: state, hint: undefined, channel: 'QA' },
    ]);
  });

  it('hasAccessToAllBuilds mitigation: an all-builds internal group counts when the internal state qualifies', () => {
    expect(only([b(2, { internalState: 'READY_FOR_BETA_TESTING' })])).toEqual([
      { bucket: 'private_testing', key: 'build:b2', raw: 'READY_FOR_BETA_TESTING', hint: undefined, channel: 'Team (all builds)' },
    ]);
    expect(only([b(2, { internalState: 'MISSING_EXPORT_COMPLIANCE' })]).map((e) => e.bucket)).toEqual(['needs_action']);
    expect(only([b(3, { groupIds: ['int'], internalState: 'IN_BETA_TESTING' })]).map((e) => e.channel)).toEqual(['QA, Team (all builds)']);
  });

  it('first matching build per row, newest first by uploadedDate', () => {
    const entries = only([
      b(1, { groupIds: ['ext'], externalState: 'IN_BETA_TESTING' }),
      b(3, { groupIds: ['ext'], externalState: 'BETA_APPROVED' }),
      b(2, { groupIds: ['ext'], externalState: 'IN_BETA_TESTING' }),
    ]);
    expect(entries.map((e) => e.key)).toEqual(['build:b3']);
  });

  it.each([
    [{ externalState: 'WAITING_FOR_BETA_REVIEW' }, 'WAITING_FOR_BETA_REVIEW'],
    [{ externalState: 'IN_BETA_REVIEW' }, 'IN_BETA_REVIEW'],
    [{ betaReview: { state: 'WAITING_FOR_REVIEW', submittedDate: at(9) } }, 'WAITING_FOR_REVIEW'],
    [{ betaReview: { state: 'IN_REVIEW', submittedDate: null } }, 'IN_REVIEW'],
  ] as [Partial<AppleBuild>, string][])('pending_review "Beta App Review" (%o)', (over, raw) => {
    expect(only([b(1, over)])).toEqual([{ bucket: 'pending_review', key: 'build:b1', raw, hint: 'Beta App Review', channel: undefined }]);
  });

  it('beta review entry uses the submitted date as since', () => {
    const [e] = appleBuildEntries([b(1, { betaReview: { state: 'IN_REVIEW', submittedDate: at(9) } })], groups);
    expect(e?.since).toBe(at(9));
  });

  it('rejected only when uploaded after the public_testing build', () => {
    const pub = b(2, { groupIds: ['ext'], externalState: 'IN_BETA_TESTING' });
    const newer = b(3, { externalState: 'BETA_REJECTED' });
    const older = b(1, { betaReview: { state: 'REJECTED', submittedDate: null } });
    expect(only([pub, newer]).map((e) => [e.bucket, e.key, e.hint])).toEqual([
      ['public_testing', 'build:b2', undefined],
      ['rejected', 'build:b3', 'Beta App Review rejected'],
    ]);
    expect(only([pub, older]).map((e) => e.bucket)).toEqual(['public_testing']);
    expect(only([older]).map((e) => [e.bucket, e.raw])).toEqual([['rejected', 'REJECTED']]);
  });

  it.each([
    [{ internalState: 'MISSING_EXPORT_COMPLIANCE' }, 'needs_action', 'Missing export compliance'],
    [{ externalState: 'MISSING_EXPORT_COMPLIANCE' }, 'needs_action', 'Missing export compliance'],
    [{ internalState: 'PROCESSING_EXCEPTION' }, 'needs_action', 'Processing exception'],
    [{ externalState: 'PROCESSING_EXCEPTION' }, 'needs_action', 'Processing exception'],
    [{ internalState: 'IN_EXPORT_COMPLIANCE_REVIEW' }, 'pending_review', 'Export compliance review'],
  ] as [Partial<AppleBuild>, string, string][])('%o → %s', (over, bucket, hint) => {
    expect(only([b(1, over)]).map((e) => [e.bucket, e.hint])).toEqual([[bucket, hint]]);
  });

  it('ready to submit: newest external-group build READY_FOR_BETA_SUBMISSION newer than the public build', () => {
    const pub = b(2, { groupIds: ['ext'], externalState: 'IN_BETA_TESTING' });
    const ready = b(3, { groupIds: ['ext'], externalState: 'READY_FOR_BETA_SUBMISSION' });
    expect(only([pub, ready]).map((e) => [e.bucket, e.key, e.hint])).toEqual([
      ['public_testing', 'build:b2', undefined],
      ['needs_action', 'build:b3', 'Ready to submit for beta review'],
    ]);
    // older than public, or not in an external group → ignored
    expect(only([b(4, { groupIds: ['ext'], externalState: 'IN_BETA_TESTING' }), ready]).map((e) => e.key)).toEqual(['build:b4']);
    expect(only([b(5, { groupIds: ['int'], externalState: 'READY_FOR_BETA_SUBMISSION' })])).toEqual([]);
  });

  it.each([
    ['EXPIRED', 'PROCESSING'],
    ['NOT_APPLICABLE', 'NOT_APPLICABLE'],
  ])('ignores %s / %s', (internalState, externalState) => {
    expect(only([b(1, { internalState, externalState, groupIds: ['ext', 'int'] })], [ext, int])).toEqual([]);
  });

  it('ignores expired and non-VALID builds', () => {
    const ok = { groupIds: ['ext'], externalState: 'IN_BETA_TESTING' };
    expect(only([b(1, { ...ok, expired: true }), b(2, { ...ok, processingState: 'PROCESSING' })])).toEqual([]);
  });

  it('one stuck old build does not flood: one entry per row', () => {
    const stuck = [1, 2, 3].map((n) => b(n, { internalState: 'MISSING_EXPORT_COMPLIANCE' }));
    expect(only(stuck).map((e) => e.key)).toEqual(['build:b3']);
  });

  it('labels builds without a marketing version', () => {
    const [e] = appleBuildEntries([b(7, { marketingVersion: null, internalState: 'PROCESSING_EXCEPTION' })], groups);
    expect(e?.label).toBe('Build 7');
  });
});

describe('classifyApple snapshot', () => {
  it('builds a schema-2 snapshot with normalized state, entries in bucket order and the stage', () => {
    const state = anAppleState({
      appId: '42',
      versions: [aVersion({ id: 'd', state: 'PREPARE_FOR_SUBMISSION', createdDate: at(5) }), aVersion({ id: 'l', state: 'READY_FOR_DISTRIBUTION' })],
      builds: [aBuild({ id: 'x', internalState: 'MISSING_EXPORT_COMPLIANCE' })],
      groups: [],
      rateLimit: { limit: 3500, remaining: 3400 },
    });
    const snap = classifyApple(state, { app: { id: 'sa-1' }, now: Date.parse('2026-10-12T20:00:00Z'), durationMs: 120 });
    expect(snap).toMatchObject({
      schema: 2,
      store: 'apple',
      storeAppId: 'sa-1',
      appRef: '42',
      fetchedAt: '2026-10-12T20:00:00.000Z',
      durationMs: 120,
      stage: { apple: { pending: 'draft', rollout: null } },
      apple: { versions: state.versions, builds: state.builds, groups: [], rateLimit: { limit: 3500, remaining: 3400 } },
    });
    expect(snap.entries.map((e) => e.bucket)).toEqual(['live', 'needs_action', 'draft']);
    expect(snap.google).toBeUndefined();
  });

  it('writes snapshot.channels (Production first, then the groups)', () => {
    const snap = classifyApple(
      anAppleState({
        versions: [aVersion({ id: 'l', state: 'READY_FOR_DISTRIBUTION' })],
        builds: [aBuild({ id: 'x', internalState: 'IN_BETA_TESTING', groupIds: ['g'] })],
        groups: [aGroup({ id: 'g', name: 'Team', isInternal: true })],
      }),
      { app: { id: 'sa-1' }, now: 0 },
    );
    expect((snap.channels ?? []).map((c) => [c.key, c.state])).toEqual([
      ['apple:production', 'available'],
      ['apple:group:g', 'available'],
    ]);
  });

  it('does not throw on an empty app', () => {
    expect(classifyApple(anAppleState(), { app: { id: 'a' }, now: 0 }).entries).toEqual([]);
  });
});
