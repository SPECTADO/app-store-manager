import { and, eq, isNull } from 'drizzle-orm';
import { invites, users } from '@/db/schema';
import { validatePassword, hashPassword } from '@/lib/auth/password';
import { type NewSession, createSession, revokeAllSessions } from '@/lib/auth/session';
import { randomToken, tokenId } from '@/lib/crypto/tokens';
import { db } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';

/** Invites (security.md §3): 72 h, single use, only sha256(token) stored; the URL is shown to the admin once. */

export const INVITE_TTL_MS = 72 * 3600_000;

export interface IssuedInvite {
  /** raw token for `/invite/<token>`; never stored */
  token: string;
  expiresAt: number;
}

/**
 * Issues an invite for a user: deletes the user's unused invites, inserts a new one and revokes the user's
 * sessions (an invite reissue invalidates whatever was open).
 */
export function issueInvite(userId: string, createdById: string | null, now: number = Date.now()): IssuedInvite {
  const token = randomToken();
  const expiresAt = now + INVITE_TTL_MS;
  db().transaction((tx) => {
    tx.delete(invites).where(and(eq(invites.userId, userId), isNull(invites.usedAt))).run();
    tx.insert(invites)
      .values({ id: tokenId(token), userId, createdById, createdAt: new Date(now), expiresAt: new Date(expiresAt) })
      .run();
  });
  revokeAllSessions(userId);
  return { token, expiresAt };
}

export interface InviteInfo {
  userId: string;
  email: string;
  name: string;
}

function findValid(token: string, now: number) {
  if (!token) return null;
  const row = db()
    .select({ invite: invites, user: users })
    .from(invites)
    .innerJoin(users, eq(users.id, invites.userId))
    .where(eq(invites.id, tokenId(token)))
    .get();
  if (!row) return null;
  if (row.invite.usedAt || row.invite.expiresAt.getTime() <= now) return null;
  if (row.user.status === 'disabled') return null;
  return row;
}

/** For the invite page: who the invite is for, or null when unknown / used / expired. */
export function inspectInvite(token: string, now: number = Date.now()): InviteInfo | null {
  const row = findValid(token, now);
  return row ? { userId: row.user.id, email: row.user.email, name: row.user.name } : null;
}

export interface AcceptInput {
  token: string;
  password: string;
  ip?: string | null;
  userAgent?: string | null;
  now?: number;
}

export type AcceptResult =
  | { ok: true; actor: Actor; session: NewSession }
  | { ok: false; reason: 'invalid_invite' | 'weak_password'; message: string };

/**
 * Sets the password, marks the invite used, activates the user, revokes old sessions and logs in (new session).
 * The state changes happen in one transaction; the used-flag update is conditional so a race accepts only once.
 */
export async function acceptInvite(input: AcceptInput): Promise<AcceptResult> {
  const now = input.now ?? Date.now();
  const invalid = { ok: false, reason: 'invalid_invite', message: 'This invite link is invalid or has expired' } as const;
  const found = findValid(input.token, now);
  if (!found) return invalid;

  const weak = validatePassword(input.password, found.user.email);
  if (weak) return { ok: false, reason: 'weak_password', message: weak };
  const passwordHash = await hashPassword(input.password);

  const accepted = db().transaction((tx) => {
    const claimed = tx
      .update(invites)
      .set({ usedAt: new Date(now) })
      .where(and(eq(invites.id, tokenId(input.token)), isNull(invites.usedAt)))
      .run();
    if (claimed.changes !== 1) return false;
    tx.update(users)
      .set({ passwordHash, passwordChangedAt: new Date(now), status: 'active', updatedAt: new Date(now), lastLoginAt: new Date(now) })
      .where(eq(users.id, found.user.id))
      .run();
    return true;
  });
  if (!accepted) return invalid;

  revokeAllSessions(found.user.id);
  const session = createSession(found.user.id, { ip: input.ip ?? null, userAgent: input.userAgent ?? null, now });
  return { ok: true, actor: { id: found.user.id, email: found.user.email, role: found.user.role }, session };
}
