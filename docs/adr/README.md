# Architecture Decision Records

- [ADR-0001](0001-nextjs-typescript-sqlite-stack.md) — Single-process Next.js + TypeScript + SQLite stack
- [ADR-0002](0002-self-hosted-single-docker-container.md) — Self-hosted single Docker container with SQLite on a volume
- [ADR-0003](0003-store-credentials-encrypted-write-only.md) — Store credentials encrypted at rest and write-only
- [ADR-0004](0004-local-password-auth-two-roles.md) — Local email + password auth with admin and member roles
- [ADR-0005](0005-background-sync-cached-snapshots.md) — Background sync into cached store snapshots
- [ADR-0006](0006-products-group-store-apps-no-binary-upload.md) — Products group one Apple app and one Google app; builds come from CI
- [ADR-0007](0007-pinned-dependencies-pnpm-prebuilt-natives.md) — Exact-pinned dependencies via pnpm with a release-age delay; prebuilt native modules
- [ADR-0008](0008-opaque-db-backed-sessions.md) — Opaque database-backed session and invite tokens
- [ADR-0009](0009-hand-written-store-api-clients.md) — Hand-written store API clients behind a store adapter interface
- [ADR-0010](0010-no-component-library.md) — Hand-rolled Tailwind UI on native HTML elements, no component library
- [ADR-0011](0011-runtime-seam-globalthis.md) — All process-wide mutable state lives on one runtime object (proposed)
- [ADR-0012](0012-snapshot-json-reclassify-on-boot.md) — Snapshots store normalized state plus derived entries as JSON; boot reclassifies old rows (proposed)
- [ADR-0013](0013-play-edit-policy.md) — Play edits use one lock per account, ERROR_IF_IN_REVIEW and a full read-back PUT (proposed)
- [ADR-0014](0014-derived-release-stages-allowed-actions.md) — Release stages are derived from store state and gate both UI and services (proposed)
- [ADR-0015](0015-on-demand-store-reads.md) — On-demand store reads for drill-downs (narrow exception to ADR-0005) (proposed)
- [ADR-0016](0016-product-management-admin-only.md) — Product management is admin-only; members operate channels and releases (proposed)
- [ADR-0017](0017-audit-pending-first.md) — Audit rows are written as pending before the store call (proposed)

ADRs marked "proposed" were written by the integration package and wait for the owner's confirmation; change
their status to Accepted (or supersede them) once confirmed.
- [ADR-0018](0018-usage-stats-sources.md) — Usage stats come from Apple Analytics Reports and the Play statistics export, once a day
- [ADR-0019](0019-stats-setup-outside-runstoreaction.md) — The scheduler creates Apple analytics report requests outside runStoreAction, as the System actor (proposed)

- [ADR-0020](0020-app-icons-cached-locally.md) — App icons are downloaded by the sync cycle and served from our own origin
- [ADR-0021](0021-docker-image-ci-ghcr.md) — GitHub Actions builds the Docker image and pushes it to GHCR
- [ADR-0022](0022-encrypted-sqlite-backups-s3.md) — Full backups are encrypted SQLite snapshots, restored in place, pushed to S3 on a schedule
- [ADR-0023](0023-v2-rework-six-primary-functions-apple-builds-are-expired-not-deleted-google.md) — v2 rework: six primary functions; Apple builds are expired not deleted, Google testers and builds read-only, store-account users fully managed (Accepted)
- [ADR-0024](0024-expire-builds-not-delete.md) — Apple builds are expired, never deleted; Play artifacts are list-only (Accepted)
- [ADR-0025](0025-store-account-user-management.md) — The tool manages store-account users of both stores, with opt-in key escalation (Accepted)
- [ADR-0026](0026-per-channel-dashboard-model.md) — The dashboard shows one row per channel with a fixed ten-state vocabulary (Accepted)
- [ADR-0027](0027-account-level-action-path.md) — Account-level and bulk store mutations go through runAccountAction and runStoreBatch (Accepted)

ADR-0013, ADR-0014, ADR-0015 and ADR-0016 carry dated amendments (2026-12-06) for the v2 rework.
