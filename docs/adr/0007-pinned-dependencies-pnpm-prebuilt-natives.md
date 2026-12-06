---
spoor_id: d033af9a-acc8-4539-b57b-9962fb2ccc76
---
# ADR-0007: Exact-pinned dependencies via pnpm with a release-age delay; prebuilt native modules

- **Status:** Accepted
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (standing dependency-safety rule); versions chosen by Claude from docs/research/stack-versions.md
- **Tags:** dependencies, build, security

## Context

The owner's standing rule applies a release-age delay to every package install. The app needs
two native modules (SQLite driver, Argon2) that must build inside a slim Docker image.

## Decision

We will use pnpm with `minimum-release-age=10080` (7 days) in the project `.npmrc`, exact
version pins (no caret ranges) and a committed lockfile. Initial pins are the newest stable
versions published on or before 2026-09-28: Next 16.3.8 (security fix release of 2026-09-30, inside the delay), React 19.3.0, TypeScript 5.9.3,
Tailwind 4.3.3, drizzle-orm 0.45.3, drizzle-kit 0.31.11, better-sqlite3 13.0.3, zod 4.6.5,
jose 6.2.12, @node-rs/argon2 2.2.1, google-auth-library 11.1.0, croner 10.0.1, vitest 5.0.2,
eslint 9.39.5. Native modules are limited to ones that ship prebuilt binaries in the tarball
(better-sqlite3 13, @node-rs/argon2) so the Docker build needs no compiler. Base image is
`node:22-bookworm-slim`. TypeScript stays on 5.9 until Next and drizzle-kit confirm 7.x.

## Consequences

- Fresh releases wait a week before they can be installed; security fixes included.
- pnpm blocks postinstall scripts by default, which is the desired hygiene.
- Upgrades are deliberate: bump a pin, review the lockfile diff, run `pnpm audit`.
- Node 22 reaches end of life 2027-04-30; plan a move to Node 24 before then.

## Alternatives considered

- **npm** — installed npm 10 does not enforce a release-age setting.
- **argon2 (node-gyp) / node:sqlite** — argon2 needs a compile fallback; node:sqlite is
  still experimental and unsupported by stable drizzle.
- **Alpine base image** — works with the musl prebuilds but gains little over slim Debian.
