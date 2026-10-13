import { describe, expect, it } from 'vitest';
import { REDACTED, createLogger, redact } from './log';

describe('redact', () => {
  it('redacts by key regex, nested and inside arrays', () => {
    const out = redact({
      user: 'a',
      password: 'x',
      nested: { private_key: 'k', privateKey: 'k', p8: 'k', list: [{ accessToken: 't' }, { ok: 1 }] },
      Authorization: 'Bearer x',
      sessionId: 's',
      clientSecret: 'c',
      cookie: 'c',
    });
    expect(out).toEqual({
      user: 'a',
      password: REDACTED,
      nested: { private_key: REDACTED, privateKey: REDACTED, p8: REDACTED, list: [{ accessToken: REDACTED }, { ok: 1 }] },
      Authorization: REDACTED,
      sessionId: REDACTED,
      clientSecret: REDACTED,
      cookie: REDACTED,
    });
  });

  it('redacts by value pattern: PEM, JWT, Google access token', () => {
    const out = redact({
      a: '-----BEGIN PRIVATE KEY-----\nMIGT...',
      b: 'Bearer eyJhbGciOiJFUzI1NiJ9.eyJpc3MiOiJ4In0.sig',
      c: 'ya29.a0AfH6SMB',
      d: ['fine', 'eyJx.eyJy.'],
      e: 'plain text',
    });
    expect(out).toEqual({ a: REDACTED, b: REDACTED, c: REDACTED, d: ['fine', REDACTED], e: 'plain text' });
  });

  it('never throws on cycles and keeps shared (non-cyclic) references', () => {
    const a: Record<string, unknown> = { name: 'a' };
    a.self = a;
    const shared = { v: 1 };
    expect(redact(a)).toEqual({ name: 'a', self: '[circular]' });
    expect(redact({ x: shared, y: shared })).toEqual({ x: { v: 1 }, y: { v: 1 } });
  });

  it('serializes errors with redacted message and stack', () => {
    const err = new Error('failed with eyJa.eyJb.c');
    const out = redact({ error: err }) as { error: { name: string; message: string } };
    expect(out.error.name).toBe('Error');
    expect(out.error.message).toBe(REDACTED);
  });
});

describe('logger', () => {
  it('writes one redacted JSON line per call and respects LOG_LEVEL', () => {
    const lines: string[] = [];
    const prev = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = 'info';
    try {
      const logger = createLogger((l) => lines.push(l), { component: 'test' });
      logger.debug('hidden');
      logger.info('hello', { token: 'abc', n: 1 });
      expect(lines).toHaveLength(1);
      const rec = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
      expect(rec).toMatchObject({ level: 'info', msg: 'hello', component: 'test', token: REDACTED, n: 1 });
    } finally {
      process.env.LOG_LEVEL = prev;
    }
  });
});
