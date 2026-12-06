# ADR-0026: The dashboard shows one row per channel with a fixed ten-state vocabulary

- **Status:** Accepted
- **Date:** 2026-12-06
- **Deciders:** Ladislav Soukup
- **Tags:** dashboard, domain, snapshot

Refines ADR-0023. Builds on ADR-0012.

## Context

The v1 dashboard grouped entries into buckets (live, public testing, private testing, pending review, needs
action, rejected). The six functions need a row per place a build can be: production, each TestFlight group and
each Play track, with one comparable state per row and a link to the screen that works on it.

## Decision

- The dashboard contract is **one row per channel** (`ChannelRow`): Apple production and each beta group; Play
  production, the internal track, each closed track and the open track only when it has a release or summary.
  Form-factor tracks never appear.
- A fixed **ten-state vocabulary**: available, in review, waiting for review, rejected, rolling out, halted,
  approved, processing, needs action, empty. Each row has a `current` slot and, when something newer is on its way
  (rolling out, halted, in review, rejected, approved), a `next` slot; the row state is derived by one rule for
  every channel. A plain draft is a quiet slot (gray "Draft"), not attention.
- The rows are **derived and stored in the snapshot**: `StoreSnapshot.channels`, `SNAPSHOT_SCHEMA = 2`. Boot
  reclassify (ADR-0012) rewrites older rows without SQL; a row whose reclassify failed has no `channels` and readers
  use `snapshot.channels ?? []`.
- Buckets remain **only for attention**: `entries`, `stage` and the stored `attention` count keep their meaning.
  An invariant ties the two views together: every rejected slot, and every needs-action slot that is not quiet,
  belongs to a cell with attention above zero.
- Rows link to the screens that resolve them (`channelHref`).

## Consequences

- The v1 aggregation fields of `DashboardCell` (`live`, `publicTesting`, `privateTesting`, `pendingReview`) are
  removed after the screens and flow tests moved to `channels`.
- Apple call B now also reads PROCESSING builds so a processing build shows in its channel.
- `PENDING_DEVELOPER_RELEASE` is `approved` (amber) in the row and stays a needs-action entry, so the attention
  filter still shows it.

## Alternatives considered

- **Keep buckets and add channel lists** — two overlapping vocabularies on one screen.
- **Compute rows at read time** — would re-run classification on every page view; the snapshot already carries the
  normalized state, so deriving once per sync is cheaper and testable by golden snapshots.
