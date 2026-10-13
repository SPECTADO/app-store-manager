import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '@/db/schema';
import { env } from '@/lib/env';
import { type AppDb, runtime } from '@/lib/runtime';

export type { AppDb } from '@/lib/runtime';
export { schema };

/** Opens a SQLite file (or ':memory:') with the pragmas of db-schema.md §4. Does not migrate. */
export function openDatabase(file: string): AppDb {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const sqlite = new Database(file);
  if (file !== ':memory:') sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('synchronous = NORMAL');
  return drizzle(sqlite, { schema });
}

/** The process-wide DB handle, shared by the scheduler bundle and route code via the runtime object. */
export function db(): AppDb {
  const rt = runtime();
  rt.db ??= openDatabase(env().DATABASE_PATH);
  return rt.db;
}

/** Closes the handle (SIGTERM); the next db() call reopens. */
export function closeDb(): void {
  const rt = runtime();
  if (!rt.db) return;
  rt.db.$client.close();
  rt.db = null;
}
