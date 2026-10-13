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
