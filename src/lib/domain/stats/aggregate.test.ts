import { describe, expect, it } from 'vitest';
import { addDays } from './dates';
import { summarizeApple, summarizePlay } from './aggregate';
import type { AppleSummaryInput } from './aggregate';
import type { DailyPoint } from './types';

/** Points for every date in [from, to] with value f(date, index). */
function series(from: string, to: string, f: (date: string, i: number) => number): DailyPoint[] {
  const out: DailyPoint[] = [];
  for (let d = from, i = 0; d <= to; d = addDays(d, 1), i += 1) out.push({ date: d, value: f(d, i) });
  return out;
}

const D = '2026-10-12';
/** D 04:30 UTC: the scheduled run, before Apple publishes the instance of D */
const RUN = Date.parse(`${D}T04:30:00Z`);

function apple(over: Partial<AppleSummaryInput> = {}): AppleSummaryInput {
  return {
    firstTime: [],
    redownloads: [],
    active: [],
    maxProcessing: {},
    sessionsOk: true,
    firstDataDate: null,
    nowMs: RUN,
    ...over,
  };
}

describe('summarizeApple', () => {
  it('ends downloads at todayUTC−2 and sessions at todayUTC−5 when the instance of today is in', () => {
    const s = summarizeApple(
      apple({
        firstTime: series('2026-08-01', addDays(D, -1), () => 10),
        redownloads: series('2026-08-01', addDays(D, -1), () => 2),
        active: series('2026-08-01', addDays(D, -1), () => 7),
        maxProcessing: { downloads: D, sessions: D },
        firstDataDate: '2026-08-01',
      }),
    );
    expect(s).toMatchObject({
      downloads30d: 300,
      redownloads30d: 60,
      downloadsDays: 30,
      downloadsAsOf: addDays(D, -2),
      activeDevices: 7,
      activeDays: 30,
      activeAsOf: addDays(D, -5),
      downloadsReason: null,
      activeReason: null,
    });
  });

  it('run before today’s instance: maxPD = D−1 → downloads end D−3, sessions D−6, provisional D−2 excluded', () => {
    // instance D−1 holds D−3 (final) and D−2 (provisional); D−1 itself has no data yet
    const firstTime = series('2026-08-01', addDays(D, -2), (d) => (d === addDays(D, -2) ? 1_000_000 : 10));
    const active = series('2026-08-01', addDays(D, -2), (d) => (d === addDays(D, -2) ? 1_000_000 : 4));
    const s = summarizeApple(
      apple({ firstTime, active, maxProcessing: { downloads: addDays(D, -1), sessions: addDays(D, -1) }, firstDataDate: '2026-08-01' }),
    );
    expect(s.downloadsAsOf).toBe(addDays(D, -3));
    expect(s.downloads30d).toBe(300);
    expect(s.activeAsOf).toBe(addDays(D, -6));
    expect(s.activeDevices).toBe(4);
  });

  it('ends at the newest date with data when it is older than the caps', () => {
    const s = summarizeApple(
      apple({
        firstTime: series('2026-09-01', '2026-09-20', () => 5),
        active: series('2026-09-01', '2026-09-15', () => 9),
        maxProcessing: { downloads: D, sessions: D },
        firstDataDate: '2026-09-01',
      }),
    );
    expect(s).toMatchObject({ downloadsAsOf: '2026-09-20', downloadsDays: 20, downloads30d: 100, activeAsOf: '2026-09-15', activeDays: 15 });
  });

  it('partial window: days counted since the first data date, zero-download dates included', () => {
    // data started 2026-10-01; Apple sent rows on only three dates (the others had no downloads)
    const firstTime = [
      { date: '2026-10-01', value: 3 },
      { date: '2026-10-05', value: 4 },
      { date: '2026-10-09', value: 5 },
    ];
    const s = summarizeApple(apple({ firstTime, maxProcessing: { downloads: '2026-10-11' }, firstDataDate: '2026-10-01' }));
    expect(s).toMatchObject({ downloads30d: 12, downloadsDays: 9, downloadsAsOf: '2026-10-09' });
  });

  it('a delivered downloads report without any row in reach is 0, not n/a', () => {
    const s = summarizeApple(
      apple({ active: series('2026-09-01', '2026-10-05', () => 6), maxProcessing: { downloads: D, sessions: D }, firstDataDate: '2026-09-01' }),
    );
    expect(s).toMatchObject({ downloads30d: 0, redownloads30d: 0, downloadsAsOf: addDays(D, -2), downloadsDays: 30, downloadsReason: null });
  });

  it('active devices: missing dates are missing (not 0) and the mean is rounded', () => {
    const active = [
      { date: '2026-10-01', value: 5 },
      { date: '2026-10-02', value: 6 },
      // 10-03, 10-04 below threshold: no rows
      { date: '2026-10-05', value: 6 },
    ];
    const s = summarizeApple(apple({ active, maxProcessing: { sessions: D }, firstDataDate: '2026-10-01' }));
    expect(s.activeDevices).toBe(6); // 17 / 3 = 5.67
    expect(s.activeDays).toBe(3);
    const half = summarizeApple(apple({ active: [{ date: '2026-10-01', value: 5 }, { date: '2026-10-02', value: 6 }], maxProcessing: { sessions: D } }));
    expect(half.activeDevices).toBe(6); // 5.5 rounds up
  });

  it('sums rows of the same date (several rows per date)', () => {
    const s = summarizeApple(
      apple({ active: [{ date: '2026-10-01', value: 5 }, { date: '2026-10-01', value: 6 }], maxProcessing: { sessions: D } }),
    );
    expect(s.activeDevices).toBe(11);
  });

  it('below_threshold: sessions delivered, no active rows at all', () => {
    const s = summarizeApple(apple({ firstTime: series('2026-09-01', '2026-10-09', () => 1), maxProcessing: { downloads: D }, sessionsOk: true }));
    expect(s).toMatchObject({ activeDevices: null, activeReason: 'below_threshold', activeAsOf: null, activeDays: 0 });
  });

  it('no data and nothing delivered: null values without a reason (the job decides collecting)', () => {
    const s = summarizeApple(apple({ sessionsOk: false }));
    expect(s).toMatchObject({ downloads30d: null, activeDevices: null, downloadsReason: null, activeReason: null, downloadsDays: 0 });
  });

  it('only provisional dates so far → collecting', () => {
    const s = summarizeApple(
      apple({
        firstTime: [{ date: addDays(D, -1), value: 3 }],
        active: [{ date: addDays(D, -1), value: 8 }],
        maxProcessing: { downloads: D, sessions: D },
        firstDataDate: addDays(D, -1),
      }),
    );
    expect(s).toMatchObject({ downloads30d: null, downloadsReason: 'collecting', activeDevices: null, activeReason: 'collecting' });
  });

  it('the cap date without a row ends the window at the cap, not at an older date (a later provisional row exists)', () => {
    // run 10-12 04:30, maxPD 10-11 → downloads cap 10-09 (no row: zero events), sessions cap 10-06 (below threshold)
    const s = summarizeApple(
      apple({
        firstTime: [
          { date: '2026-09-09', value: 50 },
          { date: '2026-10-08', value: 1 },
          { date: '2026-10-10', value: 1 }, // provisional
        ],
        active: [
          { date: '2026-09-06', value: 100 },
          { date: '2026-10-05', value: 6 },
          { date: '2026-10-07', value: 8 }, // after the sessions cap
        ],
        maxProcessing: { downloads: '2026-10-11', sessions: '2026-10-11' },
        firstDataDate: '2026-09-01',
      }),
    );
    // window 09-10..10-09: 09-09 is outside, the provisional 10-10 too
    expect(s).toMatchObject({ downloads30d: 1, downloadsAsOf: '2026-10-09', downloadsDays: 30, downloadsReason: null });
    // window 09-07..10-06: only 10-05 is in it
    expect(s).toMatchObject({ activeDevices: 6, activeDays: 1, activeAsOf: '2026-10-06', activeReason: null });
  });

  it('an established app with only provisional rows in reach keeps 0 downloads and is below_threshold, not collecting', () => {
    const s = summarizeApple(
      apple({
        firstTime: [{ date: '2026-10-10', value: 2 }],
        active: [{ date: '2026-10-08', value: 5 }],
        maxProcessing: { downloads: '2026-10-11', sessions: '2026-10-11' },
        sessionsOk: true,
        firstDataDate: '2026-01-01',
      }),
    );
    expect(s).toMatchObject({ downloads30d: 0, redownloads30d: 0, downloadsAsOf: '2026-10-09', downloadsDays: 30, downloadsReason: null });
    expect(s).toMatchObject({ activeDevices: null, activeDays: 0, activeAsOf: null, activeReason: 'below_threshold' });
  });
});

describe('summarizePlay', () => {
  it('sums installs over the 30 dates ending at the newest date; active from that date only', () => {
    const installs = series('2026-08-20', '2026-10-08', (_, i) => i);
    const active = series('2026-08-20', '2026-10-08', (_, i) => 1000 + i);
    const s = summarizePlay({ installs, active, source: 'play_overview' });
    // window 09-09..10-08 = indexes 20..49
    expect(s.downloads30d).toBe(((20 + 49) * 30) / 2);
    expect(s).toMatchObject({
      downloadsDays: 30,
      downloadsAsOf: '2026-10-08',
      activeDevices: 1049,
      // a stock value that covers 30 days on its own: never "(n of 30 days)"
      activeDays: 30,
      activeAsOf: '2026-10-08',
      activeReason: null,
    });
  });

  it('partial window counts the dates present', () => {
    const s = summarizePlay({ installs: series('2026-10-01', '2026-10-08', () => 2), active: [], source: 'play_overview' });
    expect(s).toMatchObject({ downloads30d: 16, downloadsDays: 8, activeDevices: null, activeDays: 0 });
  });

  it('country_only: installs kept, active n/a by design (never summed across countries)', () => {
    const s = summarizePlay({
      installs: series('2026-10-01', '2026-10-08', () => 2),
      active: [{ date: '2026-10-08', value: 999 }],
      source: 'play_country',
    });
    expect(s).toMatchObject({ downloads30d: 16, activeDevices: null, activeDays: 0, activeAsOf: null, activeReason: 'country_only', downloadsReason: null });
  });

  it('no installs: everything null without a reason', () => {
    expect(summarizePlay({ installs: [], active: [], source: null })).toMatchObject({
      downloads30d: null,
      activeDevices: null,
      downloadsReason: null,
      activeReason: null,
    });
  });
});
