import { describe, expect, it } from 'vitest';
import { FIXTURE_IDS, seedFixture } from '@/lib/stores/mock/fixture';
import { classifyApple } from './classify-apple';
import { classifyGoogle } from './classify-google';
import { attentionCount } from './dashboard';
import { reclassify } from './reclassify';
import { SNAPSHOT_SCHEMA } from './types';
import type { StoreSnapshot } from './types';

const NOW = Date.parse('2026-10-12T20:00:00Z');

function freshApple(): StoreSnapshot {
  const app = seedFixture().apple[FIXTURE_IDS.apple.wallet];
  if (!app) throw new Error('fixture');
  return classifyApple(
    { appId: FIXTURE_IDS.apple.wallet, versions: app.versions, builds: app.builds, groups: app.groups, rateLimit: { limit: 3500, remaining: 3000 } },
    { app: { id: 'sa-apple' }, now: NOW, durationMs: 42 },
  );
}

function freshGoogle(): StoreSnapshot {
  const pkg = seedFixture().google[FIXTURE_IDS.google.wallet];
  if (!pkg) throw new Error('fixture');
  const prev = { google: { tracks: [], summaries: {}, reviewStateKnown: true, versionLabels: { '150': '1.5.0' } } };
  return classifyGoogle(
    { packageName: FIXTURE_IDS.google.wallet, tracks: pkg.tracks, summaries: pkg.summaries },
    { app: { id: 'sa-google' }, now: NOW, durationMs: 9, prev },
  );
}

/** An "older schema" row: same normalized state, stale derived fields (round-tripped through JSON like the DB). */
function older(s: StoreSnapshot): unknown {
  const row = JSON.parse(JSON.stringify(s)) as Record<string, unknown>;
  return { ...row, schema: 0, entries: [{ bucket: 'live', key: 'stale' }], stage: {} };
}

describe('reclassify', () => {
  it.each([
    ['apple', freshApple],
    ['google', freshGoogle],
  ])('an older %s row yields the same entries and stage as a fresh classify', (_store, fresh) => {
    const expected = fresh();
    const result = reclassify(older(expected));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot).toEqual(expected);
    expect(result.attention).toBe(attentionCount(expected.entries));
    expect(result.attention).toBeGreaterThan(0);
  });

  it('keeps versionLabels (idempotent carry-forward) and the original read time', () => {
    const row = older(freshGoogle()) as Record<string, unknown>;
    row.fetchedAt = '2026-10-12T20:00:00Z';
    const result = reclassify(row);
    expect(result.ok && result.snapshot.google?.versionLabels['150']).toBe('1.5.0');
    expect(result.ok && result.snapshot.fetchedAt).toBe('2026-10-12T20:00:00Z');
  });

  it.each([
    ['not an object', null],
    ['no ids', { store: 'apple' }],
    ['unknown store', { store: 'amazon', storeAppId: 's', appRef: 'a' }],
    ['apple state missing', { store: 'apple', storeAppId: 's', appRef: 'a' }],
    ['apple builds of an old shape', { store: 'apple', storeAppId: 's', appRef: 'a', apple: { versions: [], builds: [{ id: 'b', buildNumber: 1 }], groups: [] } }],
    ['google tracks of an old shape', { store: 'google', storeAppId: 's', appRef: 'a', google: { tracks: [{ name: 'production' }], summaries: {} } }],
    ['google summaries of an old shape', { store: 'google', storeAppId: 's', appRef: 'a', google: { tracks: [], summaries: { production: 'x' } } }],
  ])('unreadable state (%s) → error result, input untouched', (_name, data) => {
    const before = JSON.stringify(data);
    const result = reclassify(data);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toBeTruthy();
    expect(JSON.stringify(data)).toBe(before);
  });

  it('rewrites to the current schema with channels', () => {
    const result = reclassify(older(freshApple()));
    expect(result.ok && result.snapshot.schema).toBe(SNAPSHOT_SCHEMA);
    expect(SNAPSHOT_SCHEMA).toBe(2);
    expect(result.ok && (result.snapshot.channels ?? []).length).toBeGreaterThan(0);
  });
});

/** Stored schema-1 rows exactly as the pre-v2 code wrote them: no `channels`, groups without the link fields. */
describe('reclassify: stored schema-1 fixtures (ADR-0012, design §3.6)', () => {
  const schema1Apple = {
    schema: 1,
    store: 'apple',
    storeAppId: 'sa-1',
    appRef: '1500000001',
    fetchedAt: '2026-10-12T20:00:00.000Z',
    durationMs: 12,
    entries: [],
    stage: {},
    apple: {
      versions: [
        { id: 'v1', versionString: '1.0', state: 'READY_FOR_DISTRIBUTION', legacyState: null, releaseType: 'MANUAL', earliestReleaseDate: null, createdDate: '2026-09-01T00:00:00Z', build: { id: 'b1', number: '10' }, phased: null },
        { id: 'v2', versionString: '1.1', state: 'IN_REVIEW', legacyState: null, releaseType: 'MANUAL', earliestReleaseDate: null, createdDate: '2026-10-01T00:00:00Z', build: { id: 'b2', number: '11' }, phased: null },
      ],
      builds: [
        { id: 'b2', number: '11', marketingVersion: '1.1', uploadedDate: '2026-10-01T00:00:00Z', expirationDate: null, expired: false, processingState: 'VALID', audience: null, usesNonExemptEncryption: null, internalState: 'IN_BETA_TESTING', externalState: 'IN_BETA_TESTING', betaReview: null, groupIds: ['g-int', 'g-ext'] },
      ],
      groups: [
        { id: 'g-int', name: 'Team', isInternal: true, hasAccessToAllBuilds: false, publicLinkEnabled: false, publicLink: null },
        { id: 'g-ext', name: 'Public', isInternal: false, hasAccessToAllBuilds: false, publicLinkEnabled: true, publicLink: 'https://testflight.apple.com/join/abc' },
      ],
      rateLimit: null,
    },
  };

  const schema1Google = {
    schema: 1,
    store: 'google',
    storeAppId: 'sa-2',
    appRef: 'com.acme.app',
    fetchedAt: '2026-10-12T20:00:00.000Z',
    durationMs: 5,
    entries: [],
    stage: {},
    google: {
      tracks: [
        { track: 'production', kind: 'production', releases: [{ name: '1.0', versionCodes: ['10'], status: 'completed', userFraction: null, releaseNotes: [] }] },
        { track: 'internal', kind: 'internal', releases: [{ name: '1.1', versionCodes: ['11'], status: 'completed', userFraction: null, releaseNotes: [] }] },
      ],
      summaries: { production: [{ releaseName: '1.0', track: 'production', versionCodes: ['10'], lifecycle: 'PUBLISHED' }], alpha: [{ releaseName: '1.2', track: 'alpha', versionCodes: ['12'], lifecycle: 'IN_REVIEW' }] },
      reviewStateKnown: true,
      versionLabels: { '10': '1.0' },
    },
  };

  it('Apple: derives channels and defaults the three link fields on every group', () => {
    const result = reclassify(JSON.parse(JSON.stringify(schema1Apple)));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const s = result.snapshot;
    expect(s.schema).toBe(2);
    expect(s.apple?.groups.map((g) => [g.publicLinkId, g.publicLinkLimitEnabled, g.publicLinkLimit])).toEqual([
      [null, false, null],
      [null, false, null],
    ]);
    // stored link data is kept
    expect(s.apple?.groups[1]?.publicLink).toBe('https://testflight.apple.com/join/abc');
    expect((s.channels ?? []).map((c) => [c.key, c.state])).toEqual([
      ['apple:production', 'available'],
      ['apple:group:g-int', 'available'],
      ['apple:group:g-ext', 'available'],
    ]);
    expect(s.channels?.[0]).toMatchObject({ current: { version: '1.0' }, next: { version: '1.1', state: 'in_review' } });
    expect(s.channels?.[2]?.publicLink).toBe('https://testflight.apple.com/join/abc');
    expect(s.entries.length).toBeGreaterThan(0);
  });

  it('Google: derives channels from tracks and summaries (summary-only track keeps its row)', () => {
    const result = reclassify(JSON.parse(JSON.stringify(schema1Google)));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.schema).toBe(2);
    expect((result.snapshot.channels ?? []).map((c) => [c.key, c.state])).toEqual([
      ['google:track:production', 'available'],
      ['google:track:internal', 'available'],
      ['google:track:alpha', 'in_review'],
    ]);
  });

  it('groups that already carry link fields keep them', () => {
    const row = JSON.parse(JSON.stringify(schema1Apple));
    row.apple.groups[1] = { ...row.apple.groups[1], publicLinkId: 'pl-1', publicLinkLimitEnabled: true, publicLinkLimit: 50 };
    const result = reclassify(row);
    expect(result.ok && result.snapshot.apple?.groups[1]).toMatchObject({ publicLinkId: 'pl-1', publicLinkLimitEnabled: true, publicLinkLimit: 50 });
  });

  it('is idempotent: reclassifying the output gives the same snapshot', () => {
    const once = reclassify(JSON.parse(JSON.stringify(schema1Apple)));
    expect(once.ok).toBe(true);
    if (!once.ok) return;
    const twice = reclassify(JSON.parse(JSON.stringify(once.snapshot)));
    expect(twice.ok && twice.snapshot).toEqual(once.snapshot);
  });
});
