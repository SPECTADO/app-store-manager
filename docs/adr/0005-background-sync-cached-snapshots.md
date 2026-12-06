---
spoor_id: f56a8da0-619b-48a5-b6b2-2030ec028aab
---
# ADR-0005: Background sync into cached store snapshots

- **Status:** Accepted
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (owner); proposed by Claude
- **Tags:** architecture, sync, performance

## Context

The dashboard shows, per product and store, the live version, the public-testing version,
the private-testing version and anything pending review. Deriving that from the store APIs
takes several calls per app. Both APIs have rate limits.

## Decision

We will run an in-process scheduler that syncs every connected app every 10 minutes and
stores the result as a snapshot row (JSON plus derived columns, `fetchedAt`) in SQLite. Pages
read only from SQLite. Each page shows "last synced" and offers "refresh now", which runs the
same sync for one app on demand. Mutating actions (promote, submit, release) call the store
API directly and then trigger a refresh of the affected app.

## Consequences

- Pages load instantly and API usage is bounded by the number of apps, not page views.
- Data can be up to 10 minutes stale; the stamp and refresh button make that visible.
- The scheduler must survive Next.js dev double-registration and must not run during build.

## Alternatives considered

- **Live fetch on every page load** — slow pages and rate-limit exposure with many apps.
- **Separate worker process** — cleaner isolation, but a second process to operate for a
  10-minute timer.
