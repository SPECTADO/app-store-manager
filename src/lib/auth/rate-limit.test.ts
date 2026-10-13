import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetRuntime } from '@/lib/runtime';
import {
  MAX_EMAIL_FAILURES,
  WINDOW_MS,
  beginLoginAttempt,
  checkInviteAllowed,
  clientIp,
  recordLoginSuccess,
} from './rate-limit';

const headers = (xff?: string) => ({ get: (n: string) => (n === 'x-forwarded-for' && xff ? xff : null) });

afterEach(() => {
  delete process.env.TRUST_PROXY;
  vi.useRealTimers();
});

describe('rate limit', () => {
  const t0 = 1_000_000;

  it('locks an email after 5 attempts that did not succeed', () => {
    for (let i = 0; i < 5; i++) expect(beginLoginAttempt('A@x.example', null, t0)).toBe(true);
    expect(beginLoginAttempt('a@x.example', null, t0 + 1000)).toBe(false);
    expect(beginLoginAttempt('other@x.example', null, t0)).toBe(true);
  });

  it('counts an attempt when it begins, so a parallel burst is capped before any result is known', () => {
    const allowed = Array.from({ length: 50 }, () => beginLoginAttempt('a@x.example', null, t0)).filter(Boolean);
    expect(allowed).toHaveLength(MAX_EMAIL_FAILURES);
  });

  it('does not count refused attempts', () => {
    for (let i = 0; i < 5; i++) beginLoginAttempt('a@x.example', null, t0);
    for (let i = 0; i < 20; i++) expect(beginLoginAttempt('a@x.example', null, t0)).toBe(false);
    expect(beginLoginAttempt('a@x.example', null, t0 + WINDOW_MS)).toBe(true);
  });

  it('resets after the window', () => {
    for (let i = 0; i < 5; i++) beginLoginAttempt('a@x.example', null, t0);
    expect(beginLoginAttempt('a@x.example', null, t0 + WINDOW_MS - 1)).toBe(false);
    expect(beginLoginAttempt('a@x.example', null, t0 + WINDOW_MS)).toBe(true);
  });

  it('works with fake timers via the default clock', () => {
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    for (let i = 0; i < 5; i++) beginLoginAttempt('a@x.example', null);
    expect(beginLoginAttempt('a@x.example', null)).toBe(false);
    vi.setSystemTime(t0 + WINDOW_MS + 1);
    expect(beginLoginAttempt('a@x.example', null)).toBe(true);
  });

  it('success clears the email counter', () => {
    for (let i = 0; i < 4; i++) beginLoginAttempt('a@x.example', null, t0);
    recordLoginSuccess('a@x.example');
    for (let i = 0; i < 4; i++) beginLoginAttempt('a@x.example', null, t0);
    expect(beginLoginAttempt('a@x.example', null, t0)).toBe(true);
    expect(beginLoginAttempt('a@x.example', null, t0)).toBe(false);
  });

  it('limits an IP to 30 attempts, success or failure', () => {
    for (let i = 0; i < 30; i++) {
      expect(beginLoginAttempt(`u${i}@x.example`, '1.2.3.4', t0)).toBe(true);
      if (i % 2) recordLoginSuccess(`u${i}@x.example`);
    }
    expect(beginLoginAttempt('new@x.example', '1.2.3.4', t0)).toBe(false);
    expect(beginLoginAttempt('new@x.example', '5.6.7.8', t0)).toBe(true);
  });

  it('a refused IP attempt does not count against the email', () => {
    for (let i = 0; i < 30; i++) beginLoginAttempt(`u${i}@x.example`, '1.2.3.4', t0);
    for (let i = 0; i < 10; i++) expect(beginLoginAttempt('victim@x.example', '1.2.3.4', t0)).toBe(false);
    expect(beginLoginAttempt('victim@x.example', null, t0)).toBe(true);
  });

  it('limits invite acceptance to 10 per IP and skips a null IP', () => {
    for (let i = 0; i < 10; i++) expect(checkInviteAllowed('1.2.3.4', t0)).toBe(true);
    expect(checkInviteAllowed('1.2.3.4', t0)).toBe(false);
    for (let i = 0; i < 50; i++) expect(checkInviteAllowed(null, t0)).toBe(true);
  });

  it('uses X-Forwarded-For only with TRUST_PROXY=true', () => {
    expect(clientIp(headers('9.9.9.9, 10.0.0.1'))).toBeNull();
    process.env.TRUST_PROXY = 'true';
    resetRuntime();
    expect(clientIp(headers('9.9.9.9, 10.0.0.1'))).toBe('9.9.9.9');
    expect(clientIp(headers())).toBeNull();
  });

  it('keeps counters on the runtime object', () => {
    beginLoginAttempt('a@x.example', null, t0);
    resetRuntime();
    for (let i = 0; i < 4; i++) beginLoginAttempt('a@x.example', null, t0);
    expect(beginLoginAttempt('a@x.example', null, t0)).toBe(true);
  });
});
