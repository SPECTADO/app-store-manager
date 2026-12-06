---
spoor_id: bec0e5f2-a102-44a8-b359-59ed00fb6521
---
# ADR-0008: Opaque database-backed session and invite tokens

- **Status:** Accepted
- **Date:** 2026-10-12
- **Deciders:** Claude (within ADR-0004 agreed with Ladislav Soukup)
- **Tags:** security, auth

## Context

ADR-0004 fixes local password auth. Sessions must be revocable (a user removed by an admin
must lose access immediately) and the implementation should be small and hard to get wrong.

## Decision

We will issue a random 256-bit session token in an `httpOnly; Secure; SameSite=Lax` cookie
and store only its SHA-256 hash in a `sessions` table with user id, expiry and last-seen time.
Invite links and password resets use the same pattern in an `invites` table with a short
expiry and single use. No JWT or encrypted-cookie library is involved in sessions. Every
server action and page re-validates the session against the database; `proxy.ts` only redirects
unauthenticated requests to the login page.

## Consequences

- Logout, user deactivation and "sign out everywhere" are a row delete.
- One indexed database read per request; negligible at this scale.
- Adding TOTP later is a column on `users` and a step in the login action.

## Alternatives considered

- **iron-session sealed cookie** — stateless, so no revocation without an extra denylist.
- **jose-signed JWT carrying a session id** — adds a signing secret and a library for no
  benefit once a sessions table exists anyway.
