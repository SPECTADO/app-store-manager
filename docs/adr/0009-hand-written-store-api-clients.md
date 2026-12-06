---
spoor_id: 487e5206-ef42-431c-88fa-296885c1318e
---
# ADR-0009: Hand-written store API clients behind a store adapter interface

- **Status:** Accepted
- **Date:** 2026-10-12
- **Deciders:** Claude, based on docs/research findings; scope agreed with Ladislav Soukup
- **Tags:** api, architecture, dependencies

## Context

Apple publishes no npm client for the App Store Connect API; community packages are either
stale or too fresh for the release-age rule, and the OpenAPI spec is 7.5 MB. Google's
`googleapis` package is roughly 215 MB and the scoped `@googleapis/androidpublisher` still
wraps a plain REST API. The app uses a small, well-defined subset of each API.

## Decision

We will write thin typed `fetch` clients for both stores, covering only the endpoints listed
in `docs/design/store-adapter.md`. Apple requests are signed with an ES256 JWT built with
`jose` (team keys only, 20-minute expiry, token reused until expiry). Google access tokens
come from `google-auth-library`'s JWT client with the androidpublisher scope. Both clients sit
behind `AppleStore` and `GoogleStore` TypeScript interfaces that have a LIVE and a MOCK
implementation; the rest of the app depends only on the interfaces. Types are hand-written
for the fields we read, not generated from the spec.

## Consequences

- No large or unvetted dependency; the HTTP surface is readable in one file per store.
- New endpoints are added by hand, with the research doc as the reference.
- The MOCK implementation lets the whole UI run and be tested without credentials
  (`STORE_MODE=mock`), and one contract test suite runs against both implementations.

## Alternatives considered

- **appstore-connect-sdk / node-app-store-connect-api** — unmaintained or unverified, and
  they still need our own state mapping on top.
- **openapi-typescript generated types** — the spec size slows tooling for little benefit
  given the handful of resources we touch.
- **googleapis** — package weight and an abstraction over an already simple REST API.
