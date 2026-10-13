# Store Manager — Brief

Agreed 2026-10-12 with the owner (Ladislav Soukup).

## Goal

A simple self-hosted web app to operate Apple App Store Connect and Google Play across
multiple accounts and apps: see what version is where, manage pre-release channels, and
push releases through review to the public.

## In scope (v1)

- **Store accounts.** Any number of Apple teams (App Store Connect API key: Issuer ID,
  Key ID, .p8) and Google Play developer accounts (service account JSON). Secrets are
  AES-256-GCM encrypted at rest with a master key from an env var and are write-only
  after entry (label and key identity stay visible; secret can be replaced, never read).
- **Products.** A product groups zero or one Apple app and zero or one Google app
  (each from some connected store account). Single-store products allowed.
- **Dashboard / stats.** Per product and store: live version, version in public testing
  (TestFlight external / Play open testing), version in private testing (TestFlight
  internal / Play internal + closed), anything pending review. Background sync every
  10 minutes into SQLite, "last synced" stamp, "refresh now" button. No download counts.
- **Pre-release channels.** TestFlight: list builds, add/remove a build from internal and
  external groups, submit for external beta review, add/remove tester emails inside
  existing groups. Google Play: internal, closed and open tracks, promote a build to a
  track, show tester Google Groups. No group/track creation or deletion.
- **Releases.** Apple: create a version, pick a build, set "What's New", submit for review,
  release after approval, optional phased release. Google: pick an uploaded build,
  promote to production, set release notes, optional staged rollout percentage, halt or
  resume. Release notes are plain text entered once and copied to every existing locale.
- **Users.** Email + password, admin-created via invite link (no self-signup). Roles:
  admin (users, store accounts) and member (operates apps). Everyone sees every app.
  Password hashing and session design leave room for TOTP later.
- **Audit log.** Every mutating store action records user, time, target and outcome;
  visible in the UI.
- **Delivery.** Next.js (App Router) + TypeScript, SQLite via Drizzle, Tailwind UI.
  Single Docker image + compose file, SQLite on a volume. English UI. Name: Store Manager.

## Out of scope (v1)

- Uploading IPA/AAB binaries (builds arrive from CI).
- Screenshots, metadata, pricing, in-app purchases, per-locale release notes.
- Creating/deleting TestFlight groups or Play tracks.
- SSO, 2FA, per-user app scoping.
- Install/download analytics.

## Constraints

- Built against mock store adapters plus contract tests first; live validation happens
  when the owner drops real credentials into a named local untracked file. Keys are
  never pasted into chat.
- Dependencies follow the release-age delay (dependency-safety).
- Significant decisions go to `docs/adr/`.

## Done when

- A fresh clone runs with `docker compose up`, an admin is bootstrapped from env, and the
  owner can: add a store account, link apps into a product, see the dashboard populate
  from the mock adapters, move a build between TestFlight groups / Play tracks, and walk
  a release through submit → release on both stores, with every action in the audit log.
- Unit and contract tests pass in CI-less `npm test`; docs (README, ARCHITECTURE.md,
  ADRs) describe what was built.

## Amendment 2026-10-13: basic usage stats (v1.1)

Agreed with the owner after research (docs/research/apple-analytics-reports.md,
google-play-reporting.md, stats-definitions.md).

- Per store app, two numbers, refreshed **once a day** by the scheduler and shown on the
  dashboard and product page with an "as of <date>" stamp and a tooltip stating the definition:
  - **Apple "Downloads (30d)"**: sum of first-time downloads over the last 30 complete days from
    the Analytics Reports API "App Store Downloads" daily report (redownloads stored separately).
  - **Apple "Avg. daily active devices (30d)"**: average of the daily Unique Devices sums from the
    "App Sessions" report; opted-in users only, 5-day lag. Never labelled "active users".
  - **Google "Installs (30d)"**: sum of Daily User Installs over the last 30 dates from the Play
    statistics export in Cloud Storage (`stats/installs/installs_<pkg>_<yyyyMM>_*.csv`).
  - **Google "Active devices (30d)"**: latest "Installs on active devices" from the same export.
- Setup the tool performs or asks for: an ONGOING analytics report request per Apple app
  (created by the tool, needs an Admin-role key; a 403 is shown as a setup hint, not an error
  loop); a per-Google-account Cloud Storage bucket id (`pubsite_prod_rev_…`) entered by an
  admin; the service account needs "View app information" and the read-only storage scope.
- Mock mode produces deterministic stats. Missing data shows "n/a" with the reason.
- Out of scope: Play Reporting API distinct users, Apple Sales Reports (vendor number),
  per-country or per-version breakdowns, charts.
