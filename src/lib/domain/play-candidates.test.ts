import { describe, expect, it } from 'vitest';
import { aRelease, aSummary, aTrack } from '@/test/builders';
import { FIXTURE_IDS, seedFixture } from '@/lib/stores/mock/fixture';
import {
  allowedPromote,
  candidateVersionCodes,
  defaultReleaseCandidate,
  playCandidates,
  promoteTargets,
} from './play-candidates';

const tracks = [
  aTrack({
    track: 'production',
    releases: [
      aRelease({ versionCodes: ['320'], name: '3.2.0', releaseNotes: [{ language: 'en-US', text: 'Fixes' }] }),
      aRelease({ versionCodes: ['330'], name: null, status: 'inProgress', userFraction: 0.2 }),
    ],
  }),
  aTrack({ track: 'beta', releases: [aRelease({ versionCodes: ['331'], name: '3.3.1' })] }),
  aTrack({ track: 'alpha', releases: [aRelease({ versionCodes: ['330'], name: null })] }),
];
const bundles = [
  { versionCode: '320', sha256: 'aaa' },
  { versionCode: '336', sha256: '0123456789abcdef0123' },
];

describe('playCandidates', () => {
  it('is the union of track releases and bundles, newest first, labelled from names and versionLabels', () => {
    const list = playCandidates({ tracks, bundles }, { '330': '3.3.0', '320': 'ignored' });
    expect(list.map((c) => [c.versionCode, c.label, c.where])).toEqual([
      ['336', 'versionCode 336 (sha256 0123456789ab…)', 'not on any track'],
      ['331', '3.3.1 (331)', 'beta: completed'],
      ['330', '3.3.0 (330)', 'production: inProgress 20 %, alpha: completed'],
      ['320', '3.2.0 (320)', 'production: completed'],
    ]);
    expect(list.find((c) => c.versionCode === '320')).toMatchObject({ sha256: 'aaa', releaseNotes: [{ language: 'en-US', text: 'Fixes' }] });
    expect(list.find((c) => c.versionCode === '330')?.tracks.map((t) => t.kind)).toEqual(['production', 'closed']);
  });

  it('uses production summary names and falls back to the bare versionCode', () => {
    const list = playCandidates({
      tracks: [],
      bundles: [{ versionCode: '7', sha256: '' }],
      productionSummaries: [aSummary({ versionCodes: ['8'], releaseName: 'eight' })],
    });
    expect(list.map((c) => c.label)).toEqual(['versionCode 7']);
    const named = playCandidates({ tracks: [], bundles: [{ versionCode: '8', sha256: '' }], productionSummaries: [aSummary({ versionCodes: ['8'], releaseName: 'eight' })] });
    expect(named.map((c) => c.label)).toEqual(['eight (8)']);
  });

  it('candidate codes feed the planner', () => {
    expect(candidateVersionCodes({ tracks, bundles })).toEqual(['336', '331', '330', '320']);
  });

  it('default release candidate = newest on a testing track', () => {
    expect(defaultReleaseCandidate(playCandidates({ tracks, bundles }))?.versionCode).toBe('331');
    expect(defaultReleaseCandidate(playCandidates({ tracks: [], bundles }))?.versionCode).toBe('336');
    expect(defaultReleaseCandidate([])).toBeNull();
  });

  it('works on the seeded Play app (form-factor bundle included, unused bundle present)', () => {
    const pkg = seedFixture().google[FIXTURE_IDS.google.tickets];
    if (!pkg) throw new Error('fixture');
    const list = playCandidates({ tracks: pkg.tracks, bundles: pkg.bundles.map((vc) => ({ versionCode: vc, sha256: `sha-${vc}` })) });
    expect(list.map((c) => c.versionCode)).toEqual(['9320', '336', '335', '334', '331', '330', '320']);
    expect(list.find((c) => c.versionCode === '336')?.where).toBe('not on any track');
  });
});

describe('allowedPromote §5.4', () => {
  const candidates = playCandidates({ tracks, bundles });
  it.each([
    ['internal', '336', null],
    ['qa', '336', null],
    ['alpha', '320', null],
    ['beta', '330', null],
    ['production', '336', 'not_testing_track'],
    ['wear:production', '336', 'not_testing_track'],
    ['beta', '999', 'unknown_build'],
  ])('%s ← %s → %s', (track, vc, expected) => {
    expect(allowedPromote(track, vc, candidates)).toBe(expected);
  });

  it('promote targets are the testing tracks only', () => {
    expect(promoteTargets([...tracks, aTrack({ track: 'internal' }), aTrack({ track: 'wear:beta' })])).toEqual(['beta', 'alpha', 'internal']);
  });
});
