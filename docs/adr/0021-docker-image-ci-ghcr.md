# ADR-0021: GitHub Actions builds the Docker image and pushes it to GHCR

- **Status:** Accepted
- **Date:** 2026-10-14
- **Deciders:** Ladislav Soukup (owner); proposed by Claude
- **Tags:** deployment, ci

## Context

Until now the image was built on the deploy host with `docker compose up --build` (ADR-0002), and nothing checked in CI
that the Dockerfile still builds. The owner asked for a GitHub workflow that builds the Docker image. `BASE_URL` is a
build argument: its host is baked into the server-action allowed origins when `next build` runs (security.md §5).

## Decision

`.github/workflows/docker.yml` builds the image with Buildx (linux/amd64, GitHub Actions layer cache).
- Pull requests to main: build only, as a check. `next build` also type-checks, tests included.
- Pushes to main, `v*` tags and manual runs: build and push `ghcr.io/piletilevi/app-store-manager` with
  `GITHUB_TOKEN` (`packages: write` on that job only). Tags: `latest` (main), `sha-<short>`, and `X.Y.Z` plus `X.Y`
  for a `vX.Y.Z` tag.
- The build argument `BASE_URL` comes from the repository variable `BASE_URL` (Settings → Variables → Actions).
  Unset means no baked origin, and the proxy must forward `Host` (README, deployment notes).
- Actions are pinned to commit SHAs of releases at least 7 days old (ADR-0007 hygiene).

## Consequences

- A deploy host can `docker pull` instead of building. It needs `docker login ghcr.io` with a token that can read
  packages, because the package is private like the repository.
- The published image serves one deployment: its `BASE_URL` is fixed at build time. A second deployment with
  another URL builds its own image (or relies on Host forwarding).
- amd64 only. An arm64 host builds locally with `docker compose build`, or the workflow adds the platform with QEMU.
- No secret enters the build: `.dockerignore` keeps `.env`, `.local-credentials` and `data` out of the context.

## Alternatives considered

- **Build only, no push**: a CI check alone. Deploys would keep building on the host.
- **Docker Hub or a private registry**: needs extra credentials as repository secrets. GHCR works with `GITHUB_TOKEN`.
- **Runtime `BASE_URL` only**: not possible. Next serializes `next.config` into the standalone server at build time.
