import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { env } from '@/lib/env';

/**
 * AES-256-GCM secret envelope (security.md §1):
 *   v1:<keyFp>:<iv 12 B>:<ciphertext>:<tag 16 B>   (all parts base64url), AAD = `store_accounts:<accountId>:secret`.
 * The key defaults to env().STORE_MANAGER_MASTER_KEY; tests pass one explicitly.
 */

/** Thrown when the envelope was written with a different master key (keyFp mismatch). */
export class SecretKeyMismatch extends Error {
  constructor(message = 'Secret was encrypted with a different master key') {
    super(message);
    this.name = 'SecretKeyMismatch';
  }
}

export interface SecretEnvelopeParts {
  version: 'v1';
  keyFp: string;
  iv: Buffer;
  ciphertext: Buffer;
  tag: Buffer;
}

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const B64URL = /^[A-Za-z0-9_-]*$/;

/** AAD for a store account secret. */
export function accountSecretAad(accountId: string): string {
  return `store_accounts:${accountId}:secret`;
}

function checkKey(key: Buffer): Buffer {
  if (key.length !== KEY_BYTES) throw new Error('Master key must be 32 bytes');
  return key;
}

/** hex(sha256("store-manager/key-fp/v1" ‖ key))[0..8] */
export function keyFingerprint(key: Buffer): string {
  return createHash('sha256').update('store-manager/key-fp/v1').update(key).digest('hex').slice(0, 8);
}

export function encryptSecret(plaintext: string, aad: string, key: Buffer = env().STORE_MANAGER_MASTER_KEY): string {
  checkKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', keyFingerprint(key), ...[iv, ciphertext, tag].map((b) => b.toString('base64url'))].join(':');
}

export function parseEnvelope(envelope: string): SecretEnvelopeParts {
  const parts = envelope.split(':');
  const [version, keyFp, iv, ciphertext, tag] = parts;
  if (
    parts.length !== 5 ||
    version !== 'v1' ||
    keyFp === undefined ||
    !/^[0-9a-f]{8}$/.test(keyFp) ||
    iv === undefined ||
    ciphertext === undefined ||
    tag === undefined ||
    ![iv, ciphertext, tag].every((p) => B64URL.test(p))
  ) {
    throw new Error('Invalid secret envelope');
  }
  const parsed = {
    version: 'v1' as const,
    keyFp,
    iv: Buffer.from(iv, 'base64url'),
    ciphertext: Buffer.from(ciphertext, 'base64url'),
    tag: Buffer.from(tag, 'base64url'),
  };
  if (parsed.iv.length !== IV_BYTES || parsed.tag.length !== TAG_BYTES) throw new Error('Invalid secret envelope');
  return parsed;
}

/** Only src/lib/stores/registry.ts may call this (ARCHITECTURE.md §4). */
export function decryptSecret(envelope: string, aad: string, key: Buffer = env().STORE_MANAGER_MASTER_KEY): string {
  checkKey(key);
  const parts = parseEnvelope(envelope);
  if (parts.keyFp !== keyFingerprint(key)) throw new SecretKeyMismatch();
  const decipher = createDecipheriv('aes-256-gcm', key, parts.iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(parts.tag);
  try {
    return Buffer.concat([decipher.update(parts.ciphertext), decipher.final()]).toString('utf8');
  } catch {
    // Deliberately generic: node's message adds nothing and must not hint at which part failed.
    throw new Error('Secret failed authentication (tampered data or wrong account)');
  }
}

/** True when the envelope's keyFp matches the current master key (health page counts mismatches). */
export function envelopeMatchesKey(envelope: string, key: Buffer = env().STORE_MANAGER_MASTER_KEY): boolean {
  try {
    return parseEnvelope(envelope).keyFp === keyFingerprint(checkKey(key));
  } catch {
    return false;
  }
}
