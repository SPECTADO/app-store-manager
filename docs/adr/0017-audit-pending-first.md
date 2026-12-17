---
spoor_id: 3fc62c65-c6e9-4767-9b5b-eb0c46853b91
---
# ADR-0017: Audit rows are written as pending before the store call

- **Status:** Proposed
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (owner, to confirm); proposed by Claude
- **Tags:** audit, safety

## Context

Some store calls are irreversible (an Apple release request, a Play commit). If the process crashes during
such a call, an audit row written only afterwards would never exist, and nobody could tell that the action
was attempted.

## Decision

`withAudit()` (`src/lib/audit/audit.ts`) inserts the row with `outcome='pending'` and its allow-listed params
before calling the adapter, and does not call the adapter if that insert fails. Multi-step methods report
`progress` between steps (for example `{submissionId, itemCreated}`), so a failed step leaves the finished
steps on record. The row is finalized as `ok` or `error` (kind, code, redacted store message). At boot,
`sweepInterrupted()` turns rows still `pending` into `error` with kind `interrupted`. Guard refusals and
admin actions are recorded with the same table (`recordAudit` for one-shot rows).

## Consequences

- Every attempted mutation leaves a trace, including after a crash; the audit page shows interrupted rows.
- One extra DB write per action.
- Params are per-action allow-lists: a key missing from `audit/params.ts` is dropped silently. Release notes and
  tester emails are never params (the tester email is the row's target).

## Alternatives considered

- **Write the row after the call** — simpler, but a crash during an irreversible call leaves no trace.
- **Log lines only** — not visible in the UI and not queryable per product.
