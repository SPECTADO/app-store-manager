---
spoor_id: 7788cf9e-22fa-4f73-825a-a83a1276527f
---
# ADR-0013: Play edits use one lock per account, ERROR_IF_IN_REVIEW and a full read-back PUT

- **Status:** Proposed
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (owner, to confirm); proposed by Claude
- **Tags:** google-play, concurrency, safety

## Context

Every Google Play change goes through an edit. Opening a second edit for a package invalidates the first, a
commit can silently cancel a review in progress unless told otherwise, and a hotfix after a halted staged
rollout must replace that release without dropping the live one. What Play does with a superseded inProgress
or halted release, and whether a track PUT replaces or merges, are UNCONFIRMED until the live probe.

## Decision

- One FIFO edit lock per store account (`google/edit-lock.ts`, on the runtime object, ADR-0011). The sync
  holds it only for its edit trio (insert, tracks, delete); `releases.list` runs outside it.
- Every commit sends `changesInReviewBehavior=ERROR_IF_IN_REVIEW`. A `CHANGES_ALREADY_IN_REVIEW` answer
  becomes `state_conflict` with "Changes already in review: wait, or cancel the review in Play Console". It is
  never retried and there is no in-app cancel-and-resubmit.
- Track updates read the track inside the edit and PUT the full release list computed by the pure
  `planTrackUpdate`. Releases the plan drops are listed in the dialog and must match the user-confirmed
  `expectSuperseded` (typed confirmation for production); a mismatch is `state_conflict` before any write.
- `edit_invalid` re-runs the whole session once. An uncommitted edit is always deleted.

## Consequences

- Sync and actions never invalidate each other's edit (flow test 8 checks the edit sequence).
- A member sees exactly which releases a change replaces; Play cannot silently cancel a review.
- As built, LIVE promote also reads `releases.list` inside the edit for NOT_APPROVED releases (planner input);
  LIVE reuses omitted notes only from the target track, so the wizards pass notes explicitly.
- The PUT replace-vs-merge semantics and the fate of superseded releases stay UNCONFIRMED until the live
  contract run; `planTrackUpdate` is the single place to change.

## Alternatives considered

- **PATCH tracks** — merges unpredictably with existing releases; never used.
- **CANCEL_IN_REVIEW_AND_SUBMIT** — would silently withdraw a review; forbidden by a grep guard.

## Amendment 2026-12-06 (v2 rework, decided by Ladislav Soukup)

The typed package-name token is required **only when the fresh plan supersedes at least one release** (a halted or
in-progress rollout, a draft, a rejected release, or the live release being retired). A send that supersedes
nothing is a plain confirm (C1). The dry-run (`sent`, `superseded`) is always shown in the dialog and
`expectSuperseded` stays mandatory, so a mismatch is still a `state_conflict` before any write. Every commit still
uses `ERROR_IF_IN_REVIEW`. The new store-user calls and `listBuilds` take no edit lock; this ADR does not apply to
them. Tester writes do not exist (ADR-0025).
