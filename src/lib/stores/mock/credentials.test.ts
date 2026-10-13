import { createPrivateKey } from 'node:crypto';
import { importPKCS8 } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { resetRuntime } from '@/lib/runtime';
import { MOCK_APPLE_KEY_ID, mockCredentials } from './credentials';

describe('mockCredentials (security.md §2)', () => {
  afterEach(() => {
    process.env.STORE_MODE = 'mock';
    resetRuntime();
  });

  it('makes a fresh Apple set that passes the add-account checks', async () => {
    const { apple } = mockCredentials();
    expect(apple.issuerId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(apple.keyId).toBe(MOCK_APPLE_KEY_ID);
    expect(apple.keyId).toMatch(/^[A-Z0-9]{10}$/);
    expect(apple.p8).toMatch(/^-----BEGIN PRIVATE KEY-----/);
    expect(Buffer.byteLength(apple.p8)).toBeLessThanOrEqual(4096);
    await expect(importPKCS8(apple.p8, 'ES256')).resolves.toBeDefined();
    expect(mockCredentials().apple.p8).not.toBe(apple.p8);
  });

  it('makes a Google service-account JSON with an RSA PKCS#8 key', () => {
    const { google } = mockCredentials();
    const sa = JSON.parse(google.serviceAccountJson) as Record<string, string>;
    expect(sa.type).toBe('service_account');
    expect(sa.client_email).toBe(google.clientEmail);
    expect(sa.client_email?.startsWith('bad@')).toBe(false);
    expect(createPrivateKey(sa.private_key ?? '').asymmetricKeyType).toBe('rsa');
    expect(Buffer.byteLength(google.serviceAccountJson)).toBeLessThanOrEqual(16 * 1024);
  });

  it('is unavailable in live mode', () => {
    process.env.STORE_MODE = 'live';
    resetRuntime();
    expect(() => mockCredentials()).toThrow(/only available when STORE_MODE=mock/);
  });
});
