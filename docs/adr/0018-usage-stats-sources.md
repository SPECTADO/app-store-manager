---
spoor_id: 29d91a4b-9e41-4091-8232-99f72396e7c3
---
# ADR-0018: Usage stats come from Apple Analytics Reports and the Play statistics export, once a day

- **Status:** Accepted
- **Date:** 2026-10-13
- **Deciders:** Ladislav Soukup (owner); researched and proposed by Claude
- **Tags:** stats, api, scheduler

## Context

The owner asked for "active users and downloads in the last 30 days" per app, refreshed daily.
Neither store exposes a true 30-day active-user count through an API. Apple's Analytics Reports
API gives complete download counts and opt-in-only session data; Google's Reporting API covers
vitals only, while installs and active-device counts exist only in the Cloud Storage export.

## Decision

We will fetch, once a day:
- Apple: the "App Store Downloads" daily report (first-time downloads summed over 30 complete
  days, redownloads kept separately) and the "App Sessions" daily report (average of daily
  Unique Devices over 30 days), through an ONGOING analytics report request the tool creates per
  app.
- Google: the monthly `stats/installs` CSVs from the account's Play bucket (sum of Daily User
  Installs over 30 dates; latest "Installs on active devices").
Labels state what the number is: "Downloads (30d)", "Avg. daily active devices (30d)",
"Installs (30d)", "Active devices (30d)", each with an "as of" date and a tooltip caveat.

## Consequences

- The Apple key needs the Admin role once per app to create the report request; afterwards any
  reporting role can download. A 403 becomes a visible setup hint.
- Each Google account gains a bucket id field; the service account needs "View app information"
  and a second token with the read-only storage scope.
- Numbers lag the stores by 2 to 7 days and never claim parity with the consoles' dashboards.
- Apple report data starts 24 to 48 hours after the request is created; the UI shows "pending".

## Alternatives considered

- **Apple Sales Reports** — needs a vendor number per account and a Sales/Finance role; only
  gives units, so active devices would still need the Analytics API.
- **Play Reporting API `distinctUsers`** — a per-period normalisation value Google says not to
  aggregate; no installs metric at all.
- **Live fetch on page load** — report downloads are multi-step and lag by days; daily is enough.

## Amendments

- **2026-10-13 (live observation, recorded by the S5 integration):** the Apple report is named "App Downloads
  Standard" (category COMMERCE), not "App Store Downloads"; the sessions report is "App Sessions Standard"
  (APP_USAGE). Read every "App Store Downloads" above as "App Downloads". Matching is by category plus name, Standard
  preferred (docs/research/apple-analytics-reports.md "Live observations").
- **2026-10-13 (owner, with the stats design):** because the request needs an Admin key once per app, replacing an
  Apple secret now accepts any key of the **same Issuer ID** (was: the same Key ID); `keyIdentity` follows the new
  Key ID and the audit entry records `newKeyIdentity`. An admin can thus rotate to an Admin key, let the tool create
  the requests, and rotate back. Google keeps "same client_email". Saving a new secret clears the Apple
  `setupBlocked` guard and the 1 h manual-refresh throttle of the account's apps.
