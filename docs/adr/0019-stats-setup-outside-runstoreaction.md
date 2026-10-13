# ADR-0019: The scheduler creates Apple analytics report requests outside runStoreAction, as the System actor

- **Status:** Proposed
- **Date:** 2026-10-13
- **Deciders:** Ladislav Soukup (owner, to confirm); proposed by Claude
- **Tags:** stats, audit, safety, layering

## Context

ARCHITECTURE.md §4 says every mutating store call goes through `runStoreAction`: fresh read, `allowedActions`
guard, pending-first audit (ADR-0017), the adapter call, then `refreshApp`. Every such call so far is started by a
signed-in user.

Usage stats (ADR-0018, docs/design/stats.md §5) need one ONGOING analytics report request per Apple app. The daily
job must create it when it is missing (`POST /v1/analyticsReportRequests`) and recreate it when Apple stopped it
for inactivity (`DELETE` + `POST`). Nobody is signed in when the 04:30 UTC cron runs. An analytics request is
not release or listing state: there is no snapshot to fresh-read, no `allowedActions` stage and nothing for
`refreshApp` to show.

## Decision

`AppleStore.ensureStatsSetup` is the only store mutation outside `runStoreAction`, and the first one without a
user:
- It is called only from `src/lib/sync/stats-app.ts` (a grep guard in `tests/guards.test.ts` enforces this).
- Each call is wrapped in pending-first `withAudit` with action `apple.stats.setup`, target
  `<product> · Apple usage stats` and params `{ appId, mode: 'create' | 'recreate', trigger }`.
- A scheduled or catch-up run audits as `SYSTEM_ACTOR` (`src/lib/audit/audit.ts`): `userId null`,
  `userEmail 'system (scheduler)'`, shown as "System" on the audit page. A manual "Refresh stats" audits as the
  user who clicked it.
- Guards instead of `allowedActions`: the call runs only when no usable request exists (`!req ∨
  req.stoppedDueToInactivity`). After a 403 (the key lacks the Admin role) the job records
  `cursor.apple.setupBlocked = { secretUpdatedAt, at }` and does not POST again on a schedule until the account's
  secret changes. A manual refresh may retry.
- No `refreshApp` afterwards; the stats row itself records the outcome (`needs_setup / admin_required` on 403).

## Consequences

- The audit log has rows without a user. The audit page and its queries must handle `userId null`.
- A wrong guard could repeat the POST every day. `setupBlocked` and the "no usable request" check keep this to at
  most one attempt per key, and each attempt is audited.
- The layering rule in ARCHITECTURE.md §4 gets one named exception (recorded there by the integration package),
  instead of a stats-shaped variant of `runStoreAction`.

## Alternatives considered

- **Route it through `runStoreAction`** — needs a fake stage, a fresh read with nothing to read and a pointless
  `refreshApp`. It also still needs an actor for scheduled runs.
- **Only an admin creates the request, from the UI** — every Apple app would need a manual setup click, and a
  request stopped for inactivity would stay stopped until someone noticed.
- **Do not audit it** — a store mutation without a trace contradicts ADR-0017.

## Implementation note (2026-10-13)

Implemented as decided: `src/lib/sync/stats-app.ts` is the only caller; `tests/guards.test.ts` fails if
`ensureStatsSetup(` appears in any other non-test file outside `src/lib/stores/**` or outside the
`withAudit('apple.stats.setup')` call; ARCHITECTURE.md §4 names the exception. Flow 10 asserts the System-actor
audit rows (create ok, recreate ok, 403 → error `permission`) and that a blocked app is not POSTed again on the
next scheduled run. The status stays Proposed until the owner confirms.
