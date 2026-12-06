import { describe, expect, it } from 'vitest';
import { aGoogleState, aRelease, aSummary, aTrack } from '@/test/builders';
import type { PlayReleaseSummary, PlaySummaries, PlayTrack, PlayTrackRelease } from '@/lib/stores/google/types';
import {
  VERSION_LABELS_CAP,
  classifyGoogle,
  classifyTrack,
  googleEntries,
  mergeVersionLabels,
  reviewStateKnown,
  sawApprovedNotPublished,
  trackNames,
} from './classify-google';
import { joinReleases } from './release-stage';
import type { SnapshotEntry } from './types';

const ctx = { app: { id: 'sa-g' }, now: Date.parse('2026-10-12T20:00:00Z') };
const rel = (vc: string, over: Partial<PlayTrackRelease> = {}) => aRelease({ versionCodes: [vc], ...over });
const sum = (track: string, vc: string, lifecycle: PlayReleaseSummary['lifecycle'], releaseName: string | null = null) =>
  aSummary({ track, versionCodes: [vc], lifecycle, releaseName });
const view = (e: SnapshotEntry) => ({ bucket: e.bucket, key: e.key, raw: e.rawState, hint: e.hint, liveRole: e.liveRole });
const entriesOf = (tracks: PlayTrack[], summaries: PlaySummaries = {}, labels: Record<string, string> = {}) =>
  googleEntries({ tracks, summaries }, labels);

describe('classifyTrack §4.1', () => {
  it.each([
    ['production', 'production', 'live'],
    ['beta', 'open', 'public_testing'],
    ['qa', 'internal', 'private_testing'],
    ['internal', 'internal', 'private_testing'],
    ['wear:production', 'form_factor', null],
    ['automotive:beta', 'form_factor', null],
    ['alpha', 'closed', 'private_testing'],
    ['team-dogfood', 'closed', 'private_testing'],
  ])('%s → %s / %s', (name, kind, audience) => {
    expect(classifyTrack(name)).toEqual({ kind, audience });
  });
});

describe('summary / track join', () => {
  it('prefers equal sets, then intersection, then name; leftovers are summary-only', () => {
    const releases = [
      aRelease({ name: 'A', versionCodes: ['1', '2'] }),
      aRelease({ name: 'B', versionCodes: ['3'] }),
      aRelease({ name: 'C', versionCodes: ['9'] }),
    ];
    const summaries = [
      aSummary({ releaseName: 'x', versionCodes: ['2'] }), // intersects A
      aSummary({ releaseName: 'y', versionCodes: ['1', '2'] }), // equals A (wins over the intersection)
      aSummary({ releaseName: 'C', versionCodes: ['8'] }), // name match for C
      aSummary({ releaseName: 'z', versionCodes: ['3'] }), // equals B
      aSummary({ releaseName: 'only', versionCodes: ['20'] }),
    ];
    const joined = joinReleases(releases, summaries);
    expect(joined.map((j) => [j.release?.name ?? null, j.summary?.releaseName ?? null, j.maxVersionCode])).toEqual([
      ['A', 'y', '2'],
      ['B', 'z', '3'],
      ['C', 'C', '9'],
      [null, 'x', '2'],
      [null, 'only', '20'],
    ]);
  });

  it('intersection when no set is equal', () => {
    const joined = joinReleases([rel('5', { versionCodes: ['5', '6'] })], [aSummary({ versionCodes: ['6', '7'] })]);
    expect(joined).toHaveLength(1);
    expect(joined[0]?.summary?.versionCodes).toEqual(['6', '7']);
  });
});

describe('release → bucket §4.2', () => {
  const lifecycleRows: [PlayReleaseSummary['lifecycle'], SnapshotEntry['bucket'], string | undefined][] = [
    ['DRAFT', 'draft', undefined],
    ['NOT_SENT_FOR_REVIEW', 'needs_action', 'Send for review in Play Console'],
    ['IN_REVIEW', 'pending_review', undefined],
    ['APPROVED_NOT_PUBLISHED', 'needs_action', 'Approved, awaiting manual publish in Play Console'],
    ['NOT_APPROVED', 'rejected', 'Rejected in review; see Play Console'],
    ['UNSPECIFIED', 'needs_action', 'Unknown state completed/UNSPECIFIED'],
  ];
  it.each(lifecycleRows)('production lifecycle %s → %s', (lifecycle, bucket, hint) => {
    const [e] = entriesOf([aTrack({ track: 'production', releases: [rel('10', { name: '1.0' })] })], {
      production: [sum('production', '10', lifecycle)],
    });
    expect(e).toMatchObject({ bucket, key: 'play:production:10', label: '1.0 (10)', channel: 'production', build: '10' });
    expect(e?.hint).toBe(hint);
    expect(e?.refs).toEqual({ track: 'production', versionCodes: ['10'] });
  });

  it('an unknown lifecycle value is tolerated', () => {
    const summaries = { production: [{ ...sum('production', '10', 'PUBLISHED'), lifecycle: 'BRAND_NEW' as PlayReleaseSummary['lifecycle'] }] };
    expect(entriesOf([aTrack({ releases: [] })], summaries).map(view)).toEqual([
      { bucket: 'needs_action', key: 'play:production:10', raw: 'BRAND_NEW', hint: 'Unknown state BRAND_NEW', liveRole: undefined },
    ]);
  });

  it('R.status=draft is a draft even without a summary', () => {
    expect(entriesOf([aTrack({ track: 'beta', releases: [rel('3', { status: 'draft' })] })]).map((e) => e.bucket)).toEqual(['draft']);
  });

  it('production: completed is live current, inProgress is live rolling_out with the fraction (staged + completed)', () => {
    const entries = entriesOf(
      [aTrack({ releases: [rel('320', { name: '3.2.0' }), rel('330', { name: '3.3.0', status: 'inProgress', userFraction: 0.2 })] })],
      { production: [sum('production', '320', 'PUBLISHED'), sum('production', '330', 'PUBLISHED')] },
    );
    expect(entries.map(view)).toEqual([
      { bucket: 'live', key: 'play:production:320', raw: 'completed/PUBLISHED', hint: undefined, liveRole: 'current' },
      { bucket: 'live', key: 'play:production:330', raw: 'inProgress/PUBLISHED', hint: undefined, liveRole: 'rolling_out' },
    ]);
    expect(entries[1]?.rollout).toEqual({ kind: 'staged', status: 'inProgress', fraction: 0.2 });
    expect(entries[0]?.rollout).toBeUndefined();
  });

  it('production first rollout: only rolling_out, no current', () => {
    const entries = entriesOf([aTrack({ releases: [rel('1', { status: 'inProgress', userFraction: 0.1 })] })]);
    expect(entries.map((e) => e.liveRole)).toEqual(['rolling_out']);
  });

  it('production halted: live rolling_out (halted) and needs_action "Rollout halted"', () => {
    const entries = entriesOf([
      aTrack({ releases: [rel('198'), rel('199', { status: 'halted', userFraction: 0.2 })] }),
    ]);
    expect(entries.map(view)).toEqual([
      { bucket: 'live', key: 'play:production:198', raw: 'completed', hint: undefined, liveRole: 'current' },
      { bucket: 'live', key: 'play:production:199', raw: 'halted', hint: undefined, liveRole: 'rolling_out' },
      { bucket: 'needs_action', key: 'play:production:199:needs_action', raw: 'halted', hint: 'Rollout halted', liveRole: undefined },
    ]);
    expect(entries[1]?.rollout).toEqual({ kind: 'staged', status: 'halted', fraction: 0.2 });
  });

  it.each([
    ['beta', 'public_testing'],
    ['alpha', 'private_testing'],
    ['internal', 'private_testing'],
    ['qa', 'private_testing'],
  ])('testing track %s: completed and inProgress → %s; halted → needs_action "Release halted"', (track, bucket) => {
    expect(entriesOf([aTrack({ track, releases: [rel('5')] })]).map((e) => e.bucket)).toEqual([bucket]);
    expect(entriesOf([aTrack({ track, releases: [rel('5', { status: 'inProgress', userFraction: 0.5 })] })])[0]).toMatchObject({
      bucket,
    });
    expect(entriesOf([aTrack({ track, releases: [rel('5', { status: 'halted' })] })]).map(view)).toEqual([
      { bucket: 'needs_action', key: `play:${track}:5`, raw: 'halted', hint: 'Release halted', liveRole: undefined },
    ]);
  });

  it('statusUnspecified → needs_action unknown', () => {
    expect(entriesOf([aTrack({ track: 'beta', releases: [rel('5', { status: 'statusUnspecified' })] })]).map((e) => e.hint)).toEqual([
      'Unknown state statusUnspecified',
    ]);
  });

  it('form-factor tracks are ignored', () => {
    expect(entriesOf([aTrack({ track: 'wear:production', releases: [rel('9')] })])).toEqual([]);
  });

  it('a summary-only release (absent from the edit track list) is classified from the summary alone', () => {
    const entries = entriesOf([], { production: [sum('production', '10', 'IN_REVIEW', '1.0.0')], closed1: [sum('closed1', '4', 'PUBLISHED')] });
    expect(entries.map((e) => [e.bucket, e.key, e.label, e.rawState])).toEqual([
      ['private_testing', 'play:closed1:4', 'build 4 (4)', 'PUBLISHED'],
      ['pending_review', 'play:production:10', '1.0.0 (10)', 'IN_REVIEW'],
    ]);
  });

  it('per track only the highest max(versionCode) per bucket; private emits one entry per track', () => {
    const entries = entriesOf([
      aTrack({ track: 'alpha', releases: [rel('7'), rel('9', { versionCodes: ['8', '9'] })] }),
      aTrack({ track: 'internal', releases: [rel('11')] }),
      aTrack({ track: 'beta', releases: [rel('3', { status: 'draft' }), rel('4', { status: 'draft' })] }),
    ]);
    expect(entries.map((e) => e.key)).toEqual(['play:alpha:9', 'play:internal:11', 'play:beta:4']);
  });

  it('reviewStateKnown=false fallback: a failed releases.list uses R.status only', () => {
    const summaries: PlaySummaries = {
      production: { error: { kind: 'transient', store: 'google', op: 'readAppState', message: 'x', details: [] } },
    };
    const entries = entriesOf([aTrack({ releases: [rel('5', { status: 'inProgress', userFraction: 0.3 })] })], summaries);
    expect(entries.map(view)).toEqual([
      { bucket: 'live', key: 'play:production:5', raw: 'inProgress', hint: undefined, liveRole: 'rolling_out' },
    ]);
    expect(reviewStateKnown(summaries)).toBe(false);
    expect(reviewStateKnown({ production: [] })).toBe(true);
    // one failed track is enough: every releases.list must have succeeded
    expect(reviewStateKnown({ beta: [], ...summaries })).toBe(false);
    expect(reviewStateKnown({ beta: [], production: [] })).toBe(true);
    const snap = classifyGoogle(aGoogleState({ tracks: [aTrack({ releases: [rel('5')] })], summaries }), ctx);
    expect(snap.google?.reviewStateKnown).toBe(false);
  });
});

describe('labels', () => {
  it('precedence: R.name, then S.releaseName, then versionLabels, then "build N", always "(maxVC)"', () => {
    const track = (r: PlayTrackRelease) => [aTrack({ track: 'beta', releases: [r] })];
    const summaries = { beta: [sum('beta', '5', 'PUBLISHED', 'from-summary')] };
    const labels = { '5': 'from-labels' };
    expect(entriesOf(track(rel('5', { name: 'from-release' })), summaries, labels)[0]?.label).toBe('from-release (5)');
    expect(entriesOf(track(rel('5')), summaries, labels)[0]?.label).toBe('from-summary (5)');
    expect(entriesOf(track(rel('5')), {}, labels)[0]?.label).toBe('from-labels (5)');
    expect(entriesOf(track(rel('5')), {}, {})[0]).toMatchObject({ label: 'build 5 (5)', version: null });
    expect(entriesOf(track(rel('5', { versionCodes: ['5', '12'] })), {}, { '12': 'multi' })[0]?.label).toBe('multi (12)');
  });

  it('versionLabels carry forward from the previous snapshot and current names win', () => {
    const prev = classifyGoogle(aGoogleState({ tracks: [aTrack({ track: 'beta', releases: [rel('5', { name: '1.5' })] })] }), ctx);
    expect(prev.google?.versionLabels).toEqual({ '5': '1.5' });
    // the track moved on: 5 is gone, 6 has no name
    const next = classifyGoogle(
      aGoogleState({
        tracks: [aTrack({ track: 'beta', releases: [rel('6')] }), aTrack({ track: 'alpha', releases: [rel('7', { name: 'n7' })] })],
        summaries: { alpha: [sum('alpha', '7', 'PUBLISHED', 's7')] },
      }),
      { ...ctx, prev },
    );
    expect(next.google?.versionLabels).toEqual({ '5': '1.5', '7': 'n7' });
    const renamed = mergeVersionLabels({ '5': 'old' }, [aTrack({ releases: [rel('5', { name: 'new' })] })], {});
    expect(renamed).toEqual({ '5': 'new' });
  });

  it('versionLabels take names seen only in releases.list summaries, and keep them after the track moves on', () => {
    const prev = classifyGoogle(
      aGoogleState({
        tracks: [aTrack({ track: 'beta', releases: [rel('8')] })],
        summaries: { beta: [sum('beta', '8', 'PUBLISHED', 's8')], alpha: [sum('alpha', '9', 'IN_REVIEW', 's9')] },
      }),
      ctx,
    );
    expect(prev.google?.versionLabels).toEqual({ '8': 's8', '9': 's9' });
    const next = classifyGoogle(aGoogleState({ tracks: [aTrack({ track: 'beta', releases: [rel('8')] })] }), { ...ctx, prev });
    expect(next.google?.versionLabels).toEqual({ '8': 's8', '9': 's9' });
    expect(next.entries.find((e) => e.key === 'play:beta:8')?.label).toBe('s8 (8)');
    // a failed releases.list contributes no names
    const failed = { error: { kind: 'transient' as const, store: 'google' as const, op: 'readAppState', message: 'x', details: [] } };
    expect(mergeVersionLabels({}, [], { beta: failed, alpha: [sum('alpha', '9', 'PUBLISHED', 's9')] })).toEqual({ '9': 's9' });
  });

  it('versionLabels are capped at the highest 200 versionCodes', () => {
    const prev = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [String(i + 1), `v${i + 1}`]));
    const merged = mergeVersionLabels(prev, [], {});
    expect(Object.keys(merged)).toHaveLength(VERSION_LABELS_CAP);
    expect(merged['1']).toBeUndefined();
    expect(merged['51']).toBe('v51');
    expect(merged['250']).toBe('v250');
  });
});

describe('classifyGoogle snapshot', () => {
  it('builds a schema-2 snapshot with the production stage', () => {
    const state = aGoogleState({
      packageName: 'com.x',
      tracks: [aTrack({ releases: [rel('1', { status: 'halted', userFraction: null })] })],
      summaries: { production: [sum('production', '1', 'PUBLISHED')] },
    });
    const snap = classifyGoogle(state, { ...ctx, durationMs: 7 });
    expect(snap).toMatchObject({
      schema: 2,
      store: 'google',
      storeAppId: 'sa-g',
      appRef: 'com.x',
      fetchedAt: '2026-10-12T20:00:00.000Z',
      durationMs: 7,
      stage: { google: 'halted_no_fraction' },
      google: { tracks: state.tracks, summaries: state.summaries, reviewStateKnown: true, versionLabels: {} },
    });
    expect(snap.apple).toBeUndefined();
  });

  it('writes snapshot.channels from the tracks and the summaries (carried version labels name releases)', () => {
    const snap = classifyGoogle(
      aGoogleState({
        tracks: [aTrack({ releases: [rel('1', { status: 'completed' })] })],
        summaries: { production: [sum('production', '1', 'PUBLISHED')], alpha: [sum('alpha', '2', 'IN_REVIEW')] },
      }),
      ctx,
    );
    expect((snap.channels ?? []).map((c) => [c.key, c.state])).toEqual([
      ['google:track:production', 'available'],
      ['google:track:internal', 'empty'],
      ['google:track:alpha', 'in_review'],
    ]);
  });

  it('trackNames is the union of tracks and summary keys', () => {
    expect(trackNames([aTrack({ track: 'production' })], { alpha: [] })).toEqual(['production', 'alpha']);
  });

  it('sawApprovedNotPublished drives the managedPublishing inference', () => {
    const seen = classifyGoogle(aGoogleState({ summaries: { production: [sum('production', '1', 'APPROVED_NOT_PUBLISHED')] } }), ctx);
    const unseen = classifyGoogle(aGoogleState({ summaries: { production: [sum('production', '1', 'PUBLISHED')] } }), ctx);
    expect(sawApprovedNotPublished(seen)).toBe(true);
    expect(sawApprovedNotPublished(unseen)).toBe(false);
    expect(sawApprovedNotPublished({})).toBe(false);
  });
});
