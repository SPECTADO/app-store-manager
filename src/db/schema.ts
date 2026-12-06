import { blob, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { StatsCursor, StatsReason } from '@/lib/domain/stats/types';
import type { AccountHealth, AuditAction, SnapshotError, StoreSnapshot } from '@/lib/domain/types';

// db-schema.md §1. Timestamps are integer ms; ids are random UUIDs except hash-keyed rows.
const uuid = () =>
  text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());
const ts = (name: string) => integer(name, { mode: 'timestamp_ms' });
const created = () =>
  ts('created_at')
    .notNull()
    .$defaultFn(() => new Date());
const updated = () =>
  ts('updated_at')
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdateFn(() => new Date());

export const users = sqliteTable(
  'users',
  {
    id: uuid(),
    email: text('email').notNull(), // trimmed + lowercased
    name: text('name').notNull().default(''),
    role: text('role', { enum: ['admin', 'member'] }).notNull(), // read on every request (security.md §3)
    status: text('status', { enum: ['invited', 'active', 'disabled'] })
      .notNull()
      .default('invited'),
    passwordHash: text('password_hash'), // Argon2id PHC string; null until invite accepted
    passwordChangedAt: ts('password_changed_at'),
    totpSecretEnc: text('totp_secret_enc'), // reserved (TOTP later); envelope format
    lastLoginAt: ts('last_login_at'),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [uniqueIndex('users_email_uq').on(t.email)],
);

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(), // hex sha256(token); the token is never stored
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: created(),
    lastSeenAt: ts('last_seen_at').notNull(),
    expiresAt: ts('expires_at').notNull(), // sliding idle expiry (7 d)
    absoluteExpiresAt: ts('absolute_expires_at').notNull(), // hard cap (30 d)
    mfaVerifiedAt: ts('mfa_verified_at'), // reserved (TOTP later)
    ip: text('ip'), // only when TRUST_PROXY=true, else null
    userAgent: text('user_agent'), // truncated to 200 chars
  },
  (t) => [index('sessions_user_idx').on(t.userId), index('sessions_expires_idx').on(t.expiresAt)],
);

export const invites = sqliteTable(
  'invites',
  {
    id: text('id').primaryKey(), // hex sha256(token)
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdById: text('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: created(),
    expiresAt: ts('expires_at').notNull(), // 72 h
    usedAt: ts('used_at'),
  },
  (t) => [index('invites_user_idx').on(t.userId)],
);

export const storeAccounts = sqliteTable(
  'store_accounts',
  {
    id: uuid(),
    store: text('store', { enum: ['apple', 'google'] }).notNull(),
    label: text('label').notNull(),
    keyIdentity: text('key_identity').notNull(), // Apple Key ID | Google client_email
    issuerId: text('issuer_id'), // Apple Issuer ID; null for Google
    secretEnc: text('secret_enc').notNull(), // 'v1:<keyFp>:<iv>:<ct>:<tag>' (security.md §1)
    secretUpdatedAt: ts('secret_updated_at').notNull(), // also keys the in-memory token/JWT cache
    health: text('health', { mode: 'json' })
      .$type<AccountHealth>()
      .notNull()
      .$defaultFn(() => ({})),
    gcsBucketId: text('gcs_bucket_id'), // Google only, 'pubsite_prod_rev_<digits>'; not a secret (stats.md §6)
    developerId: text('developer_id'), // Google only; the number in the Play Console URL; not a secret (ADR-0025)
    createdById: text('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [
    uniqueIndex('store_accounts_identity_uq').on(t.store, t.keyIdentity),
    uniqueIndex('store_accounts_label_uq').on(t.label),
  ],
);

export const products = sqliteTable(
  'products',
  {
    id: uuid(),
    name: text('name').notNull(),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [uniqueIndex('products_name_uq').on(t.name)],
);

/** AppleApp (store='apple') and GoogleApp (store='google'). A row exists only while linked to a product. */
export const storeApps = sqliteTable(
  'store_apps',
  {
    id: uuid(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    storeAccountId: text('store_account_id')
      .notNull()
      .references(() => storeAccounts.id, { onDelete: 'restrict' }),
    store: text('store', { enum: ['apple', 'google'] }).notNull(), // must equal the account's store (service check)
    storeRef: text('store_ref').notNull(), // ASC app id | Play package name
    bundleId: text('bundle_id'), // Apple only
    name: text('name').notNull(), // ASC app name | user label for Play
    managedPublishing: text('managed_publishing', { enum: ['unknown', 'on', 'off'] })
      .notNull()
      .default('unknown'),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex('store_apps_product_store_uq').on(t.productId, t.store), // 0..1 per store per product
    uniqueIndex('store_apps_account_ref_uq').on(t.storeAccountId, t.storeRef),
    index('store_apps_account_idx').on(t.storeAccountId),
  ],
);

export const snapshots = sqliteTable('snapshots', {
  storeAppId: text('store_app_id')
    .primaryKey()
    .references(() => storeApps.id, { onDelete: 'cascade' }),
  schemaVersion: integer('schema_version').notNull(), // StoreSnapshot.schema; older rows are reclassified at boot
  status: text('status', { enum: ['ok', 'error'] }).notNull(),
  dataFetchedAt: ts('data_fetched_at'), // age of `data` ("last synced")
  attemptedAt: ts('attempted_at').notNull(), // last attempt, ok or not
  durationMs: integer('duration_ms').notNull().default(0),
  error: text('error', { mode: 'json' }).$type<SnapshotError | null>(),
  data: text('data', { mode: 'json' }).$type<StoreSnapshot | null>(),
  attention: integer('attention').notNull().default(0), // needs_action + rejected; dashboard sort
});

export const auditLog = sqliteTable(
  'audit_log',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    at: ts('at').notNull(), // written BEFORE the store call (outcome 'pending')
    finishedAt: ts('finished_at'),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    userEmail: text('user_email').notNull(), // denormalized: survives user deletion
    action: text('action').$type<AuditAction>().notNull(),
    store: text('store', { enum: ['apple', 'google'] }),
    productId: text('product_id').references(() => products.id, { onDelete: 'set null' }),
    storeAppId: text('store_app_id').references(() => storeApps.id, { onDelete: 'set null' }),
    storeAccountId: text('store_account_id').references(() => storeAccounts.id, { onDelete: 'set null' }),
    target: text('target').notNull(), // human: "Acme Tickets · TestFlight 'Beta' ← 3.3.0 (415)"
    params: text('params', { mode: 'json' })
      .$type<Record<string, unknown>>()
      .notNull()
      .$defaultFn(() => ({})),
    outcome: text('outcome', { enum: ['pending', 'ok', 'error'] }).notNull(),
    errorKind: text('error_kind'), // StoreErrorKind | 'guard' | 'internal' | 'interrupted'
    errorCode: text('error_code'),
    errorMessage: text('error_message'), // store detail(s), redacted, max 4 KB
    progress: text('progress', { mode: 'json' }).$type<Record<string, unknown> | null>(),
    durationMs: integer('duration_ms'),
  },
  (t) => [
    index('audit_at_idx').on(t.at),
    index('audit_product_at_idx').on(t.productId, t.at),
    index('audit_user_at_idx').on(t.userId, t.at),
    index('audit_action_idx').on(t.action),
    index('audit_outcome_idx').on(t.outcome),
  ],
);

const STATS_SOURCES = ['apple_analytics', 'play_overview', 'play_country'] as const;

/** One usage-stats summary row per store app: what pages read (stats.md §2). Errors never erase values. */
export const appStats = sqliteTable(
  'app_stats',
  {
    storeAppId: text('store_app_id')
      .primaryKey()
      .references(() => storeApps.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ['ok', 'pending', 'needs_setup', 'error'] }).notNull(), // most severe metric state
    reason: text('reason').$type<StatsReason | null>(), // reason of that state (pane alert); null when ok
    downloadsReason: text('downloads_reason').$type<StatsReason | null>(), // per metric: why n/a or degraded
    activeReason: text('active_reason').$type<StatsReason | null>(),
    downloads30d: integer('downloads_30d'), // Apple first-time downloads | Play daily user installs
    downloadsDays: integer('downloads_days'), // days of data inside the window (<= 30)
    downloadsAsOf: text('downloads_as_of'), // 'YYYY-MM-DD' window end (UTC Apple, PT Google)
    redownloads30d: integer('redownloads_30d'), // Apple only
    activeDevices: integer('active_devices'), // Apple rounded daily average | Play latest
    activeDays: integer('active_days'),
    activeAsOf: text('active_as_of'),
    source: text('source', { enum: STATS_SOURCES }),
    error: text('error', { mode: 'json' }).$type<SnapshotError | null>(), // display only
    cursor: text('cursor', { mode: 'json' })
      .$type<StatsCursor>()
      .notNull()
      .$defaultFn(() => ({})), // never queried
    computedAt: ts('computed_at'), // last successful computation
    attemptedAt: ts('attempted_at').notNull(), // last attempt; drives the boot catch-up
    manualAt: ts('manual_at'), // last "Refresh stats" (1/h throttle)
    durationMs: integer('duration_ms').notNull().default(0),
  },
  (t) => [index('app_stats_attempted_idx').on(t.attemptedAt)],
);

/** Per-date values for incremental fetch and recomputation; pruned after 400 days by housekeeping. */
export const appStatsDaily = sqliteTable(
  'app_stats_daily',
  {
    storeAppId: text('store_app_id')
      .notNull()
      .references(() => storeApps.id, { onDelete: 'cascade' }),
    metric: text('metric', {
      enum: ['apple_first_time_downloads', 'apple_redownloads', 'apple_active_devices', 'play_user_installs', 'play_active_devices'],
    }).notNull(),
    date: text('date').notNull(), // 'YYYY-MM-DD', report time zone
    value: integer('value').notNull(),
    processingDate: text('processing_date').notNull(), // Apple instance processingDate | GCS generation
    source: text('source', { enum: STATS_SOURCES }).notNull(),
    fetchedAt: ts('fetched_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.storeAppId, t.metric, t.date] }),
    index('app_stats_daily_date_idx').on(t.date),
  ],
);

/** App icon cache (ADR-0020): the store icon bytes, served by /icons/[storeAppId]; refreshed daily by the sync cycle. */
export const appIcons = sqliteTable('app_icons', {
  storeAppId: text('store_app_id')
    .primaryKey()
    .references(() => storeApps.id, { onDelete: 'cascade' }),
  status: text('status', { enum: ['ok', 'none', 'error'] }).notNull(), // last attempt; 'error' keeps earlier bytes
  sourceKey: text('source_key'), // Apple iconAssetToken templateUrl | Play image sha256; a change triggers a download
  contentType: text('content_type'), // sniffed: image/png | image/jpeg | image/webp
  bytes: blob('bytes', { mode: 'buffer' }),
  fetchedAt: ts('fetched_at'), // last download; the icon URL's cache-busting version
  attemptedAt: ts('attempted_at').notNull(), // drives the 24 h (ok/none) or 1 h (error) refresh
});

/**
 * The S3 target of scheduled and manual backups (docs/design/backup.md, ADR-0022). One row, id 'default'. The secret
 * access key is a secret envelope with AAD `backup_target:default:secret`; only src/lib/backup/target.ts reads it.
 */
export const backupTarget = sqliteTable('backup_target', {
  id: text('id').primaryKey(), // always 'default'
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false), // scheduled backups on/off
  endpoint: text('endpoint').notNull().default(''), // '' = AWS (https://s3.<region>.amazonaws.com)
  region: text('region').notNull().default('us-east-1'),
  bucket: text('bucket').notNull().default(''),
  prefix: text('prefix').notNull().default(''), // e.g. 'store-manager/'; objects are <prefix>store-manager-<ts>.smbak
  forcePathStyle: integer('force_path_style', { mode: 'boolean' }).notNull().default(false), // MinIO and most self-hosted
  accessKeyId: text('access_key_id').notNull().default(''),
  secretEnc: text('secret_enc'), // envelope; null until set
  cron: text('cron').notNull().default('0 3 * * 0'), // UTC, 5 fields; default Sunday 03:00
  keep: integer('keep').notNull().default(8), // retention: newest N objects under the prefix
  lastRunAt: ts('last_run_at'),
  lastStatus: text('last_status', { enum: ['ok', 'error'] }),
  lastError: text('last_error'), // redacted, display only
  lastObjectKey: text('last_object_key'),
  lastBytes: integer('last_bytes'),
  lastDurationMs: integer('last_duration_ms'),
  updatedById: text('updated_by_id').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: ts('updated_at')
    .notNull()
    .$defaultFn(() => new Date()), // settings saved (run results do not touch it)
});

/**
 * The Play join link an admin stored per testing track (design v2-rework §5, ADR-0025): the Play API exposes no
 * join link, so it is entered by hand; members see and copy it. One link per track.
 */
export const playJoinLinks = sqliteTable(
  'play_join_links',
  {
    storeAppId: text('store_app_id')
      .notNull()
      .references(() => storeApps.id, { onDelete: 'cascade' }),
    track: text('track').notNull(),
    url: text('url').notNull(),
    updatedById: text('updated_by_id').references(() => users.id, { onDelete: 'set null' }),
    updatedAt: ts('updated_at')
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [primaryKey({ columns: [t.storeAppId, t.track] })],
);

export type UserRow = typeof users.$inferSelect;
export type NewUserRow = typeof users.$inferInsert;
export type SessionRow = typeof sessions.$inferSelect;
export type InviteRow = typeof invites.$inferSelect;
/** Full row incl. secretEnc: only the registry may read secretEnc (ARCHITECTURE.md §4). */
export type StoreAccountRow = typeof storeAccounts.$inferSelect;
/** Every column but secretEnc (services/accounts.ts accountPublicColumns selects them explicitly, incl. gcsBucketId). */
export type StoreAccountPublic = Omit<StoreAccountRow, 'secretEnc'>;
export type ProductRow = typeof products.$inferSelect;
export type StoreAppRow = typeof storeApps.$inferSelect;
export type SnapshotRow = typeof snapshots.$inferSelect;
export type AuditRow = typeof auditLog.$inferSelect;
export type NewAuditRow = typeof auditLog.$inferInsert;
export type AppStatsRow = typeof appStats.$inferSelect;
export type NewAppStatsRow = typeof appStats.$inferInsert;
export type AppStatsDailyRow = typeof appStatsDaily.$inferSelect;
export type NewAppStatsDailyRow = typeof appStatsDaily.$inferInsert;
export type AppIconRow = typeof appIcons.$inferSelect;
export type BackupTargetRow = typeof backupTarget.$inferSelect;
export type PlayJoinLinkRow = typeof playJoinLinks.$inferSelect;
