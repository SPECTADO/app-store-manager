import { count } from 'drizzle-orm';
import { users } from '@/db/schema';
import { hashPassword } from '@/lib/auth/password';
import { db } from '@/lib/db';
import { env } from '@/lib/env';
import { log } from '@/lib/log';

/** Bootstrap admin (security.md §7), called from boot() after migrations. */

export type BootstrapResult = 'created' | 'users_exist' | 'not_configured' | 'invalid_config';

export async function bootstrapAdmin(now: number = Date.now()): Promise<BootstrapResult> {
  const { BOOTSTRAP_ADMIN_EMAIL: email, BOOTSTRAP_ADMIN_PASSWORD: password } = env();
  const existing = db().select({ n: count() }).from(users).get()?.n ?? 0;
  if (existing > 0) {
    if (password) log.info('users exist; BOOTSTRAP_ADMIN_* is ignored (consider removing the password from the environment)');
    return 'users_exist';
  }
  if (!email || !password) {
    log.warn('no users and no BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD set; nobody can sign in');
    return 'not_configured';
  }
  if (password.length < 12) {
    log.warn('BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters; no admin created');
    return 'invalid_config';
  }
  const normalized = email.trim().toLowerCase();
  if (password.trim().toLowerCase() === normalized) {
    log.warn('BOOTSTRAP_ADMIN_PASSWORD must not equal the email; no admin created');
    return 'invalid_config';
  }
  const passwordHash = await hashPassword(password);
  db()
    .insert(users)
    .values({
      email: normalized,
      role: 'admin',
      status: 'active',
      passwordHash,
      passwordChangedAt: new Date(now),
    })
    .run();
  log.info(`bootstrap admin created ${normalized}`);
  return 'created';
}
