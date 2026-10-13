import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseMasterKey } from '@/lib/env';
import {
  SecretKeyMismatch,
  accountSecretAad,
  decryptSecret,
  encryptSecret,
  envelopeMatchesKey,
  keyFingerprint,
  parseEnvelope,
} from './secretbox';

// Lets the known-answer test pin the IV that encryptSecret draws; null = the real randomBytes.
const fixed = vi.hoisted(() => ({ iv: null as Buffer | null }));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  const randomBytes = ((size: number) =>
    fixed.iv && size === fixed.iv.length ? Buffer.from(fixed.iv) : actual.randomBytes(size)) as typeof actual.randomBytes;
  return { ...actual, randomBytes };
});

afterEach(() => {
  fixed.iv = null;
});

const key = Buffer.alloc(32, 7);
const aad = accountSecretAad('acc-1');
const plain = '{"p8":"-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----"}';

function tamperPart(envelope: string, index: number): string {
  const parts = envelope.split(':');
  const buf = Buffer.from(parts[index] ?? '', 'base64url');
  buf[0] = (buf[0] ?? 0) ^ 0xff;
  parts[index] = buf.toString('base64url');
  return parts.join(':');
}

describe('secretbox', () => {
  it('roundtrips and uses a fresh IV each time', () => {
    const a = encryptSecret(plain, aad, key);
    const b = encryptSecret(plain, aad, key);
    expect(a).not.toBe(b);
    expect(decryptSecret(a, aad, key)).toBe(plain);
    expect(decryptSecret(b, aad, key)).toBe(plain);
  });

  it('defaults to the master key from env()', () => {
    expect(decryptSecret(encryptSecret(plain, aad), aad)).toBe(plain);
  });

  it('has the documented format', () => {
    const parts = parseEnvelope(encryptSecret(plain, aad, key));
    expect(parts.version).toBe('v1');
    expect(parts.keyFp).toBe(keyFingerprint(key));
    expect(parts.keyFp).toMatch(/^[0-9a-f]{8}$/);
    expect(parts.iv).toHaveLength(12);
    expect(parts.tag).toHaveLength(16);
    expect(encryptSecret(plain, aad, key).split(':')).toHaveLength(5);
  });

  /**
   * Known-answer vector, computed once outside this code from the security.md §1 spec. Every stored
   * store_accounts.secret_enc depends on these bytes: if this test fails, existing secrets become unreadable.
   * Never update the literals to make it pass; bump the envelope version instead.
   */
  describe('v1 known-answer vector', () => {
    const kaKey = Buffer.alloc(32, 7);
    const kaIv = Buffer.from('000102030405060708090a0b', 'hex');
    const kaAad = 'store_accounts:acc-1:secret';
    const kaPlain = '{"keyId":"ABC123DEFG"}';
    const kaEnvelope = 'v1:af74cfb1:AAECAwQFBgcICQoL:Y6OCFWRAvWtNkKTeoWleyaV58Mk6Hw:0c0hMv9w2ovE3yoLhb4x_w';

    it('pins the key fingerprint derivation', () => {
      expect(keyFingerprint(kaKey)).toBe('af74cfb1');
      expect(keyFingerprint(Buffer.alloc(32, 0))).toBe('5fcc1855');
    });

    it('pins the AAD string', () => {
      expect(accountSecretAad('acc-1')).toBe(kaAad);
    });

    it('decrypts the committed v1 envelope', () => {
      expect(decryptSecret(kaEnvelope, accountSecretAad('acc-1'), kaKey)).toBe(kaPlain);
      expect(envelopeMatchesKey(kaEnvelope, kaKey)).toBe(true);
    });

    it('encrypts to the exact v1 envelope for a fixed IV', () => {
      fixed.iv = kaIv;
      expect(encryptSecret(kaPlain, accountSecretAad('acc-1'), kaKey)).toBe(kaEnvelope);
    });
  });

  it('never contains the plaintext', () => {
    expect(encryptSecret(plain, aad, key)).not.toContain('PRIVATE');
  });

  it.each([2, 3, 4])('rejects a tampered part %i', (i) => {
    const env = encryptSecret(plain, aad, key);
    expect(() => decryptSecret(tamperPart(env, i), aad, key)).toThrow();
  });

  it('rejects a different AAD (secret copied to another row)', () => {
    const env = encryptSecret(plain, aad, key);
    expect(() => decryptSecret(env, accountSecretAad('acc-2'), key)).toThrow(/authentication/);
  });

  it('throws SecretKeyMismatch for a different key', () => {
    const env = encryptSecret(plain, aad, key);
    const other = randomBytes(32);
    expect(() => decryptSecret(env, aad, other)).toThrow(SecretKeyMismatch);
    expect(envelopeMatchesKey(env, other)).toBe(false);
    expect(envelopeMatchesKey(env, key)).toBe(true);
  });

  it('rejects malformed envelopes', () => {
    for (const bad of ['', 'v1:a:b:c', 'v2:abcdef01:AAAA:AAAA:AAAA', 'v1:zz:AAAA:AAAA:AAAA', 'v1:abcdef01:AA:AA:AA']) {
      expect(() => parseEnvelope(bad)).toThrow(/Invalid secret envelope/);
    }
    expect(envelopeMatchesKey('garbage', key)).toBe(false);
  });

  it('rejects keys that are not 32 bytes', () => {
    expect(() => encryptSecret(plain, aad, Buffer.alloc(16))).toThrow(/32 bytes/);
  });

  it('parses master keys as hex, base64 and base64url; rejects wrong lengths', () => {
    const raw = randomBytes(32);
    expect(parseMasterKey(raw.toString('hex')).equals(raw)).toBe(true);
    expect(parseMasterKey(raw.toString('base64')).equals(raw)).toBe(true);
    expect(parseMasterKey(raw.toString('base64url')).equals(raw)).toBe(true);
    expect(() => parseMasterKey(randomBytes(16).toString('hex'))).toThrow();
    expect(() => parseMasterKey('not a key!')).toThrow();
  });
});
