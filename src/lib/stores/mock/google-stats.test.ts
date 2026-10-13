import { beforeEach, describe, expect, it } from 'vitest';
import { addDays, playMonths, ptDate } from '@/lib/domain/stats/dates';
import type { GoogleStore } from '@/lib/stores/google/interface';
import type { PlayStatsInput } from '@/lib/stores/google/types';
import { createFakeClock, type FakeClock } from '@/test/fake-clock';
import { FIXTURE_IDS, MOCK_BAD_GOOGLE_EMAIL_PREFIX, MOCK_STATS, type MockWorld, mockStatValue, seedFixture } from './fixture';
import { createMockGoogleStore } from './google';
import { createMockWorld, injectFault } from './world';

const PKG = FIXTURE_IDS.google;
const BUCKET = 'pubsite_prod_rev_01234567890123456789';

describe('MOCK Play fetchStats (docs/design/stats.md §8)', () => {
  let clock: FakeClock;
  let world: MockWorld;
  let store: GoogleStore;

  beforeEach(() => {
    clock = createFakeClock(); // 2026-10-12T10:00Z → PT 2026-10-12 → newest export date 2026-10-08
    world = createMockWorld(seedFixture(), { clock: clock.now });
    store = createMockGoogleStore({ credentials: { clientEmail: 'mock-sa@mock.iam.gserviceaccount.com' }, accountId: 'acc-g', world });
  });

  const months = () => playMonths(ptDate(clock.now()));
  const input = (pkg: string, over: Partial<PlayStatsInput> = {}): PlayStatsInput => ({ pkg, bucket: BUCKET, months: months(), known: {}, ...over });
  const newest = () => addDays(ptDate(clock.now()), -MOCK_STATS.playLagDays);

  it('tickets (overview): both metrics, newest date = todayPT − playLagDays, generation <yyyyMM>-<newest date>', async () => {
    expect(months()).toEqual(['202610', '202609']);
    const r = await store.fetchStats(input(PKG.tickets));
    const [oct, sep] = r.months;
    expect(oct).toMatchObject({
      month: '202610',
      object: `stats/installs/installs_${PKG.tickets}_202610_overview.csv`,
      file: 'overview',
      generation: `202610-${newest()}`,
      changed: true,
    });
    expect(newest()).toBe('2026-10-08');
    const octInstalls = oct?.rows.filter((x) => x.metric === 'play_user_installs') ?? [];
    expect(octInstalls.map((x) => x.date)).toEqual(['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08']);
    expect(oct?.rows.filter((x) => x.metric === 'play_active_devices')).toHaveLength(8);
    expect(octInstalls[0]).toEqual({
      metric: 'play_user_installs',
      date: '2026-10-01',
      value: mockStatValue(PKG.tickets, 'play_user_installs', '2026-10-01'),
      processingDate: '202610-2026-10-08',
      source: 'play_overview',
    });
    expect(sep).toMatchObject({ generation: '202609-2026-09-30', changed: true });
    expect(sep?.rows).toHaveLength(60);
  });

  it('scanner (country only): installs rows only, source play_country', async () => {
    const r = await store.fetchStats(input(PKG.scanner));
    for (const m of r.months) {
      expect(m.file).toBe('country');
      expect(m.object?.endsWith('_country.csv')).toBe(true);
      expect(m.rows.every((x) => x.metric === 'play_user_installs' && x.source === 'play_country')).toBe(true);
    }
  });

  it('wallet (no files) and an unknown package: every month has no file', async () => {
    for (const pkg of [PKG.wallet, 'com.example.unknown']) {
      const r = await store.fetchStats(input(pkg));
      expect(r.months).toEqual(months().map((month) => ({ month, object: null, file: null, generation: null, changed: false, rows: [] })));
    }
  });

  it('incremental: an unchanged generation is not downloaded; the next day only the open month changes', async () => {
    const first = await store.fetchStats(input(PKG.tickets));
    const known = Object.fromEntries(first.months.map((m) => [m.month, { object: m.object ?? '', generation: m.generation ?? '' }]));
    const downloads = () => world.calls.filter((c) => c.op === 'fetchStats.download').length;
    expect(downloads()).toBe(2);

    const again = await store.fetchStats(input(PKG.tickets, { known }));
    expect(again.months.map((m) => [m.changed, m.rows.length])).toEqual([
      [false, 0],
      [false, 0],
    ]);
    expect(downloads()).toBe(2);

    clock.advance(86_400_000);
    const next = await store.fetchStats(input(PKG.tickets, { known }));
    expect(next.months.map((m) => [m.month, m.changed, m.generation])).toEqual([
      ['202610', true, '202610-2026-10-09'],
      ['202609', false, '202609-2026-09-30'],
    ]);
    expect(downloads()).toBe(3);
  });

  it('early in a month the new month has no file yet (newest date still in the previous month)', async () => {
    clock.set('2026-10-03T12:00:00Z'); // newest = 2026-09-29
    const r = await store.fetchStats(input(PKG.tickets));
    expect(r.months.map((m) => [m.month, m.file])).toEqual([
      ['202610', null],
      ['202609', 'overview'],
      ['202608', 'overview'],
    ]);
    expect(r.months[1]?.generation).toBe('202609-2026-09-29');
  });

  it('buckets: _403 → permission, _404 and malformed ids → not_found; calls are recorded', async () => {
    await expect(store.fetchStats(input(PKG.tickets, { bucket: MOCK_STATS.bucketForbidden }))).rejects.toMatchObject({
      kind: 'permission',
      httpStatus: 403,
      store: 'google',
      op: 'fetchStats',
    });
    await expect(store.fetchStats(input(PKG.tickets, { bucket: MOCK_STATS.bucketNotFound }))).rejects.toMatchObject({ kind: 'not_found', code: 'notFound' });
    await expect(store.fetchStats(input(PKG.tickets, { bucket: 'gs://pubsite_prod_rev_1' }))).rejects.toMatchObject({ kind: 'not_found' });
    expect(world.calls.filter((c) => c.op === 'fetchStats')).toHaveLength(3);
  });

  it('bad credentials → auth; injected faults on fetchStats and fetchStats.download', async () => {
    const bad = createMockGoogleStore({ credentials: { clientEmail: `${MOCK_BAD_GOOGLE_EMAIL_PREFIX}example.com` }, accountId: 'acc-g', world });
    await expect(bad.fetchStats(input(PKG.tickets))).rejects.toMatchObject({ kind: 'auth' });
    injectFault(world, { op: 'fetchStats', kind: 'transient' });
    await expect(store.fetchStats(input(PKG.tickets))).rejects.toMatchObject({ kind: 'transient' });
    injectFault(world, { op: 'google:fetchStats.download', kind: 'rate_limited' });
    await expect(store.fetchStats(input(PKG.tickets))).rejects.toMatchObject({ kind: 'rate_limited' });
    await expect(store.fetchStats(input(PKG.tickets))).resolves.toBeDefined();
  });

  it('is deterministic: two worlds at the same clock give identical results', async () => {
    const other = createMockGoogleStore({
      credentials: { clientEmail: 'mock-sa@mock.iam.gserviceaccount.com' },
      accountId: 'acc-g',
      world: createMockWorld(seedFixture(), { clock: clock.now }),
    });
    expect(await other.fetchStats(input(PKG.kiosk))).toEqual(await store.fetchStats(input(PKG.kiosk)));
  });
});
