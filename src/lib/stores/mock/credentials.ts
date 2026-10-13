import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { env } from '@/lib/env';
import type { AppleCredentials } from '@/lib/stores/apple/types';
import type { GoogleCredentials } from '@/lib/stores/google/types';

/**
 * Throwaway credentials for MOCK mode (store-adapter.md §5, security.md §2). They pass the same input checks as
 * real ones (UUID issuer, 10-char Key ID, an ES256-importable PKCS#8 .p8; a service-account JSON with an RSA key),
 * so the mock walk never needs a real key. Refused outside mock mode, so the generator is unreachable in live mode.
 */

export const MOCK_APPLE_KEY_ID = 'MOCK000001';
export const MOCK_GOOGLE_CLIENT_EMAIL = 'mock-sa@mock.iam.gserviceaccount.com';

export interface MockCredentialSet {
  apple: AppleCredentials;
  google: GoogleCredentials;
}

function assertMockMode(): void {
  if (env().STORE_MODE !== 'mock') throw new Error('Mock credentials are only available when STORE_MODE=mock');
}

export function mockAppleCredentials(): AppleCredentials {
  assertMockMode();
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    issuerId: randomUUID(),
    keyId: MOCK_APPLE_KEY_ID,
    p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

export function mockGoogleCredentials(): GoogleCredentials {
  assertMockMode();
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const serviceAccount = {
    type: 'service_account',
    project_id: 'store-manager-mock',
    private_key_id: randomUUID().replace(/-/g, ''),
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    client_email: MOCK_GOOGLE_CLIENT_EMAIL,
    client_id: '100000000000000000000',
    token_uri: 'https://oauth2.googleapis.com/token',
  };
  return { clientEmail: MOCK_GOOGLE_CLIENT_EMAIL, serviceAccountJson: JSON.stringify(serviceAccount, null, 2) };
}

/** A fresh set for both stores (the add-account form uses the half it needs). */
export function mockCredentials(): MockCredentialSet {
  return { apple: mockAppleCredentials(), google: mockGoogleCredentials() };
}
