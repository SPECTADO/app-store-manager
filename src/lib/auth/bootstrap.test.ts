import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { users } from '@/db/schema';
import type { AppDb } from '@/lib/db';
import { resetRuntime } from '@/lib/runtime';
import { insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { bootstrapAdmin } from './bootstrap';
import { verifyPassword } from './password';

let database: AppDb;

function setEnv(email?: string, password?: string) {
  if (email) process.env.BOOTSTRAP_ADMIN_EMAIL = email;
  else delete process.env.BOOTSTRAP_ADMIN_EMAIL;
  if (password) process.env.BOOTSTRAP_ADMIN_PASSWORD = password;
  else delete process.env.BOOTSTRAP_ADMIN_PASSWORD;
  resetRuntime({ db: database });
}

beforeEach(() => {
  database = createTestDb();
});

afterEach(() => {
  delete process.env.BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.BOOTSTRAP_ADMIN_PASSWORD;
});

describe('bootstrapAdmin', () => {
  it('creates an active admin once when the table is empty', async () => {
    setEnv(' Root@Acme.example ', 'a-long-enough-password');
    expect(await bootstrapAdmin()).toBe('created');
    const row = database.select().from(users).get();
    expect(row).toMatchObject({ email: 'root@acme.example', role: 'admin', status: 'active' });
    expect(await verifyPassword(row?.passwordHash, 'a-long-enough-password')).toBe(true);
    expect(await bootstrapAdmin()).toBe('users_exist');
    expect(database.select().from(users).all()).toHaveLength(1);
  });

  it('ignores the env when users exist', async () => {
    insertMember(database);
    setEnv('root@acme.example', 'a-long-enough-password');
    expect(await bootstrapAdmin()).toBe('users_exist');
    expect(database.select().from(users).all()).toHaveLength(1);
  });

  it('rejects a short password or one equal to the email', async () => {
    setEnv('root@acme.example', 'short');
    expect(await bootstrapAdmin()).toBe('invalid_config');
    setEnv('root-admin@acme.example', 'root-admin@acme.example');
    expect(await bootstrapAdmin()).toBe('invalid_config');
    expect(database.select().from(users).all()).toHaveLength(0);
  });

  it('does nothing without configuration (no default credentials)', async () => {
    setEnv();
    expect(await bootstrapAdmin()).toBe('not_configured');
    setEnv('root@acme.example');
    expect(await bootstrapAdmin()).toBe('not_configured');
    expect(database.select().from(users).all()).toHaveLength(0);
  });
});
