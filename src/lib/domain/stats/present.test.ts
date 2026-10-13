import { describe, expect, it } from 'vitest';
import { REASON_TEXT, STATS_LABELS, STATS_TOOLTIPS } from './labels';
import { STATS_STALE_AFTER_MS, countStale, formatAsOf, isStale, statsView } from './present';
import type { StatsRowInput } from './present';
import type { StatsReason } from './types';

const NOW = Date.parse('2026-10-13T12:00:00Z');
const H = 3_600_000;

function row(over: Partial<StatsRowInput> = {}): StatsRowInput {
  return {
    status: 'ok',
    reason: null,
    downloadsReason: null,
    activeReason: null,
    downloads30d: 12345,
    downloadsDays: 30,
    downloadsAsOf: '2026-10-11',
    redownloads30d: 678,
    activeDevices: 4321,
    activeDays: 30,
    activeAsOf: '2026-10-08',
    source: 'apple_analytics',
    error: null,
    computedAt: new Date(NOW - 3 * H),
    attemptedAt: new Date(NOW - 3 * H),
    ...over,
  };
}

describe('statsView', () => {
  it('formats a healthy Apple row with exact labels, tooltips, as-of and redownloads', () => {
    const v = statsView(row(), 'apple', true, NOW);
    expect(v.status).toBe('ok');
    expect(v.reason).toBeNull();
    expect(v.downloads).toMatchObject({ label: 'Downloads (30d)', value: '12,345', asOf: '2026-10-11', asOfText: 'Oct 11', days: 30, daysNote: null });
    expect(v.downloads.tooltip).toBe(STATS_TOOLTIPS.apple.downloads);
    expect(v.downloads.title).toBe(`${STATS_TOOLTIPS.apple.downloads} As of Oct 11, 30 of 30 days.`);
    expect(v.active).toMatchObject({ label: 'Avg. daily active devices (30d)', value: '4,321' });
    expect(v.active.tooltip).toBe(STATS_TOOLTIPS.apple.active);
    expect(v.downloads.reason).toBeUndefined();
    expect(v.redownloads).toBe('678');
    expect(v.computedAt).toBe(NOW - 3 * H);
    expect(v.stale).toBe(false);
  });

  it('uses the Google labels, no redownloads, and the per-country note on the installs tooltip', () => {
    const v = statsView(row({ source: 'play_country', redownloads30d: null }), 'google', true, NOW);
    expect(v.downloads.label).toBe(STATS_LABELS.google.downloads);
    expect(v.active.label).toBe('Active devices (30d)');
    expect(v.downloads.tooltip).toBe(`${STATS_TOOLTIPS.google.downloads} Summed from the per-country file.`);
    expect(v.active.tooltip).toBe(STATS_TOOLTIPS.google.active);
    expect(v.redownloads).toBeNull();
  });

  it('shows (n of 30 days) for a partial window', () => {
    const v = statsView(row({ downloadsDays: 12 }), 'apple', true, NOW);
    expect(v.downloads.daysNote).toBe('(12 of 30 days)');
    expect(v.downloads.title).toContain('12 of 30 days');
    expect(v.active.daysNote).toBeNull();
  });

  it('no row: both metrics n/a with the not_run reason (pending)', () => {
    const v = statsView(null, 'apple', true, NOW);
    expect(v.status).toBe('pending');
    expect(v.reason).toBe('not_run');
    for (const m of [v.downloads, v.active]) {
      expect(m.value).toBe('n/a');
      expect(m.asOf).toBeNull();
      expect(m.reason).toEqual({ reason: 'not_run', status: 'pending', short: 'pending', hint: REASON_TEXT.not_run.hint });
    }
    expect(v.computedAt).toBeNull();
    expect(v.stale).toBe(false);
  });

  it('carries the enabled flag', () => {
    expect(statsView(row(), 'apple', false, NOW).enabled).toBe(false);
  });

  const ALL: StatsReason[] = [
    'not_run', 'collecting', 'no_files', 'admin_required', 'reporting_role_required', 'bucket_missing',
    'bucket_forbidden', 'bucket_not_found', 'report_not_found', 'format', 'store_error', 'no_data_after_72h',
    'stale', 'below_threshold', 'country_only',
  ];

  it.each(ALL)('reason %s: chip text and hint come from REASON_TEXT, on the metric that has it', (reason) => {
    const v = statsView(row({ downloads30d: null, downloadsReason: reason, downloadsAsOf: null, downloadsDays: null }), 'apple', true, NOW);
    expect(v.downloads.value).toBe('n/a');
    expect(v.downloads.reason).toMatchObject({ reason, short: REASON_TEXT[reason].short, hint: REASON_TEXT[reason].hint });
    // the other metric keeps its value, unless the stale reason (derived) is not what was stored
    expect(v.active.value).toBe('4,321');
    expect(v.active.reason).toBeUndefined();
  });

  it('one metric in error keeps the other value; a failed run keeps the last value of the failing metric', () => {
    const v = statsView(row({ downloadsReason: 'store_error', activeReason: null }), 'apple', true, NOW);
    expect(v.status).toBe('error');
    expect(v.reason).toBe('store_error');
    expect(v.downloads.value).toBe('12,345');
    expect(v.downloads.reason?.short).toBe('error');
    expect(v.active.value).toBe('4,321');
    expect(v.active.reason).toBeUndefined();
  });

  it('below_threshold and country_only are ok: n/a by design, app status stays ok', () => {
    const a = statsView(row({ activeDevices: null, activeReason: 'below_threshold', activeAsOf: null }), 'apple', true, NOW);
    expect(a.status).toBe('ok');
    expect(a.reason).toBeNull();
    expect(a.hint).toBeNull();
    expect(a.active).toMatchObject({ value: 'n/a' });
    expect(a.active.reason?.short).toBe('below threshold');
    const g = statsView(row({ activeDevices: null, activeReason: 'country_only', source: 'play_country' }), 'google', true, NOW);
    expect(g.status).toBe('ok');
    expect(g.active.reason?.short).toBe('not in export');
  });

  it('needs_setup beats error beats pending; the app reason is the most severe metric', () => {
    const v = statsView(row({ downloadsReason: 'store_error', activeReason: 'bucket_forbidden' }), 'google', true, NOW);
    expect(v.status).toBe('needs_setup');
    expect(v.reason).toBe('bucket_forbidden');
    expect(v.hint).toBe(REASON_TEXT.bucket_forbidden.hint);
  });

  it('computedAt older than 7 days adds stale to both metrics and keeps the values', () => {
    const v = statsView(row({ computedAt: new Date(NOW - STATS_STALE_AFTER_MS - 1) }), 'apple', true, NOW);
    expect(v.stale).toBe(true);
    expect(v.status).toBe('error');
    expect(v.reason).toBe('stale');
    expect(v.downloads.value).toBe('12,345');
    expect(v.active.value).toBe('4,321');
    expect(v.downloads.reason?.short).toBe('stale');
    expect(v.active.reason?.short).toBe('stale');
    expect(statsView(row({ computedAt: new Date(NOW - STATS_STALE_AFTER_MS) }), 'apple', true, NOW).stale).toBe(false);
  });

  it('stale does not hide a needs_setup or error reason', () => {
    const v = statsView(
      row({ computedAt: new Date(NOW - 9 * 24 * H), downloadsReason: 'admin_required', activeReason: 'format' }),
      'apple',
      true,
      NOW,
    );
    expect(v.downloads.reason?.reason).toBe('admin_required');
    expect(v.active.reason?.reason).toBe('format');
    expect(v.reason).toBe('admin_required');
  });

  it('never-computed rows (computedAt null) are not stale', () => {
    const v = statsView(row({ computedAt: null, downloads30d: null, downloadsReason: 'collecting', activeReason: 'collecting' }), 'apple', true, NOW);
    expect(v.stale).toBe(false);
    expect(v.reason).toBe('collecting');
    expect(v.computedAt).toBeNull();
  });

  it('passes the stored error through for the pane', () => {
    const error = { at: NOW, kind: 'upstream', code: 'x', message: 'boom', details: [], retryable: false } as unknown as StatsRowInput['error'];
    expect(statsView(row({ error, downloadsReason: 'store_error' }), 'apple', true, NOW).error).toBe(error);
  });
});

describe('helpers', () => {
  it('formatAsOf', () => {
    expect(formatAsOf('2026-01-05')).toBe('Jan 5');
    expect(formatAsOf('2026-12-31')).toBe('Dec 31');
    expect(formatAsOf(null)).toBeNull();
    expect(formatAsOf('garbage')).toBe('garbage');
  });
  it('isStale and countStale', () => {
    expect(isStale(null, NOW)).toBe(false);
    expect(isStale(NOW - 8 * 24 * H, NOW)).toBe(true);
    expect(countStale([null, NOW, new Date(NOW - 10 * 24 * H), NOW - 8 * 24 * H], NOW)).toBe(2);
  });
});
