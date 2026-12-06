import { describe, expect, it } from 'vitest';
import { aGroup, aPhased, aVersion, anInventoryBuild } from '@/test/builders';
import type { AppleBuildInventory, AppleInventoryBuild } from '@/lib/stores/apple/types';
import { aRelease, aTrack } from '@/test/builders';
import {
  allowedExpire,
  appleBuildRows,
  playBuildRows,
  protectedBuilds,
  versionRole,
  type AppleBuildRow,
  type AppleBuildUse,
  type VersionRole,
} from './build-usage';

describe('versionRole (exact, fail closed)', () => {
  const table: [string, VersionRole][] = [
    ['READY_FOR_DISTRIBUTION', 'live'],
    ['REMOVED_FROM_SALE', 'live'],
    ['DEVELOPER_REMOVED_FROM_SALE', 'live'],
    ['WAITING_FOR_REVIEW', 'in_review'],
    ['IN_REVIEW', 'in_review'],
    ['WAITING_FOR_EXPORT_COMPLIANCE', 'in_review'],
    ['READY_FOR_REVIEW', 'in_review'],
    ['REJECTED', 'in_review'],
    ['METADATA_REJECTED', 'in_review'],
    ['INVALID_BINARY', 'in_review'],
    ['ACCEPTED', 'in_review'],
    ['PENDING_DEVELOPER_RELEASE', 'approved'],
    ['PENDING_APPLE_RELEASE', 'approved'],
    ['PROCESSING_FOR_DISTRIBUTION', 'approved'],
    ['PREPARE_FOR_SUBMISSION', 'editable'],
    ['DEVELOPER_REJECTED', 'editable'],
    ['REPLACED_WITH_NEW_VERSION', 'past'],
    ['PENDING_CONTRACT', 'unknown'],
    ['SOMETHING_NEW', 'unknown'],
    ['', 'unknown'],
    ['constructor', 'unknown'],
  ];
  it.each(table)('%s -> %s', (state, role) => expect(versionRole(state)).toBe(role));
});

const sv = (state: string, over: Partial<Extract<AppleBuildUse, { kind: 'store_version' }>> = {}): AppleBuildUse => ({
  kind: 'store_version',
  versionId: 'v',
  versionString: '2.0.0',
  state,
  role: versionRole(state),
  ...over,
});
const row = (uses: AppleBuildUse[], state: AppleBuildRow['state'] = 'valid', id = 'b-1') => ({
  build: anInventoryBuild({ id }),
  state,
  uses,
});

describe('allowedExpire', () => {
  it('already_expired and not_processed come first', () => {
    expect(allowedExpire(row([sv('READY_FOR_DISTRIBUTION')], 'expired'))).toMatchObject({ refusal: 'already_expired', reason: 'Already expired' });
    for (const s of ['processing', 'invalid', 'failed'] as const) {
      expect(allowedExpire(row([], s))).toMatchObject({ refusal: 'not_processed', reason: 'Only processed builds can be expired' });
    }
  });
  it('a live version refuses', () => {
    expect(allowedExpire(row([sv('READY_FOR_DISTRIBUTION')]))).toEqual({
      refusal: 'live_version',
      reason: 'Build of the live version 2.0.0',
      confirmReasons: [],
    });
    expect(allowedExpire(row([sv('REMOVED_FROM_SALE')])).refusal).toBe('live_version');
  });
  it('in review and approved versions refuse', () => {
    for (const s of ['IN_REVIEW', 'REJECTED', 'PENDING_DEVELOPER_RELEASE']) {
      expect(allowedExpire(row([sv(s)]))).toMatchObject({ refusal: 'in_store_review', reason: 'Build of version 2.0.0, in App Store review' });
    }
  });
  it('an unknown version state refuses', () => {
    expect(allowedExpire(row([sv('PENDING_CONTRACT')]))).toMatchObject({
      refusal: 'unknown_version_state',
      reason: 'Version 2.0.0 is in state PENDING_CONTRACT: check App Store Connect',
    });
  });
  it('Beta App Review refuses', () => {
    expect(allowedExpire(row([{ kind: 'beta_review', state: 'IN_BETA_REVIEW' }]))).toMatchObject({
      refusal: 'in_beta_review',
      reason: 'In Beta App Review',
    });
  });
  it('live wins over review, review over unknown, unknown over beta review', () => {
    expect(allowedExpire(row([sv('IN_REVIEW'), sv('READY_FOR_DISTRIBUTION')])).refusal).toBe('live_version');
    expect(allowedExpire(row([sv('PENDING_CONTRACT'), sv('IN_REVIEW')])).refusal).toBe('in_store_review');
    expect(allowedExpire(row([{ kind: 'beta_review', state: 'IN_BETA_REVIEW' }, sv('PENDING_CONTRACT')])).refusal).toBe('unknown_version_state');
  });
  it('is allowed otherwise; groups and editable versions need confirmation', () => {
    expect(allowedExpire(row([]))).toEqual({ refusal: null, reason: null, confirmReasons: [] });
    expect(allowedExpire(row([sv('REPLACED_WITH_NEW_VERSION')]))).toEqual({ refusal: null, reason: null, confirmReasons: [] });
    const group: AppleBuildUse = { kind: 'group', groupId: 'g', name: 'Beta', internal: false, viaAllBuilds: false };
    expect(allowedExpire(row([group, sv('PREPARE_FOR_SUBMISSION', { versionString: '3.0.0' })]))).toEqual({
      refusal: null,
      reason: null,
      confirmReasons: ['In group Beta', 'Attached to version 3.0.0'],
    });
  });
  it('the protected map applies after the state checks and before the uses', () => {
    const map = protectedBuilds([aVersion({ id: 'v', state: 'READY_FOR_DISTRIBUTION', build: { id: 'b-1', number: '1' } })]);
    expect(allowedExpire(row([]), map)).toMatchObject({ refusal: 'live_version', reason: 'Build of the live version 1.0.0' });
    expect(allowedExpire(row([], 'expired'), map).refusal).toBe('already_expired');
    expect(allowedExpire(row([], 'valid', 'b-other'), map).refusal).toBeNull();
  });
});

describe('protectedBuilds', () => {
  const v = (id: string, state: string, build: string | null, day: number, over = {}) =>
    aVersion({ id, versionString: `${day}.0.0`, state, build: build ? { id: build, number: '1' } : null, createdDate: `2026-10-${String(day).padStart(2, '0')}T10:00:00Z`, ...over });

  it('maps live, review, approved and unknown versions', () => {
    const map = protectedBuilds([
      v('a', 'READY_FOR_DISTRIBUTION', 'b-live', 1),
      v('b', 'IN_REVIEW', 'b-rev', 2),
      v('c', 'PENDING_DEVELOPER_RELEASE', 'b-appr', 3),
      v('d', 'PENDING_CONTRACT', 'b-unk', 4),
    ]);
    expect(map.get('b-live')?.refusal).toBe('live_version');
    expect(map.get('b-rev')?.refusal).toBe('in_store_review');
    expect(map.get('b-appr')?.refusal).toBe('in_store_review');
    expect(map.get('b-unk')).toMatchObject({ refusal: 'unknown_version_state', reason: 'Version 4.0.0 is in state PENDING_CONTRACT: check App Store Connect' });
  });
  it('leaves editable, past and build-less versions out', () => {
    const map = protectedBuilds([
      v('a', 'PREPARE_FOR_SUBMISSION', 'b-ed', 1),
      v('b', 'DEVELOPER_REJECTED', 'b-ed2', 2),
      v('c', 'REPLACED_WITH_NEW_VERSION', 'b-past', 3),
      v('d', 'IN_REVIEW', null, 4),
    ]);
    expect(map.size).toBe(0);
  });
  it('protects the previous version while the live phased release is ACTIVE or PAUSED', () => {
    for (const state of ['ACTIVE', 'PAUSED'] as const) {
      const map = protectedBuilds([
        v('old', 'REPLACED_WITH_NEW_VERSION', 'b-old', 1),
        v('older', 'REPLACED_WITH_NEW_VERSION', 'b-older', 0),
        v('live', 'READY_FOR_DISTRIBUTION', 'b-live', 2, { phased: aPhased({ state }) }),
      ]);
      expect(map.get('b-old')).toMatchObject({ refusal: 'live_version', reason: 'Build of version 1.0.0, still served during the phased release' });
      expect(map.has('b-older')).toBe(false);
    }
  });
  it('does not protect the previous version for INACTIVE, COMPLETE or no phased release', () => {
    for (const phased of [aPhased({ state: 'INACTIVE' }), aPhased({ state: 'COMPLETE' }), null]) {
      const map = protectedBuilds([v('old', 'REPLACED_WITH_NEW_VERSION', 'b-old', 1), v('live', 'READY_FOR_DISTRIBUTION', 'b-live', 2, { phased })]);
      expect(map.has('b-old')).toBe(false);
    }
  });
  it('the previous version may be an older READY_FOR_DISTRIBUTION one', () => {
    const map = protectedBuilds([v('old', 'READY_FOR_DISTRIBUTION', 'b-old', 1), v('live', 'READY_FOR_DISTRIBUTION', 'b-live', 2, { phased: aPhased({ state: 'ACTIVE' }) })]);
    expect(map.get('b-old')?.refusal).toBe('live_version');
    expect(map.get('b-live')?.reason).toBe('Build of the live version 2.0.0');
  });
  it('one build on two versions keeps the strongest refusal', () => {
    const map = protectedBuilds([v('a', 'IN_REVIEW', 'b-1', 1), v('b', 'READY_FOR_DISTRIBUTION', 'b-1', 2)]);
    expect(map.get('b-1')?.refusal).toBe('live_version');
  });
});

describe('appleBuildRows', () => {
  const inv = (builds: AppleInventoryBuild[], groups = [aGroup()]): AppleBuildInventory => ({ builds, groups, truncated: false });

  it('one row per list state, newest upload first, expired wins over processingState', () => {
    const rows = appleBuildRows(
      inv([
        anInventoryBuild({ id: 'p', processingState: 'PROCESSING', uploadedDate: '2026-10-01T00:00:00Z' }),
        anInventoryBuild({ id: 'v', uploadedDate: '2026-10-02T00:00:00Z' }),
        anInventoryBuild({ id: 'i', processingState: 'INVALID', uploadedDate: '2026-10-03T00:00:00Z' }),
        anInventoryBuild({ id: 'f', processingState: 'FAILED', uploadedDate: '2026-10-04T00:00:00Z' }),
        anInventoryBuild({ id: 'e', processingState: 'VALID', expired: true, uploadedDate: '2026-10-05T00:00:00Z' }),
      ]),
    );
    expect(rows.map((r) => [r.build.id, r.state])).toEqual([['e', 'expired'], ['f', 'failed'], ['i', 'invalid'], ['v', 'valid'], ['p', 'processing']]);
    expect(rows.find((r) => r.build.id === 'v')?.label).toBe('1.0.0 (1)');
    expect(rows[0]?.expire.refusal).toBe('already_expired');
  });
  it('derives store_version, group, via-all-builds and beta_review uses', () => {
    const groups = [aGroup({ id: 'ext', name: 'Ext' }), aGroup({ id: 'int', name: 'Int', isInternal: true, hasAccessToAllBuilds: true })];
    const [r] = appleBuildRows(
      inv(
        [
          anInventoryBuild({
            groupIds: ['ext'],
            storeVersion: { id: 'sv', versionString: '3.0.0', state: 'PREPARE_FOR_SUBMISSION' },
            externalState: 'IN_BETA_REVIEW',
          }),
        ],
        groups,
      ),
    );
    expect(r?.uses).toEqual([
      { kind: 'store_version', versionId: 'sv', versionString: '3.0.0', state: 'PREPARE_FOR_SUBMISSION', role: 'editable' },
      { kind: 'group', groupId: 'ext', name: 'Ext', internal: false, viaAllBuilds: false },
      { kind: 'group', groupId: 'int', name: 'Int', internal: true, viaAllBuilds: true },
      { kind: 'beta_review', state: 'IN_BETA_REVIEW' },
    ]);
    expect(r?.expire.refusal).toBe('in_beta_review');
  });
  it('uses the betaReview fallback for the beta_review use', () => {
    const [r] = appleBuildRows(inv([anInventoryBuild({ externalState: 'READY_FOR_BETA_SUBMISSION', betaReview: { state: 'WAITING_FOR_REVIEW', submittedDate: null } })]));
    expect(r?.uses).toEqual([{ kind: 'beta_review', state: 'WAITING_FOR_BETA_REVIEW' }]);
  });
  it('an all-builds internal group does not count for an expired or processing build', () => {
    const groups = [aGroup({ id: 'int', isInternal: true, hasAccessToAllBuilds: true })];
    const [r] = appleBuildRows(inv([anInventoryBuild({ processingState: 'PROCESSING' })], groups));
    expect(r?.uses).toEqual([]);
  });
  it('a build protected only by the second source is refused, and gets the store_version use', () => {
    const live = aVersion({ id: 'live', versionString: '5.0.0', state: 'READY_FOR_DISTRIBUTION', build: { id: 'b-1', number: '1' } });
    const buildsInv = inv([anInventoryBuild({ id: 'b-1', storeVersion: null })]);
    expect(appleBuildRows(buildsInv)[0]?.expire.refusal).toBeNull();
    const [r] = appleBuildRows(buildsInv, protectedBuilds([live]));
    expect(r?.expire).toMatchObject({ refusal: 'live_version', reason: 'Build of the live version 5.0.0' });
    expect(r?.uses[0]).toMatchObject({ kind: 'store_version', versionString: '5.0.0', role: 'live' });
  });
  it('a build protected only by the inventory relationship is refused too', () => {
    const [r] = appleBuildRows(inv([anInventoryBuild({ storeVersion: { id: 's', versionString: '1.0.0', state: 'IN_REVIEW' } })]), new Map());
    expect(r?.expire.refusal).toBe('in_store_review');
  });
  it('an unexpired valid build with no use is expirable', () => {
    expect(appleBuildRows(inv([anInventoryBuild()]))[0]?.expire).toEqual({ refusal: null, reason: null, confirmReasons: [] });
  });
  it('labels a build without marketing version', () => {
    expect(appleBuildRows(inv([anInventoryBuild({ marketingVersion: null, number: '7' })]))[0]?.label).toBe('Build 7');
  });
});

describe('playBuildRows', () => {
  it('lists bundles and apks with their type, tracks and labels', () => {
    const rows = playBuildRows(
      {
        artifacts: [
          { versionCode: '10', type: 'bundle', sha256: 'abcdef0123456789' },
          { versionCode: '9', type: 'apk', sha256: null },
          { versionCode: '8', type: 'apk', sha256: '1111' },
        ],
        tracks: [aTrack({ track: 'beta', releases: [aRelease({ versionCodes: ['10'], name: '1.0' })] })],
      },
      { '9': '0.9' },
    );
    expect(rows.map((r) => [r.versionCode, r.type, r.label, r.where])).toEqual([
      ['10', 'bundle', '1.0 (10)', 'beta: completed'],
      ['9', 'apk', '0.9 (9)', 'not on any track'],
      ['8', 'apk', 'versionCode 8 (sha256 1111…)', 'not on any track'],
    ]);
    expect(rows[1]?.sha256).toBeNull();
    expect(rows[0]?.tracks[0]?.track).toBe('beta');
  });
});
