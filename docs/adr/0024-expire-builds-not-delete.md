# ADR-0024: Apple builds are expired, never deleted; Play artifacts are list-only

- **Status:** Accepted
- **Date:** 2026-12-06
- **Deciders:** Ladislav Soukup
- **Tags:** builds, apple, google-play, safety

Refines ADR-0023.

## Context

Neither store lets an API client delete a build. Apple has no build DELETE; the only cleanup is
`PATCH /v1/builds/{id}` with `expired=true`, which cannot be undone and cuts testers off from the build. The
Android Publisher v3 API has no delete or deactivate for bundles or APKs and returns no upload date. The BRIEF
asks for build cleanup, so the tool needs a safe expiry path and an honest read-only view for Play.

## Decision

- Apple builds are **expired**, never deleted. `expireBuild` sends `expired=true` and nothing else; the tool never
  sends `expired=false` and has no call that deletes a build (grep guards enforce both).
- Expiry is an **admin-only bulk action** (`expireAppleBuilds`: `requireAdmin` plus `assertAdmin`), 1 to 50 builds
  per call, confirmed by the typed token `expire <N>`, run through `runStoreBatch` (ADR-0027) with **one
  pending-first audit row per build**.
- The guards **fail closed**. Two independent sources must agree that a build is free: the builds inventory
  (`listBuilds`, `include=appStoreVersion`) and `protectedBuilds` derived from a fresh `getReleaseContext`
  (`include=build`, already validated live). A build is protected when either says so. Refused: already expired,
  not processed (only VALID builds), the live version (including removed-from-sale), a version in App Store
  review or approved, a version in an unknown state, a build in Beta App Review (App Store review **and** Beta App
  Review both block), and the previous version while a phased release is active or paused.
- A build that sits in a TestFlight group or is attached to an editable version is allowed but needs an extra,
  per-build confirmation: the ids the dialog showed as in use are posted as `confirmInUseIds`, and a build that
  became in use after the dialog was rendered is refused ("Now in use: review and confirm again").
- Play bundles and APKs are **list-only** (`/builds/google`): version code, type, label and tracks, with the note
  that the API has no upload date and cannot delete or deactivate an artifact.
- API limits, stated verbatim in the README: no build delete on either store; Play testers and join links are not
  in the API; Play has no upload date.

## Consequences

- Expiry is irreversible: the dialog says "Expiry cannot be undone. Testers lose access to these builds."
- Builds assigned to individual testers (not through a group) are not read, so such a build is not marked "in
  use"; the dialog sentence covers it.
- A `listBuilds` query combining five includes was never executed live before the rework; because the guard does
  not rest on it alone, an empty `appStoreVersion` relationship cannot make the live build expirable. The live run
  closes the question (design doc section 9).
- The mock does not refuse live or in-review builds (Apple's rule is unverified); the service guard does.

## Alternatives considered

- **Block every in-use build** — safer, but it makes cleanup of old group builds impossible; selection rules and a
  per-build confirmation were chosen.
- **A "remove from track" bulk action for Google** — it does not delete the artifact and would mislead.
- **Member access to expiry** — rejected: irreversible, so admin-only.
