# ADR-0022: Full backups are encrypted SQLite snapshots, restored in place, pushed to S3 on a schedule

- **Status:** Accepted
- **Date:** 2026-10-14
- **Deciders:** Ladislav Soukup (owner, by Q&A on the brief `docs/design/backup.md`); proposed by Claude
- **Tags:** data, operations, security

## Context

The only copies of the database so far are the `VACUUM INTO` files that boot takes before migrating (newest 3, on the
same `/data` volume). The owner asked for a full export and import of the whole database (config + data), meaning
backup and restore, and ideally a weekly automatic backup to S3 storage. The database holds Argon2 password hashes,
session hashes, the audit log and the store secrets (already encrypted with `STORE_MANAGER_MASTER_KEY`, ADR-0003).

## Decision

- **Format:** a `VACUUM INTO` snapshot of the whole SQLite file, gzipped, then AES-256-GCM encrypted with a key
  derived by HKDF-SHA256 from the master key (`info = "store-manager/backup/v1"`). A clear-text JSON manifest
  (format version, app version, migration level, `keyFp`, created at, size, sha256) is the AAD, so it cannot be
  changed without failing the tag. File extension `.smbak`.
- **Restore is all or nothing, in place:** validate everything first (tag, sha256, `integrity_check`, same `keyFp`,
  migration level not newer than the app). Then pause the jobs, wait for in-flight work, take a `pre-restore-<ts>.db`
  safety copy, swap the file, then migrate, reclassify and run the audit sweep. Partial and merge restores are out of scope.
- **Surface:** one admin-only page `/admin/backup`. Download and upload are route handlers (not server actions:
  the server-action body limit is 1 MB), with their own admin and `Origin` checks.
- **S3 target in the DB:** one `backup_target` row, edited on the page. The secret access key is a secret envelope
  with AAD `backup_target:default:secret`. `src/lib/backup/target.ts` is the second named reader of
  `decryptSecret`, next to `stores/registry.ts`.
- **Schedule and retention:** a croner job on `runtime().backup` (default `0 3 * * 0`, UTC). After every successful
  upload, the app deletes its own older objects under the prefix and keeps the newest N (default 8).
- **S3 client:** hand-written SigV4 over `fetch` (Put, Get, ListObjectsV2, Delete), like the store clients
  (ADR-0009, ADR-0007), with endpoint and path-style options for S3-compatible services.

## Consequences

- Restoring needs the same master key. Losing it makes every backup unreadable, users and products included. The
  README tells operators to store the key apart from the bucket.
- A restore also restores the sessions, users and S3 settings saved in the backup, so the restoring admin may be
  signed out. On a fresh instance the admin enters the S3 settings first, then lists and restores.
- Backups and restores are buffered in memory (fine at today's sizes of a few MB). Uploads are capped at 512 MB.
- Since the S3 settings are not env vars, a broken instance that cannot boot cannot restore by itself. Manual
  recovery means decrypting the `.smbak` with the master key (documented).

## Alternatives considered

- **JSON dump per table:** readable and diffable, but it needs its own import mapping and versioning for every
  table. The migration path already upgrades old SQLite files.
- **A separate backup passphrase:** survives the loss of the master key, but it is a second secret to manage. The
  store secrets need the master key anyway.
- **S3 settings in env vars:** better for disaster recovery. The owner chose DB settings, edited in the UI.
- **AWS SDK (`@aws-sdk/client-s3`):** a large dependency tree for four calls.
