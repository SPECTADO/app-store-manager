---
spoor_id: 1e35ef7d-64f5-4c58-aa1d-5c3424a056ae
---
# ADR-0002: Self-hosted single Docker container with SQLite on a volume

- **Status:** Accepted
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (owner); proposed by Claude
- **Tags:** deployment, hosting

## Context

The tool holds credentials that can submit and release apps to production stores. The owner
runs their own servers and does not want those keys on third-party hosting.

## Decision

We will ship one Docker image (Next.js standalone output) plus a `docker-compose.yml`. The
SQLite database lives on a mounted volume at `/data`. Secrets (master encryption key, session
secret, bootstrap admin) come from environment variables. TLS and network exposure are the
reverse proxy's job, outside the container.

## Consequences

- `docker compose up` is the whole deployment story; backups are a file copy of the volume.
- No PaaS features (managed Postgres, autoscaling); not needed.
- The image must build the native SQLite driver, which constrains the base image choice.

## Alternatives considered

- **PaaS (Vercel, Fly, Railway)** — keys leave the owner's infrastructure; SQLite needs a
  persistent disk workaround.
- **Bare `npm start` on a server** — works, but Docker gives a reproducible runtime and the
  same artifact for dev and prod.
