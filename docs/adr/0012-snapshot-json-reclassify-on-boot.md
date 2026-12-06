---
spoor_id: d2c1d4c2-053b-4931-8c78-1b8030502458
---
# ADR-0012: Snapshots store normalized state plus derived entries as JSON; boot reclassifies old rows

- **Status:** Proposed
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (owner, to confirm); proposed by Claude
- **Tags:** data, sync, migrations

## Context

The dashboard needs builds, channels and releases per store app, but their shapes follow two external APIs
that change, and the mapping from store states to dashboard buckets will be refined after live validation.
Modelling builds, tracks and releases as tables would turn each mapping change into a SQL migration and would
leave the dashboard blank until the next sync after an upgrade.

## Decision

We will store one `snapshots` row per store app with `data` = `StoreSnapshot` JSON: the normalized store
state as read plus the derived entries (bucket, label, hint, refs) and stage, with a `schemaVersion`. Builds,
channels and releases are not tables. On boot, `reclassifyAll()` (`src/lib/sync/reclassify-all.ts`) loads
rows with an older `schemaVersion`, re-derives them with the pure `domain/reclassify.ts` and rewrites them in
one transaction. A row that cannot be re-derived keeps its data and gets `status='error'` with kind
`internal`.

## Consequences

- Classification changes ship without SQL migrations and without a blank dashboard after an upgrade.
- Snapshots are not queryable per build in SQL; nothing needs that in v1.
- A failed reclassification keeps the older `schemaVersion`, so it is retried at the next boot unless a sync
  rewrites the row first.
- `SnapshotError.kind` does not include `internal` in the TypeScript union; reclassify-all casts it (noted in
  db-schema.md).

## Alternatives considered

- **Normalized tables for builds, tracks, releases** — queryable, but every store change is a migration.
- **Raw API responses only, classified on read** — no derived data to migrate, but every page view would
  re-run the classifiers and the dashboard would depend on raw API shapes.
