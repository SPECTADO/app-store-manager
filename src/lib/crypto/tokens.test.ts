import { describe, expect, it } from 'vitest';
import { randomToken, tokenId } from './tokens';

describe('tokens', () => {
  it('randomToken is 43 chars of base64url', () => {
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('tokenId is a stable sha256 hex', () => {
    expect(tokenId('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(tokenId('abc')).toBe(tokenId('abc'));
    expect(tokenId('abd')).not.toBe(tokenId('abc'));
  });

  it('is unique over 10k tokens', () => {
    const set = new Set(Array.from({ length: 10_000 }, () => randomToken()));
    expect(set.size).toBe(10_000);
  });
});
