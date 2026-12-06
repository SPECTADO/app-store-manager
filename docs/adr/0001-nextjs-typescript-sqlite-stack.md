---
spoor_id: cbb98417-139d-499d-90a8-85463556aace
---
# ADR-0001: Single-process Next.js + TypeScript + SQLite stack

- **Status:** Accepted
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (owner); proposed by Claude
- **Tags:** stack, database, frontend

## Context

Store Manager is a small internal tool used by a handful of people. It must talk to two
HTTP APIs (App Store Connect, Google Play Developer), keep a cache of store state, run a
periodic sync, and serve a web UI. Operational simplicity matters more than horizontal scale.

## Decision

We will build one TypeScript codebase on Next.js (App Router) that serves the UI, the server
actions and route handlers, and hosts the background sync in the same process. Data lives in
a single SQLite file accessed through Drizzle ORM. UI styling uses Tailwind CSS.

## Consequences

- One deployable, one process, no external database or queue to operate.
- SQLite limits us to a single writer process; fine for this scale, revisit if multi-instance
  deployment is ever needed.
- Server-side code and UI share types and validation (zod) without an API contract layer.
- Native SQLite driver choice and Docker base image are tied together (see ADR-0007 once
  research settles the driver).

## Alternatives considered

- **SvelteKit + SQLite** — equivalent, but the owner and the wider ecosystem lean React.
- **Separate Node API + React SPA** — two deployables and a duplicated type layer for no gain
  at this size.
- **Existing work stack (PHP/.NET/Python)** — store SDK and JWT tooling is weakest there.
