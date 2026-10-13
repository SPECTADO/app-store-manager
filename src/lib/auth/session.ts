import { eq } from 'drizzle-orm';
import { cookies } from 'next/headers';
import { sessions, users } from '@/db/schema';
import { hashPassword, needsRehash, verifyPassword } from '@/lib/auth/password';
import { beginLoginAttempt, recordLoginSuccess } from '@/lib/auth/rate-limit';
import { randomToken, tokenId } from '@/lib/crypto/tokens';
import { db } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';
import { isHttps } from '@/lib/env';

/** Sessions (security.md §3). Only sha256(token) is stored; the role is read from the users row every time. */

export const IDLE_TTL_MS = 7 * 24 * 3600_000;
export const ABSOLUTE_TTL_MS = 30 * 24 * 3600_000;
export const RENEW_AFTER_MS = 3600_000;
const USER_AGENT_MAX = 200;

export interface NewSession {
  /** raw token: goes into the cookie, never stored */
  token: string;
  expiresAt: number;
  absoluteExpiresAt: number;
}

export interface ValidatedSession {
  actor: Actor;
  sessionId: string;
  expiresAt: number;
  absoluteExpiresAt: number;
}

export interface SessionMeta {
  /** only pass a value from clientIp(), which is null unless TRUST_PROXY=true */
  ip?: string | null;
  userAgent?: string | null;
  now?: number;
}

export function createSession(userId: string, meta: SessionMeta = {}): NewSession {
  const now = meta.now ?? Date.now();
  const token = randomToken();
  const absoluteExpiresAt = now + ABSOLUTE_TTL_MS;
  const expiresAt = Math.min(now + IDLE_TTL_MS, absoluteExpiresAt);
  db()
    .insert(sessions)
    .values({
      id: tokenId(token),
      userId,
      createdAt: new Date(now),
      lastSeenAt: new Date(now),
      expiresAt: new Date(expiresAt),
      absoluteExpiresAt: new Date(absoluteExpiresAt),
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ? meta.userAgent.slice(0, USER_AGENT_MAX) : null,
    })
    .run();
  return { token, expiresAt, absoluteExpiresAt };
}

/** The actor for a raw session token, or null (unknown, expired, user not active). Renews at most once per hour. */
export function validateSession(token: string | null | undefined, now: number = Date.now()): ValidatedSession | null {
  if (!token) return null;
  const id = tokenId(token);
  const row = db()
    .select({
      session: sessions,
      userId: users.id,
      email: users.email,
      role: users.role,
      status: users.status,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.id, id))
    .get();
  if (!row) return null;
  const { session } = row;
  if (session.expiresAt.getTime() <= now || session.absoluteExpiresAt.getTime() <= now) {
    db().delete(sessions).where(eq(sessions.id, id)).run();
    return null;
  }
  if (row.status !== 'active') return null;

  let expiresAt = session.expiresAt.getTime();
  if (now - session.lastSeenAt.getTime() > RENEW_AFTER_MS) {
    expiresAt = Math.min(now + IDLE_TTL_MS, session.absoluteExpiresAt.getTime());
    db()
      .update(sessions)
      .set({ lastSeenAt: new Date(now), expiresAt: new Date(expiresAt) })
      .where(eq(sessions.id, id))
      .run();
  }
  return {
    actor: { id: row.userId, email: row.email, role: row.role },
    sessionId: id,
    expiresAt,
    absoluteExpiresAt: session.absoluteExpiresAt.getTime(),
  };
}

export function revokeSession(token: string): void {
  db().delete(sessions).where(eq(sessions.id, tokenId(token))).run();
}

/** Returns the number of sessions removed. */
export function revokeAllSessions(userId: string): number {
  return db().delete(sessions).where(eq(sessions.userId, userId)).run().changes;
}

// ── cookie ───────────────────────────────────────────────────────────────────────────────────────────────────

/** `__Host-` prefix needs Secure, so it is used only when BASE_URL is https. */
export function sessionCookieName(): string {
  return isHttps() ? '__Host-sm_session' : 'sm_session';
}

export function sessionCookieOptions(absoluteExpiresAt: number, now: number = Date.now()) {
  return {
    httpOnly: true,
    secure: isHttps(),
    sameSite: 'lax' as const,
    path: '/',
    maxAge: Math.max(0, Math.floor((absoluteExpiresAt - now) / 1000)),
  };
}

export async function setSessionCookie(session: NewSession): Promise<void> {
  (await cookies()).set(sessionCookieName(), session.token, sessionCookieOptions(session.absoluteExpiresAt));
}

export async function clearSessionCookie(): Promise<void> {
  (await cookies()).set(sessionCookieName(), '', { ...sessionCookieOptions(0), maxAge: 0 });
}

/** Logout: deletes the session row (if any) and clears the cookie. */
export async function destroyCurrentSession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(sessionCookieName())?.value;
  if (token) revokeSession(token);
  await clearSessionCookie();
}

// ── login ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface SignInInput extends SessionMeta {
  email: string;
  password: string;
}

/**
 * Password login. Returns null for every failure (lockout, unknown email, wrong password, user not active) so the
 * caller shows one generic error. Creates a fresh session (no fixation); the caller sets the cookie.
 */
export async function signIn(input: SignInInput): Promise<{ actor: Actor; session: NewSession } | null> {
  const now = input.now ?? Date.now();
  const email = input.email.trim().toLowerCase();
  // Counts the attempt before the first await, so parallel requests cannot all pass the lockout check.
  if (!beginLoginAttempt(email, input.ip ?? null, now)) return null;

  const user = db().select().from(users).where(eq(users.email, email)).get();
  const ok = await verifyPassword(user?.passwordHash, input.password);
  if (!user || !ok || user.status !== 'active') return null; // already counted by beginLoginAttempt
  recordLoginSuccess(email);

  const patch: Partial<typeof users.$inferInsert> = { lastLoginAt: new Date(now) };
  if (user.passwordHash && needsRehash(user.passwordHash)) {
    patch.passwordHash = await hashPassword(input.password);
  }
  db()
    .update(users)
    .set(patch)
    .where(eq(users.id, user.id))
    .run();

  const session = createSession(user.id, { ip: input.ip ?? null, userAgent: input.userAgent ?? null, now });
  return { actor: { id: user.id, email: user.email, role: user.role }, session };
}
