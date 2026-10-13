import { createHash, randomBytes } from 'node:crypto';

/** 32 random bytes as base64url (43 chars). The raw token only ever lives in a cookie or an invite URL. */
export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

/** hex sha256 of a token: the only form stored in the DB, so lookups need no timing-safe compare. */
export function tokenId(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
