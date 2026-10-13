# ADR-0014: Release stages are derived from store state and gate both UI and services

- **Status:** Proposed
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (owner, to confirm); proposed by Claude
- **Tags:** domain, releases, safety

## Context

A release walks through several store states (draft, in review, approved, rolling out, halted, rejected) and
can fail halfway (an Apple submission whose item exists but was never submitted, a phased step that failed).
A stored wizard state would drift from the stores and could not resume after a partial failure or a change
made in the store consoles.

## Decision

The stage is always derived from fresh store data by pure functions in `src/lib/domain/release-stage.ts`:
Apple has independent `pending` (settling, none, draft, ready_for_review, in_review, unresolved,
awaiting_release, releasing) and `rollout` (phased INACTIVE / ACTIVE / PAUSED / COMPLETE) values; Google has
one `PlayReleaseStage` for production. `allowedAppleActions`, `allowedPlayActions`, `allowedBuildActions`
and `allowedPromote` decide which buttons render and, again on a fresh read inside `runStoreAction`, whether
a service may call the store. A refusal throws `GuardError` and is audited as kind `guard`. Planners
(`planAppleDraft`, `planTrackUpdate`) compute only the remaining steps.

## Consequences

- Wizards resume after any partial failure: a re-run executes only the remaining steps (flow test 5).
- No wizard state table; nothing to drift.
- Every mutation costs one extra store read for the guard.
- As built, `allowedAppleActions` takes the full stage detail (it needs the build and phased state), and
  `pending: null` (a state the table does not cover) offers no action.

## Alternatives considered

- **Stored wizard state** — simpler screens, but drifts and cannot resume after console changes.
- **Guard only in the UI** — a crafted POST could fire an action in the wrong stage.
