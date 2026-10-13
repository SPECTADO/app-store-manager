# Google Play: installs and active users (research)

Researched 2026-10-13. Primary sources only. Anything not stated verbatim by a primary page is marked **UNCONFIRMED**.

## TL;DR

- **No installs metric exists in the Play Developer Reporting API.** The endpoint list (below) is Android vitals only. Installs come from the bulk "Statistics" CSVs in Cloud Storage.
- **No metric gives "unique active users over 30 days".** `distinctUsers` is a per-period normalization denominator that must not be re-aggregated. Neither `DAILY` sums nor `FULL_RANGE` is a documented way to get a 30d unique count.
- The closest documented "active" number is the CSV `Installs on active devices` (devices that checked in with Google in the past 30 days). Take its latest value. It counts devices, not people.
- "Downloads 30d" = sum of `Daily User Installs` over the last 30 days. See "How we compute the two numbers".

## 1. Play Developer Reporting API (v1beta1)

- Service endpoint: `https://playdeveloperreporting.googleapis.com` ([REST ref](https://developers.google.com/play/developer/reporting/reference/rest)).
- OAuth scope: `https://www.googleapis.com/auth/playdeveloperreporting` ([query](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/vitals.crashrate/query)).

### Resources and methods

anomalies.list; apps.fetchReleaseFilterOptions; apps.search; vitals.{anonrssandswapmemoryusage, anrrate, bitmapmemoryusage, crashrate, errors.counts, excessivewakeuprate, lmkrate, slowrenderingrate, slowstartrate, stuckbackgroundwakelockrate} each with `get` and `query`; vitals.errors.issues.search; vitals.errors.reports.search ([REST ref](https://developers.google.com/play/developer/reporting/reference/rest)). There is no installs, downloads or acquisition resource.

### Metric sets I verified

Only crashRate, anrRate and errors.counts were read in full. I did not verify the metrics or dimensions of the other sets. Other metric sets are **UNCONFIRMED** for `distinctUsers`.

| Metric set (resource) | Metrics | Notes |
|---|---|---|
| `apps/{app}/crashRateMetricSet` | crashRate, crashRate7dUserWeighted, crashRate28dUserWeighted, userPerceivedCrashRate, userPerceivedCrashRate7dUserWeighted, userPerceivedCrashRate28dUserWeighted, **distinctUsers** | 7d/28d variants not available for HOURLY ([ref](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/vitals.crashrate)) |
| `apps/{app}/anrRateMetricSet` | anrRate, anrRate7dUserWeighted, anrRate28dUserWeighted, userPerceivedAnrRate, userPerceivedAnrRate7dUserWeighted, userPerceivedAnrRate28dUserWeighted, **distinctUsers** | ([ref](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/vitals.anrrate)) |
| errorCountMetricSet (`vitals.errors.counts`) | errorReportCount, **distinctUsers** | `reportType` dimension is required in every query ([ref](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/vitals.errors.counts)). Counts users who sent error reports, so it is not total users. |

- Crash and ANR dimensions: apiLevel, versionCode, deviceModel, deviceBrand, deviceType, countryCode, deviceRamBucket, deviceSocMake, deviceSocModel, deviceCpuMake, deviceCpuModel, deviceGpuMake, deviceGpuModel, deviceGpuVersion, deviceVulkanVersion, deviceGlEsVersion, deviceScreenSize, deviceScreenDpi.
- Other sets (excessiveWakeupRate, stuckBgWakelockRate, slowStartRate with mandatory `startType`, slowRenderingRate, lmkRate, memory sets) are named in the metric-set intro and search results. Their metric lists were not verified here.

### What `distinctUsers` means

- Crash set: "Count of distinct users in the aggregation period that were used as normalization value" for crashRate and userPerceivedCrashRate. Warning: "Care must be taken not to aggregate this count further, as it may result in users being counted multiple times." ([crashrate](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/vitals.crashrate))
- ANR set: "A user is counted in this metric if they used the app in the foreground during the aggregation period." ([anrrate](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/vitals.anrrate))
- Rounding: for the memory metric sets the value is "rounded to the nearest multiple of 10, 100, 1,000 or 1,000,000, depending on the magnitude" ([intro](https://developers.google.com/play/developer/reporting/metricset-intro)). Whether the crash and ANR sets round the same way is **UNCONFIRMED**.
- Per-device counting: Android vitals help says "a daily user is defined as a user using the app in a single day on a single device". A user with several devices is counted once per device. For ANR, "a daily active user is defined as a user using the app in a single day on a single device." ([Android vitals help](https://support.google.com/googleplay/android-developer/answer/9844486))
- Population: only users who opted in to share usage and diagnostics data, only "a subset of Android devices and OS versions", and not uncertified devices or apps not installed via Google Play (same Android vitals help page).
- Meaning: it is a rounded, per-day, device-level count of foreground users in the vitals sample. It is not "all active users" and it does not de-duplicate across days.

### query: `POST /v1beta1/apps/{app}/crashRateMetricSet:query`

Full URL: `POST https://playdeveloperreporting.googleapis.com/v1beta1/apps/{app}/crashRateMetricSet:query`. The anrRateMetricSet and errorCountMetricSet queries follow the same pattern. I did not read their pages for deviations, so treat that as **UNCONFIRMED**.

Body ([ref](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/vitals.crashrate/query)):

```
{ "timelineSpec": {...}, "dimensions": [..], "metrics": [..],
  "filter": "<AIP-160 equality on dimensions>", "pageSize": int, "pageToken": "..",
  "userCohort": "OS_PUBLIC" | "APP_TESTERS" | "OS_BETA" }
```

- `pageSize`: default 1000, max 100000.
- `pageToken`: all other parameters must match the previous call.
- `userCohort`: default `OS_PUBLIC`.
- Response: `{ rows: [MetricsRow], nextPageToken }`.
- MetricsRow: `aggregationPeriod`, `startTime` (DateTime), `dimensions[]` (DimensionValue), `metrics[]` (MetricValue) ([MetricsRow](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/MetricsRow)).

TimelineSpec ([anomalies ref](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/anomalies)):

- Fields: `aggregationPeriod`, `startTime` (inclusive), `endTime` (exclusive). The end timezone must match the start timezone.
- DAILY: `hours`, `minutes`, `seconds` and `nanos` of `startTime` must be unset. The timezone can be left unset to use the metric set default.
- Crash-set timezones: DAILY allows only `America/Los_Angeles`. HOURLY allows only UTC.
- AggregationPeriod enum: HOURLY, DAILY, FULL_RANGE ("a single value rather than a timeline") ([enum](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/AggregationPeriod)). The crashRate page lists only DAILY and HOURLY as supported for that set. Whether FULL_RANGE works there is **UNCONFIRMED**, and even if it does, the `distinctUsers` caveat above applies.
- DateTime is `google.type.DateTime`: `year, month, day, hours, minutes, seconds, nanos` plus oneof `utcOffset | timeZone{id}` ([datetime.proto](https://github.com/googleapis/googleapis/blob/master/google/type/datetime.proto)).

Example (shape built from the documented fields; **not executed against the API, so UNCONFIRMED end-to-end**):

```
{ "timelineSpec": { "aggregationPeriod": "DAILY",
    "startTime": {"year":2026,"month":9,"day":13,"timeZone":{"id":"America/Los_Angeles"}},
    "endTime":   {"year":2026,"month":10,"day":13,"timeZone":{"id":"America/Los_Angeles"}} },
  "metrics": ["distinctUsers"], "dimensions": [], "pageSize": 100 }
```

### Freshness: `GET /v1beta1/apps/{app}/crashRateMetricSet`

- Scope is the same. The response is a `CrashRateMetricSet` with `freshnessInfo.freshnesses[]` ([get](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/vitals.crashrate/get)).
- Each entry has `aggregationPeriod` and `latestEndTime` (DateTime), "in the metric set's default timezone". The time range is `[startTime, endTime)`, so `latestEndTime` "can be passed directly as `TimelineSpec.end_time`" ([FreshnessInfo](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/FreshnessInfo)).
- So the latest available full day is the day before `latestEndTime`. Use the DAILY entry.
- Latency: "Data updates daily." Android 10+ data can arrive earlier than data for older Android ([vitals help](https://support.google.com/googleplay/android-developer/answer/9844486)). The number of days of lag is **UNCONFIRMED**.

### Auth, permissions, quotas

- Setup: Cloud project, enable the API, create a service account, invite its email in Play Console under Users and permissions ([overview](https://developers.google.com/play/developer/reporting/overview)).
- Permissions: "Different metric sets require different permissions" and the doc points to per-metric-set reference pages. The crashRate page states the caller needs "View app information (read-only)" for the app ([crashrate](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/vitals.crashrate)). The permissions for the other sets, and whether "View app quality information" is relevant, are **UNCONFIRMED**.
- Quota: default 10 queries per second. It can be viewed in Cloud Console Quotas, and a higher limit can be requested ([limits](https://developers.google.com/play/developer/reporting/limits)). No daily quota is documented.
- Large apps: keep date ranges short, since "larger apps and more breakdowns mean more data per query, which can cause timeouts" ([intro](https://developers.google.com/play/developer/reporting/metricset-intro)).

### Bonus: `apps.search`

- `GET https://playdeveloperreporting.googleapis.com/v1beta1/apps:search`
- Params: `pageSize` (default 50, capped at 1000) and `pageToken`. The request body must be empty.
- Response: `apps[]` (App objects, the apps accessible to the caller) and `nextPageToken` ([ref](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/apps/search)).
- The App fields (resource name `apps/{app}`, package name, display name) were not read, so they are **UNCONFIRMED**.

## 2. Installs: bulk "Statistics" reports in Cloud Storage

Source: [Download and export monthly reports](https://support.google.com/googleplay/android-developer/answer/6135870).

- Bucket: private, per developer account. IDs begin `pubsite_prod_rev`, for example `pubsite_prod_rev_01234567890987654321`. The `pubsite_prod_<id>` variant is **UNCONFIRMED**, since it appears only on a third-party page.
- Finding the bucket: Play Console, Download reports, click **Copy Cloud Storage URI** next to the section header. For BigQuery use only the ID between `gs://` and `/reviews` ([BQ transfer](https://docs.cloud.google.com/bigquery/docs/play-transfer)). The URI is a `gs://` bucket path, so strip the prefix and everything after the bucket name.
- Path: `gs://<bucket>/stats/installs/installs_<package>_<yyyyMM>_<dimension>.csv`. The package name appears "as is".
- Dimension files: `app_version`, `carrier`, `country`, `device`, `language`, `os_version`.
- **`_overview.csv` is not listed in the official docs** (the help page and the BigQuery transformation tables list only the six dimension files above). It is **UNCONFIRMED** from primary sources. The task text cited it, but it is not verified here. Before relying on it, list a real bucket (`gsutil ls`). Fallback: sum the `country` file per day (see the caveat below).
- Permission: "To access bulk reports, your 'View app information' permission must be set to 'Global.'" That is the Play Console permission for the service account (same help page).
- Latency: "Data is captured daily and posted within 3 to 7 days in monthly CSV files." Google recommends not depending on a specific update time. Third-party claims of 1-2 days are not primary.
- Encoding: the BigQuery guidance says to convert the CSV "from UTF-16 to UTF-8". Treat the files as UTF-16 (BOM likely, **UNCONFIRMED**) and detect the BOM at runtime, falling back to UTF-8.
- Time zone: "Installation data is based on Pacific Time (PT)" ([stats help](https://support.google.com/googleplay/android-developer/answer/139628)).

### Columns

The columns are listed with formats on the help page. Definitions are not given there. The definitions below are inferred from the renaming table and are marked accordingly.

Date (YYYY-mm-dd), Package Name, optional dimension column (for example Device or Country), then these metrics:

| Column | Definition status |
|---|---|
| Current Device Installs | no official definition found (**UNCONFIRMED**) |
| Installs on active devices | maps to new "Devices > Active devices"; active device = "checked in with Google at least once in the past 30 days" ([renames](https://support.google.com/googleplay/android-developer/answer/9419939)) |
| Daily Device Installs | maps to "Installs by device" = Devices > Device acquisition > New devices |
| Daily Device Uninstalls | maps to Devices > Lost devices > All devices |
| Daily Device Upgrades | maps to Devices > Device updates |
| Current User Installs | no official definition found (**UNCONFIRMED**) |
| Total User Installs | no official definition found (**UNCONFIRMED**) |
| Daily User Installs | maps to "Installs by user" = Users > User acquisitions > New users |
| Daily User Uninstalls | maps to Users > User loss > All users |

- Per the renames page, the downloadable CSVs "automatically" map the new metrics onto these old column names.
- The names `Install events`, `Update events` and `Uninstall events` are not in the CSV column list on the help page. They exist as new UI metrics only (Devices > Install events / Uninstall events). Treat them as **not available in the CSV**.
- User acquisition definition: "The number of users who installed your app and did not have it installed on any other devices at the time" ([stats help](https://support.google.com/googleplay/android-developer/answer/139628)).
- Install events definition: "The number of times your app was installed, including devices on which the app had been installed previously."

### Download call

Cloud Storage JSON API ([objects.get](https://docs.cloud.google.com/storage/docs/json_api/v1/objects/get)):

```
GET https://storage.googleapis.com/storage/v1/b/{bucket}/o/{objectEncoded}?alt=media
```

- `alt=media` returns the object data. The object name must be URL-encoded, so `/` becomes `%2F`.
- Required IAM permission: `storage.objects.get`.
- Scope: the page does not name one. The task text says `https://www.googleapis.com/auth/devstorage.read_only`, which is **UNCONFIRMED** from this page.
- Listing objects (`objects.list` with `prefix=stats/installs/installs_<package>_`) is the way to discover files. I did not read that page, so its details are **UNCONFIRMED**.

## 3. How we compute the two numbers

### Downloads, last 30d

- Definition: sum of `Daily User Installs` for the 30 complete days ending at the latest date present in the CSV.
- Meaning: new users who installed the app and did not already have it on another device. A reinstall by an existing user or a second device of the same user is not counted. A user who installs, uninstalls and reinstalls is counted per acquisition event, not once.
- Alternative: `Daily Device Installs` counts devices instead of users. Do not mix the two.
- Data: read the current-month CSV and, when the window spans a month boundary, the previous month's CSV. Fetch a month's file for each month the window touches.
- Always store the "as of" date, because of the 3-7 day lag. Show "30 days ending <date>" so users do not read it as ending today.
- Time zone: dates are Pacific Time.
- Caveat: the 30d window is a rolling sum from the CSV, but older rows may be revised. Do not append. Recompute from the files each run.
- If the `country` file is the only one available, sum rows per day across countries. This assumes the per-country rows are an additive partition, which is **UNCONFIRMED**.

### Active users, last 30d

There is no documented unique-active-users-over-30-days metric. The candidates are:

1. **Installs on active devices** (CSV), taken as the latest row. This is the best documented proxy.
   - Meaning: devices with the app installed that checked in with Google in the past 30 days, which is a snapshot of install base (renames page).
   - Caveats: counts devices not users, and "checked in with Google" is not "opened your app".
   - Caveat: the numbers may rise after the metric rename ("more signals are used"), and old data is not recalculated.
2. **Reporting API `distinctUsers`** (crashRate or anrRate set, DAILY). Do not sum these over 30 days, since that over-counts users and Google warns against it.
   - It is usable as a "latest-day DAU in the vitals sample" figure.
   - Caveats: opted-in users only, per-device, and rounded (see above). This is not a 30d number.
3. Not usable: errorCountMetricSet `distinctUsers` (only users who sent error reports).

Recommendation: label the Play number "Active devices (30d)" from `Installs on active devices`, and do not claim parity with the App Store "active users". If a DAU-style number is wanted later, add the vitals `distinctUsers` as a separate, clearly labelled field. That would need the Reporting API enabled and the `playdeveloperreporting` scope.

## Open points (UNCONFIRMED)

- Whether `installs_*_overview.csv` exists. Run `gsutil ls` on a real bucket.
- Exact BOM and encoding of the current files.
- Definitions of Current Device Installs, Current User Installs and Total User Installs.
- `devstorage.read_only` as the documented scope for the download call.
- Whether FULL_RANGE is accepted by the crashRate set.
- Per-metric-set permissions beyond crashRate.
- How many days the vitals data lags.

## Gap fill: Google active-users source contradicts between files

**Decision: use CSV `Installs on active devices`, labelled "Active devices (30d)". Do NOT call the Reporting API. Drop `Current User Installs` as the active number.** Update stats-definitions.md §Google active to match (it currently says `Current User Installs` / "Installed base (users)").

Evidence (primary, fetched 2026-10-13):
- Column list of the installs CSV is confirmed (names only, no definitions): [answer/6135870](https://support.google.com/googleplay/android-developer/answer/6135870) lists `Current Device Installs`, `Installs on active devices`, `Current User Installs`, `Total User Installs`, etc. The page does not mention 30 days for installs.
- Only `Installs on active devices` has a primary mapping to a defined metric: [answer/9419939](https://support.google.com/googleplay/android-developer/answer/9419939) maps old "Installs on active devices" to "Devices > Active devices", and defines: "Active devices are devices that have checked in with Google at least once in the past 30 days." The page adds: "You may see an increase as we are using a greater number of signals to generate a more accurate measure."
- `Current User Installs`, `Current Device Installs`, `Total User Installs`: not defined on either page. Stay **UNCONFIRMED**. The "users with the app on at least one active device" wording in stats-definitions.md comes from a secondary source and must not be shown as fact.
- Reporting API `distinctUsers` ([crashRateMetricSet](https://developers.google.com/play/developer/reporting/reference/rest/v1beta1/vitals.crashrate)): "A user is counted in this metric if they used the app actively during the aggregation period." Rounded to nearest 10/100/1,000/1,000,000. "Care must be taken not to aggregate this count further, as it may result in users being counted multiple times." It is a per-period vitals figure (only users in the crash/ANR sample), not a 30d unique count, and has no installs.

Reasoning:
- Using `Installs on active devices` gives a number with a documented 30-day meaning (device check-in in past 30 days). It counts devices, not people, so the label must say "devices", never "users".
- `Current User Installs` has no definition at all, so labelling it anything is a guess. Showing it as "Installed base (users)" claims a meaning we cannot cite.
- The Reporting API adds a new scope (`https://www.googleapis.com/auth/playdeveloperreporting`, per the earlier section) plus enabling the API in the Cloud project (the enablement step is not stated on the fetched page: **UNCONFIRMED**), and yields only a rounded, non-summable DAU-like vitals value that does not answer "active users 30d". Cost with no usable number: drop it for this feature. Reconsider only if a separate DAU feature is requested.

Implementation notes:
- Take the value from the latest dated row of the overall (no-dimension) installs CSV; if that file does not exist (still UNCONFIRMED, see open questions above), do not sum a dimension file, since a dimension split may double-count or drop rows. Show "n/a" in that case.
- Because the CSV lags 3-7 days, store the row's date next to the value and show "as of <date>".
- Caveat for tooltip: Google states the new Console "Active devices" measure uses more signals than the old one. Whether the CSV column follows the new method is **UNCONFIRMED**; verify once against Console "Devices > Active devices" on a real app, and note any mismatch.
- Tooltip text: "Devices that checked in with Google at least once in the past 30 days (Play Console export, up to 7 days lag). Counts devices, not people. Not comparable with App Store active devices."

## Gap fill: Google GCS access: bucket id field, OAuth scope and permission not defined

Verdict: scope CONFIRMED, bucket-id field CONFIRMED as necessary, Global permission CONFIRMED.

### OAuth scope
- `https://www.googleapis.com/auth/devstorage.read_only` ("View your data in Google Cloud Storage") is a documented Cloud Storage JSON API v1 scope ([scope list](https://developers.google.com/identity/protocols/oauth2/scopes)). The siblings are `devstorage.read_write` and `devstorage.full_control`; we do not need them.
- Play's own help page says programmatic access uses "the read-only Cloud Storage scope" with a service account ([Download reports](https://support.google.com/googleplay/android-developer/answer/6135870)). Together these two pages confirm `devstorage.read_only`. The help page does not print the URL itself, so the name-to-URL mapping comes from the scope list.
- The `objects.get` and `objects.list` reference pages list no OAuth scopes (only IAM), so the scope is not documented per method ([get](https://docs.cloud.google.com/storage/docs/json_api/v1/objects/get), [list](https://docs.cloud.google.com/storage/docs/json_api/v1/objects/list)).
- The existing client requests only `androidpublisher` (`PLAY_SCOPE` in `src/lib/stores/google/live/client.ts`). Needed: a second token, minted for the same service account with `scopes: ['https://www.googleapis.com/auth/devstorage.read_only']`. Alternatively one token with both scopes (UNCONFIRMED whether mixing is advisable; two separate tokens avoids the question).

### IAM permissions
- `objects.get` needs `storage.objects.get`; `objects.list` needs `storage.objects.list` (same two pages).
- These are NOT granted via GCP IAM on our side. Play Console grants access to the `pubsite_prod_rev_*` bucket from Play Console permissions: "Access follows your Play Console permissions" ([Download reports](https://support.google.com/googleplay/android-developer/answer/6135870)). Whether Play maps this to exactly those two IAM permissions internally is UNCONFIRMED; the docs only say access follows Play Console permissions.
- Bulk reports (incl. `stats/installs/`) need **View app information** set to **Global**. Financial reports would need **View financial data** (Global), which we do not need.
- Service account: Play Console > Users and permissions > Invite new user, enter the service account email, tick the permissions, Add user. (An app-level-only grant is not enough for bulk reports. This also means the account is developer-wide, not per app.)

### Bucket id
- Format `pubsite_prod_rev_<numeric>`, example `pubsite_prod_rev_01234567890987654321`.
- Source: Play Console > Download reports > "Copy Cloud Storage URI" next to the section header (gives `gs://pubsite_prod_rev_.../`).
- Discoverability via API: no documented API returns it (nothing found on the pages read; absence on pages not read is UNCONFIRMED). Hence it must be entered by the user.
- It is per developer account, not per app. Object paths: `stats/installs/installs_<package>_<YYYYMM>_<dimension>.csv` (see section 2).

### Decision for the app
- Add an optional per-Google-account field `gcsBucketId` (accept either `pubsite_prod_rev_123...` or a pasted `gs://pubsite_prod_rev_123.../`; normalise by stripping `gs://` and trailing `/`; validate `^pubsite_prod_rev_\d+$`, validation regex is our own convention, not from docs).
- It is not a secret; store plain. Without it, show Play installs/active devices as "not configured" and keep MOCK/LIVE behaviour for the other features unchanged.
- Adding the field is acceptable: it is the only documented way to address the bucket. This needs a DB migration (new nullable column) and a form field in the account settings.
- Setup docs must tell the user: (1) set View app information = Global for the service account, (2) paste the bucket URI. Permission propagation delay is UNCONFIRMED; Google notes some Play Console changes can take time, but we did not read a page quantifying it.

### Remaining UNCONFIRMED
- Whether `devstorage.read_only` can be combined with `androidpublisher` in one token (not needed if two tokens).
- Exact IAM role/permissions Play grants on the bucket behind the Console permission.
- Whether per-app-only View app information (non-Global) works for `stats/installs/` (docs say Global).

## Gap fill: GCS installs file: which file to read (_overview.csv existence) and additivity

Researched 2026-10-13. We cannot list a real bucket from research (needs a service account with "View app information" Global); a one-off check is specified below.

**Primary-source findings**
- Official file pattern lists exactly six dimension suffixes: `app_version`, `carrier`, `country`, `device`, `language`, `os_version`; no overall/overview file is mentioned ([Play Help 6135870](https://support.google.com/googleplay/android-developer/answer/6135870)). So `_overview.csv` is still **UNCONFIRMED** from primary sources. stats-definitions.md "overall file exists" is not backed by a primary page; treat as unverified.
- BigQuery transfer docs list only per-dimension Installs tables (app_version, carrier, country, device, language, os_version); no overview table seen ([BigQuery Play transformation](https://docs.cloud.google.com/bigquery/docs/play-transformation); the page was only partially read, first 100k of 160k chars, tables for Installs were read via the localized search snippet, re-verify).
- Non-primary hint only (do not rely on it): a third-party Looker Studio tutorial reportedly downloads `stats/installs/installs_{package}_..._overview.csv` with `encoding='utf-16'`. This suggests the file may exist but is secondary evidence.
- Encoding: the only primary statement is that for BigQuery import "you need to convert the CSV files from UTF-16 to UTF-8" ([Play Help 6135870](https://support.google.com/googleplay/android-developer/answer/6135870)). BOM presence is not stated: **UNCONFIRMED**.
- Column definitions (Current Device Installs, Installs on active devices, Daily Device Installs, Total User Installs, etc.) are listed but NOT defined; no statement that per-dimension rows sum to totals: **UNCONFIRMED**.
- Listing API: `GET https://storage.googleapis.com/storage/v1/b/BUCKET/o?prefix=stats/installs/installs_<pkg>_&maxResults=1000&pageToken=...`; needs `storage.objects.list`; response `items[]`, `prefixes[]`, `nextPageToken`; items ordered lexicographically ([objects.list](https://docs.cloud.google.com/storage/docs/json_api/v1/objects/list)). OAuth scope not stated on that page (devstorage.read_only remains UNCONFIRMED here).

**Decision for implementation (safe under uncertainty)**
1. Do not hard-code `_overview.csv`. At runtime list `prefix=stats/installs/installs_<pkg>_<yyyyMM>` and use `_overview.csv` only if it appears in the listing; otherwise fall back to `_country.csv`.
2. Which columns are safe to sum across country rows: only flow columns, `Daily Device Installs` / `Daily User Installs` (events per day, a natural partition by country IF each install maps to exactly one country, which is UNCONFIRMED; rows with unknown country may be missing or lumped). Never sum stock/state columns (`Current Device Installs`, `Installs on active devices`, `Current User Installs`, `Total User Installs`) across dimensions if a total file is available; across country rows they are plausibly additive snapshots but that is UNCONFIRMED, and "Installs on active devices" is a rolling window definition not documented.
3. "Downloads in last 30d" = sum of `Daily Device Installs` (or `Daily User Installs`, pick one and label it) over the last 30 dates. Dedup by Date (+ country key) before summing since monthly files are re-written with 3-7 day lag; cross-month windows need two files (current and previous yyyyMM).
4. Decode: sniff first bytes: `FF FE` -> UTF-16LE, `FE FF` -> UTF-16BE, `EF BB BF` -> UTF-8 with BOM, else if NUL bytes at odd positions -> UTF-16LE no BOM, else UTF-8. Strip BOM, parse header by name (not position).
5. Active users: no installs column is a true "active users in 30d" metric; Play Console does not document one in these files. Keep as UNCONFIRMED; do not present `Installs on active devices` as active users without labeling it.

**One-off verification (the only way to settle it)** with the real service account:
`curl -H "Authorization: Bearer $TOKEN" "https://storage.googleapis.com/storage/v1/b/pubsite_prod_rev_<id>/o?prefix=stats/installs/installs_<pkg>_<yyyyMM>"` then `curl ... /o/<urlencoded name>?alt=media | xxd | head -2` (BOM bytes). Then, for one month, compare sum of `Daily Device Installs` in `_country.csv` vs the overview file (if present) vs the Console chart; and compare max/last-day `Installs on active devices` between files. Record results here and update stats-definitions.md.

## Implementation status (usage stats v1.1, 2026-10-13)
Built as decided above: a second token with the read-only storage scope only, `objects.list` per month with
`fields=items(name,generation,size),nextPageToken`, `_overview.csv` preferred over `_country.csv`, a download only
when the object's generation changed, UTF-16 or UTF-8 decoding with a sniffed delimiter. Not yet run live: no
Google credentials with a bucket id were available (`.local-credentials/google.json` needs `gcsBucketId`). The
open points above (overview-file existence, column names, the generation behaviour on revisions, the "View app
information: Global" requirement) stay UNCONFIRMED until `pnpm test:live` runs with a bucket.
