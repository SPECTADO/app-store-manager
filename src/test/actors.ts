import { users } from '@/db/schema';
import type { AppDb } from '@/lib/db';
import type { Actor, Role, UserStatus } from '@/lib/domain/types';

/** Plain actors for service tests that do not need a users row. */
export const adminActor: Actor = { id: 'u-admin', email: 'admin@acme.example', role: 'admin' };
export const memberActor: Actor = { id: 'u-member', email: 'member@acme.example', role: 'member' };

export interface InsertUserOptions {
  email?: string;
  role?: Role;
  status?: UserStatus;
  name?: string;
  passwordHash?: string | null;
}

/** Inserts a users row (active by default) and returns its Actor. */
export function insertUser(database: AppDb, opts: InsertUserOptions = {}): Actor {
  const role = opts.role ?? 'member';
  const email = (opts.email ?? `${role}-${crypto.randomUUID().slice(0, 8)}@acme.example`).toLowerCase();
  const row = database
    .insert(users)
    .values({
      email,
      role,
      status: opts.status ?? 'active',
      name: opts.name ?? '',
      passwordHash: opts.passwordHash ?? null,
    })
    .returning({ id: users.id, email: users.email, role: users.role })
    .get();
  return row;
}

export const insertAdmin = (database: AppDb, opts: Omit<InsertUserOptions, 'role'> = {}) =>
  insertUser(database, { ...opts, role: 'admin' });
export const insertMember = (database: AppDb, opts: Omit<InsertUserOptions, 'role'> = {}) =>
  insertUser(database, { ...opts, role: 'member' });
