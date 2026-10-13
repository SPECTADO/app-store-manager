import path from 'node:path';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { type AppDb, db } from '@/lib/db';

/** drizzle/ next to the app (the Dockerfile copies it next to server.js). */
export function migrationsFolder(): string {
  return path.join(process.cwd(), 'drizzle');
}

/** Applies pending SQL migrations (forward-only, db-schema.md §5). */
export function runMigrations(database: AppDb = db(), folder: string = migrationsFolder()): void {
  migrate(database, { migrationsFolder: folder });
}

/**
 * Number of migrations not yet applied, using drizzle's own rule (folderMillis newer than the last applied
 * created_at). boot() takes a VACUUM INTO backup when this is > 0 on an existing DB.
 */
export function pendingMigrationCount(database: AppDb = db(), folder: string = migrationsFolder()): number {
  const files = readMigrationFiles({ migrationsFolder: folder });
  const sqlite = database.$client;
  const table = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get();
  if (!table) return files.length;
  const last = sqlite.prepare('SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1').get() as
    | { created_at: number | string }
    | undefined;
  const lastMillis = last ? Number(last.created_at) : -Infinity;
  return files.filter((m) => m.folderMillis > lastMillis).length;
}
