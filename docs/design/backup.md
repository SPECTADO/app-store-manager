# Backup and restore

Status: built 2026-10-14 (brief agreed with the owner the same day; ADR-0022). Verified by unit tests and an HTTP
walk against an isolated mock-mode instance and an S3 emulator (§7). A run against a real S3 bucket is pending.

## 1. Agreed decisions (owner, 2026-10-14)
| # | Question | Decision |
|---|---|---|
| 1 | Format | SQLite snapshot (`VACUUM INTO`), gzipped, with a manifest. An older backup is upgraded by the normal migrate step. |
| 2 | Encryption | AES-256-GCM, key derived (HKDF) from `STORE_MANAGER_MASTER_KEY`. Restore needs the same master key. |
| 3 | Surface | Admin UI only: `/admin/backup`. No CLI. |
| 4 | S3 config | Stored in the DB (`backup_target`), edited on the page; the secret key is an envelope. |
| 5 | Retention | Keep the newest N objects under the prefix (default 8); manual uploads count toward N. |

Out of scope: partial or merge restores, JSON export, a CLI, other targets (local folder, SFTP, Drive) and
re-encrypting with a different master key.

## 2. File format (`src/lib/backup/format.ts`)
```
"SMBAK" · 0x01 · uint32 BE manifest length · manifest JSON (utf8) · IV (12 B) · AES-256-GCM(gzip(sqlite file)) · tag (16 B)
key = HKDF-SHA256(ikm = master key, salt = empty, info = "store-manager/backup/v1", 32 B)
AAD = every byte before the IV (magic, version, length, manifest)
```
Manifest: `format` 1, `app` "store-manager", `appVersion` (package.json), `createdAt` (ISO UTC), `keyFp`
(secretbox fingerprint of the master key), `migrations {count, lastCreatedAt}` (from `__drizzle_migrations`),
`dbBytes`, `dbSha256` (of the uncompressed file). File name `store-manager-<YYYYMMDDTHHMMSSZ>.smbak`. Manual
decryption, e.g. when the app cannot boot: split the parts as above, derive the key, decrypt, gunzip. The result
is a plain SQLite file.

## 3. Page `/admin/backup` (admin only; nav "Backup")
- **Download backup**: `GET /admin/backup/download` (route handler), audited `backup.download`.
- **S3 backups**: last run (time, ok/failed, size, error), next run, Test connection (put + list + delete of a
  probe, `backup.target_test`), Back up to S3 now (`backup.upload`, trigger `manual`). The list of our objects under
  the prefix (newest first) is an on-demand ListObjectsV2 on every render, never cached. Each row has Restore (C2,
  type `RESTORE`).
- **Restore from file**: a client form that posts multipart to `POST /admin/backup/restore` (route handler, because
  server-action bodies are capped at 1 MB; 512 MB limit) and answers JSON. Because `src/proxy.ts` exists, Next
  buffers every request body only up to `experimental.proxyClientMaxBodySize` (default 10 MB), so next.config
  raises it to 520 MB.
- **S3 target** form: endpoint, region, bucket, prefix (a trailing `/` is added), path-style, access key id,
  secret (write-only), cron (5 fields, UTC; must be accepted by croner and fire at least once, `cronNextRun`),
  keep, "Scheduled backups on". Saving is audited `backup.target_save` and re-creates the job. The result says
  when nothing could be scheduled (a secret from another master key).
- Health page, System card: a "S3 backup" row (last run and status, or scheduled / not scheduled).

## 4. Jobs and restore (`src/lib/backup/service.ts`, state on `runtime().backup`)
- `startBackupJob()` (boot step 9, and after a settings save or a restore): croner `{protect, timezone: UTC}` when
  the target is enabled, configured and its secret matches the key. It never throws: a stored pattern that croner
  rejects or that never fires (e.g. from an older backup) is logged and leaves no job. `runScheduledBackup()` runs as `SYSTEM_ACTOR`,
  skips while a backup or restore runs, and keeps its promise on `runtime().backup.cycle`, which shutdown and
  restore wait for.
- `uploadBackup()`: snapshot first, **then** `withAudit('backup.upload')` around PutObject and retention.
  Otherwise the backup would contain its own pending audit row, and the restore's audit sweep would turn it into
  `interrupted` (found in the walk, §7). A failed retention delete is logged, not fatal. The outcome goes to
  `backup_target.last*`.
- Retention (`expiredBackups`, pure): only keys that match `store-manager-*.smbak` directly under the prefix, sorted
  by name (the timestamp), beyond the newest `keep` (at least 1). Other objects are never touched.
- `restoreBackup()`, all or nothing:
  0. "Back up to S3 now", Test connection and Download refuse while `restoring`; the first two run on
     `runtime().actions`, so a restore and shutdown wait for them (like store actions).
  1. Refuse `:memory:`, a second restore and a running shutdown; set `restoring` (`runStoreAction` now refuses)
     and register the restore on `runtime().backup.restore`, which shutdown waits for.
  2. Validate: format, `keyFp`, GCM tag, sha256; write the file next to the DB; `integrity_check`; the core tables;
     migration level not newer than the app's newest migration. Any failure: GuardError, nothing touched.
  3. Abort `runtime().stop`, stop scheduler, stats and backup jobs, set the old handle `PRAGMA query_only`, then
     `waitForPendingWork(30 s)` (shared with shutdown). Any write during the drain (a product edit, an invite, a
     login) is refused with "A database restore is running" instead of succeeding and then being discarded by the
     swap; the audit finalize of a store action still in flight fails the same way (that row would be replaced
     anyway). On timeout, or when a shutdown began: refuse, `query_only` off, nothing touched.
  4. Synchronous: `VACUUM INTO pre-restore-<ts>.db` (newest 3 kept) → close → delete `-wal`/`-shm` → rename → reopen
     → migrate → reclassify → audit sweep. If any step after the swap throws, the safety copy is swapped back in.
  5. Audit `backup.restore` into the restored DB: the admin, or `SYSTEM_ACTOR` with the admin's email in `target`
     when that user is not in the backup. Then a fresh `stop` controller, clear the adapter cache, restart the
     jobs (not during a shutdown: `runtime().shuttingDown`), clear `restoring`.
- After a restore, sessions, users and the S3 settings are those of the backup.

## 5. S3 client (`src/lib/backup/s3.ts`)
SigV4 header signing over `fetch` (`x-amz-content-sha256` = the sha256 of the body), PutObject, GetObject,
DeleteObject, ListObjectsV2 with continuation (at most 1000 pages; beyond that the listing fails instead of
returning a partial set). Endpoint `''` = `https://s3.<region>.amazonaws.com`, virtual-hosted
by default, path-style optional. Errors become `S3Error(message with S3 Code/Message, status, code)`. Timeout
120 s, no retries. Covered by AWS's published GET, PUT and list signature examples.

## 6. Security
security.md §15. The S3 secret is the second `decryptSecret` caller (`backup/target.ts`), pinned by a grep guard.

## 7. Verification (2026-10-14)
- A code review before the first commit led to: the proxy body limit, croner validation of the cron, the
  `query_only` freeze during the drain, shutdown and restore no longer racing, manual backup work tracked and
  refused during a restore, async gzip and zero-copy bodies, and the list cap. Each has a test, except the proxy
  limit (config only).
- Unit and route tests: `src/lib/backup/*.test.ts`, `src/app/(app)/admin/backup/routes.test.ts`, `src/db/backup-schema.test.ts`.
- HTTP walk against a copy of the tree (mock mode, port 3100, own DB) and `s3rver` 3.7.1 (path-style). Save target →
  Test connection → Back up now → a scheduled run (cron every minute) as System → retention with keep=2 → restore
  from S3 (303 to `?restored=1`, safety copy, scheduler resumed) → restore from file (403 foreign Origin, 401
  without session, 422 not a backup, 200 good). Note: s3rver does not verify V4 signatures, so signing rests on the
  AWS examples. Run **Test connection** against the real bucket once.
