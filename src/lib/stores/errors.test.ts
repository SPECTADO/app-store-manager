import { describe, expect, it } from 'vitest';
import { REDACTED } from '@/lib/log';
import { CHANGES_ALREADY_IN_REVIEW, IN_REVIEW_MESSAGE, StoreError, type StoreErrorKind, storeErrorMessage } from './errors';

describe('StoreError', () => {
  it('is retryable only for rate_limited and transient', () => {
    const kinds: StoreErrorKind[] = ['auth', 'permission', 'not_found', 'rate_limited', 'state_conflict', 'edit_invalid', 'validation', 'transient', 'unknown'];
    const retryable = kinds.filter((kind) => new StoreError({ kind, store: 'apple', op: 'x' }).retryable);
    expect(retryable).toEqual(['rate_limited', 'transient']);
  });

  it('toJSON is redacted, round-trips and fits in 4 KB', () => {
    const e = new StoreError({
      kind: 'validation',
      store: 'apple',
      op: 'createVersion',
      httpStatus: 409,
      code: 'ENTITY_ERROR',
      details: Array.from({ length: 40 }, (_, i) => ({ detail: `detail ${i} ${'x'.repeat(400)}` })),
      progress: { submissionId: 'rs-1', authorization: 'Bearer abc' },
    });
    const json = e.toJSON();
    expect(Buffer.byteLength(JSON.stringify(json))).toBeLessThanOrEqual(4096);
    expect(json).toMatchObject({ kind: 'validation', store: 'apple', op: 'createVersion', httpStatus: 409, code: 'ENTITY_ERROR' });
    const small = new StoreError({ kind: 'auth', store: 'google', op: 'readAppState', details: [{ detail: 'token ya29.abc rejected' }], progress: { authorization: 'x' } }).toJSON();
    expect(small.details[0]?.detail).toBe(REDACTED);
    expect(small.progress).toEqual({ authorization: REDACTED });
    expect(StoreError.fromJSON(small).kind).toBe('auth');
  });

  it('uses the first detail as message when none is given', () => {
    expect(new StoreError({ kind: 'validation', store: 'google', op: 'promote', details: [{ detail: 'bad versionCode' }] }).message).toBe('bad versionCode');
  });
});

describe('storeErrorMessage', () => {
  const msg = (kind: StoreErrorKind, store: 'apple' | 'google' = 'apple', code?: string) =>
    storeErrorMessage({ kind, store, code, details: [{ detail: 'store says no' }], message: 'raw' });

  it('maps every kind (store-adapter.md §3)', () => {
    expect(msg('auth')).toBe('Credentials rejected: replace the key');
    expect(msg('permission', 'apple')).toContain('App Manager');
    expect(msg('permission', 'google')).toContain('app not shared');
    expect(msg('not_found')).toBe('Not found in store');
    expect(msg('rate_limited')).toBe('Store rate limit: try later');
    expect(msg('state_conflict')).toBe('store says no');
    expect(msg('state_conflict', 'google', CHANGES_ALREADY_IN_REVIEW)).toBe(IN_REVIEW_MESSAGE);
    expect(msg('validation')).toBe('store says no');
    expect(msg('transient')).toBe('Store unavailable: retry');
    expect(msg('unknown')).toBe('raw');
    expect(msg('edit_invalid', 'google')).toContain('retry');
  });
});
