import { hash } from '@node-rs/argon2';
import { describe, expect, it } from 'vitest';
import { hashPassword, needsRehash, validatePassword, verifyPassword } from './password';

describe('password', () => {
  it('hashes with Argon2id defaults and verifies', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(h, 'correct horse battery')).toBe(true);
    expect(await verifyPassword(h, 'wrong password here')).toBe(false);
    expect(needsRehash(h)).toBe(false);
  });

  it('uses the dummy-hash path for a missing hash and returns false', async () => {
    expect(await verifyPassword(null, 'whatever-password')).toBe(false);
    expect(await verifyPassword(undefined, 'whatever-password')).toBe(false);
  });

  it('returns false for a malformed stored hash', async () => {
    expect(await verifyPassword('not-a-hash', 'whatever-password')).toBe(false);
  });

  it('flags hashes with other params for re-hash', async () => {
    const weak = await hash('correct horse battery', { memoryCost: 8192, timeCost: 1, parallelism: 1 });
    expect(await verifyPassword(weak, 'correct horse battery')).toBe(true);
    expect(needsRehash(weak)).toBe(true);
    expect(needsRehash('garbage')).toBe(true);
  });

  it('validates length and email equality', () => {
    expect(validatePassword('short', undefined)).toMatch(/at least 12/);
    expect(validatePassword('x'.repeat(257))).toMatch(/at most 256/);
    expect(validatePassword('x'.repeat(256))).toBeNull();
    expect(validatePassword('Admin@Acme.example', 'admin@acme.example')).toMatch(/email/);
    expect(validatePassword('a-long-enough-password', 'admin@acme.example')).toBeNull();
  });
});
