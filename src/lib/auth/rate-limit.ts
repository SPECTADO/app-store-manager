import { env } from '@/lib/env';
import { runtime } from '@/lib/runtime';

/**
 * In-memory fixed-window login limits (security.md §6). Counters live on runtime().rateLimits; a restart resets
 * them. The IP is trusted only when TRUST_PROXY=true: server actions cannot see the socket address, so without
 * it only the per-email limit applies.
 */

export const WINDOW_MS = 15 * 60 * 1000;
export const MAX_EMAIL_FAILURES = 5;
export const MAX_IP_ATTEMPTS = 30;
export const MAX_INVITE_IP_ATTEMPTS = 10;
const PRUNE_ABOVE = 5000;

type HeaderReader = { get(name: string): string | null };

/** First X-Forwarded-For hop, only when TRUST_PROXY=true; otherwise null. */
export function clientIp(headers: HeaderReader): string | null {
  if (!env().TRUST_PROXY) return null;
  const first = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return first ? first : null;
}

function live(key: string, now: number): number {
  const counters = runtime().rateLimits;
  const c = counters.get(key);
  if (!c) return 0;
  if (now - c.windowStart >= WINDOW_MS) {
    counters.delete(key);
    return 0;
  }
  return c.count;
}

function bump(key: string, now: number): void {
  const counters = runtime().rateLimits;
  if (counters.size > PRUNE_ABOVE) {
    for (const [k, c] of counters) if (now - c.windowStart >= WINDOW_MS) counters.delete(k);
  }
  const count = live(key, now);
  const existing = counters.get(key);
  counters.set(key, { count: count + 1, windowStart: existing?.windowStart ?? now });
}

const emailKey = (email: string) => `email:${email.trim().toLowerCase()}`;

/**
 * Call synchronously before verifying a password; false = refused (same generic error as a bad password).
 * An allowed attempt is counted against the email (and the IP window) right away, as if it had failed, because
 * the password check is async: counting only after it finishes would let a parallel burst of requests all pass
 * this check while the counter is still 0. A successful login clears the email counter (recordLoginSuccess), so
 * at most MAX_EMAIL_FAILURES unsuccessful attempts per email, in flight or finished, are allowed per window.
 */
export function beginLoginAttempt(email: string, ip: string | null, now: number = Date.now()): boolean {
  const key = emailKey(email);
  if (live(key, now) >= MAX_EMAIL_FAILURES) return false;
  if (ip && live(`ip:${ip}`, now) >= MAX_IP_ATTEMPTS) return false;
  bump(key, now);
  if (ip) bump(`ip:${ip}`, now);
  return true;
}

/** The password was right: forget the email's counted attempts (the IP window is not reset). */
export function recordLoginSuccess(email: string): void {
  runtime().rateLimits.delete(emailKey(email));
}

/** Invite acceptance: 10 per IP per window; skipped without a trusted IP. */
export function checkInviteAllowed(ip: string | null, now: number = Date.now()): boolean {
  if (!ip) return true;
  const key = `invite-ip:${ip}`;
  if (live(key, now) >= MAX_INVITE_IP_ATTEMPTS) return false;
  bump(key, now);
  return true;
}
