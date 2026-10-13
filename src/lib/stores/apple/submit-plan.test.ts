import { describe, expect, it } from 'vitest';
import { SUBMIT_REFUSALS, chooseDraft, holdsAppVersion, submitRefusal } from './submit-plan';
import type { AppleSubmission } from './types';

const sub = (id: string, state: string, versionId: string | null, items: [string, string | null, string?][] = []): AppleSubmission => ({
  id,
  state,
  versionId,
  items: items.map(([iid, vid, st]) => ({ id: iid, versionId: vid, state: st ?? 'READY_FOR_REVIEW' })),
});

describe('submit-plan (store-adapter.md §1.1 submitForReview)', () => {
  it('holdsAppVersion: appStoreVersionForReview or a live version item; removed items do not count', () => {
    expect(holdsAppVersion(sub('a', 'IN_REVIEW', 'v1'))).toBe(true);
    expect(holdsAppVersion(sub('a', 'IN_REVIEW', null, [['i', 'v1']]))).toBe(true);
    expect(holdsAppVersion(sub('a', 'IN_REVIEW', null, [['i', 'v1', 'REMOVED']]))).toBe(false);
    expect(holdsAppVersion(sub('a', 'IN_REVIEW', null, [['i', null]]))).toBe(false);
  });

  it('submitRefusal: settling refuses for any submission; review states only for version submissions', () => {
    expect(submitRefusal([sub('a', 'CANCELING', null)])).toBe(SUBMIT_REFUSALS.settling);
    expect(submitRefusal([sub('a', 'IN_REVIEW', null, [['i', null]])])).toBeNull();
    expect(submitRefusal([sub('a', 'UNRESOLVED_ISSUES', null, [['i', null, 'REJECTED']])])).toBeNull();
    expect(submitRefusal([sub('a', 'UNRESOLVED_ISSUES', null, [['i', null]]), sub('b', 'WAITING_FOR_REVIEW', 'v0')])).toBe(
      SUBMIT_REFUSALS.inReview,
    );
    expect(submitRefusal([sub('a', 'UNRESOLVED_ISSUES', 'v0')])).toBe(SUBMIT_REFUSALS.unresolved);
    expect(submitRefusal([sub('a', 'READY_FOR_REVIEW', 'v0')])).toBeNull();
  });

  it('chooseDraft: prefers the draft holding the version, skips drafts with non-version items, else creates', () => {
    const event = sub('ev', 'READY_FOR_REVIEW', null, [['e', null]]);
    const empty = sub('empty', 'READY_FOR_REVIEW', null);
    const holding = sub('h', 'READY_FOR_REVIEW', 'v1', [['i', 'v1']]);
    expect(chooseDraft([event, empty, holding], 'v1')).toEqual({ draft: holding });
    expect(chooseDraft([event, empty], 'v1')).toEqual({ draft: empty });
    expect(chooseDraft([event], 'v1')).toEqual({ draft: null });
    expect(chooseDraft([], 'v1')).toEqual({ draft: null });
    // a removed foreign item is not submitted again
    expect(chooseDraft([sub('r', 'READY_FOR_REVIEW', null, [['e', null, 'REMOVED']])], 'v1')).toMatchObject({ draft: { id: 'r' } });
  });

  it('chooseDraft refuses a draft holding the version together with non-version items', () => {
    const mixed = sub('m', 'READY_FOR_REVIEW', 'v1', [['i', 'v1'], ['e1', null], ['e2', null]]);
    expect(chooseDraft([mixed], 'v1')).toEqual({ refusal: expect.stringContaining('also holds 2 item(s)') });
  });
});
