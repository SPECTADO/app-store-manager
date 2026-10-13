import { type AppDb, openDatabase } from '@/lib/db';
import { runMigrations } from '@/lib/db/migrate';
import { type Runtime, resetRuntime } from '@/lib/runtime';

/**
 * Fresh in-memory DB with the production pragmas and every migration applied, installed into a fresh runtime
 * (testing.md §1). Call in beforeEach; db() then returns this handle.
 */
export function createTestDb(init: Partial<Omit<Runtime, 'db'>> = {}): AppDb {
  const database = openDatabase(':memory:');
  runMigrations(database);
  resetRuntime({ ...init, db: database });
  return database;
}
