import { describe, expect, it } from 'vitest';
import {
  PLAY_COUNTRY_SUFFIX,
  REASON_STATUS,
  REASON_TEXT,
  STATS_LABELS,
  STATS_TOOLTIPS,
  combineReasons,
  daysNote,
  reasonStatus,
  statsTooltip,
  worstStatus,
} from './labels';
import type { StatsReason } from './types';

const ALL_REASONS: StatsReason[] = [
  'not_run',
  'collecting',
  'no_files',
  'admin_required',
  'reporting_role_required',
  'bucket_missing',
  'bucket_forbidden',
  'bucket_not_found',
  'report_not_found',
  'format',
  'store_error',
  'no_data_after_72h',
  'stale',
  'below_threshold',
  'country_only',
];

describe('labels and tooltips (stats.md §1)', () => {
  it('uses the exact labels and never says "active users"', () => {
    expect(STATS_LABELS).toEqual({
      apple: { downloads: 'Downloads (30d)', active: 'Avg. daily active devices (30d)' },
      google: { downloads: 'Installs (30d)', active: 'Active devices (30d)' },
    });
    const all = JSON.stringify([STATS_LABELS, STATS_TOOLTIPS]).toLowerCase();
    expect(all).not.toContain('active users');
  });

  it('keeps the tooltips verbatim', () => {
    expect(STATS_TOOLTIPS.apple.downloads).toBe(
      'First-time downloads from the App Store (per Apple Account), last 30 complete days (UTC, ~2 day lag). Excludes redownloads, updates and restores.',
    );
    expect(STATS_TOOLTIPS.apple.active).toContain('Not a unique count of devices in 30 days.');
    expect(STATS_TOOLTIPS.apple.active).toContain('Hidden below 5 devices.');
    expect(STATS_TOOLTIPS.google.downloads).toContain('Daily User Installs');
    expect(STATS_TOOLTIPS.google.active).toContain('Counts devices, not people.');
  });

  it('appends the per-country note to the Google installs tooltip only', () => {
    expect(statsTooltip('google', 'downloads', 'play_country')).toBe(STATS_TOOLTIPS.google.downloads + PLAY_COUNTRY_SUFFIX);
    expect(statsTooltip('google', 'downloads', 'play_overview')).toBe(STATS_TOOLTIPS.google.downloads);
    expect(statsTooltip('google', 'active', 'play_country')).toBe(STATS_TOOLTIPS.google.active);
    expect(statsTooltip('apple', 'downloads', null)).toBe(STATS_TOOLTIPS.apple.downloads);
  });

  it('daysNote shows "(n of 30 days)" for partial windows only', () => {
    expect(daysNote(12)).toBe('(12 of 30 days)');
    expect(daysNote(0)).toBe('(0 of 30 days)');
    expect(daysNote(30)).toBeNull();
    expect(daysNote(null)).toBeNull();
  });
});

describe('reasons and status', () => {
  it('maps every reason to a status and a short + hint text', () => {
    expect(Object.keys(REASON_STATUS).sort()).toEqual([...ALL_REASONS].sort());
    expect(Object.keys(REASON_TEXT).sort()).toEqual([...ALL_REASONS].sort());
    for (const r of ALL_REASONS) {
      expect(REASON_TEXT[r].short.length).toBeGreaterThan(0);
      expect(REASON_TEXT[r].hint).toMatch(/\.$/);
    }
    expect(REASON_TEXT.admin_required.hint).toContain('The API key needs the Admin role');
  });

  it('groups reasons by the design table', () => {
    const by = (s: string) => ALL_REASONS.filter((r) => REASON_STATUS[r] === s).sort();
    expect(by('pending')).toEqual(['collecting', 'no_files', 'not_run']);
    expect(by('needs_setup')).toEqual(['admin_required', 'bucket_forbidden', 'bucket_missing', 'bucket_not_found', 'reporting_role_required']);
    expect(by('error')).toEqual(['format', 'no_data_after_72h', 'report_not_found', 'stale', 'store_error']);
    expect(by('ok')).toEqual(['below_threshold', 'country_only']);
    expect(reasonStatus(null)).toBe('ok');
  });

  it('severity: needs_setup > error > pending > ok', () => {
    expect(worstStatus([])).toBe('ok');
    expect(worstStatus(['ok', 'pending'])).toBe('pending');
    expect(worstStatus(['pending', 'error'])).toBe('error');
    expect(worstStatus(['error', 'needs_setup', 'ok'])).toBe('needs_setup');
  });

  it('combineReasons reports the most severe metric, null when ok', () => {
    expect(combineReasons(null, null)).toEqual({ status: 'ok', reason: null });
    expect(combineReasons(null, 'below_threshold')).toEqual({ status: 'ok', reason: null });
    expect(combineReasons(null, 'format')).toEqual({ status: 'error', reason: 'format' });
    expect(combineReasons('collecting', 'report_not_found')).toEqual({ status: 'error', reason: 'report_not_found' });
    expect(combineReasons('admin_required', 'admin_required')).toEqual({ status: 'needs_setup', reason: 'admin_required' });
    expect(combineReasons('store_error', 'format')).toEqual({ status: 'error', reason: 'store_error' });
  });
});
