# ADR-0025: The tool manages store-account users of both stores, with opt-in key escalation

- **Status:** Accepted
- **Date:** 2026-12-06
- **Deciders:** Ladislav Soukup
- **Tags:** security, store-users, apple, google-play

Refines ADR-0023. Related: ADR-0003, ADR-0015, ADR-0027.

## Context

Store-account users (App Store Connect team users and invitations, Play Console developer-account users and
grants) need full management in both stores, not a read-only view. Apple needs a **team** key with the Admin role
for the Users API. Play needs the service account to hold the account permission Admin (all permissions) and the
account's Developer ID. Until now the docs asked for an App Manager key and per-app Play permissions only.

## Decision

- The tool manages App Store Connect team users and invitations (invite, change roles and app access, cancel,
  remove) and Play developer-account users and per-app grants (invite with grants, change permissions, set or
  remove a grant, remove), admin-only, through `runAccountAction` (ADR-0027).
- Reads are **on demand and never cached** (ADR-0015 amendment): store users are not snapshotted and the pages are
  `force-dynamic`.
- The escalation is **opt-in**: Apple an Admin-role **team** key (not an individual key), Google Admin permission
  plus a Developer ID stored on the account (a number, not a secret). An account with weaker credentials keeps
  working for every other function. A 403 is a **setup hint**, not an error: `getStoreUsers` returns a setup state
  rendered with the text of `STORE_USER_SETUP`, whose Apple title is "Store-account users need a team key with the
  Admin role". `health.usersAccess` (ok, forbidden) drives a neutral status line and never affects sync health.
- **Self-lockout rules.** Apple: the Account Holder cannot be changed or removed; limited app access only for the
  five limitable roles. The tool cannot tell which team user owns an individual key, so it cannot guard against
  removing that user; the dialogs warn and the docs require a team key. Google: `partial` users (the owner) cannot
  be managed; the service account cannot be removed, cannot lose `CAN_MANAGE_PERMISSIONS_GLOBAL`, and none of its
  grants can be edited from the tool.
- **Store-user audit rows are admin-only** (`apple.user.*`, `google.user.*`, `google.grant.*`): `queryAudit` and
  `auditFilterOptions` take the viewer and exclude them in SQL for a member. Emails appear only in the audit target,
  never in params, progress or logs.
- **Play testers stay read-only.** The API exposes only Google Groups per track; individual testers and the join
  link are not in the API. An admin stores the join link per track (`play_join_links`, DB only, audited as
  `google.link.set`); members see and copy it. It is never derived from the package name.
- Tool roles stay admin and member; the tool creates no TestFlight groups or Play tracks.

## Consequences

- Trade-off: a store-user-capable account needs a stronger key than the rest of the tool. The secret stays
  write-only (ADR-0003) and no `decryptSecret` caller changed.
- The first real Apple role change is checked by hand (the live suite never runs `updateTeamUser` or
  `removeTeamUser`).
- Several behaviours are unconfirmed until a live run (invitation shape for Play, `visibleApps` in the user PATCH);
  each is designed for both outcomes (design doc section 9).
- The README, security.md section 16 and the setup hint all state the team-key requirement.

## Alternatives considered

- **Read-only view of store users** — rejected in ADR-0023.
- **Apple only** — rejected in ADR-0023.
- **Editing Google Groups** and **deriving the join link** — rejected; neither is in the API or reliably derivable.
- **A last-Admin guard for Apple** — impossible to implement correctly (the owner of an individual key is unknown);
  the Account Holder rule plus the team-key requirement replace it.
