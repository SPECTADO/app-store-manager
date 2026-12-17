---
spoor_id: 5b7dcd74-0c90-44ae-bc8c-6ef35a7e87b5
---
# ADR-0016: Product management is admin-only; members operate channels and releases

- **Status:** Proposed
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (owner, to confirm); proposed by Claude
- **Tags:** auth, roles

## Context

The BRIEF defines two roles: admin (users, store accounts) and member (operates apps), and says everyone sees
every app. It does not say who may create products or link store apps to them. Linking decides which store
account a product talks to.

## Decision

Creating, renaming and deleting products, linking and unlinking store apps and editing the managed-publishing
flag are admin-only (`requireAdmin()` in every such action). Members can see everything and run every
TestFlight, Play track and release action, plus "refresh now". A member who reaches an admin page or action is
redirected to `/?denied=admin`, before any write or audit row.

## Consequences

- The strict reading of the BRIEF role split; flow test 9 asserts that a member cannot reach any admin action.
- Admins must set up products before members can work; acceptable for a small team.
- To relax it, change `requireAdmin()` to `requireUser()` in `src/app/(app)/products/actions.ts` and the
  settings page; no schema change.

## Alternatives considered

- **Members manage products too** — fewer hand-offs, but members could re-point a product at another store
  account.

## Amendment 2026-12-06 (v2 rework, decided by Ladislav Soukup)

Additions to the admin-only set: expiring Apple builds, every store-account user read and write, setting or
clearing a Google account's Developer ID, and setting or clearing a stored Play join link. Members keep production,
channel, tester and public-link operations and can read the builds list and see and copy a stored join link. The
service layer refuses a non-admin actor again (`assertAdmin`, and `runAccountAction`), and store-user audit rows are
hidden from members (ADR-0025).
