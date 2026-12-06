---
spoor_id: 4bdd3f08-b414-4193-b4c7-4399deae9e2b
---
# ADR-0004: Local email + password auth with admin and member roles

- **Status:** Accepted
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (owner); proposed by Claude
- **Tags:** security, auth, users

## Context

A small team needs accounts. No identity provider integration was requested, and a release
tool should not depend on an external login service being reachable.

## Decision

We will implement local accounts: email + password, hashed with a memory-hard algorithm,
server-side sessions in a signed HTTP-only cookie. There is no self-signup; an admin creates
a user and the user sets their password through a one-time invite link. The first admin is
bootstrapped from environment variables on first start. Two roles:

- **admin** — everything, plus user management and store account management.
- **member** — operate products: testing channels and releases.

Everyone sees every product. The session and user model leave room for TOTP later.

## Consequences

- No external auth dependency; password reset is "admin sends a new invite link".
- No per-user app scoping; add a product-to-user table if that need appears.
- 2FA and SSO are explicitly deferred (see BRIEF.md).

## Alternatives considered

- **SSO via Google Workspace / Microsoft** — needs an OAuth client on the company side and
  ties login to an external service; deferred until asked for.
- **Per-user app scoping** — not needed by the team today.
