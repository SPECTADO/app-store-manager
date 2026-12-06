# ADR-0027: Account-level and bulk store mutations go through runAccountAction and runStoreBatch

- **Status:** Accepted
- **Date:** 2026-12-06
- **Deciders:** Ladislav Soukup
- **Tags:** architecture, audit, safety

Refines ADR-0017. Related: ADR-0014, ADR-0025.

## Context

Every store mutation so far is keyed on one store app and goes through `runStoreAction` (fresh read, guard,
pending-first audit, adapter call, refresh). Store-user management acts on a store **account**, not an app, and
expiring builds or adding many testers is a batch of independent store calls that need one audit row each.

## Decision

Two paths in `src/lib/services/common.ts` are the only ones for these cases:
- **`runAccountAction`**: keyed on the store account; the actor must be an admin; restore lock check, load the
  account, `check` (a fresh read plus a pure guard; a `GuardError` refuses), then a pending-first audit row
  (`storeAccountId` set, app and product null), the call, finalize. It writes `health.usersAccess` (`ok` or
  `forbidden`) through `patchAccountHealth`. There is **no `refreshApp`**: store users are never snapshotted.
- **`runStoreBatch`**: keyed on a store app; one fresh read in `prepare` for the whole batch (a failure refuses the
  batch), then per item in order a pure guard (a refusal is an audited `guard` row), a pending-first audit row and
  the call. Items are sequential, at most 50. After an `auth`, `permission` or `rate_limited` error the remaining
  items are skipped (not attempted, not audited). One refresh after the batch.
- Grep guards pin the callers: `expireBuild(` outside the stores only in `services/builds.ts` (which uses
  `runStoreBatch`); the store-user mutation methods and `runAccountAction(` only in `services/store-users.ts`.
- `health` is one JSON column written by several paths, so every write is a transactional read-modify-write
  through `patchAccountHealth`.

## Consequences

- Both paths are registered on `runtime().actions` (ADR-0011) and refuse while a restore runs.
- Bulk tester adds write one audit row per email; bulk results are shown per item (`ActionResult.items`).
- A new account-level or bulk mutation must use one of these paths; a direct adapter call from a service is a
  review (and grep guard) failure.

## Alternatives considered

- **Loop `runStoreAction` per item** — one refresh and one fresh read per item, and a stop-on-permission rule would
  have to live in every caller.
- **Make `runStoreAction` account-aware** — conflates app-scoped refresh and locking with account-scoped writes.
