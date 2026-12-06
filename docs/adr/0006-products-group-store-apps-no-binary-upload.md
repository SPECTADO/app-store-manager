---
spoor_id: 31d6a0ac-6f4c-4ba7-8a4a-181f89dddb07
---
# ADR-0006: Products group one Apple app and one Google app; builds come from CI

- **Status:** Accepted
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (owner); proposed by Claude
- **Tags:** domain-model, scope

## Context

The same product ships on both stores under different store accounts and identifiers. The
team wants one dashboard row per product. Binaries are already uploaded by CI pipelines.

## Decision

We will model a **Product** that owns zero or one **Apple app** (an App Store Connect app
under some Apple store account) and zero or one **Google app** (a package name under some
Google Play store account). Single-store products are allowed. Store Manager never uploads
IPA or AAB files; it only lists and acts on builds the stores already hold.

## Consequences

- The dashboard, channels and release screens are organised by product, with a per-store
  pane inside.
- Google Play has no "list my apps" API, so Google apps are linked by typing the package
  name and verifying it with one API call.
- Binary upload would be a large separate feature with file streaming; it stays out.

## Alternatives considered

- **Flat list of store apps** — simpler schema, but the team thinks in products.
- **Upload from the browser** — large-file handling and processing polling for little gain
  while CI already does it.
