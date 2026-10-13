import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invites, sessions, users } from '@/db/schema';
import { tokenId } from '@/lib/crypto/tokens';
import type { AppDb } from '@/lib/db';
import { insertAdmin, insertUser } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { INVITE_TTL_MS, acceptInvite, inspectInvite, issueInvite } from './invites';
import { verifyPassword } from './password';
import { createSession, validateSession } from './session';

vi.mock('next/headers', () => ({ cookies: vi.fn() }));

let database: AppDb;
const t0 = Date.parse('2026-10-12T10:00:00Z');
const PASSWORD = 'a-long-enough-password';

beforeEach(() => {
  database = createTestDb();
});

describe('invites', () => {
  it('stores only the token hash and expires after 72 h', () => {
    const admin = insertAdmin(database);
    const user = insertUser(database, { status: 'invited' });
    const inv = issueInvite(user.id, admin.id, t0);
    expect(inv.expiresAt).toBe(t0 + INVITE_TTL_MS);
    const row = database.select().from(invites).get();
    expect(row?.id).toBe(tokenId(inv.token));
    expect(row?.createdById).toBe(admin.id);
    expect(inspectInvite(inv.token, t0 + INVITE_TTL_MS - 1)?.email).toBe(user.email);
    expect(inspectInvite(inv.token, t0 + INVITE_TTL_MS)).toBeNull();
  });

  it('issuing deletes the unused invites of that user only, and revokes sessions', () => {
    const user = insertUser(database, { status: 'invited' });
    const other = insertUser(database, { status: 'invited' });
    const first = issueInvite(user.id, null, t0);
    const otherInv = issueInvite(other.id, null, t0);
    createSession(user.id, { now: t0 });
    const second = issueInvite(user.id, null, t0 + 1000);
    expect(inspectInvite(first.token, t0 + 1000)).toBeNull();
    expect(inspectInvite(second.token, t0 + 1000)).not.toBeNull();
    expect(inspectInvite(otherInv.token, t0 + 1000)).not.toBeNull();
    expect(database.select().from(sessions).all()).toHaveLength(0);
  });

  it('accept sets the password, activates, marks used, revokes sessions and logs in', async () => {
    const user = insertUser(database, { status: 'invited' });
    const old = createSession(user.id, { now: t0 });
    const inv = issueInvite(user.id, null, t0);
    const res = await acceptInvite({ token: inv.token, password: PASSWORD, now: t0 + 5000 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const row = database.select().from(users).where(eq(users.id, user.id)).get();
    expect(row?.status).toBe('active');
    expect(row?.passwordChangedAt?.getTime()).toBe(t0 + 5000);
    expect(await verifyPassword(row?.passwordHash, PASSWORD)).toBe(true);
    expect(database.select().from(invites).get()?.usedAt?.getTime()).toBe(t0 + 5000);
    expect(validateSession(old.token, t0 + 6000)).toBeNull();
    expect(validateSession(res.session.token, t0 + 6000)?.actor.id).toBe(user.id);
  });

  it('is single use', async () => {
    const user = insertUser(database, { status: 'invited' });
    const inv = issueInvite(user.id, null, t0);
    expect((await acceptInvite({ token: inv.token, password: PASSWORD, now: t0 })).ok).toBe(true);
    const again = await acceptInvite({ token: inv.token, password: 'another-long-password', now: t0 });
    expect(again).toMatchObject({ ok: false, reason: 'invalid_invite' });
    expect(inspectInvite(inv.token, t0)).toBeNull();
  });

  it('rejects expired, unknown and disabled-user invites', async () => {
    const user = insertUser(database, { status: 'invited' });
    const inv = issueInvite(user.id, null, t0);
    expect(await acceptInvite({ token: inv.token, password: PASSWORD, now: t0 + INVITE_TTL_MS })).toMatchObject({
      ok: false,
      reason: 'invalid_invite',
    });
    expect(await acceptInvite({ token: 'unknown', password: PASSWORD, now: t0 })).toMatchObject({ ok: false });
    database.update(users).set({ status: 'disabled' }).where(eq(users.id, user.id)).run();
    expect(await acceptInvite({ token: inv.token, password: PASSWORD, now: t0 })).toMatchObject({ ok: false });
  });

  it('rejects a weak password without consuming the invite', async () => {
    const user = insertUser(database, { status: 'invited', email: 'new@x.example' });
    const inv = issueInvite(user.id, null, t0);
    expect(await acceptInvite({ token: inv.token, password: 'short', now: t0 })).toMatchObject({
      ok: false,
      reason: 'weak_password',
    });
    expect(await acceptInvite({ token: inv.token, password: 'NEW@x.example', now: t0 })).toMatchObject({
      ok: false,
      reason: 'weak_password',
    });
    expect((await acceptInvite({ token: inv.token, password: PASSWORD, now: t0 })).ok).toBe(true);
  });
});
