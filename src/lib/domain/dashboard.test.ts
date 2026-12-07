import { describe, expect, it } from 'vitest';
import {
  attentionCount,
  buildDashboard,
  compareBuildNumbers,
  finalizeEntries,
  freshness,
  groupEntriesByBucket,
  parseDashboardQuery,
  stageLabel,
  type DashboardAppInput,
  type DashboardSnapshot,
} from './dashboard';
import { aBuild, aGroup, aPhased, aRelease, aSummary, aTrack, aVersion } from '@/test/builders';
import type { PlayLifecycle } from '@/lib/stores/google/types';
import { seedFixture } from '@/lib/stores/mock/fixture';
import { classifyApple } from './classify-apple';
import { classifyGoogle } from './classify-google';
import type { ChannelRow, SnapshotEntry, StoreSnapshot } from './types';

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
    schema: 2,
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
    expect(g?.needsAction.map((e) => e.key)).toEqual(['n1', 'n2']);
    expect(g?.rejected.map((e) => e.key)).toEqual(['r']);
    expect(g?.attention).toBe(3);
    expect(row?.attention).toBe(3);
    expect(g?.freshness).toEqual({ kind: 'fresh', ageMs: 4 * MIN });
    expect(g?.stage).toEqual({ google: 'idle' });
    expect(g?.reviewStateKnown).toBe(true);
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

  it('filters by store availability and sorts by versions and stats, nulls last', () => {
    const slot = (version: string, build: string): ChannelRow['current'] => ({ version, build, state: 'available', rawState: 'X', refs: {} });
    const ch = (kind: ChannelRow['kind'], name: string, current: ChannelRow['current'], next: ChannelRow['next'] = null): ChannelRow => ({
      key: `${kind}:${name}`,
      store: 'apple',
      kind,
      name,
      state: current ? 'available' : 'empty',
      current,
      next,
    });
    const stats = (downloads: number | null, active: number | null, enabled = true) =>
      ({ enabled, downloads: { count: downloads }, active: { count: active } }) as unknown as NonNullable<DashboardAppInput['stats']>;
    const withChannels = (store: 'apple' | 'google', channels: ChannelRow[], over: Partial<DashboardAppInput> = {}) =>
      app(store, [], { snapshot: snapshot([], { channels }), ...over });
    const products = [
      {
        id: 'a',
        name: 'A',
        apps: [
          withChannels('apple', [ch('production', 'Production', slot('2.0.0', '20')), ch('testflight_internal', 'Team', slot('2.1.0', '21'), slot('2.10.0', '30'))], {
            stats: stats(100, 10),
          }),
          withChannels('google', [ch('production', 'Production', slot('1.9.0', '19'))], { stats: stats(50, null) }),
        ],
      },
      { id: 'b', name: 'B', apps: [withChannels('google', [ch('production', 'Production', slot('3.0.0', '1')), ch('play_internal', 'Internal', slot('2.2.0', '2'))], { stats: stats(1000, 5, false) })] },
      { id: 'c', name: 'C', apps: [withChannels('apple', [ch('production', 'Production', null), ch('testflight_external', 'Beta', slot('0.9.0', '9'))], { stats: stats(null, 99) })] },
    ];
    const ids = (opts: Parameters<typeof buildDashboard>[2]) => buildDashboard(products, NOW, opts).map((r) => r.productId);

    const [a] = buildDashboard(products, NOW);
    expect(a?.apple?.inStore).toBe(true);
    expect(a?.apple?.latestTest).toMatchObject({ channel: 'Team', slot: { version: '2.10.0' } });
    expect(a?.production?.version).toBe('2.0.0');
    expect([a?.downloads, a?.active]).toEqual([150, 10]);

    expect(ids({ availability: 'apple' })).toEqual(['a']);
    expect(ids({ availability: 'google' })).toEqual(['a', 'b']);
    expect(ids({ availability: 'both' })).toEqual(['a']);
    expect(ids({ availability: 'none' })).toEqual(['c']);
    expect(ids({ sort: 'production' })).toEqual(['b', 'a', 'c']);
    expect(ids({ sort: 'testing' })).toEqual(['a', 'b', 'c']);
    // disabled stats do not count: B has no numbers
    expect(ids({ sort: 'downloads' })).toEqual(['a', 'b', 'c']);
    expect(ids({ sort: 'active' })).toEqual(['c', 'a', 'b']);
  });

  it('parses the dashboard query with safe defaults', () => {
    expect(parseDashboardQuery({})).toEqual({ attentionOnly: false, availability: 'all', sort: 'attention' });
    expect(parseDashboardQuery({ attention: '1', store: 'both', sort: 'downloads' })).toEqual({ attentionOnly: true, availability: 'both', sort: 'downloads' });
    expect(parseDashboardQuery({ store: 'x', sort: 'constructor' })).toEqual({ attentionOnly: false, availability: 'all', sort: 'attention' });
  });

  it('drafts are never counted; a missing snapshot is "waiting"', () => {
    const [row] = buildDashboard([{ id: 'p', name: 'A', apps: [app('apple', [entry('draft', 'd')]), app('google', [], { snapshot: null })] }], NOW);
    expect(row?.attention).toBe(0);
    expect(row?.apple?.channels).toEqual([]);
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

describe('DashboardCell.channels (design v2-rework §3.3)', () => {
  const row: ChannelRow = { key: 'google:track:production', store: 'google', kind: 'production', name: 'Production', state: 'empty', current: null, next: null };

  it('carries snapshot.channels; a schema-1 row without channels reads []', () => {
    const [withRows] = buildDashboard([{ id: 'p', name: 'P', apps: [{ ...app('google', []), snapshot: snapshot([], { channels: [row] }) }] }], NOW);
    expect(withRows?.google?.channels).toEqual([row]);
    const [without] = buildDashboard([{ id: 'p', name: 'P', apps: [app('google', [])] }], NOW);
    expect(without?.google?.channels).toEqual([]);
    const [none] = buildDashboard([{ id: 'p', name: 'P', apps: [{ ...app('google', []), snapshot: null }] }], NOW);
    expect(none?.google?.channels).toEqual([]);
  });

  it('has none of the removed per-bucket fields (channels replace them)', () => {
    const [r] = buildDashboard([{ id: 'p', name: 'P', apps: [app('google', [entry('live', 'l', { liveRole: 'current' })])] }], NOW);
    for (const gone of ['live', 'publicTesting', 'privateTesting', 'privateChannelCount', 'pendingReview']) {
      expect(r?.google, gone).not.toHaveProperty(gone);
    }
    expect(r?.google).toMatchObject({ needsAction: [], rejected: [], attention: 0 });
  });
});

describe('attention invariant (§3.3): channel slots and entries are two views of the same items', () => {
  const at = (n: number) => `2026-10-${String(10 + n).padStart(2, '0')}T10:00:00Z`;

  /** every `rejected` / non-quiet `needs_action` slot belongs to a cell with attention > 0 */
  function check(snap: StoreSnapshot) {
    const slots = (snap.channels ?? []).flatMap((c) => [c.current, c.next]).filter((x) => x !== null);
    const loud = slots.filter((x) => x.state === 'rejected' || (x.state === 'needs_action' && !x.quiet));
    const [r] = buildDashboard(
      [{ id: 'p', name: 'P', apps: [{ storeAppId: 'a', store: snap.store, name: 'a', snapshot: { status: 'ok', data: snap, dataFetchedAt: new Date(NOW), attemptedAt: new Date(NOW), error: null } }] }],
      NOW,
    );
    const cell = snap.store === 'apple' ? r?.apple : r?.google;
    if (loud.length > 0) expect(cell?.attention).toBeGreaterThan(0);
    // a cell whose only non-available slots are quiet has attention 0
    const nonAvailable = slots.filter((x) => x.state !== 'available');
    if (nonAvailable.length > 0 && nonAvailable.every((x) => x.quiet)) expect(cell?.attention).toBe(0);
    return { loud: loud.length, attention: cell?.attention ?? 0 };
  }

  const apple = (state: Parameters<typeof classifyApple>[0]) => classifyApple(state, { app: { id: 'a' }, now: NOW });
  const google = (state: Parameters<typeof classifyGoogle>[0]) => classifyGoogle(state, { app: { id: 'g' }, now: NOW });

  it('holds on every seeded app', () => {
    const seed = seedFixture();
    let loud = 0;
    for (const [id, a] of Object.entries(seed.apple)) {
      loud += check(apple({ appId: id, versions: a.versions, builds: a.builds, groups: a.groups, rateLimit: null })).loud;
    }
    for (const [pkg, g] of Object.entries(seed.google)) {
      loud += check(google({ packageName: pkg, tracks: g.tracks, summaries: g.summaries })).loud;
    }
    expect(loud).toBeGreaterThan(0);
  });

  it('Apple built cases: rejected, approved-to-release, quiet draft, missing compliance, beta rejection', () => {
    const live = aVersion({ id: 'l', state: 'READY_FOR_DISTRIBUTION', createdDate: at(0), build: { id: 'bl', number: '1' } });
    const cases: [string, Parameters<typeof apple>[0]][] = [
      ['rejected', { appId: '1', versions: [live, aVersion({ id: 'r', state: 'REJECTED', createdDate: at(1) })], builds: [], groups: [], rateLimit: null }],
      ['approved', { appId: '1', versions: [live, aVersion({ id: 'p', state: 'PENDING_DEVELOPER_RELEASE', createdDate: at(1) })], builds: [], groups: [], rateLimit: null }],
      ['ready', { appId: '1', versions: [live, aVersion({ id: 'p', state: 'READY_FOR_REVIEW', createdDate: at(1) })], builds: [], groups: [], rateLimit: null }],
      ['draft', { appId: '1', versions: [live, aVersion({ id: 'd', state: 'PREPARE_FOR_SUBMISSION', createdDate: at(1), build: { id: 'bd', number: '2' } })], builds: [], groups: [], rateLimit: null }],
      [
        'testflight',
        {
          appId: '1',
          versions: [live],
          builds: [aBuild({ id: 'x', number: '9', internalState: 'MISSING_EXPORT_COMPLIANCE', externalState: null, groupIds: ['i'] })],
          groups: [aGroup({ id: 'i', isInternal: true })],
          rateLimit: null,
        },
      ],
      [
        'beta rejected',
        {
          appId: '1',
          versions: [live],
          builds: [aBuild({ id: 'x', number: '9', internalState: 'IN_BETA_TESTING', externalState: 'BETA_REJECTED', groupIds: ['e'] })],
          groups: [aGroup({ id: 'e' })],
          rateLimit: null,
        },
      ],
    ];
    const attention = Object.fromEntries(cases.map(([name, state]) => [name, check(apple(state))]));
    expect(attention.rejected?.attention).toBeGreaterThan(0);
    expect(attention.approved?.attention).toBeGreaterThan(0);
    expect(attention.ready?.attention).toBeGreaterThan(0);
    expect(attention.draft).toEqual({ loud: 0, attention: 0 });
    expect(attention.testflight?.attention).toBeGreaterThan(0);
    expect(attention['beta rejected']?.attention).toBeGreaterThan(0);
  });

  it('Apple: a paused phased release is halted in the row and needs attention in the entries', () => {
    const snap = apple({
      appId: '1',
      versions: [aVersion({ id: 'l', state: 'READY_FOR_DISTRIBUTION', phased: aPhased({ state: 'PAUSED' }) })],
      builds: [],
      groups: [],
      rateLimit: null,
    });
    expect(snap.channels?.[0]?.state).toBe('halted');
    expect(attentionCount(snap.entries)).toBeGreaterThan(0);
  });

  it('Google built cases: not sent, rejected, approved, draft, halted', () => {
    const track = (releases: ReturnType<typeof aRelease>[]) => aTrack({ track: 'production', releases });
    const sum = (vc: string, lifecycle: PlayLifecycle) => aSummary({ versionCodes: [vc], lifecycle });
    const two = (lifecycle: PlayLifecycle) => google({
      packageName: 'p',
      tracks: [track([aRelease({ versionCodes: ['1'] }), aRelease({ versionCodes: ['2'] })])],
      summaries: { production: [sum('1', 'PUBLISHED'), sum('2', lifecycle)] },
    });
    expect(check(two('NOT_SENT_FOR_REVIEW')).attention).toBeGreaterThan(0);
    expect(check(two('NOT_APPROVED')).attention).toBeGreaterThan(0);
    expect(check(two('APPROVED_NOT_PUBLISHED')).attention).toBeGreaterThan(0);
    expect(check(two('IN_REVIEW')).attention).toBe(0);
    const draft = google({ packageName: 'p', tracks: [track([aRelease({ versionCodes: ['1'] }), aRelease({ versionCodes: ['2'], status: 'draft' })])], summaries: {} });
    expect(check(draft)).toEqual({ loud: 0, attention: 0 });
    const halted = google({
      packageName: 'p',
      tracks: [track([aRelease({ versionCodes: ['1'] }), aRelease({ versionCodes: ['2'], status: 'halted', userFraction: 0.05 })])],
      summaries: {},
    });
    expect(halted.channels?.[0]).toMatchObject({ state: 'halted', current: { build: '1' }, next: { build: '2' } });
    expect(check(halted).attention).toBeGreaterThan(0);
  });
});
