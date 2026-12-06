# Database schema

Status: built 2026-10-13 (design of 2026-10-12; see "As built" at the end for deviations). SQLite via better-sqlite3 13 + drizzle-orm 0.45.3 (ADR-0001). Eight tables.
Builds, channels and releases are **not** tables: they live in the snapshot JSON (ADR-0005, ADR-0012), so a
store-side change never needs a migration. Timestamps are `integer` ms (`mode: 'timestamp_ms'`). IDs are
`crypto.randomUUID()` except for hash-keyed rows.

## 1. `src/db/schema.ts`
```ts
import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { StoreSnapshot, SnapshotError, AccountHealth, AuditAction } from '@/lib/domain/types';

const uuid = () => text('id').primaryKey().$defaultFn(() => crypto.randomUUID());
const ts = (name: string) => integer(name, { mode: 'timestamp_ms' });
const created = () => ts('created_at').notNull().$defaultFn(() => new Date());
const updated = () => ts('updated_at').notNull().$defaultFn(() => new Date()).$onUpdateFn(() => new Date());

export const users = sqliteTable('users', {
  id: uuid(),
  email: text('email').notNull(),                                   // trimmed + lowercased
  name: text('name').notNull().default(''),
  role: text('role', { enum: ['admin', 'member'] }).notNull(),      // read on every request (security.md §3)
  status: text('status', { enum: ['invited', 'active', 'disabled'] }).notNull().default('invited'),
  passwordHash: text('password_hash'),                               // Argon2id PHC string; null until invite accepted
  passwordChangedAt: ts('password_changed_at'),
  totpSecretEnc: text('totp_secret_enc'),                            // reserved (TOTP later); envelope format
  lastLoginAt: ts('last_login_at'),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [uniqueIndex('users_email_uq').on(t.email)]);

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),                                       // hex sha256(token); the token is never stored
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: created(),
  lastSeenAt: ts('last_seen_at').notNull(),
  expiresAt: ts('expires_at').notNull(),                             // sliding idle expiry (7 d)
  absoluteExpiresAt: ts('absolute_expires_at').notNull(),            // hard cap (30 d)
  mfaVerifiedAt: ts('mfa_verified_at'),                              // reserved (TOTP later)
  ip: text('ip'),                                                    // only when TRUST_PROXY=true, else null
  userAgent: text('user_agent'),                                     // truncated to 200 chars
}, (t) => [index('sessions_user_idx').on(t.userId), index('sessions_expires_idx').on(t.expiresAt)]);

export const invites = sqliteTable('invites', {
  id: text('id').primaryKey(),                                       // hex sha256(token)
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdById: text('created_by_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: created(),
  expiresAt: ts('expires_at').notNull(),                             // 72 h
  usedAt: ts('used_at'),
}, (t) => [index('invites_user_idx').on(t.userId)]);

export const storeAccounts = sqliteTable('store_accounts', {
  id: uuid(),
  store: text('store', { enum: ['apple', 'google'] }).notNull(),
  label: text('label').notNull(),
  keyIdentity: text('key_identity').notNull(),                       // Apple Key ID | Google client_email
  issuerId: text('issuer_id'),                                       // Apple Issuer ID; null for Google
  secretEnc: text('secret_enc').notNull(),                           // 'v1:<keyFp>:<iv>:<ct>:<tag>' (security.md §1)
  secretUpdatedAt: ts('secret_updated_at').notNull(),                // also keys the in-memory token/JWT cache
  health: text('health', { mode: 'json' }).$type<AccountHealth>().notNull().$defaultFn(() => ({})),
  createdById: text('created_by_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [
  uniqueIndex('store_accounts_identity_uq').on(t.store, t.keyIdentity),
  uniqueIndex('store_accounts_label_uq').on(t.label),
]);

export const products = sqliteTable('products', {
  id: uuid(),
  name: text('name').notNull(),
  createdAt: created(),
  updatedAt: updated(),
}, (t) => [uniqueIndex('products_name_uq').on(t.name)]);

/** AppleApp (store='apple') and GoogleApp (store='google'). A row exists only while linked to a product. */
export const storeApps = sqliteTable('store_apps', {
  id: uuid(),
  productId: text('product_id').notNull().references(() => products.id, { onDelete: 'cascade' }),
  storeAccountId: text('store_account_id').notNull().references(() => storeAccounts.id, { onDelete: 'restrict' }),
  store: text('store', { enum: ['apple', 'google'] }).notNull(),     // must equal the account's store (service check)
  storeRef: text('store_ref').notNull(),                             // ASC app id | Play package name
  bundleId: text('bundle_id'),                                       // Apple only
  name: text('name').notNull(),                                      // ASC app name | user label for Play
  managedPublishing: text('managed_publishing', { enum: ['unknown', 'on', 'off'] }).notNull().default('unknown'),
  createdAt: created(),
}, (t) => [
  uniqueIndex('store_apps_product_store_uq').on(t.productId, t.store),   // 0..1 per store per product
  uniqueIndex('store_apps_account_ref_uq').on(t.storeAccountId, t.storeRef),
  index('store_apps_account_idx').on(t.storeAccountId),
]);

export const snapshots = sqliteTable('snapshots', {
  storeAppId: text('store_app_id').primaryKey().references(() => storeApps.id, { onDelete: 'cascade' }),
  schemaVersion: integer('schema_version').notNull(),                // StoreSnapshot.schema; older rows are reclassified at boot
  status: text('status', { enum: ['ok', 'error'] }).notNull(),
  dataFetchedAt: ts('data_fetched_at'),                              // age of `data` ("last synced")
  attemptedAt: ts('attempted_at').notNull(),                         // last attempt, ok or not
  durationMs: integer('duration_ms').notNull().default(0),
  error: text('error', { mode: 'json' }).$type<SnapshotError | null>(),
  data: text('data', { mode: 'json' }).$type<StoreSnapshot | null>(),
  attention: integer('attention').notNull().default(0),              // needs_action + rejected; dashboard sort
});

export const auditLog = sqliteTable('audit_log', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  at: ts('at').notNull(),                                            // written BEFORE the store call (outcome 'pending')
  finishedAt: ts('finished_at'),
  userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
  userEmail: text('user_email').notNull(),                           // denormalized: survives user deletion
  action: text('action').$type<AuditAction>().notNull(),
  store: text('store', { enum: ['apple', 'google'] }),
  productId: text('product_id').references(() => products.id, { onDelete: 'set null' }),
  storeAppId: text('store_app_id').references(() => storeApps.id, { onDelete: 'set null' }),
  storeAccountId: text('store_account_id').references(() => storeAccounts.id, { onDelete: 'set null' }),
  target: text('target').notNull(),                                  // human: "Acme Tickets · TestFlight 'Beta' ← 3.3.0 (415)"
  params: text('params', { mode: 'json' }).$type<Record<string, unknown>>().notNull().$defaultFn(() => ({})),
  outcome: text('outcome', { enum: ['pending', 'ok', 'error'] }).notNull(),
  errorKind: text('error_kind'),                                     // StoreErrorKind | 'guard' | 'internal' | 'interrupted'
  errorCode: text('error_code'),
  errorMessage: text('error_message'),                               // store detail(s), redacted, max 4 KB
  progress: text('progress', { mode: 'json' }).$type<Record<string, unknown> | null>(),
  durationMs: integer('duration_ms'),
}, (t) => [
  index('audit_at_idx').on(t.at),
  index('audit_product_at_idx').on(t.productId, t.at),
  index('audit_user_at_idx').on(t.userId, t.at),
  index('audit_action_idx').on(t.action),
  index('audit_outcome_idx').on(t.outcome),
]);
```

## 2. JSON column types (`src/lib/domain/types.ts`)
```ts
interface AccountHealth { lastOkAt?: number; lastError?: StoreErrorJson & { at: number };
  rateLimit?: { limit: number; remaining: number; at: number } /* Apple */; deferredUntil?: number /* Apple */ }
interface SnapshotError extends StoreErrorJson { at: number }
// StoreSnapshot: see sync.md §4.
type AuditAction =
  | 'user.invite' | 'user.reinvite' | 'user.role_change' | 'user.disable' | 'user.enable' | 'user.sessions_revoke'
  | 'account.create' | 'account.secret_replace' | 'account.rename' | 'account.delete'
  | 'product.create' | 'product.rename' | 'product.delete' | 'product.link_app' | 'product.unlink_app'
  | 'app.managed_publishing_set'
  | 'apple.tf.build_add' | 'apple.tf.build_remove' | 'apple.tf.beta_review_submit' | 'apple.tf.encryption_declare'
  | 'apple.tf.tester_add' | 'apple.tf.tester_remove'
  | 'apple.release.draft_save' | 'apple.release.submit' | 'apple.release.cancel_review'
  | 'apple.release.resubmit' | 'apple.release.item_remove' | 'apple.release.release' | 'apple.release.phased_set'
  | 'google.track.promote' | 'google.release.submit' | 'google.release.rollout'
  | 'mock.advance_review';
```
Every `AuditAction` has a params allow-list in `src/lib/audit/params.ts` (ids, version strings, versionCodes,
track names, fractions, op names, `superseded` labels). Keys outside the list are dropped, and the remaining
values still pass the log redactor (security.md §8). Tester emails go into `target`, never into `params`.

## 3. Integrity rules not expressible in SQLite DDL (enforced in services, unit-tested)
- `store_apps.store` equals the `store_accounts.store` of its account.
- `store_apps.bundle_id` is non-null iff Apple; `managed_publishing` is ignored for Apple.
- The last active admin cannot be demoted, disabled or deleted. Admins cannot disable themselves.
- Deleting an account is refused while `store_apps` reference it (FK `restrict` is the backstop).
- `snapshots.data` is replaced atomically; on error only `status, attemptedAt, error, durationMs` change.
- `audit_log` rows are only inserted (`pending`) and finalized once (`ok`/`error`); nothing else updates or deletes them.

## 4. Connection (`src/lib/db/index.ts`)
```ts
export function db() {
  const rt = runtime();                                   // globalThis.__sm (ARCHITECTURE.md §4)
  if (!rt.db) {
    const sqlite = new Database(env.DATABASE_PATH);
    sqlite.pragma('journal_mode = WAL'); sqlite.pragma('foreign_keys = ON');
    sqlite.pragma('busy_timeout = 5000'); sqlite.pragma('synchronous = NORMAL');
    rt.db = drizzle(sqlite, { schema });
  }
  return rt.db;
}
```
The handle lives on the runtime object, so the scheduler (bundled with `instrumentation.ts`) and the route code
share one connection. Tests: `createTestDb()` = `new Database(':memory:')` + the same pragmas + `runMigrations()`,
installed into a fresh runtime via `resetRuntime({ db })`.
`next.config.ts`: `serverExternalPackages: ['better-sqlite3', '@node-rs/argon2']` (already in the scaffold).

## 5. Migrations
- Authoring: edit `src/db/schema.ts`, then `pnpm db:generate` (`drizzle-kit generate`; `drizzle.config.ts`
  `{ out: './drizzle', schema: './src/db/schema.ts', dialect: 'sqlite', dbCredentials: { url: './data/dev.db' } }`).
  The generated SQL and `drizzle/meta/*` are committed and reviewed. `drizzle-kit push` is never used.
- Applying: programmatically at boot, `runMigrations()` = `migrate(db(), { migrationsFolder })` from
  `drizzle-orm/better-sqlite3/migrator` (import path UNCONFIRMED in the docs; F0 verifies it and records the
  result in its hand-off). It is called in `boot()` before bootstrap and the scheduler.
  `migrationsFolder` = `path.join(process.cwd(), 'drizzle')`; the Dockerfile copies `drizzle/` next to `server.js`.
- Forward-only. No down migrations. Destructive changes ship as a new table + copy + drop in one migration.
- Upgrade safety: on boot, if migrations are pending, first `VACUUM INTO '<dir of DATABASE_PATH>/backup-<ts>.db'`
  (keep the last 3). README documents restore: stop the container, copy the file back.
- Snapshot JSON shape changes do **not** need SQL migrations. Bump `StoreSnapshot.schema`. At boot, after
  migrations, `reclassifyAll()` (`src/lib/sync/reclassify-all.ts`, FS) rewrites every row with an older `schemaVersion` by re-deriving `entries`,
  `stage` and `attention` from its stored normalized state (no store calls). A row whose normalized state cannot
  be read by the current code keeps its data, gets `status='error'` with kind `internal` "snapshot format
  changed, waiting for next sync", and the next sync rewrites it. The dashboard is never blank after an upgrade.
- Boot also sweeps interrupted audit rows: every `audit_log` row still `pending` from a previous process becomes
  `outcome='error'`, `errorKind='interrupted'`, message "Process stopped during the store call: verify the state
  in the store". Its `progress` is kept.
- Housekeeping (daily 03:15 job): delete sessions past `expiresAt`/`absoluteExpiresAt` and invites expired more
  than 7 days ago, then `PRAGMA wal_checkpoint(TRUNCATE)`. The audit log is never pruned in v1.

## 6. As built (WP8 reconciliation, 2026-10-13)
- `openDatabase(':memory:')` skips the WAL pragma (WAL does not apply to in-memory DBs); the other pragmas match §4.
  `src/lib/db/migrate.ts` also exports `pendingMigrationCount()` and `migrationsFolder()` for the backup step.
  The migrator import is `drizzle-orm/better-sqlite3/migrator` (verified by F0).
- Backup before migrating: `VACUUM INTO <dir of DATABASE_PATH>/backup-<UTC ts>.db`, newest 3 kept, skipped for a
  fresh DB and `:memory:` (`backupIfPending()` in `src/lib/boot.ts`).
- `reclassifyAll(now?)` returns `{ rewritten, failed }`. Rows with an older `schemaVersion` and null data are
  skipped. A failed row keeps its older `schemaVersion` (retried at the next boot unless a sync rewrites it) and
  gets `status='error'`, kind `internal`. `SnapshotError.kind` is the `StoreErrorKind` union without `internal`,
  so the code casts through `unknown`; adding `internal` to the union would remove the cast.
- `store_accounts.health.lastError` is written only for `auth`, `permission` and `rate_limited` errors, and is
  cleared by the next ok sync only when it was `auth` or `permission` (sync.md §7 table).
- `audit_log` rows for `account.create` have `storeAccountId = null` (the account row does not exist yet when the
  pending row is inserted; the FK would fail); `params.keyIdentity` identifies the account.
- The health page's master-key check reads only `substr(secret_enc, 1, 11)` (`v1:<keyFp>:`), never the secret.

## 7. Usage stats (v1.1, 2026-10-13; full spec in [stats.md](stats.md) §2)
Migration `drizzle/0001_usage_stats.sql` (generated by `pnpm db:generate`) adds exactly:
- `store_accounts.gcs_bucket_id` (text, nullable): Google only, `pubsite_prod_rev_<digits>`, not a secret.
  `StoreAccountPublic` is now every column but `secretEnc` (so `gcsBucketId` is required on it);
  `accountPublicColumns` and the run-all account selection include it.
- `app_stats` (PK `store_app_id` → `store_apps` ON DELETE CASCADE): one summary row per app, the only table pages
  read for stats. Status (`ok | pending | needs_setup | error`), `reason` plus `downloads_reason` / `active_reason`
  per metric, the two values with their window length and as-of date, `redownloads_30d` (Apple), `source`,
  `error` (StoreErrorJson, display only), `cursor` (JSON `StatsCursor`: Apple request id, report ids, seen
  instances pruned to 36 days, `setupBlocked`; Google month → object + generation; never queried),
  `computed_at`, `attempted_at` (index `app_stats_attempted_idx`, drives the boot catch-up), `manual_at` (1 h
  throttle), `duration_ms`. Errors never erase values.
- `app_stats_daily` (PK `store_app_id, metric, date`; index `app_stats_daily_date_idx`): per-date values with the
  Apple instance `processing_date` or the GCS generation and the `source`. Apple upserts keep the latest
  processingDate per date (`setWhere excluded.processing_date >= …`); a changed Play month replaces that month's
  rows in one transaction. Housekeeping deletes rows dated more than 400 days ago.

## 8. App icons (2026-10-13; migration `0002_app_icons`, ADR-0020)
`app_icons`: `store_app_id` (PK, FK `store_apps` cascade), `status` (`ok`|`none`|`error`, last attempt),
`source_key` (Apple iconAssetToken template URL | Play image sha256), `content_type` (sniffed), `bytes` (blob),
`fetched_at` (last download; the icon URL's `?v=`), `attempted_at` (NOT NULL; drives the refresh). The dashboard
query selects `fetched_at` only. The bytes are read only by the icon route (`queries.getIcon`).

## 9. Backup target (2026-10-14; migration `0003_backup_target`, ADR-0022)
`backup_target`: one row, `id` = `'default'`. Settings: `enabled`, `endpoint` (`''` = AWS), `region`, `bucket`,
`prefix` (stored with a trailing `/`), `force_path_style`, `access_key_id`, `secret_enc` (envelope, AAD
`backup_target:default:secret`, null until set), `cron` (UTC, default `0 3 * * 0`), `keep` (default 8),
`updated_by_id` (FK `users` set null), `updated_at` (changes on save only). Last run (display): `last_run_at`,
`last_status` (`ok`|`error`), `last_error` (redacted), `last_object_key`, `last_bytes`, `last_duration_ms`. The row is
part of every backup, so a restore brings back the S3 settings saved in it.

## 10. v2 rework (2026-12-06; migration `0004_v2_rework`, ADR-0025, ADR-0026)
One migration, generated with `pnpm db:generate --name v2_rework` and never hand-edited: `drizzle/0004_v2_rework.sql`,
`drizzle/meta/0004_snapshot.json` and the journal entry `idx 4, tag 0004_v2_rework`.
```sql
CREATE TABLE `play_join_links` (store_app_id text NOT NULL, track text NOT NULL, url text NOT NULL,
  updated_by_id text, updated_at integer NOT NULL, PRIMARY KEY(store_app_id, track),
  FOREIGN KEY (store_app_id) REFERENCES store_apps(id) ON DELETE cascade,
  FOREIGN KEY (updated_by_id) REFERENCES users(id) ON DELETE set null);
ALTER TABLE `store_accounts` ADD `developer_id` text;
```
- `store_accounts.developer_id`: Google only; the number in the Play Console URL (`^\d{5,25}$`); not a secret.
  `accountPublicColumns` includes it. Set by an admin through `setDeveloperId` (audit `account.developer_id_set`).
- `play_join_links`: the admin-stored join link of a Play testing track, one row per store app and track. DB only;
  a stored link is never derived from the package name. The URL must be `https:` on host `play.google.com`
  (at most 500 characters). Deleted with its store app (cascade).
- No change to `users`, `snapshots` or `audit_log` (`action` is free text typed by `AuditAction`). The snapshot
  JSON gains `channels` (schema 2) without SQL. Backups carry the new table automatically; `REQUIRED_TABLES` is
  unchanged. `account.health` (JSON) gains `usersAccess?: { status: 'ok' | 'forbidden'; at: number }`.
- Tests: `src/db/v2-schema.test.ts` (the migration applies on a schema-3 database with rows; the primary key
  rejects a second link for the same track and the journal entry is asserted).
