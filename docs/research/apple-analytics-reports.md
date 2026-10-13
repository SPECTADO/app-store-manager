# Apple App Store Connect: downloads and active users (Analytics Reports API vs Sales Reports)

Researched 2026-10-13. Base URL `https://api.appstoreconnect.apple.com`. Same JWT auth as [app-store-connect-api.md](app-store-connect-api.md).
Sources: OpenAPI spec 4.5.1 ([zip](https://developer.apple.com/sample-code/app-store-connect/app-store-connect-openapi-specification.zip), all paths/params/enums/status codes below), Apple doc render feed
(`developer.apple.com/tutorials/data/documentation/appstoreconnectapi/...` and `.../analytics-reports/...`), Apple help pages. Forum posts are labelled **(forum)**: Apple staff or developer anecdote, not documentation.
Anything not confirmed in a primary source is **UNCONFIRMED**.

## TL;DR

- **Downloads 30d**: both routes work. Recommend **Analytics Reports "App Store Downloads" (Standard, DAILY)** as the primary (per-app, no vendor number, not opt-in limited, gives first-time vs redownload split) **or** Sales Reports if we accept one extra per-account field (vendor number) in exchange for a much simpler pipeline. See section 6 for the decision.
- **Active users**: Apple has **no rolling-30d active-user metric**. Closest: **App Sessions** `Unique Devices` (opted-in users only, daily/weekly/monthly). It is a *device* count, summed rows can double-count, and it undercounts the true population. Label the UI "Active devices (opted-in)".
- Analytics needs a one-time **ONGOING request per app (Admin key)**; data starts ~24-48h later. Without a request nothing is ever generated. Sales Reports need no setup.

## 1. Analytics Reports flow

Doc: [Downloading Analytics Reports](https://developer.apple.com/documentation/appstoreconnectapi/downloading-analytics-reports), [Analytics Reports](https://developer.apple.com/documentation/analytics-reports).

| Step | Method + path | Notes (spec 4.5.1) |
|---|---|---|
| 0 list existing requests | `GET /v1/apps/{appId}/analyticsReportRequests` | params `filter[accessType]=ONE_TIME_SNAPSHOT\|ONGOING`, `limit`, `include=reports`, `limit[reports]`, `fields[...]`. `{appId}` = Apple app id (e.g. `1476097583`). Response `data[].attributes.{accessType, stoppedDueToInactivity}`. |
| 1 create request | `POST /v1/analyticsReportRequests` | body `{"data":{"type":"analyticsReportRequests","attributes":{"accessType":"ONGOING"},"relationships":{"app":{"data":{"type":"apps","id":"<appId>"}}}}}`. All three fields required. 201; error codes in spec: 400, 401, 403, 409, 422, 429. |
| 2 list reports | `GET /v1/analyticsReportRequests/{id}/reports` | params `filter[category]` (`APP_USAGE, APP_STORE_ENGAGEMENT, COMMERCE, FRAMEWORK_USAGE, PERFORMANCE`), `filter[name]`, `limit`. Attributes `name`, `category`. Report id looks like `r19-<requestId>` (doc example). Many reports (>100 incl. framework usage); page or filter. |
| 3 list instances | `GET /v1/analyticsReports/{id}/instances` | params `filter[granularity]=DAILY\|WEEKLY\|MONTHLY`, `filter[processingDate]` (date), `limit`. Attributes `granularity`, `processingDate`. |
| 4 segments | `GET /v1/analyticsReportInstances/{id}/segments` | attributes `url` (uri), `checksum` (string; doc example is 32 hex chars, so likely MD5, **UNCONFIRMED**), `sizeInBytes`. An instance can have several segments; **all must be downloaded** ([Analytics Reports](https://developer.apple.com/documentation/analytics-reports)). |
| 5 download | `GET <segment url>` | Pre-signed S3 URL. Doc: ["valid for 5 minutes after generating"](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-analyticsreportinstances-_id_-segments) (example URL has `X-Amz-Expires=300`). Fetch immediately, **no Authorization header**. |

Also: `GET /v1/analyticsReportRequests/{id}` (`include=reports`), `DELETE /v1/analyticsReportRequests/{id}` (204), `GET /v1/analyticsReports/{id}`, `GET /v1/analyticsReportSegments/{id}`, and `.../relationships/...` id-only variants.

**accessType** ([doc](https://developer.apple.com/documentation/appstoreconnectapi/downloading-analytics-reports)):
- `ONGOING`: "current data ... generates reports daily, weekly and monthly." Use this. First report arrives ~24-48h after the request ([Help](https://developer.apple.com/help/app-store-connect-analytics/overview/analytics-reports-api/); the API doc says "1-2 days"). Afterwards a new daily instance each day.
- `ONE_TIME_SNAPSHOT`: "up-to-the-moment data and goes back as far as is available. It doesn't generate any new data after the day you request it." Use only for backfill.

**File format**: gzip. Help says "compressed, tab-delimited text files (`.txt.gz`)" ([Help](https://developer.apple.com/help/app-store-connect-analytics/overview/analytics-reports-api/)); the doc example segment URL ends `0.csv.gz`. Conflict: **detect the delimiter from the header line** (tab expected). Gunzip, first line = header. "Report column position might change over time. Rely on column names" and "Report values are not case sensitive" ([Analytics Reports](https://developer.apple.com/documentation/analytics-reports)).

**Retention / history**:
- Instance available **35 days** after generation, then deleted ([Analytics Reports](https://developer.apple.com/documentation/analytics-reports)). Missed data: new ONE_TIME_SNAPSHOT, "a single, one-time snapshot request per month".
- Each report page: "History: On request, data is available beginning from January 1, 2024."
- How far back the *first* ONGOING instances reach: **UNCONFIRMED** in primary docs (one developer saw ~35 days **(forum)**). Plan: poll daily from day 1 and add a snapshot only if we want an instant 30d backfill.
- Snapshot limit: 409 `STATE_ERROR` "You already have such an entity" when re-requesting; Apple staff say about once per 31 days, deleted requests still count ([forum 759773](https://developer.apple.com/forums/thread/759773)). Not in official docs. Other devs get the 409 with an empty list **(forum, [751793](https://developer.apple.com/forums/thread/751793))**.
- A second ONGOING request for the same app: behaviour **UNCONFIRMED** (likely the same 409). So always run step 0 first and reuse the existing request id; persist `requestId` + `reportId`s per app.
- `stoppedDueToInactivity`: "If you don't retrieve data for a long time, a report request changes to `stoppedDueToInactivity`. You need to make a new request" ([doc](https://developer.apple.com/documentation/appstoreconnectapi/downloading-analytics-reports)). Threshold **UNCONFIRMED**. Daily polling avoids it; if seen true, DELETE and re-POST.

## 2. DOWNLOADS: "App Store Downloads"

Page: [App Store Downloads](https://developer.apple.com/documentation/analytics-reports/app-download). Listed under the "App Store Commerce" group; the API enum is `COMMERCE` (**UNCONFIRMED** that this report's `category` is exactly `COMMERCE`; confirm at runtime by listing all reports once).

- **API `name` string**: UNCONFIRMED. Docs show the pattern `"<Report> Detailed"` (example `"App Store Discovery and Engagement Detailed"`), so Standard is probably `"... Standard"`. Do not hard-code: `filter[category]=COMMERCE`, then match name starting with `App Store Downloads` and ending `Standard` (case-insensitive), log the candidates.
- Availability: Daily every day; **weekly and monthly are detailed report only**. Completeness "within two days". Worldwide; iOS, iPadOS, macOS, tvOS, visionOS. History from 2024-01-01.
- **Columns (Standard report)**: `Date`, `App Name`, `App Apple Identifier`, `Download Type`, `App Version`, `Device`, `Platform Version`, `Source Type`, `Page Type`, `Pre-Order`, `Territory`, `Counts`. Detailed adds `Source Info`, `Campaign` (from 2024-11-19), `Page Title`. `Date` is the first day of the week/month for weekly/monthly instances.
- **`Download Type` values**: `First-time Download`, `Redownload`, `Manual update`, `Auto-update`, `Restore` (glossary on the page; the installs report spells it `First-time download`, so compare case-insensitively).
- `Counts` = "The total number of downloads". `App Apple Identifier` joins rows to our app.
- **Opt-in**: the page's Privacy section mentions only the standard/detailed split, with **no opt-in restriction** (contrast App Sessions and Installations, which say "Includes data from users who have opted to share their data"). So downloads are not opt-in limited (inference from the docs; no sentence states it explicitly). Detailed reports add noise (about +-2 typical) and drop rows with <5 users ([Privacy](https://developer.apple.com/documentation/analytics-reports/privacy)); Standard report: use it.
- Equivalence with the App Store Connect UI "Total Downloads" is **UNCONFIRMED**.

## 3. ACTIVE USERS: closest report

Apple documents **no** "active users" report. Candidates (all `APP_USAGE`, group "App Usage"; category value **UNCONFIRMED** as above):

| Report | Metric columns | Opt-in limited? | Completeness | Use |
|---|---|---|---|---|
| **[App Sessions](https://developer.apple.com/documentation/analytics-reports/app-sessions)** | `Sessions`, `Total Session Duration`, `Unique Devices` | **Yes**: "Includes data from users who have opted to share their data with Apple and developers"; rows only when >=5 users | within 5 days; daily, weekly (Fri), monthly (5th) | **best proxy** |
| [App Store Installations and Deletions](https://developer.apple.com/documentation/analytics-reports/app-installs) | `Event` (Install/Delete), `Download Type`, `Counts`, `Unique Devices` | Yes | within 5 days | installs/deletes, not activity |
| [App Store Opt-in](https://developer.apple.com/documentation/analytics-reports/app-store-opt-in) | `Downloading Users`, `Users Opting-In` (daily, first-time downloaders) | n/a | within 3 days | gives the **opt-in rate**; can scale up opted-in numbers, as an estimate only |
| [Platform App Installs](https://developer.apple.com/documentation/analytics-reports/platform-app-installs) | `Installs` | n/a | same day | **EU only**; not useful |

App Sessions columns (Standard): `Date`, `App Name`, `App Apple Identifier`, `App Version`, `Device`, `Platform Version`, `Source Type`, `Page Type`, `App Download Date` (only populated if the download was in the previous 30 days), `Territory`, `Sessions`, `Total Session Duration` (seconds), `Unique Devices`. Detailed adds `Source Info`, `Campaign`, `Page Title`.

Caveats for "active users in last 30 days":
- `Unique Devices` is unique **per row** (per Date x dimension combination). Summing rows over a day overcounts devices that appear in several rows (e.g. two app versions, two territories); summing days overcounts repeat users. There is **no column to dedupe devices across days**. A true rolling-30d unique count is not computable from these files.
- Options: (a) latest complete **daily** sum of `Unique Devices` = "daily active devices (opted-in)"; (b) the **monthly** instance (calendar month, not rolling 30d, `Date` = first of month, available on the 5th of the next month); (c) max or average of the daily sums over 30 days. Whether a monthly row's `Unique Devices` is deduped over the month is **UNCONFIRMED** (the page does not say), so do not label it MAU without a test against App Store Connect UI.
- Opted-in users only (an unknown fraction of all users; see the Opt-in report). Rows with <5 users are omitted, so small apps may show 0 or no file ("Some usage reports are not generated if minimum thresholds are not met", [Help](https://developer.apple.com/help/app-store-connect-analytics/overview/analytics-reports-api/)). Treat "no report" as null, not 0.
- iPad rows show Device `iPad`, Platform Version `iOS ...` ([Completeness](https://developer.apple.com/documentation/analytics-reports/data-completeness-corrections)).

## 4. Roles, rate limits, latency, errors

**Roles** ([Analytics](https://developer.apple.com/documentation/appstoreconnectapi/analytics)): create/delete requests = **Admin** only; list and download = **Admin, Sales and Reports, or Finance**. Help: "An Admin role is required to request a new Analytics Report type for the first time. Once a report type has been requested, API keys with Sales and Reports or Finance roles can download." Our key is a team key; a key created with a role below Admin cannot POST (expect 403). The key's role names vs the spec `UserRole` enum (`ADMIN, FINANCE, SALES, ...`): mapping "Sales and Reports" to `SALES` is **UNCONFIRMED**. Individual keys: Sales and Finance resources are not available ([existing note](app-store-connect-api.md)); stay with team keys.

**Rate limit** ([doc](https://developer.apple.com/documentation/appstoreconnectapi/identifying-rate-limits)): per API key, rolling hour; header `X-Rate-Limit: user-hour-lim:3500;user-hour-rem:500;` ("Actual limits can vary"); over limit = 429 `RATE_LIMIT_EXCEEDED`. No separate analytics quota is documented. Cost per app per day with cached ids: 1 instances call per report + 1 segments call per new instance + download (S3, not counted). Cheap.

**Latency**: first data 24-48h after the ONGOING POST. Downloads complete 2 days after the event date; Sessions/Installs 5 days; Opt-in 3 days. `processingDate` = day Apple created the instance. Today (D): newest daily instance has `processingDate` ~D, containing Date D-2 (complete) and D-1 (incomplete) ([Completeness](https://developer.apple.com/documentation/analytics-reports/data-completeness-corrections)).

**Errors** (spec status codes, [HTTP statuses](https://developer.apple.com/documentation/appstoreconnectapi/about-the-http-status-code)): POST can return 400/401/403/409/422/429; GETs 400/401/403/404/429. 403 = revoked key, malformed token, or insufficient role. 409 = rule conflict (snapshot limit above; likely duplicate request, **UNCONFIRMED**). 404 on a request id after create **(forum)**. Empty `data` for instances right after request is normal (not generated yet).

## 5. Fallback: Sales Reports

Doc: [Download sales and trends reports](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-salesreports).
`GET /v1/salesReports` -> `200 application/a-gzip` (gzipped TSV). Required: `filter[vendorNumber]`, `filter[reportType]` (we use `SALES`), `filter[reportSubType]` (`SUMMARY`), `filter[frequency]` (`DAILY`). Optional: `filter[reportDate]` (`YYYY-MM-DD`; doc says "doesn't require a date" for DAILY, but pass it, **UNCONFIRMED** what omission returns), `filter[version]` (valid for SALES/SUMMARY: `1_0`; the Summary Sales Report column table page is for 1_3 so 1_0 vs 1_3 column set is **UNCONFIRMED**, read the header). Spec status codes: 400/401/403/429 (what "no report for that date" returns is **UNCONFIRMED**, treat 404 and 400 as "no data").

- **Vendor number**: not obtainable via the API (**no endpoint in spec 4.5.1**). User copies it from App Store Connect > Reports (top left under legal entity name); the page needs Account Holder, Admin or Finance to view ([help](https://developer.apple.com/help/app-store-connect/getting-paid/view-payments-and-proceeds)). One account may have several vendor numbers. -> new field on the Apple store account.
- **Role**: Sales and Reports (and Finance/Admin). Apple recommends Sales and Reports for shared keys ([Analytics](https://developer.apple.com/documentation/appstoreconnectapi/analytics)). Not available to individual keys.
- **Columns** ([Summary Sales Report 1_3](https://developer.apple.com/help/app-store-connect/reference/reporting/summary-sales-report/)): `Provider, Provider Country, SKU, Developer, Title, Version, Product Type Identifier, Units, Developer Proceeds, Begin Date, End Date, Customer Currency, Country Code, Currency of Proceeds, Apple Identifier, Customer Price, Promo Code, Parent Identifier, Subscription, Period, Category, CMB, Supported Platforms, Device, Preserved Pricing, Proceeds Reason, Client, Order Type`. Join on `Apple Identifier` (the app's Apple id); `Parent Identifier` = SKU of the parent app for IAP rows.
- **Which rows are first-time downloads**: `Units` = "number of first-time purchases of your app ... counted when a customer taps Buy or Get for the first time. Subsequent updates, downloads to different devices under the same Apple Account, and redownloads aren't counted" ([Units](https://developer.apple.com/help/app-store-connect/view-sales-and-trends/view-units-proceeds-sales-and-pre-orders/)). Identifiers ([table](https://developer.apple.com/help/app-store-connect/reference/product-type-identifiers/)):
  - "Free or paid app" (count these): `1`, `1F`, `1T`, `F1` (Mac), plus paid-custom `1E`, `1EP`, `1EU`. The identifier page itself does not say these are "downloads"; the mapping to first-time units is from the Units text + type column (**inference**).
  - "Re-download": `3`, `3F` (exclude). "Update": `7`, `7F`, `7T`, `F7` (exclude).
  - Exclude IAP/subscriptions (`IA1`, `IA1-M`, `IA3`, `IA9`, `IA9-M`, `IAY`, `IAY-M`, `FI1`) and bundles `1-B`, `F1-B` (bundle units; decide, default exclude). `Parent Identifier` is set on IAP rows, empty on app rows.
  - Units can be negative (refunds) and decimal; sum as-is. Paid refunds reduce the total.
  - Result is **first-time downloads only** by Apple's Units definition, so it is lower than Analytics `Counts` summed over all types. Whether `3`/`3F` rows actually appear in the SALES/SUMMARY file is **UNCONFIRMED**.
- **Availability** ([availability](https://developer.apple.com/help/app-store-connect/reference/reporting/sales-and-trends-reports-availability/)): daily report available the next day, generally by 8 a.m. PT; daily reports kept 1 year. Sales dashboard (near-real-time estimates) differs from downloaded finalized reports; do not compare with UI totals.
- 30d needs 30 daily requests (one per day, covers **all apps of the vendor**, then filter by `Apple Identifier`). Incremental: store per-app per-day units in SQLite, request only missing days, fetch yesterday each day. Initial backfill = 30 calls.
- Sales "INSTALLS" report type (`filter[reportType]=INSTALLS`) exists but only MONTHLY (v1_2) or YEARLY (v1_0/1_1) per the allowed-values table: not suitable for rolling 30d.

## 6. Comparison and recommendation

| | Analytics Reports (App Store Downloads Standard) | Sales Reports SALES/SUMMARY/DAILY |
|---|---|---|
| Setup | per app: Admin POST ONGOING once, wait 1-2 days, track request/report ids, handle `stoppedDueToInactivity`, 409 | none except vendor number (manual, per Apple account) |
| Needs | Admin (once) then Sales and Reports/Finance/Admin | Sales and Reports/Finance/Admin + vendor number |
| Calls/day | per app: ~1-2 instances + segments (multi-step, 5-min URLs, 35-day expiry) | 1 per day for all apps |
| Backfill 30d | not instant (ONGOING from now; snapshot once per ~31 days, shape unclear) | immediate (30 calls) |
| Counts | all downloads incl. redownloads/updates by `Download Type`; we sum `First-time Download` (+ `Redownload` if desired) | first-time units only (matches Apple's "Units"), also paid apps |
| Latency | ~2-3 days | ~1 day |
| Opt-in limited | no (inference) | no |
| Same pipeline gives active users | yes (App Sessions is the same API) | no |
| Risk | more moving parts, unconfirmed names, doc/behaviour gaps | none from Apple's docs; minimal |

**Recommendation**: because active users **requires** the Analytics API anyway (needs the ONGOING request per app and the same segment pipeline), build **one pipeline on Analytics Reports** for both numbers, and define **downloads (30d) = sum of `Counts` where `Download Type` = `First-time Download`** over `Date` in [today-32, today-2] using the Standard daily report (latest instance wins per `Date`, see below). Optionally implement Sales Reports as a cross-check/fallback only if the key lacks Admin or the request step is blocked (then downloads work, active users show "n/a"). If we decide to skip active users, Sales Reports alone is the simpler and faster route for downloads.

## 7. How we compute the two numbers

Per Apple app, once a day (existing in-process scheduler, e.g. 06:00 UTC, jitter per account):

1. `GET /v1/apps/{id}/analyticsReportRequests?filter[accessType]=ONGOING`. None -> POST (needs Admin; on 403 mark app `analytics: forbidden`, show hint). If `stoppedDueToInactivity` -> DELETE + POST. Persist `requestId`.
2. Resolve report ids once (cache): `GET .../reports?filter[category]=COMMERCE` (downloads) and `APP_USAGE` (sessions); pick `App Store Downloads` Standard and `App Sessions` Standard by name. Revalidate weekly.
3. For each report: `GET .../instances?filter[granularity]=DAILY&limit=200` (sort by `processingDate`; keep a high-water mark of ingested instance ids). For each new instance: GET segments, download **immediately** (5-min URL), verify `sizeInBytes`/`checksum`, gunzip, parse by header name, keep rows for our `App Apple Identifier` only.
4. Upsert into `app_daily_metric(app, date, metric, value)` with **latest `processingDate` wins per `Date`** (replace, never add across instances: [Completeness](https://developer.apple.com/documentation/analytics-reports/data-completeness-corrections) "Don't merge records for a Date ... across two report instances to avoid double counting"). Replace all rows for a `Date` found in the newest instance.
5. **downloads_30d** = sum over `Date` in the 30 complete days ending today-2 of `Counts` where `lower(Download Type) = 'first-time download'`. Also store redownload total for optional display. Show `as of <last complete Date>`; if fewer than 30 days of data have been ingested show "n days" (still sums what exists).
6. **active_devices_30d** (label "Active devices, opted-in users"): daily `Unique Devices` summed per `Date` from App Sessions (Standard); report the **average of daily sums over the last 30 complete days (ending today-5)** or the latest complete day's value as "daily active". Do not sum days. Show null when no instance/rows exist (threshold).
7. Rate-limit: honor `X-Rate-Limit`, back off on 429. Store raw failure reason per app (403 role, 404, 409, empty). MOCK adapter returns deterministic numbers for both.

Open items to resolve with a live key (cheap, one session): exact report `name`/`category` strings, delimiter of the real file, whether a second ONGOING POST 409s, how far back the first ONGOING instances go, and whether monthly `Unique Devices` is deduped over the month.

## Gap fill: Apple downloads_30d definition contradicts between files

Researched 2026-10-13. Sources: Apple DocC JSON behind [App Store Downloads](https://developer.apple.com/documentation/analytics-reports/app-download) (fetched as `developer.apple.com/tutorials/data/documentation/analytics-reports/app-download.json`; the HTML page is JS-rendered and WebFetch returns only the title), [App Store Installations and Deletions](https://developer.apple.com/documentation/analytics-reports/app-installs), OpenAPI spec 4.5.1 (`openapi.oas.json`).

### What Apple actually says (confirmed)
- Downloads report: "use this report to understand your total number of downloads, including first-time downloads, redownloads, updates, and more." Field `Counts` = "The total number of downloads." So **`Counts` summed over all rows includes Manual update, Auto-update and Restore**. Neither file's wording is right if applied to the raw column: an unfiltered sum is far larger than "First-Time + Redownloads".
- `Download Type` glossary values on the page (exact strings): `First-time Download`, `Redownload`, `Manual update`, `Auto-update`, `Restore`. This **confirms** the value strings (earlier "UNCONFIRMED" in this file is resolved for the Downloads report; the Installations page spells it `First-time download`, lowercase d, and lists only First-time download, Redownload, Manual update, Restore). Compare case-insensitively, as section 7 already says.
- `First-time Download`: "The first time a user downloaded your app. Based on the user's Apple ID account. Counted when a user taps the 'Buy' or 'Get' button." `Redownload`: "A subsequent installation of an app onto a device by an Apple ID account. Counted when a user taps the redownload button."
- Report availability: Daily, complete "within two days"; weekly/monthly only for the detailed report; history from 2024-01-01 on request; Standard vs Detailed as already described.
- OpenAPI 4.5.1: `AnalyticsReport.attributes` = `name` (free string, no enum) and `category` enum `APP_USAGE, APP_STORE_ENGAGEMENT, COMMERCE, FRAMEWORK_USAGE, PERFORMANCE`. The spec contains no report-name strings, so the exact `name` and the report's `category` remain **UNCONFIRMED**.

### Decision: store and show FIRST-TIME downloads only for `downloads_30d`
Section 7 wins; stats-definitions.md section 3 (formula row line ~56 and the tooltip line ~62) should be changed. Rationale:
1. Only first-time downloads are comparable across both Apple paths. Sales Reports `Units` for app product types counts first-time purchases only and excludes redownloads ([Units](https://developer.apple.com/help/app-store-connect/view-sales-and-trends/view-units-proceeds-sales-and-pre-orders/), quoted above in section 5). A "Total" definition would make the fallback a different metric and the number would jump when the source switches.
2. It matches the concept users expect from "downloads" in Play too (installs by new users is the closer analogue; this is a design judgement, not an Apple statement).
3. Cost of the choice is nil: store `downloads_first_time_30d` (shown) and `downloads_redownload_30d` (stored, optional detail), so a "Total" view can be added later without refetching. Do not store a sum of all types.
Tooltip text to use: "First-time downloads from the App Store (per Apple Account), last 30 complete days (UTC, ~2 day lag). Excludes redownloads, updates and restores." If the fallback is active, append "(Sales Reports source)".
The "Total Downloads = First-Time + Redownloads" definition quoted in stats-definitions.md is the App Store Connect dashboard metric, a different surface; it is not what the API `Counts` column equals. Do not claim parity with the dashboard.

### Runtime name matching: acceptable, with guards (no blocking live-key check)
Because `name` is an unconstrained string and `category` for this report is unverified, hard-coding is the riskier option. Matching at runtime is acceptable provided:
- List reports for the request without a category filter first (or `filter[category]=COMMERCE` and, if no match, retry unfiltered), then select by case-insensitive regex `^app (store )?downloads?\b` AND `standard` in name. Confirmed from Apple's page title and field set: report is called "App Store Downloads" (page title) / "App Downloads Report" (page body); older third-party connectors use "App Downloads Standard" (not primary, so only a hint). Hence accept both prefixes.
- Validate by columns, not only name: after downloading a segment, require the header to contain `Download Type` and `Counts` (and `Date`). If absent, treat the report as non-matching.
- Fail closed: if zero or more than one candidate matches, set downloads status `unavailable` with the candidate names logged (do not guess), and fall back to Sales Reports if configured, else show "n/a".
- Skip any row whose `Download Type` is not `First-time Download` (or `Redownload` for the secondary counter); unknown new values are ignored but counted in a log line, so an Apple rename shows up as zero rows plus a warning rather than a wrong number.
- Cache the resolved report id (revalidate weekly, per section 7).
Still recommended once (non-blocking, manual): run the discovery listing against a real key and record the actual `name`/`category` strings in this file; the code must not depend on it.

### Gotchas
- Segment sums must filter by `Download Type`; summing `Counts` unfiltered includes auto-updates and will overstate by a large factor.
- A given `Date` can appear across multiple instances/batches; latest instance wins (section 7).
- Standard report has no stated opt-in limitation (inference, section 3 of this file); Detailed adds privacy noise. Use Standard.

## Gap fill: Apple setup: Admin role for the ONGOING POST, plus backfill and cadence of the first instances

Researched 2026-10-13. Sources: Apple doc render feed for [Downloading Analytics Reports](https://developer.apple.com/documentation/appstoreconnectapi/downloading-analytics-reports), [Analytics](https://developer.apple.com/documentation/appstoreconnectapi/analytics), [Request Reports](https://developer.apple.com/documentation/appstoreconnectapi/post-v1-analyticsreportrequests), [Analytics Reports](https://developer.apple.com/documentation/analytics-reports), [Help: Analytics Reports API](https://developer.apple.com/help/app-store-connect-analytics/overview/analytics-reports-api/), OpenAPI spec 4.5.1. Forum items marked **(forum)** are not documentation.

### Confirmed
- **Role**: managing requests (POST/DELETE) = **Admin only**; listing/downloading = Admin, Sales and Reports, Finance ([Analytics](https://developer.apple.com/documentation/appstoreconnectapi/analytics), role table). Help: "An Admin role is required to request a new Analytics Report type for the first time. Once a report type has been requested, API keys with Sales and Reports or Finance roles can download generated reports." So **Admin is needed only once per app; after that a non-Admin key can run the daily job**, which means a one-off setup step with a temporary Admin key is a valid path.
- Spec 4.5.1 lists 403 "Forbidden error" for the POST (no further text; the body error code for a role problem is **UNCONFIRMED**, treat any 403 on POST as "needs Admin or key revoked").
- **First data**: "Your first report request generates in 1-2 days. Subsequent ONGOING reports are available daily" (Downloading doc); Help says "approximately 24-48 hours later". Apple does not generate reports until a valid request exists.
- **ONGOING** "generates reports daily, weekly and monthly"; ONE_TIME_SNAPSHOT "goes back as far as is available" and generates nothing after the request day. Instances are kept 35 days; Apple names a one-time snapshot as the way to recover older data, "a single, one-time snapshot request per month" ([Analytics Reports](https://developer.apple.com/documentation/analytics-reports)). Report pages state history begins 2024-01-01.
- **stoppedDueToInactivity**: "If you don't retrieve data for a long time, a report request changes to stoppedDueToInactivity. You need to make a new request to resume getting reports." Boolean on the request (spec). **Threshold is not documented: UNCONFIRMED.** Daily polling avoids it.
- **Delimiter**: Help says "compressed, tab-delimited text files (`.txt.gz`)"; the spec describes a segment as containing "CSV data" and the doc example URL ends `.csv.gz`. Still a conflict in primary sources; **parse by sniffing the header line** (tab first, fall back to comma), never by file extension.

### Still UNCONFIRMED (no primary source states it)
- Whether a second ONGOING POST for the same app returns 409. Spec lists 409 on the POST without a reason. Only forum evidence: 409 "You already have such an entity" on ONE_TIME_SNAPSHOT re-requests **(forum, [751793](https://developer.apple.com/forums/thread/751793))**. Design stays: GET list with `filter[accessType]=ONGOING` first, reuse that id; if POST gets 409 anyway, re-run the list and use what it returns (do not treat as failure).
- How far back the **first** ONGOING instances reach. One developer saw ~35 days of daily instances on a long-running request **(forum)**, which matches the retention window, not a documented backfill. **Plan as if there is no history**: the 30d number is partial for the first ~30 days after the ONGOING POST.
- Whether Apple auto-generates an initial snapshot with ONGOING: not documented.

### Decisions for our implementation
1. **Admin key**: do not assume the configured key is Admin. Per app, state machine: `needs_setup` -> POST attempt. On 403: state `forbidden_needs_admin`, store reason, show hint "create the Analytics request once with an Admin key (App Store Connect > Users and Access > Integrations), then any Sales and Reports key can read". Offer an optional per-account "setup key" (Admin) used only for POST/DELETE; the daily key stays least-privilege. Once the request exists (GET list returns it), the non-Admin key works for everything else, so the 403 state clears automatically on the next daily run.
2. **Cadence/backfill UX**: after a successful POST store `requested_at`; show "collecting, first data ~2 days after <date>" until the first instance arrives. Show downloads as partial ("n days of data") until 30 complete days are ingested. Optionally request one ONE_TIME_SNAPSHOT right after the ONGOING POST for instant history (snapshot success, depth and 409 behaviour UNCONFIRMED; limit about 1/month per Apple, forum says ~31 days incl. deleted requests); treat failure as non-fatal. Snapshot instances must be merged with the "latest processingDate wins per Date" rule from section 7.
3. **Sales Reports fallback**: yes, but only for **downloads** and only as an explicit opt-in when the key is not Admin, since active users has no Sales Reports equivalent. Needs the vendor-number field (section 5), gives first-time units only (lower than Analytics `Counts`), and has immediate 30d backfill (30 daily calls). Never mix sources in one number: label the value with its source (`analytics` or `sales`) and prefer Analytics once it has 30 complete days. Active users show "n/a" in fallback mode.
4. **Inactivity**: if a request is found with `stoppedDueToInactivity = true`: DELETE + POST (needs Admin, else `forbidden_needs_admin` again) - so a missed-run outage can re-introduce the 403 state; scheduler should alert on > N days without a successful poll (N unknown; pick conservatively, e.g. 7).
5. **File parsing**: sniff delimiter from the header, accept `.txt.gz` or `.csv.gz`.

Live-key checks still needed (cheap): second ONGOING POST status, depth of the first instances, real delimiter, whether the 403 body carries a distinguishing code.

## Live observations (2026-10-13, owner's team, real keys)

- A non-Admin team key (App Manager): `GET /v1/apps/{id}/analyticsReportRequests` → 200 (empty list);
  `POST /v1/analyticsReportRequests` → **403** `{"code":"FORBIDDEN_ERROR","title":"This request is forbidden for
  security reasons","detail":"The API key in use does not allow this request"}`. Confirms the Admin-only rule.
- With an Admin team key: the same POST → **201**, body `data.attributes = {"accessType":"ONGOING",
  "stoppedDueToInactivity":false}`, `data.id` a UUID.
- `GET /v1/analyticsReportRequests/{id}/reports?limit=200` → ~190 reports in one page. The names we need are
  **exactly**: category `COMMERCE`, name `App Downloads Standard` (and `App Downloads Detailed`); category
  `APP_USAGE`, name `App Sessions Standard` (and `App Sessions Detailed`; a `FRAMEWORK_USAGE` / `App Sessions
  Context` also exists and must not be matched). The research's guess "App Store Downloads" is WRONG. Other
  potentially useful names: `APP_USAGE` / `App Store Installation and Deletion Standard`, `Platform App
  Installs`, `App Opt In`.
- Right after creation, `GET /v1/analyticsReports/{id}/instances?filter[granularity]=DAILY` → 200 with an empty
  `data` (no instances yet), as documented (24–48 h).
- Report ids have the shape `r<number>-<requestId>`.
- Implementation (usage stats v1.1, 2026-10-13): `pickReport` matches these names (category first, then
  `/^app (store )?downloads?\b/i` and `/^app sessions\b/i`, Standard preferred, Detailed never picked), so the
  §2 heading "App Store Downloads" reads "App Downloads" everywhere. S1's live read of the test app with the Admin
  key: the ONGOING request was found, both reports resolved by name, both DAILY instance lists empty (request
  < 48 h old) → `pending / collecting`.
- Still to record live (the S5 integration sandbox had no network, so no run happened there): the first DAILY
  instances (processingDate cadence, how many dates one instance holds), the segment `checksum` format (MD5 is
  assumed when it is 32 hex chars, UNCONFIRMED), and the real file shape (delimiter, encoding, column names
  `Date`, `Download Type`, `Counts`, `Unique Devices`, `App Apple Identifier`). Run `LIVE_RECORD=1 pnpm test:live`
  once instances exist; it writes `live-*` fixtures whose provenance then flips to `observed`.
