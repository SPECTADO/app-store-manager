import { beforeEach, describe, expect, it, vi } from 'vitest';
import { idleResult } from '@/lib/actions/result';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import type { Actor } from '@/lib/domain/types';
import { previewPromote } from '@/lib/services/play-tracks';
import { CHANGES_ALREADY_IN_REVIEW, IN_REVIEW_MESSAGE } from '@/lib/stores/errors';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { insertAdmin, insertMember } from '@/test/actors';
import {
  type Accounts,
  type Flow,
  auditSince,
  connectAccounts,
  formOf,
  linkProduct,
  startFlow,
  storeCalls,
  trackEdits,
} from './support';

// Flow 7 (testing.md §5): conflict paths, through the server actions a member uses.
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined), set: vi.fn() }),
  headers: async () => new Headers(),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const { promoteToTrackAction } = await import('@/app/(app)/products/[productId]/channels/google/actions');
const { releaseAppleVersionAction } = await import('@/app/(app)/products/[productId]/production/apple/actions');

let flow: Flow;
let admin: Actor;
let member: Actor;
let accounts: Accounts;

beforeEach(async () => {
  jar.clear();
  flow = startFlow();
  admin = insertAdmin(flow.database);
  member = insertMember(flow.database);
  accounts = await connectAccounts(admin);
  jar.set(sessionCookieName(), createSession(member.id).token);
});

describe('flow 7: conflict paths', () => {
  it('a Play commit while a release is in review → state_conflict with the Console message, never retried', async () => {
    const kiosk = await linkProduct(admin, accounts, 'Kiosk', { google: FIXTURE_IDS.google.kiosk });
    const since = auditSince(flow.database, 0).length;
    const storeAppId = kiosk.google?.id ?? '';
    // the dialog's dry-run (no commit, so not blocked by the review)
    const review = await previewPromote({ storeAppId, versionCode: '11', track: 'internal' });
    const edits = trackEdits(flow.world, FIXTURE_IDS.google.kiosk);
    const callsBefore = flow.world.calls.length;

    const result = await promoteToTrackAction(
      idleResult,
      formOf({ storeAppId, versionCode: '11', track: 'internal', expectSuperseded: JSON.stringify(review.supersededKeys) }),
    );
    expect(result).toMatchObject({ ok: false, error: { kind: 'state_conflict', code: CHANGES_ALREADY_IN_REVIEW, message: IN_REVIEW_MESSAGE } });
    expect(storeCalls(flow.world, 'google', 'promote')).toBe(1);
    // fresh read (guard), promote, post-action refresh: one edit each; a retried commit would open one more
    const ops = flow.world.calls.slice(callsBefore).map((c) => c.op);
    expect(ops).toEqual(['getReleaseContext', 'promote', 'readAppState']);
    expect(edits.filter((e) => e.editId !== null)).toHaveLength(3);
    expect(flow.world.google[FIXTURE_IDS.google.kiosk]?.tracks.find((t) => t.track === 'internal')?.releases[0]?.versionCodes).toEqual(['10']);

    expect(auditSince(flow.database, since)).toMatchObject([
      { action: 'google.track.promote', outcome: 'error', errorKind: 'state_conflict', errorCode: CHANGES_ALREADY_IN_REVIEW, userId: member.id },
    ]);
  });

  it('an Apple release in the wrong stage is refused before any store call (audit error kind guard)', async () => {
    const tickets = await linkProduct(admin, accounts, 'Tickets', { apple: FIXTURE_IDS.apple.tickets });
    const since = auditSince(flow.database, 0).length;

    const result = await releaseAppleVersionAction(
      idleResult,
      formOf({ storeAppId: tickets.apple?.id ?? '', versionId: 'asv-t-331', confirm: '3.3.1' }),
    );
    expect(result).toMatchObject({ ok: false, error: { kind: 'guard' } });
    expect(storeCalls(flow.world, 'apple', 'releaseVersion')).toBe(0);
    expect(auditSince(flow.database, since)).toMatchObject([
      { action: 'apple.release.release', outcome: 'error', errorKind: 'guard', storeAppId: tickets.apple?.id, userId: member.id },
    ]);
  });
});
