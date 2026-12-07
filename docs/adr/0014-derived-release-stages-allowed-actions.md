---
spoor_id: 603b5a89-54c9-42be-944c-261f4a23fe13
---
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

## Amendment 2026-12-06 (v2 rework, decided by Ladislav Soukup)

- A new Apple action `sendToReview` is offered in the stages none, draft and ready_for_review. It is one confirmed
  step that plans and runs the missing draft steps (create or rename the version, attach the build, what's new,
  release type, phased) and then submits, as one audited action `apple.release.send`. `allowedAppleActions` keeps
  `saveDraft` and `submitForReview` (used by the `unresolved` edit and by resume). The version string is always the
  build's marketing version (Apple attaches a build only to the version of its own train); builds are checked by
  `appleSendEligibility`, the stage by `sendToReviewRefusal`. Every predictable refusal happens before the first
  write; the action is resumable because each step is a diff against fresh store state.
- Adding a build to an external TestFlight group submits it for Beta App Review in the same audited action when
  `needsBetaReview` says so; the stage guard of the group is `groupSendRefusal`.
- Expiry guards (`allowedExpire`) are derived from fresh store data in the same way and fail closed (ADR-0024).
