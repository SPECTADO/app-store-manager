---
spoor_id: 44ce6031-36e8-4b39-8bbd-6d20c646ef1d
adr: 23
title: "v2 rework: six primary functions; Apple builds are expired not deleted, Google testers and builds read-only, store-account users fully managed"
status: accepted
date: 2026-12-06
deciders: [ladislav.soukup@gmail.com]
drafted_from: [m14]
tags: [brief, v2, scope]
anchors: [BRIEF.md]
---
# v2 rework: six primary functions; Apple builds are expired not deleted, Google testers and builds read-only, store-account users fully managed

Status: Accepted, 2026-12-06, decided by Ladislav Soukup. Refined by ADR-0024 (expire, never delete), ADR-0025 (store-account users), ADR-0026 (channel dashboard) and ADR-0027 (account-level action path).

## Context
Apple's API has no build DELETE, so bulk expiry is the only cleanup option, and expiry cannot be undone. The Android Publisher v3 API has no delete for bundles or APKs, and the Google Play testers API exposes only Google Groups, with no email lists or join link. Store-account users (App Store Connect teams and Play Console developer accounts) need full management in both stores, not just a read-only view. The full rationale is in BRIEF.md, "Amendment 2026-12-06".

## Decision
We will make Apple build cleanup a bulk expire action. Builds in the live version or in review cannot be selected, and builds in test groups require extra confirmation. Google builds and testers will be read-only, and sending a build becomes one confirmed step. Store-account users will be fully managed in both stores, limited to tool admins.

## Consequences
- Trade-off: store-account users need an Apple Admin-role key and a Google Developer ID per account.
- Trade-off: Apple build expiry is irreversible, and Google builds cannot be removed from the tool.
- Trade-off: adding a build to an external TestFlight group also submits it for beta review, so that step needs confirmation.
- Tool roles stay admin/member, and the tool will not create TestFlight groups or Play tracks.

## Alternatives considered
- Read-only view for store-account users (rejected).
- Apple-only management for store-account users (rejected).
- Blocking every in-use build, in favor of selection rules (rejected).
- Google "remove from track" bulk action (rejected).
- Editing Google Groups (rejected).
- Deriving the join link from the package name (rejected).
