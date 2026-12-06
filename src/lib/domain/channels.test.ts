import { describe, expect, it } from 'vitest';
import { aBuild, aGroup, aPhased, aRelease, aSummary, aTrack, aVersion } from '@/test/builders';
import type { PlayLifecycle, PlayStatus } from '@/lib/stores/google/types';
import { joinReleases } from './release-stage';
import {
  CHANNEL_STATE_META,
  PHASED_PREVIOUS_HINT,
  appleChannels,
  appleVersionSlot,
  effectiveExternalState,
  googleChannels,
  playReleaseSlot,
  testflightBuildSlot,
} from './channels';

describe('effectiveExternalState (design v2-rework §3.2 betaReview fallback)', () => {
  it('maps the review state when externalState is READY_FOR_BETA_SUBMISSION', () => {
    const ready = { externalState: 'READY_FOR_BETA_SUBMISSION' } as const;
    expect(effectiveExternalState(aBuild({ ...ready, betaReview: { state: 'WAITING_FOR_REVIEW', submittedDate: null } }))).toBe(
      'WAITING_FOR_BETA_REVIEW',
    );
    expect(effectiveExternalState(aBuild({ ...ready, betaReview: { state: 'IN_REVIEW', submittedDate: null } }))).toBe('IN_BETA_REVIEW');
    expect(effectiveExternalState(aBuild({ ...ready, betaReview: { state: 'REJECTED', submittedDate: null } }))).toBe('BETA_REJECTED');
  });

  it('maps the review state when externalState is null', () => {
    expect(effectiveExternalState(aBuild({ externalState: null, betaReview: { state: 'IN_REVIEW', submittedDate: null } }))).toBe(
      'IN_BETA_REVIEW',
    );
  });

  it('keeps externalState for any other review state', () => {
    expect(
      effectiveExternalState(aBuild({ externalState: 'READY_FOR_BETA_SUBMISSION', betaReview: { state: 'APPROVED', submittedDate: null } })),
    ).toBe('READY_FOR_BETA_SUBMISSION');
    expect(effectiveExternalState(aBuild({ externalState: null, betaReview: { state: 'APPROVED', submittedDate: null } }))).toBeNull();
  });

  it('keeps externalState without a review', () => {
    expect(effectiveExternalState(aBuild({ externalState: 'READY_FOR_BETA_SUBMISSION', betaReview: null }))).toBe('READY_FOR_BETA_SUBMISSION');
    expect(effectiveExternalState(aBuild({ externalState: null, betaReview: null }))).toBeNull();
  });

  it('never overrides a state Apple reports beyond submission', () => {
    for (const state of ['IN_BETA_TESTING', 'BETA_APPROVED', 'WAITING_FOR_BETA_REVIEW', 'BETA_REJECTED', 'EXPIRED']) {
      expect(effectiveExternalState(aBuild({ externalState: state, betaReview: { state: 'REJECTED', submittedDate: null } }))).toBe(state);
    }
  });
});

const slotOf = (state: string, extra: Parameters<typeof aVersion>[0] = {}) => appleVersionSlot(aVersion({ state, ...extra }));

describe('CHANNEL_STATE_META', () => {
  it('labels and tones of the ten states', () => {
    expect(Object.entries(CHANNEL_STATE_META).map(([k, v]) => `${k}:${v.label}:${v.tone}`)).toEqual([
      'available:Available:green',
      'in_review:In review:blue',
      'waiting_for_review:Waiting for review:blue',
      'rejected:Rejected:red',
      'rolling_out:Rolling out:blue',
      'halted:Halted:amber',
      'approved:Approved:amber',
      'processing:Processing:gray',
      'needs_action:Needs action:amber',
      'empty:Empty:gray',
    ]);
  });
});

describe('appleVersionSlot (§3.2 table)', () => {
  it.each([
    ['READY_FOR_DISTRIBUTION', 'available', undefined],
    ['WAITING_FOR_REVIEW', 'waiting_for_review', undefined],
    ['IN_REVIEW', 'in_review', undefined],
    ['WAITING_FOR_EXPORT_COMPLIANCE', 'in_review', undefined],
    ['PENDING_DEVELOPER_RELEASE', 'approved', 'Approved: release when ready'],
    ['PENDING_APPLE_RELEASE', 'approved', 'Held until the matching OS release'],
    ['PROCESSING_FOR_DISTRIBUTION', 'processing', 'Going live (up to 24 h)'],
    ['REJECTED', 'rejected', undefined],
    ['METADATA_REJECTED', 'rejected', undefined],
    ['INVALID_BINARY', 'rejected', undefined],
    ['READY_FOR_REVIEW', 'needs_action', 'Assembled, not submitted'],
    ['DEVELOPER_REJECTED', 'needs_action', 'Prepared, not submitted'],
    ['ACCEPTED', 'needs_action', 'Partially accepted: resolve or remove the rejected item'],
    ['REMOVED_FROM_SALE', 'needs_action', 'Removed from sale'],
    ['DEVELOPER_REMOVED_FROM_SALE', 'needs_action', 'Removed from sale'],
    ['PENDING_CONTRACT', 'needs_action', 'Pending contract'],
    ['SOMETHING_NEW', 'needs_action', 'Unknown state SOMETHING_NEW'],
  ])('%s -> %s', (raw, state, hint) => {
    const s = slotOf(raw);
    expect(s.state).toBe(state);
    expect(s.hint).toBe(hint);
    expect(s.rawState).toBe(raw);
    expect(s.quiet).toBeUndefined();
  });

  it('a draft is quiet', () => {
    expect(slotOf('PREPARE_FOR_SUBMISSION')).toMatchObject({ state: 'needs_action', hint: 'Draft', quiet: true });
  });

  it('phased none / INACTIVE / COMPLETE stay available', () => {
    for (const phased of [null, aPhased({ state: 'INACTIVE' }), aPhased({ state: 'COMPLETE' })]) {
      expect(slotOf('READY_FOR_DISTRIBUTION', { phased }).state).toBe('available');
    }
  });

  it('phased ACTIVE is rolling_out with the day, PAUSED is halted', () => {
    expect(slotOf('READY_FOR_DISTRIBUTION', { phased: aPhased({ state: 'ACTIVE', day: 3 }) })).toMatchObject({
      state: 'rolling_out',
      rollout: { kind: 'phased', state: 'ACTIVE', day: 3 },
    });
    expect(slotOf('READY_FOR_DISTRIBUTION', { phased: aPhased({ state: 'PAUSED', day: 4 }) })).toMatchObject({
      state: 'halted',
      hint: 'Phased release paused',
    });
  });

  it('carries version, build number, refs and since', () => {
    const s = slotOf('IN_REVIEW', { id: 'v9', versionString: '2.0', build: { id: 'b9', number: '77' }, phased: aPhased({ id: 'ph9' }) });
    expect(s).toMatchObject({ version: '2.0', build: '77', since: '2026-10-01T10:00:00Z', refs: { versionId: 'v9', buildId: 'b9', phasedId: 'ph9' } });
  });

  it('maps a legacy appStoreState name through versionState', () => {
    expect(appleVersionSlot(aVersion({ state: '', legacyState: 'READY_FOR_SALE' })).state).toBe('available');
  });
});

describe('testflightBuildSlot (§3.2 table)', () => {
  const ext = aGroup({ id: 'e', isInternal: false });
  const int = aGroup({ id: 'i', isInternal: true });
  const ex = (externalState: string | null, over = {}) => testflightBuildSlot(aBuild({ externalState, ...over }), ext);
  const inn = (internalState: string | null, over = {}) => testflightBuildSlot(aBuild({ internalState, ...over }), int);

  it.each([
    ['IN_BETA_TESTING', 'available', undefined],
    ['READY_FOR_BETA_TESTING', 'available', undefined],
    ['BETA_APPROVED', 'available', undefined],
    ['WAITING_FOR_BETA_REVIEW', 'waiting_for_review', 'Beta App Review'],
    ['IN_BETA_REVIEW', 'in_review', 'Beta App Review'],
    ['IN_EXPORT_COMPLIANCE_REVIEW', 'in_review', 'Export compliance review'],
    ['BETA_REJECTED', 'rejected', 'Beta App Review rejected'],
    ['READY_FOR_BETA_SUBMISSION', 'needs_action', 'Ready to submit for beta review'],
    ['MISSING_EXPORT_COMPLIANCE', 'needs_action', 'Missing export compliance'],
    ['PROCESSING_EXCEPTION', 'needs_action', 'Processing exception'],
    ['PROCESSING', 'processing', undefined],
    ['WEIRD', 'needs_action', 'Unknown state WEIRD'],
  ])('external %s -> %s', (raw, state, hint) => {
    expect(ex(raw)).toMatchObject({ state, rawState: raw });
    expect(ex(raw).hint).toBe(hint);
  });

  it('internal groups read internalState and ignore external-only states', () => {
    expect(inn('IN_BETA_TESTING').state).toBe('available');
    expect(inn('READY_FOR_BETA_TESTING').state).toBe('available');
    expect(inn('BETA_APPROVED')).toMatchObject({ state: 'needs_action', hint: 'Unknown state BETA_APPROVED' });
    expect(inn('MISSING_EXPORT_COMPLIANCE').state).toBe('needs_action');
    expect(inn('IN_EXPORT_COMPLIANCE_REVIEW').state).toBe('in_review');
    expect(inn('PROCESSING').state).toBe('processing');
    // externalState does not leak into an internal group
    expect(testflightBuildSlot(aBuild({ internalState: 'IN_BETA_TESTING', externalState: 'BETA_REJECTED' }), int).state).toBe('available');
  });

  it('processingState PROCESSING wins', () => {
    expect(ex('IN_BETA_TESTING', { processingState: 'PROCESSING' }).state).toBe('processing');
    expect(inn('IN_BETA_TESTING', { processingState: 'PROCESSING' }).state).toBe('processing');
  });

  it('null state is "State not reported"', () => {
    expect(ex(null)).toMatchObject({ state: 'needs_action', hint: 'State not reported', rawState: '' });
    expect(inn(null)).toMatchObject({ state: 'needs_action', hint: 'State not reported' });
  });

  it('applies the betaReview fallback for external groups only', () => {
    const review = { state: 'WAITING_FOR_REVIEW', submittedDate: null };
    expect(ex('READY_FOR_BETA_SUBMISSION', { betaReview: review })).toMatchObject({ state: 'waiting_for_review', rawState: 'WAITING_FOR_BETA_REVIEW' });
    expect(ex(null, { betaReview: { state: 'IN_REVIEW', submittedDate: null } }).state).toBe('in_review');
    expect(ex(null, { betaReview: { state: 'REJECTED', submittedDate: null } }).state).toBe('rejected');
    expect(ex(null, { betaReview: { state: 'APPROVED', submittedDate: null } }).hint).toBe('State not reported');
    expect(inn('IN_BETA_TESTING', { betaReview: review }).state).toBe('available');
  });

  it('carries marketing version, number, upload date and build ref', () => {
    expect(ex('IN_BETA_TESTING', { id: 'bx', number: '12', marketingVersion: '3.0' })).toMatchObject({
      version: '3.0',
      build: '12',
      since: '2026-10-01T08:00:00Z',
      refs: { buildId: 'bx' },
    });
  });
});

describe('playReleaseSlot (§3.2 table)', () => {
  const slotFor = (status: PlayStatus, lifecycle: PlayLifecycle | null, over = {}) => {
    const releases = [aRelease({ name: '1.0', versionCodes: ['5', '7'], status, ...over })];
    const [j] = joinReleases(releases, lifecycle ? [aSummary({ versionCodes: ['5', '7'], lifecycle })] : null);
    if (!j) throw new Error('join');
    return playReleaseSlot(j, {});
  };

  it.each([
    ['completed', 'PUBLISHED', 'available', undefined],
    ['inProgress', 'PUBLISHED', 'rolling_out', undefined],
    ['halted', 'PUBLISHED', 'halted', 'Rollout halted'],
    ['completed', 'IN_REVIEW', 'in_review', undefined],
    ['completed', 'APPROVED_NOT_PUBLISHED', 'approved', 'Publish in Play Console'],
    ['completed', 'NOT_APPROVED', 'rejected', 'See Play Console'],
    ['completed', 'NOT_SENT_FOR_REVIEW', 'needs_action', 'Send for review in Play Console'],
    ['completed', 'UNSPECIFIED', 'needs_action', 'Unknown state completed/UNSPECIFIED'],
  ] as const)('%s / %s -> %s', (status, lifecycle, state, hint) => {
    const s = slotFor(status, lifecycle, status === 'inProgress' || status === 'halted' ? { userFraction: 0.2 } : {});
    expect(s.state).toBe(state);
    expect(s.hint).toBe(hint);
  });

  it('draft is quiet (no summary and DRAFT summary)', () => {
    expect(slotFor('draft', null)).toMatchObject({ state: 'needs_action', hint: 'Draft', quiet: true });
    expect(slotFor('completed', 'DRAFT')).toMatchObject({ quiet: true });
  });

  it('keeps the fraction of staged rollouts, name, max versionCode and refs', () => {
    expect(slotFor('inProgress', 'PUBLISHED', { userFraction: 0.05 })).toMatchObject({
      version: '1.0',
      build: '7',
      rollout: { kind: 'staged', status: 'inProgress', fraction: 0.05 },
      refs: { versionCodes: ['5', '7'], track: 'production' },
    });
    expect(slotFor('halted', 'PUBLISHED', { userFraction: 0.1 }).rollout).toEqual({ kind: 'staged', status: 'halted', fraction: 0.1 });
  });

  it('reads the release name from the label map when the release has none', () => {
    const [j] = joinReleases([aRelease({ name: null, versionCodes: ['9'] })], null);
    expect(playReleaseSlot(j!, { '9': 'Nine' }).version).toBe('Nine');
  });
});

describe('appleChannels: rows and the four current/next cases', () => {
  const rfd = (id: string, created: string, over = {}) => aVersion({ id, versionString: id, state: 'READY_FOR_DISTRIBUTION', createdDate: created, ...over });
  const production = (versions: ReturnType<typeof aVersion>[]) => {
    const row = appleChannels({ versions, builds: [], groups: [] })[0];
    if (!row) throw new Error('no row');
    return row;
  };

  it('always emits Production first; internal groups by name, then external groups by name', () => {
    const rows = appleChannels({
      versions: [],
      builds: [],
      groups: [
        aGroup({ id: 'e2', name: 'Zeta', isInternal: false }),
        aGroup({ id: 'i2', name: 'QA', isInternal: true }),
        aGroup({ id: 'e1', name: 'Alpha', isInternal: false }),
        aGroup({ id: 'i1', name: 'Dev', isInternal: true }),
      ],
    });
    expect(rows.map((r) => [r.key, r.kind, r.name, r.state])).toEqual([
      ['apple:production', 'production', 'Production', 'empty'],
      ['apple:group:i1', 'testflight_internal', 'Dev', 'empty'],
      ['apple:group:i2', 'testflight_internal', 'QA', 'empty'],
      ['apple:group:e1', 'testflight_external', 'Alpha', 'empty'],
      ['apple:group:e2', 'testflight_external', 'Zeta', 'empty'],
    ]);
    expect(rows[0]).toMatchObject({ current: null, next: null });
  });

  it('case 2: available live with a version in review -> current live, next in review', () => {
    const row = production([rfd('1.0', '2026-09-01T00:00:00Z'), aVersion({ id: '1.1', versionString: '1.1', state: 'IN_REVIEW', createdDate: '2026-10-01T00:00:00Z' })]);
    expect(row).toMatchObject({ state: 'available', current: { version: '1.0', state: 'available' }, next: { version: '1.1', state: 'in_review' } });
  });

  it('case 3: no live version -> current is the newest item, no next', () => {
    const row = production([aVersion({ id: 'a', versionString: '1.1', state: 'REJECTED' })]);
    expect(row).toMatchObject({ state: 'rejected', current: { version: '1.1' }, next: null });
  });

  it('a build-less draft is not an item; a draft with a build is quiet', () => {
    expect(production([aVersion({ state: 'PREPARE_FOR_SUBMISSION' })])).toMatchObject({ state: 'empty', current: null });
    const row = production([aVersion({ state: 'PREPARE_FOR_SUBMISSION', build: { id: 'b', number: '3' } })]);
    expect(row.current).toMatchObject({ state: 'needs_action', quiet: true });
  });

  it('REPLACED_WITH_NEW_VERSION is not an item', () => {
    const row = production([aVersion({ id: 'old', state: 'REPLACED_WITH_NEW_VERSION' })]);
    expect(row.state).toBe('empty');
  });

  it('case 1 (Apple phased): previous version is current and available, the phased live version is next', () => {
    const row = production([
      rfd('3.2', '2026-10-01T00:00:00Z', { phased: aPhased({ state: 'ACTIVE', day: 3 }) }),
      aVersion({ id: '3.1', versionString: '3.1', state: 'REPLACED_WITH_NEW_VERSION', createdDate: '2026-09-01T00:00:00Z' }),
    ]);
    expect(row.state).toBe('rolling_out');
    expect(row.current).toMatchObject({ version: '3.1', state: 'available', hint: PHASED_PREVIOUS_HINT });
    expect(row.next).toMatchObject({ version: '3.2', state: 'rolling_out', rollout: { kind: 'phased', day: 3 } });
  });

  it('case 1: a READY_FOR_DISTRIBUTION previous is preferred over a REPLACED one; paused -> halted', () => {
    const row = production([
      rfd('3.2', '2026-10-01T00:00:00Z', { phased: aPhased({ state: 'PAUSED' }) }),
      aVersion({ id: 'r', versionString: '3.0', state: 'REPLACED_WITH_NEW_VERSION', createdDate: '2026-09-15T00:00:00Z' }),
      rfd('3.1', '2026-09-01T00:00:00Z'),
    ]);
    expect(row.state).toBe('halted');
    expect(row.current?.version).toBe('3.1');
    expect(row.next?.version).toBe('3.2');
  });

  it('case 1: a version in review newer than the phased one is not shown in the row', () => {
    const row = production([
      aVersion({ id: 'n', versionString: '3.3', state: 'IN_REVIEW', createdDate: '2026-10-05T00:00:00Z' }),
      rfd('3.2', '2026-10-01T00:00:00Z', { phased: aPhased({ state: 'ACTIVE' }) }),
      aVersion({ id: 'p', versionString: '3.1', state: 'REPLACED_WITH_NEW_VERSION', createdDate: '2026-09-01T00:00:00Z' }),
    ]);
    expect(row.next?.version).toBe('3.2');
    expect(row.state).toBe('rolling_out');
  });

  it('phased ACTIVE without a previous version: current is the rolling item (case 2)', () => {
    const row = production([rfd('3.2', '2026-10-01T00:00:00Z', { phased: aPhased({ state: 'ACTIVE' }) })]);
    expect(row).toMatchObject({ state: 'rolling_out', current: { version: '3.2' }, next: null });
  });

  it('TestFlight rows list unexpired PROCESSING/VALID builds of the group, newest first, and honour all-builds', () => {
    const g = aGroup({ id: 'g', name: 'Beta', isInternal: false, publicLinkEnabled: true, publicLink: 'https://testflight.apple.com/join/x' });
    const i = aGroup({ id: 'i', name: 'Team', isInternal: true, hasAccessToAllBuilds: true });
    const builds = [
      aBuild({ id: 'old', number: '1', uploadedDate: '2026-09-01T00:00:00Z', groupIds: ['g'], externalState: 'IN_BETA_TESTING' }),
      aBuild({ id: 'new', number: '2', uploadedDate: '2026-10-01T00:00:00Z', groupIds: ['g'], externalState: 'WAITING_FOR_BETA_REVIEW' }),
      aBuild({ id: 'exp', number: '3', uploadedDate: '2026-10-02T00:00:00Z', groupIds: ['g'], expired: true }),
      aBuild({ id: 'bad', number: '4', uploadedDate: '2026-10-03T00:00:00Z', groupIds: ['g'], processingState: 'INVALID' }),
      aBuild({ id: 'other', number: '5', uploadedDate: '2026-10-04T00:00:00Z', groupIds: [] }),
    ];
    const rows = appleChannels({ versions: [], builds, groups: [g, i] });
    const team = rows.find((r) => r.groupId === 'i');
    const beta = rows.find((r) => r.groupId === 'g');
    expect(beta).toMatchObject({
      state: 'available',
      current: { build: '1' },
      next: { build: '2', state: 'waiting_for_review' },
      publicLink: 'https://testflight.apple.com/join/x',
    });
    expect(beta?.allBuilds).toBeUndefined();
    // the all-builds internal group sees every valid unexpired build, not only listed ones
    expect(team?.allBuilds).toBe(true);
    expect(team).toMatchObject({ state: 'available', current: { build: '5' }, next: null });
  });
});

describe('googleChannels', () => {
  const rel = (vc: string, status: PlayStatus = 'completed', over = {}) => aRelease({ name: `R${vc}`, versionCodes: [vc], status, ...over });
  const rows = (tracks: ReturnType<typeof aTrack>[], summaries = {}) => googleChannels({ tracks, summaries }, {});
  const row = (r: ReturnType<typeof rows>, key: string) => r.find((x) => x.key === `google:track:${key}`);

  it('production 100 completed + 101 halted at 5 %: current 100 available, next 101 halted, row halted', () => {
    const r = rows([aTrack({ track: 'production', releases: [rel('100'), rel('101', 'halted', { userFraction: 0.05 })] })]);
    const p = row(r, 'production');
    expect(p).toMatchObject({
      kind: 'production',
      name: 'Production',
      state: 'halted',
      current: { build: '100', state: 'available' },
      next: { build: '101', state: 'halted', rollout: { kind: 'staged', status: 'halted', fraction: 0.05 } },
    });
  });

  it('first rollout (no older live release): current is the rolling item', () => {
    const r = rows([aTrack({ track: 'production', releases: [rel('101', 'inProgress', { userFraction: 0.2 })] })]);
    expect(row(r, 'production')).toMatchObject({ state: 'rolling_out', current: { build: '101' }, next: null });
  });

  it('available live with an in-review release: current live, next in review', () => {
    const r = rows(
      [aTrack({ track: 'production', releases: [rel('100'), rel('101')] })],
      { production: [aSummary({ versionCodes: ['100'] }), aSummary({ versionCodes: ['101'], lifecycle: 'IN_REVIEW' })] },
    );
    expect(row(r, 'production')).toMatchObject({ state: 'available', current: { build: '100' }, next: { build: '101', state: 'in_review' } });
  });

  it('case 3: only a quiet draft and no live item -> current is the draft, no next', () => {
    const r = rows([aTrack({ track: 'production', releases: [rel('1', 'draft')] })]);
    expect(row(r, 'production')).toMatchObject({ state: 'needs_action', current: { quiet: true }, next: null });
  });

  it('a track missing from the API still gets a production row, empty', () => {
    expect(row(rows([]), 'production')).toMatchObject({ state: 'empty', current: null, next: null });
  });

  it('a summary-only track (release in review that tracks.list did not return) keeps its row', () => {
    const r = rows([], { alpha: [aSummary({ track: 'alpha', versionCodes: ['9'], lifecycle: 'IN_REVIEW', releaseName: 'Nine' })] });
    expect(row(r, 'alpha')).toMatchObject({ kind: 'play_closed', name: 'Closed testing · alpha', state: 'in_review', current: { build: '9', version: 'Nine' } });
  });

  it('an error summary reads as null: the release status alone decides', () => {
    const r = rows([aTrack({ track: 'production', releases: [rel('100')] })], { production: { error: { kind: 'unknown', message: 'x' } } });
    expect(row(r, 'production')).toMatchObject({ state: 'available', current: { build: '100' } });
  });

  it('internal only: one row "Internal testing"; internal + qa: two rows', () => {
    const one = rows([aTrack({ track: 'internal', releases: [rel('3')] })]);
    expect(one.filter((x) => x.kind === 'play_internal').map((x) => x.name)).toEqual(['Internal testing']);
    const both = rows([aTrack({ track: 'qa', releases: [rel('4')] }), aTrack({ track: 'internal', releases: [rel('3')] })]);
    expect(both.filter((x) => x.kind === 'play_internal').map((x) => [x.key, x.name])).toEqual([
      ['google:track:internal', 'Internal testing · internal'],
      ['google:track:qa', 'Internal testing · qa'],
    ]);
  });

  it('qa alone is the single internal row', () => {
    const r = rows([aTrack({ track: 'qa', releases: [rel('4')] })]);
    expect(r.filter((x) => x.kind === 'play_internal').map((x) => [x.key, x.name])).toEqual([['google:track:qa', 'Internal testing']]);
  });

  it('orders production, internal, closed tracks by name, open last; open only when used; form factors never', () => {
    const r = rows([
      aTrack({ track: 'beta', releases: [rel('7')] }),
      aTrack({ track: 'zeta', releases: [] }),
      aTrack({ track: 'wear:production', releases: [rel('8')] }),
      aTrack({ track: 'alpha', releases: [rel('6')] }),
      aTrack({ track: 'internal', releases: [] }),
      aTrack({ track: 'production', releases: [] }),
    ]);
    expect(r.map((x) => x.key)).toEqual([
      'google:track:production',
      'google:track:internal',
      'google:track:alpha',
      'google:track:zeta',
      'google:track:beta',
    ]);
    expect(r.map((x) => x.kind)).toEqual(['production', 'play_internal', 'play_closed', 'play_closed', 'play_open']);
    expect(row(r, 'beta')?.name).toBe('Open testing');
    const unused = rows([aTrack({ track: 'beta', releases: [] })]);
    expect(row(unused, 'beta')).toBeUndefined();
    const summaryOnly = rows([], { beta: [aSummary({ track: 'beta', versionCodes: ['2'], lifecycle: 'IN_REVIEW' })] });
    expect(row(summaryOnly, 'beta')?.state).toBe('in_review');
  });

  it('puts the track into the refs of every slot and uses the label map for names', () => {
    const r = googleChannels(
      { tracks: [aTrack({ track: 'production', releases: [aRelease({ name: null, versionCodes: ['12'] })] })], summaries: {} },
      { '12': 'Twelve' },
    );
    expect(r[0]?.current).toMatchObject({ version: 'Twelve', refs: { track: 'production', versionCodes: ['12'] } });
  });

  it('newest by numeric max versionCode (100 beats 99)', () => {
    const r = rows([aTrack({ track: 'production', releases: [rel('99'), rel('100', 'completed')] })]);
    expect(row(r, 'production')?.current?.build).toBe('100');
  });
});
