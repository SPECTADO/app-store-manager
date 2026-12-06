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

## Amendment 2026-12-06: rework around six primary functions (v2)

Agreed with the owner (Ladislav Soukup) after a code gap analysis and a store-API feasibility check
against the App Store Connect OpenAPI spec 4.6.1 and the androidpublisher v3 discovery document.
Everything already built (usage stats, backup, audit log, health, advanced release controls) stays.

### The six functions

1. **Production.** Per store app, a view of the currently released version: version, build, state,
   release type, rollout. Any eligible uploaded build can be sent to store review as a new version in
   **one confirmed step**: pick a build, fill one form (Apple: version string prefilled from the build,
   What's New, automatic or manual release, phased release; Google: release notes, optional staged
   rollout), confirm once. Apple creates the version, attaches the build and submits. Builds that are
   not eligible are listed with the reason. Cancel review, resubmit, manual release, phased and
   rollout controls stay.
2. **Pre-release channels.** Any uploaded, usable build can be sent to a test channel.
   TestFlight: every existing beta group is managed as found; the team's usual pair is one internal
   and one public (external) group. Adding a build to an external group submits it for beta review in
   the same step when a review is needed. Google Play: the internal track and every closed track as
   found; open testing is shown only when it holds a release. No creation or deletion of groups or
   tracks.
3. **Testers and join links.** TestFlight: add and remove testers per group (several emails at once),
   show and copy the public link, enable or disable it, set or clear its tester limit.
   Google Play: **read-only**. The API exposes only the Google Groups of a track (no individual
   emails) and no join link, so the tool shows the Google Groups plus a join link an admin stored
   for that track. Changes stay in Play Console.
4. **Store account users.** The users of the App Store Connect team and of the Play Console
   developer account (not the tool's own logins): list with roles and app access, invite, change
   roles and app access, remove, cancel a pending invitation. Tool admins only, every change audited.
   Needs an Apple API key with the Admin role, and for Google the Developer ID entered per account
   plus a service account allowed to manage users. A weaker key gives a clear setup hint, not an error.
5. **Builds.** Per store app, a list of all uploaded builds (Apple: also processing, invalid and
   expired) with version, build number, upload date, state and where each is used. Apple: multi-select
   bulk **expire** (the API has no delete; expiry is irreversible, so the UI says "expire"). Builds
   in the live version or in store review cannot be selected; builds in a test group need an extra
   confirmation. Per-build result report. Tool admins only. Google: read-only list (versionCode,
   label, tracks); the Play API cannot delete or deactivate an artifact.
6. **Dashboard.** Per product and store, one row per channel: production, each TestFlight group,
   Play internal, each Play closed track (open testing when used), with version, build and one state
   from a fixed vocabulary (available, in review, waiting for review, rejected, rolling out, halted,
   approved, processing, needs action, empty). Links lead to the channel's management screen. Icons,
   usage stats, the "needs attention" filter and the sync stamp stay.

### Unchanged
- Tool logins keep two roles, admin and member. Members operate production, channels and testers;
  admins additionally manage store-account users, expire builds, and everything that was admin-only.
- iOS only on the Apple side. No binary upload. Mock adapters first; live validation by the owner.

### Done when
- In mock mode each of the six functions can be walked end to end in the UI, every mutation is in the
  audit log, and `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm build` are green.
- README, ARCHITECTURE.md, the design docs and ADRs describe what was built, including the API limits
  above.
