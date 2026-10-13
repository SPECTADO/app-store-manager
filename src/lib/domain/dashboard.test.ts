import { describe, expect, it } from 'vitest';
import {
  attentionCount,
  buildDashboard,
  compareBuildNumbers,
  finalizeEntries,
  freshness,
  groupEntriesByBucket,
  stageLabel,
  type DashboardAppInput,
  type DashboardSnapshot,
} from './dashboard';
import type { SnapshotEntry, StoreSnapshot } from './types';

const NOW = Date.parse('2026-10-12T20:00:00Z');
const MIN = 60_000;

const entry = (bucket: SnapshotEntry['bucket'], key: string, over: Partial<SnapshotEntry> = {}): SnapshotEntry => ({
  bucket,
  key,
  label: key,
  version: null,
  build: null,
  rawState: 'X',
  refs: {},
  ...over,
});

function snapshot(entries: SnapshotEntry[], over: Partial<StoreSnapshot> = {}): DashboardSnapshot {
  const data: StoreSnapshot = {
    schema: 1,
    store: 'google',
    storeAppId: 'sa',
    appRef: 'com.x',
    fetchedAt: new Date(NOW).toISOString(),
    durationMs: 1,
    entries,
    stage: { google: 'idle' },
    ...over,
  };
  return { status: 'ok', data, dataFetchedAt: new Date(NOW - 4 * MIN), attemptedAt: new Date(NOW - 4 * MIN), error: null };
}

const app = (store: 'apple' | 'google', entries: SnapshotEntry[], over: Partial<DashboardAppInput> = {}): DashboardAppInput => ({
  storeAppId: `${store}-1`,
  store,
  name: `${store} app`,
  snapshot: snapshot(entries),
  ...over,
});

describe('dashboard aggregation', () => {
  it('aggregates one cell per store', () => {
    const [row] = buildDashboard(
      [
        {
          id: 'p1',
          name: 'Tickets',
          apps: [
            app('google', [
              entry('live', 'play:production:330', { liveRole: 'rolling_out', build: '330' }),
              entry('live', 'play:production:320', { liveRole: 'current', build: '320' }),
              entry('public_testing', 'play:beta:331', { build: '331', channel: 'beta' }),
              entry('private_testing', 'play:alpha:334', { build: '334', channel: 'alpha' }),
              entry('private_testing', 'play:internal:335', { build: '335', channel: 'internal' }),
              entry('pending_review', 'p'),
              entry('needs_action', 'n1'),
              entry('needs_action', 'n2'),
              entry('rejected', 'r'),
              entry('draft', 'd'),
            ]),
          ],
        },
      ],
      NOW,
    );
    expect(row?.apple).toBeNull();
    const g = row?.google;
    expect(g?.live.map((e) => e.key)).toEqual(['play:production:320', 'play:production:330']);
    expect(g?.publicTesting?.key).toBe('play:beta:331');
    expect(g?.privateTesting?.key).toBe('play:internal:335');
    expect(g?.privateChannelCount).toBe(2);
    expect(g?.pendingReview.map((e) => e.key)).toEqual(['p']);
    expect(g?.needsAction.map((e) => e.key)).toEqual(['n1', 'n2']);
    expect(g?.rejected.map((e) => e.key)).toEqual(['r']);
    expect(g?.attention).toBe(3);
    expect(row?.attention).toBe(3);
    expect(g?.freshness).toEqual({ kind: 'fresh', ageMs: 4 * MIN });
    expect(g?.stage).toEqual({ google: 'idle' });
    expect(g?.reviewStateKnown).toBe(true);
  });

  it('counts Apple private channels from the comma-separated group names', () => {
    const [row] = buildDashboard(
      [{ id: 'p', name: 'A', apps: [app('apple', [entry('private_testing', 'build:1', { channel: 'QA, Team (all builds)' })])] }],
      NOW,
    );
    expect(row?.apple?.privateChannelCount).toBe(2);
  });

  it('newest private / public entry by build number (dotted), then since', () => {
    const [row] = buildDashboard(
      [
        {
          id: 'p',
          name: 'A',
          apps: [
            app('apple', [
              entry('public_testing', 'old', { build: '1.9', since: '2026-10-01' }),
              entry('public_testing', 'new', { build: '1.10', since: '2026-09-01' }),
            ]),
          ],
        },
      ],
      NOW,
    );
    expect(row?.apple?.publicTesting?.key).toBe('new');
  });

  it('sorts by attention desc, then name; filters ?attention=1', () => {
    const products = [
      { id: 'a', name: 'beta', apps: [app('apple', [entry('needs_action', 'x')])] },
      { id: 'b', name: 'Alpha', apps: [app('apple', [entry('needs_action', 'x')])] },
      { id: 'c', name: 'Zed', apps: [app('apple', [entry('rejected', 'x')]), app('google', [entry('needs_action', 'y')])] },
      { id: 'd', name: 'Calm', apps: [app('apple', [entry('live', 'x')])] },
      { id: 'e', name: 'Empty', apps: [] },
    ];
    expect(buildDashboard(products, NOW).map((r) => [r.name, r.attention])).toEqual([
      ['Zed', 2],
      ['Alpha', 1],
      ['beta', 1],
      ['Calm', 0],
      ['Empty', 0],
    ]);
    expect(buildDashboard(products, NOW, { attentionOnly: true }).map((r) => r.productId)).toEqual(['c', 'b', 'a']);
  });

  it('drafts are never counted; a missing snapshot is "waiting"', () => {
    const [row] = buildDashboard([{ id: 'p', name: 'A', apps: [app('apple', [entry('draft', 'd')]), app('google', [], { snapshot: null })] }], NOW);
    expect(row?.attention).toBe(0);
    expect(row?.apple?.live).toEqual([]);
    expect(row?.google?.freshness).toEqual({ kind: 'waiting' });
    expect(row?.google?.stage).toBeNull();
  });

  it('attentionCount = needs_action + rejected', () => {
    expect(attentionCount([entry('needs_action', 'a'), entry('rejected', 'b'), entry('draft', 'c'), entry('pending_review', 'd')])).toBe(2);
  });
});

describe('product icon (ADR-0020)', () => {
  const row = (apps: DashboardAppInput[]) => buildDashboard([{ id: 'p1', name: 'Tickets', apps }], 0)[0]?.iconUrl;

  it('prefers the Apple icon, falls back to Google, else null', () => {
    expect(row([app('google', [], { iconUrl: '/icons/g?v=1' }), app('apple', [], { iconUrl: '/icons/a?v=1' })])).toBe('/icons/a?v=1');
    expect(row([app('google', [], { iconUrl: '/icons/g?v=1' }), app('apple', [], { iconUrl: null })])).toBe('/icons/g?v=1');
    expect(row([app('apple', [])])).toBeNull();
    expect(row([])).toBeNull();
  });
});

describe('entry helpers', () => {
  it('finalizeEntries orders by bucket and makes keys unique', () => {
    const out = finalizeEntries([
      entry('draft', 'd'),
      entry('needs_action', 'play:production:199'),
      entry('live', 'play:production:199'),
      entry('needs_action', 'play:production:199'),
    ]);
    expect(out.map((e) => [e.bucket, e.key])).toEqual([
      ['live', 'play:production:199'],
      ['needs_action', 'play:production:199:needs_action'],
      ['needs_action', 'play:production:199:needs_action:2'],
      ['draft', 'd'],
    ]);
  });

  it('groupEntriesByBucket keeps display order and drops empty buckets', () => {
    expect(groupEntriesByBucket([entry('draft', 'd'), entry('live', 'l'), entry('live', 'm')]).map((g) => [g.bucket, g.entries.length])).toEqual([
      ['live', 2],
      ['draft', 1],
    ]);
  });

  it('compareBuildNumbers', () => {
    expect(compareBuildNumbers('10', '9')).toBeGreaterThan(0);
    expect(compareBuildNumbers('1.10', '1.9')).toBeGreaterThan(0);
    expect(compareBuildNumbers('1.0', '1')).not.toBe(Number.NaN);
    expect(compareBuildNumbers(null, '1')).toBeLessThan(0);
    expect(compareBuildNumbers('abc', 'abd')).toBeLessThan(0);
  });

  it('stageLabel', () => {
    expect(stageLabel({ google: 'approved_unpublished' })).toBe('Approved, awaiting publish in Play Console');
    expect(stageLabel({ apple: { pending: 'draft', rollout: 'ACTIVE' } })).toBe('Draft; phased active');
    expect(stageLabel({ apple: { pending: null, rollout: null } })).toBe('Unknown state');
    expect(stageLabel(null)).toBeNull();
  });
});

describe('freshness (sync.md §6)', () => {
  const at = (ageMin: number | null): DashboardSnapshot => ({
    status: 'ok',
    data: null,
    dataFetchedAt: ageMin === null ? null : new Date(NOW - ageMin * MIN),
    attemptedAt: new Date(NOW),
    error: null,
  });
  it.each([
    [15, 'fresh'],
    [16, 'amber'],
    [60, 'amber'],
    [61, 'stale'],
  ])('%i min → %s', (age, kind) => {
    expect(freshness(at(age), NOW).kind).toBe(kind);
  });
  it('never synced, waiting, deferred', () => {
    expect(freshness(at(null), NOW)).toEqual({ kind: 'never' });
    expect(freshness(null, NOW)).toEqual({ kind: 'waiting' });
    expect(freshness(at(5), NOW, { deferredUntil: NOW + MIN })).toEqual({ kind: 'deferred', until: NOW + MIN, ageMs: 5 * MIN });
    expect(freshness(at(5), NOW, { deferredUntil: NOW - MIN }).kind).toBe('fresh');
  });
});
