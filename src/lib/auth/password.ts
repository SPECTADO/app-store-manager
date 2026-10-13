import { hash, verify } from '@node-rs/argon2';
import { z } from 'zod';

/** Argon2id with the @node-rs/argon2 defaults (security.md §3). Stored as a PHC string. */
export const ARGON2_PARAMS = { m: 19456, t: 2, p: 1 } as const;

/** Valid PHC hash of a throwaway password: verified for unknown emails so response time does not leak existence. */
const DUMMY_HASH = '$argon2id$v=19$m=19456,t=2,p=1$B4vx9JZam12pkO/JB/QX/A$hjnjkvAxX7q44SreRRXRe8OKAgXkYlxeuh5PGx9RtDs';

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 256;

/** 12–256 chars, not equal to the email (case-insensitive). Returns an error message or null. */
export function validatePassword(password: string, email?: string): string | null {
  if (password.length < PASSWORD_MIN) return `Password must be at least ${PASSWORD_MIN} characters`;
  if (password.length > PASSWORD_MAX) return `Password must be at most ${PASSWORD_MAX} characters`;
  if (email && password.trim().toLowerCase() === email.trim().toLowerCase()) {
    return 'Password must not be the same as the email address';
  }
  return null;
}

/** zod field for a new password; pass the email to add the not-equal-to-email rule. */
export function passwordSchema(email?: string) {
  return z.string().superRefine((value, ctx) => {
    const message = validatePassword(value, email);
    if (message) ctx.addIssue({ code: 'custom', message });
  });
}

export function hashPassword(password: string): Promise<string> {
  return hash(password);
}

/** False for a missing hash (unknown or not yet activated user) after burning the same verify time. */
export async function verifyPassword(storedHash: string | null | undefined, password: string): Promise<boolean> {
  if (!storedHash) {
    await verify(DUMMY_HASH, password).catch(() => false);
    return false;
  }
  try {
    return await verify(storedHash, password);
  } catch {
    return false;
  }
}

/** True when the stored PHC string is not Argon2id with the current default parameters. */
export function needsRehash(storedHash: string): boolean {
  const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(storedHash);
  if (!m) return true;
  return (
    Number(m[1]) !== ARGON2_PARAMS.m || Number(m[2]) !== ARGON2_PARAMS.t || Number(m[3]) !== ARGON2_PARAMS.p
  );
}
