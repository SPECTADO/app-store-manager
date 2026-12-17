---
spoor_id: aad1aa0b-7596-4e2e-89f7-ae422ccdc2fb
---
# ADR-0015: On-demand store reads for drill-downs (narrow exception to ADR-0005)

- **Status:** Proposed
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (owner, to confirm); proposed by Claude
- **Tags:** sync, architecture

## Context

ADR-0005 says pages read snapshots, not stores. Some data is needed rarely, is expensive to sync for every app
every 10 minutes, or must be fresh right before a mutation: TestFlight group testers, Play tester Google
Groups, the release-wizard context (versions, submissions, localizations, bundles, listings) and the app list
when linking an app.

## Decision

These views read the store on demand and never cache the result: `listGroupTesters`, `getTrackTesters`,
`getReleaseContext` (release wizards, the Play promote dry-run) and `listApps` / `verifyPackage` when linking.
Everything else (dashboard, product overview, TestFlight builds and groups, Play tracks) reads snapshots.
Every mutation also does a fresh read as its guard (ADR-0014).

## Consequences

- Testers and wizard context are never stale; the sync stays at 3 Apple calls and 3 + T Google calls per app.
- Opening a wizard costs store calls and can fail on a store error; the page shows the mapped error.
- The release wizard pages are `force-dynamic` and re-read on every render.

## Alternatives considered

- **Sync everything** — multiplies the call budget for data that is rarely viewed.
- **Cache on-demand reads** — staleness right before a mutation is exactly what must be avoided.

## Amendment 2026-12-06 (v2 rework, decided by Ladislav Soukup)

New on-demand reads, never cached: `listBuilds` (Apple: the builds inventory with groups, up to 1000 builds; Google:
bundles, APKs and tracks), `listBetaGroups`, `listUserVisibleApps`, the store-account user lists (`listTeamUsers`,
`listTeamInvitations`, Play `listDeveloperUsers`) and the channel detail reads (`listBuilds` for one group, the
release context of a track). The channel **lists** and the dashboard still read snapshots. Store-user pages are
`force-dynamic` and admin-only. The sync stays at 3 Apple and 3 + T Google calls per app (call B also returns
PROCESSING builds).
