import { describe, expect, it } from 'vitest';
import { GCS_OBJECT_NOT_FOUND } from '@/lib/stores/google/live/gcs';
import { reportFormatError, reportPickError } from './apple-reports';
import { STATS_OBJECT_NOT_FOUND, classifyStatsError, reportErrorReason } from './status';

describe('classifyStatsError (stats.md §3)', () => {
  const write = (status: string, reason: string, stopAccount = false) => ({ effect: 'write', status, reason, stopAccount });

  it('auth stops the account with error / store_error, on every store and phase', () => {
    for (const [store, phase] of [
      ['apple', 'find'],
      ['apple', 'setup'],
      ['apple', 'fetch'],
      ['google', 'list'],
    ] as const) {
      expect(classifyStatsError(store, phase, { kind: 'auth' })).toEqual(write('error', 'store_error', true));
    }
  });

  it('rate_limited leaves the row unchanged (defer)', () => {
    expect(classifyStatsError('apple', 'fetch', { kind: 'rate_limited' })).toEqual({ effect: 'defer' });
    expect(classifyStatsError('google', 'list', { kind: 'rate_limited' })).toEqual({ effect: 'defer' });
  });

  it('Apple find / fetch permission → needs_setup / reporting_role_required', () => {
    expect(classifyStatsError('apple', 'find', { kind: 'permission' })).toEqual(write('needs_setup', 'reporting_role_required'));
    expect(classifyStatsError('apple', 'fetch', { kind: 'permission' })).toEqual(write('needs_setup', 'reporting_role_required'));
  });

  it('Apple ensureStatsSetup permission (observed 403 FORBIDDEN_ERROR) → needs_setup / admin_required', () => {
    expect(classifyStatsError('apple', 'setup', { kind: 'permission' })).toEqual(write('needs_setup', 'admin_required'));
  });

  it('Google list permission → bucket_forbidden, not_found → bucket_not_found', () => {
    expect(classifyStatsError('google', 'list', { kind: 'permission' })).toEqual(write('needs_setup', 'bucket_forbidden'));
    expect(classifyStatsError('google', 'list', { kind: 'not_found' })).toEqual(write('needs_setup', 'bucket_not_found'));
  });

  it('Google object gone after the listing (GCS_OBJECT_NOT_FOUND) → error / store_error, never a missing bucket', () => {
    expect(STATS_OBJECT_NOT_FOUND).toBe(GCS_OBJECT_NOT_FOUND);
    expect(classifyStatsError('google', 'list', { kind: 'not_found', code: GCS_OBJECT_NOT_FOUND })).toEqual(write('error', 'store_error'));
  });

  it('transient, unknown, not_found (app) and the rest → error / store_error', () => {
    for (const kind of ['transient', 'unknown', 'state_conflict', 'validation', 'edit_invalid'] as const) {
      expect(classifyStatsError('apple', 'fetch', { kind })).toEqual(write('error', 'store_error'));
      expect(classifyStatsError('google', 'list', { kind })).toEqual(write('error', 'store_error'));
    }
    expect(classifyStatsError('apple', 'find', { kind: 'not_found' })).toEqual(write('error', 'store_error'));
    expect(classifyStatsError('apple', 'setup', { kind: 'not_found' })).toEqual(write('error', 'store_error'));
  });
});

describe('reportErrorReason (Apple per-report outcome errors)', () => {
  it('maps the errors the adapter builds (reportPickError / reportFormatError), then the kinds', () => {
    expect(reportErrorReason(reportPickError('downloads', { error: 'report_not_found', candidates: [] }))).toBe('report_not_found');
    expect(reportErrorReason(reportPickError('sessions', { error: 'report_ambiguous', candidates: ['a', 'b'] }))).toBe('report_not_found');
    // REPORT_FORMAT has kind unknown: the code alone must make it 'format', not store_error
    expect(reportErrorReason(reportFormatError('downloads', ['Counts']))).toBe('format');
    expect(reportErrorReason(reportFormatError('sessions', ['Unique Devices']))).toBe('format');
    expect(reportErrorReason({ kind: 'not_found' })).toBe('report_not_found');
    expect(reportErrorReason({ kind: 'validation' })).toBe('format');
    expect(reportErrorReason({ kind: 'permission' })).toBe('reporting_role_required');
    expect(reportErrorReason({ kind: 'transient' })).toBe('store_error');
  });
});
