import { and, count, eq, gt, sql } from 'drizzle-orm';
import { invites, sessions, users } from '@/db/schema';
import { type ActionResult, GuardError } from '@/lib/actions/result';
import { withAudit } from '@/lib/audit/audit';
import { issueInvite, inspectInvite } from '@/lib/auth/invites';
import { revokeAllSessions } from '@/lib/auth/session';
import { db } from '@/lib/db';
import type { Actor, AuditAction, Role, UserStatus } from '@/lib/domain/types';
import { env } from '@/lib/env';

/**
 * User administration (screens.md "Users"). Every function takes the acting admin (callers did requireAdmin()),
 * enforces the last-admin and self protections as GuardError and writes one audit row. Invite URLs are returned
 * once and never stored.
 */

/** Action state of the users admin forms: an ActionResult plus the one-time invite URL. */
export type UserActionResult = ActionResult & { inviteUrl?: string; expiresAt?: number };

export interface UserListRow {
  id: string;
  email: string;
  name: string;
  role: Role;
  status: UserStatus;
  lastLoginAt: number | null;
  activeSessions: number;
}

export function listUsers(now: number = Date.now()): UserListRow[] {
  const rows = db().select().from(users).orderBy(users.email).all();
  const counts = new Map(
    db()
      .select({ userId: sessions.userId, n: count() })
      .from(sessions)
      .where(and(gt(sessions.expiresAt, new Date(now)), gt(sessions.absoluteExpiresAt, new Date(now))))
      .groupBy(sessions.userId)
      .all()
      .map((r) => [r.userId, r.n]),
  );
  return rows.map((u) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    status: u.status,
    lastLoginAt: u.lastLoginAt?.getTime() ?? null,
    activeSessions: counts.get(u.id) ?? 0,
  }));
}

export function inviteUrl(token: string): string {
  return `${env().BASE_URL}/invite/${token}`;
}

function getUser(userId: string) {
  const user = db().select().from(users).where(eq(users.id, userId)).get();
  if (!user) throw new GuardError('User not found');
  return user;
}

function activeAdminCount(): number {
  return db()
    .select({ n: count() })
    .from(users)
    .where(and(eq(users.role, 'admin'), eq(users.status, 'active')))
    .get()?.n ?? 0;
}

/** True when removing this user's admin power would leave no active admin. */
function isLastActiveAdmin(user: { id: string; role: Role; status: UserStatus }): boolean {
  return user.role === 'admin' && user.status === 'active' && activeAdminCount() <= 1;
}

function refuseSelf(actor: Actor, userId: string, what: string): void {
  if (actor.id === userId) throw new GuardError(`You cannot ${what} your own account`);
}

const start = (actor: Actor, action: AuditAction, target: string, params?: Record<string, unknown>) => ({
  actor,
  action,
  target,
  params,
});

export async function inviteUser(
  actor: Actor,
  input: { email: string; name: string; role: Role },
  now: number = Date.now(),
): Promise<{ userId: string; inviteUrl: string; expiresAt: number }> {
  const email = input.email.trim().toLowerCase();
  return withAudit(start(actor, 'user.invite', email, { role: input.role }), async () => {
    if (db().select({ id: users.id }).from(users).where(eq(users.email, email)).get()) {
      throw new GuardError('A user with this email already exists. Use "Reissue invite" to reset their access');
    }
    const created = db()
      .insert(users)
      .values({ email, name: input.name.trim(), role: input.role, status: 'invited' })
      .returning({ id: users.id })
      .get();
    const issued = issueInvite(created.id, actor.id, now);
    return { userId: created.id, inviteUrl: inviteUrl(issued.token), expiresAt: issued.expiresAt };
  });
}

/**
 * Reissue = password reset (screens.md "Users"): in one transaction the current password is cleared and the user
 * goes back to `invited`, so the old password stops working at once; issueInvite then deletes the old unused
 * invites, inserts the new one and revokes all sessions. Login is impossible until the new invite is accepted.
 */
export async function reissueInvite(
  actor: Actor,
  userId: string,
  now: number = Date.now(),
): Promise<{ inviteUrl: string; expiresAt: number }> {
  const user = getUser(userId);
  return withAudit(start(actor, 'user.reinvite', user.email), async () => {
    refuseSelf(actor, userId, 'reissue an invite for');
    if (user.status === 'disabled') throw new GuardError('Enable the user before issuing an invite');
    if (isLastActiveAdmin(user)) throw new GuardError('Cannot reset the last active admin');
    // issueInvite's own transaction nests as a savepoint, so the reset and the new invite commit together.
    const issued = db().transaction((tx) => {
      tx.update(users)
        .set({ passwordHash: null, status: 'invited', updatedAt: new Date(now) })
        .where(eq(users.id, userId))
        .run();
      return issueInvite(userId, actor.id, now);
    });
    return { inviteUrl: inviteUrl(issued.token), expiresAt: issued.expiresAt };
  });
}

export async function changeRole(actor: Actor, userId: string, role: Role): Promise<void> {
  const user = getUser(userId);
  await withAudit(start(actor, 'user.role_change', user.email, { from: user.role, to: role }), async () => {
    refuseSelf(actor, userId, 'change the role of');
    if (user.role === role) throw new GuardError(`${user.email} is already ${role}`);
    if (role !== 'admin' && isLastActiveAdmin(user)) throw new GuardError('Cannot demote the last active admin');
    db().update(users).set({ role, updatedAt: new Date() }).where(eq(users.id, userId)).run();
    revokeAllSessions(userId);
  });
}

export async function disableUser(actor: Actor, userId: string): Promise<void> {
  const user = getUser(userId);
  await withAudit(start(actor, 'user.disable', user.email), async () => {
    refuseSelf(actor, userId, 'disable');
    if (user.status === 'disabled') throw new GuardError(`${user.email} is already disabled`);
    if (isLastActiveAdmin(user)) throw new GuardError('Cannot disable the last active admin');
    db().update(users).set({ status: 'disabled', updatedAt: new Date() }).where(eq(users.id, userId)).run();
    revokeAllSessions(userId);
    // A pending invite must not bring a disabled user back; enabling requires a fresh invite if still unset.
    db().delete(invites).where(eq(invites.userId, userId)).run();
  });
}

/** Back to `active` when the user has a password, otherwise to `invited` (needs a reissued invite). */
export async function enableUser(actor: Actor, userId: string): Promise<void> {
  const user = getUser(userId);
  await withAudit(start(actor, 'user.enable', user.email), async () => {
    if (user.status !== 'disabled') throw new GuardError(`${user.email} is not disabled`);
    db()
      .update(users)
      .set({ status: user.passwordHash ? 'active' : 'invited', updatedAt: new Date() })
      .where(eq(users.id, userId))
      .run();
  });
}

export async function revokeSessions(actor: Actor, userId: string): Promise<number> {
  const user = getUser(userId);
  const n = db().select({ n: sql<number>`count(*)` }).from(sessions).where(eq(sessions.userId, userId)).get()?.n ?? 0;
  await withAudit(start(actor, 'user.sessions_revoke', user.email, { count: n }), async () => {
    refuseSelf(actor, userId, 'revoke the sessions of');
    revokeAllSessions(userId);
  });
  return n;
}

export interface InviteSummary {
  email: string;
  name: string;
  role: Role;
}

/** For the invite page: who the invite is for (null = invalid, used or expired). */
export function inviteSummary(token: string, now: number = Date.now()): InviteSummary | null {
  const info = inspectInvite(token, now);
  if (!info) return null;
  const user = db().select({ role: users.role }).from(users).where(eq(users.id, info.userId)).get();
  return user ? { email: info.email, name: info.name, role: user.role } : null;
}

/** True when no user exists at all (login page setup banner). */
export function noUsersExist(): boolean {
  return (db().select({ n: count() }).from(users).get()?.n ?? 0) === 0;
}
