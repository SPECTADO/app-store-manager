import { describe, expect, it } from 'vitest';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { CHANGES_ALREADY_IN_REVIEW, StoreError } from '@/lib/stores/errors';
import { GuardError, fromStoreError, fromZod, idleResult, okResult } from './result';

describe('ActionResult helpers', () => {
  it('ok and idle results', () => {
    expect(okResult('Saved')).toEqual({ ok: true, message: 'Saved' });
    expect(idleResult).toEqual({ ok: true, message: '' });
  });

  it('ok result carries optional per-item results of a batch action', () => {
    const items = [
      { label: '3.2.0 (360)', status: 'ok' },
      { label: '3.2.0 (400)', status: 'refused', message: 'Build of the live version 3.2.0' },
    ];
    expect(okResult('1 of 2 builds expired', items)).toEqual({ ok: true, message: '1 of 2 builds expired', items });
    expect(okResult('Saved')).not.toHaveProperty('items');
  });

  it('fromZod collects field errors', () => {
    const schema = z.object({ email: z.email(), confirm: z.literal('com.acme.tickets') });
    const parsed = schema.safeParse({ email: 'nope', confirm: 'x' });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    const res = fromZod(parsed.error);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe('validation');
    expect(Object.keys(res.error.fieldErrors ?? {}).sort()).toEqual(['confirm', 'email']);
  });

  it('fromStoreError maps StoreError with code and verbatim details', () => {
    const res = fromStoreError(
      new StoreError({ kind: 'state_conflict', store: 'google', op: 'promote', code: CHANGES_ALREADY_IN_REVIEW, details: [{ detail: 'in review' }] }),
    );
    expect(res).toEqual({
      ok: false,
      error: {
        kind: 'state_conflict',
        message: 'Changes already in review: wait, or cancel the review in Play Console',
        code: CHANGES_ALREADY_IN_REVIEW,
        details: ['in review'],
      },
    });
  });

  it('fromStoreError maps GuardError and hides unknown errors', () => {
    expect(fromStoreError(new GuardError('Not allowed in this stage'))).toEqual({
      ok: false,
      error: { kind: 'guard', message: 'Not allowed in this stage' },
    });
    const res = fromStoreError(new Error('db exploded at /secret/path'));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.kind).toBe('internal');
      expect(res.error.message).not.toContain('secret');
    }
  });

  it('rethrows Next.js control-flow errors (redirect)', () => {
    let thrown: unknown;
    try {
      redirect('/login');
    } catch (e) {
      thrown = e;
    }
    expect(() => fromStoreError(thrown)).toThrow();
  });
});
