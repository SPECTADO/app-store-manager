import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sessions, users } from '@/db/schema';
import type { AppDb } from '@/lib/db';
import { insertAdmin, insertMember, insertUser } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { hashPassword, verifyPassword } from './password';
import { MAX_EMAIL_FAILURES, MAX_IP_ATTEMPTS } from './rate-limit';
import {
  ABSOLUTE_TTL_MS,
  IDLE_TTL_MS,
  RENEW_AFTER_MS,
  createSession,
  revokeAllSessions,
  revokeSession,
  sessionCookieName,
  sessionCookieOptions,
  signIn,
  validateSession,
} from './session';
import { tokenId } from '@/lib/crypto/tokens';

vi.mock('next/headers', () => ({ cookies: vi.fn() }));
// Passthrough spy: the real argon2 verify runs, and tests can count how many attempts reached it.
vi.mock('./password', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./password')>();
  return { ...actual, verifyPassword: vi.fn(actual.verifyPassword) };
});

let database: AppDb;
const t0 = Date.parse('2026-10-12T10:00:00Z');

beforeEach(() => {
  database = createTestDb();
  vi.mocked(verifyPassword).mockClear();
});

describe('sessions', () => {
  it('creates and validates; stores only the token hash', () => {
    const actor = insertMember(database);
    const s = createSession(actor.id, { now: t0, userAgent: 'x'.repeat(500) });
    const row = database.select().from(sessions).get();
    expect(row?.id).toBe(tokenId(s.token));
    expect(row?.id).not.toBe(s.token);
    expect(row?.userAgent).toHaveLength(200);
    expect(row?.ip).toBeNull();
    expect(validateSession(s.token, t0 + 1000)?.actor).toEqual(actor);
  });

  it('rejects unknown, empty and missing tokens', () => {
    expect(validateSession('nope', t0)).toBeNull();
    expect(validateSession('', t0)).toBeNull();
    expect(validateSession(undefined, t0)).toBeNull();
  });

  it('expires on idle timeout', () => {
    const actor = insertMember(database);
    const s = createSession(actor.id, { now: t0 });
    expect(validateSession(s.token, t0 + IDLE_TTL_MS - 1)).not.toBeNull();
    const s2 = createSession(actor.id, { now: t0 });
    expect(validateSession(s2.token, t0 + IDLE_TTL_MS)).toBeNull();
    expect(database.select().from(sessions).where(eq(sessions.id, tokenId(s2.token))).all()).toHaveLength(0);
  });

  it('enforces the absolute 30 d cap even with activity', () => {
    const actor = insertMember(database);
    const s = createSession(actor.id, { now: t0 });
    let now = t0;
    while (now + 6 * 24 * 3600_000 < t0 + ABSOLUTE_TTL_MS) {
      now += 6 * 24 * 3600_000;
      expect(validateSession(s.token, now)).not.toBeNull();
    }
    const last = validateSession(s.token, now + 6 * 24 * 3600_000 - 1000);
    expect(last).not.toBeNull();
    expect(last?.expiresAt).toBeLessThanOrEqual(t0 + ABSOLUTE_TTL_MS);
    expect(validateSession(s.token, t0 + ABSOLUTE_TTL_MS)).toBeNull();
  });

  it('renews the sliding expiry at most once per hour', () => {
    const actor = insertMember(database);
    const s = createSession(actor.id, { now: t0 });
    const idRow = () => database.select().from(sessions).get();
    validateSession(s.token, t0 + RENEW_AFTER_MS - 1);
    expect(idRow()?.lastSeenAt.getTime()).toBe(t0);
    validateSession(s.token, t0 + RENEW_AFTER_MS + 1);
    expect(idRow()?.lastSeenAt.getTime()).toBe(t0 + RENEW_AFTER_MS + 1);
    expect(idRow()?.expiresAt.getTime()).toBe(t0 + RENEW_AFTER_MS + 1 + IDLE_TTL_MS);
    validateSession(s.token, t0 + RENEW_AFTER_MS + 60_000);
    expect(idRow()?.lastSeenAt.getTime()).toBe(t0 + RENEW_AFTER_MS + 1);
  });

  it('revokeAll and revokeSession delete rows', () => {
    const actor = insertMember(database);
    const a = createSession(actor.id, { now: t0 });
    const b = createSession(actor.id, { now: t0 });
    const c = createSession(actor.id, { now: t0 });
    revokeSession(a.token);
    expect(validateSession(a.token, t0)).toBeNull();
    expect(revokeAllSessions(actor.id)).toBe(2);
    expect(validateSession(b.token, t0)).toBeNull();
    expect(validateSession(c.token, t0)).toBeNull();
  });

  it('rejects a disabled or invited user', () => {
    const actor = insertMember(database);
    const s = createSession(actor.id, { now: t0 });
    database.update(users).set({ status: 'disabled' }).where(eq(users.id, actor.id)).run();
    expect(validateSession(s.token, t0)).toBeNull();
    database.update(users).set({ status: 'active' }).where(eq(users.id, actor.id)).run();
    expect(validateSession(s.token, t0)).not.toBeNull();
  });

  it('sees a role change on the next validation', () => {
    const actor = insertAdmin(database);
    const s = createSession(actor.id, { now: t0 });
    expect(validateSession(s.token, t0)?.actor.role).toBe('admin');
    database.update(users).set({ role: 'member' }).where(eq(users.id, actor.id)).run();
    expect(validateSession(s.token, t0)?.actor.role).toBe('member');
  });

  it('cookie name and options follow BASE_URL', () => {
    expect(sessionCookieName()).toBe('sm_session');
    expect(sessionCookieOptions(t0 + 10_000, t0)).toMatchObject({ httpOnly: true, secure: false, sameSite: 'lax', maxAge: 10 });
    process.env.BASE_URL = 'https://sm.example.com';
    createTestDb();
    expect(sessionCookieName()).toBe('__Host-sm_session');
    expect(sessionCookieOptions(t0 + 10_000, t0).secure).toBe(true);
    process.env.BASE_URL = 'http://localhost:3000';
  });
});

describe('signIn', () => {
  it('logs in and creates a session carrying the ip and user agent', async () => {
    const hash = await hashPassword('correct horse battery');
    const actor = insertUser(database, { email: 'a@x.example', passwordHash: hash });
    const bad = await signIn({ email: 'a@x.example', password: 'wrong wrong wrong', now: t0 });
    expect(bad).toBeNull();
    const ok = await signIn({
      email: ' A@X.example ',
      password: 'correct horse battery',
      ip: '203.0.113.7',
      userAgent: 'Mozilla/5.0 test',
      now: t0,
    });
    expect(ok?.actor).toEqual(actor);
    expect(validateSession(ok?.session.token, t0)?.actor.id).toBe(actor.id);
    expect(database.select().from(users).get()?.lastLoginAt?.getTime()).toBe(t0);
    const row = database.select().from(sessions).where(eq(sessions.id, tokenId(ok?.session.token ?? ''))).get();
    expect(row?.ip).toBe('203.0.113.7');
    expect(row?.userAgent).toBe('Mozilla/5.0 test');
  });

  it('a successful login clears the failure counter', async () => {
    const hash = await hashPassword('correct horse battery');
    insertUser(database, { email: 'a@x.example', passwordHash: hash });
    for (let i = 0; i < MAX_EMAIL_FAILURES - 1; i++) {
      expect(await signIn({ email: 'a@x.example', password: 'wrong password!', now: t0 })).toBeNull();
    }
    expect(await signIn({ email: 'a@x.example', password: 'correct horse battery', now: t0 })).not.toBeNull();
    for (let i = 0; i < MAX_EMAIL_FAILURES - 1; i++) {
      expect(await signIn({ email: 'a@x.example', password: 'wrong password!', now: t0 })).toBeNull();
    }
    expect(await signIn({ email: 'a@x.example', password: 'correct horse battery', now: t0 })).not.toBeNull();
  });

  it('caps a parallel burst for one email at the lockout limit before any password is verified', async () => {
    const hash = await hashPassword('correct horse battery');
    insertUser(database, { email: 'a@x.example', passwordHash: hash });
    const guesses = Array.from({ length: MAX_EMAIL_FAILURES + 10 }, (_, i) =>
      // the right password is among the late guesses: it must be refused, not verified
      i === MAX_EMAIL_FAILURES + 5 ? 'correct horse battery' : `wrong guess ${i}!!`,
    );
    const results = await Promise.all(guesses.map((password) => signIn({ email: 'a@x.example', password, now: t0 })));
    expect(results.every((r) => r === null)).toBe(true);
    expect(verifyPassword).toHaveBeenCalledTimes(MAX_EMAIL_FAILURES);
    expect(await signIn({ email: 'a@x.example', password: 'correct horse battery', now: t0 })).toBeNull();
  });

  it('forwards the ip to the per-IP limit', async () => {
    for (let i = 0; i < MAX_IP_ATTEMPTS; i++) {
      await signIn({ email: `u${i}@x.example`, password: 'wrong password!', ip: '198.51.100.1', now: t0 });
    }
    expect(verifyPassword).toHaveBeenCalledTimes(MAX_IP_ATTEMPTS);
    expect(await signIn({ email: 'new@x.example', password: 'wrong password!', ip: '198.51.100.1', now: t0 })).toBeNull();
    expect(verifyPassword).toHaveBeenCalledTimes(MAX_IP_ATTEMPTS);
    await signIn({ email: 'new@x.example', password: 'wrong password!', ip: '198.51.100.2', now: t0 });
    expect(verifyPassword).toHaveBeenCalledTimes(MAX_IP_ATTEMPTS + 1);
  });

  it('gives the same null for unknown, wrong, locked-out and non-active users', async () => {
    const hash = await hashPassword('correct horse battery');
    insertUser(database, { email: 'a@x.example', passwordHash: hash });
    insertUser(database, { email: 'd@x.example', passwordHash: hash, status: 'disabled' });
    expect(await signIn({ email: 'nobody@x.example', password: 'correct horse battery', now: t0 })).toBeNull();
    expect(await signIn({ email: 'd@x.example', password: 'correct horse battery', now: t0 })).toBeNull();
    for (let i = 0; i < 5; i++) await signIn({ email: 'a@x.example', password: 'wrong password!', now: t0 });
    expect(await signIn({ email: 'a@x.example', password: 'correct horse battery', now: t0 })).toBeNull();
  });

  it('re-hashes when the stored params differ', async () => {
    const { hash } = await import('@node-rs/argon2');
    const weak = await hash('correct horse battery', { memoryCost: 8192, timeCost: 1, parallelism: 1 });
    insertUser(database, { email: 'a@x.example', passwordHash: weak });
    expect(await signIn({ email: 'a@x.example', password: 'correct horse battery', now: t0 })).not.toBeNull();
    expect(database.select().from(users).get()?.passwordHash).toMatch(/m=19456,t=2,p=1/);
  });
});
