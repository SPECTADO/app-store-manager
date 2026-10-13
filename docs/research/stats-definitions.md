# Stats definitions: "Downloads (30d)" and "Active users (30d)"

Researched 2026-10-13. Primary sources only. Anything not seen on a primary page is marked **UNCONFIRMED**.
Companion to the endpoint/CSV research (this file covers DEFINITIONS and labelling only).

## 1. Apple: App Analytics metrics

Source: [App metrics / Metric definitions](https://developer.apple.com/help/app-store-connect-analytics/reference/metrics-definitions) (also served at developer.apple.com/help/app-store-connect/reference/app-metrics).

| Metric | Definition (Apple wording) | Opt-in? |
|---|---|---|
| Total Downloads | "The sum of First Time Downloads and Redownloads." | No (App Store metric) |
| First-Time Downloads | First-time downloads on devices with iOS, macOS, tvOS, or visionOS (per Apple Account, on tap of Buy/Get; excludes updates, redownloads, restores). | No |
| Redownloads | "Does not include auto-updates or device restores. Counted when a customer clicks the redownload button." | No |
| Installations | Completed installs on iOS 8 / macOS 11 / tvOS 9 / visionOS 1+. Includes redownloads on same device, other devices on same Apple Account, Family Sharing. Failed/incomplete excluded. | **Yes** (usage metric) |
| Sessions | Times the app was used for at least 2 seconds; return from background = new session. | **Yes** |
| Active Devices | Devices with at least one session in the selected period (min OS as above). | **Yes** |
| Active in Last 30 Days | Active devices with at least one session during the previous 30 days. | **Yes** |
| Deletions | Deletes on iOS 12.3+/macOS 11+/...; excludes device reset/erase. | **Yes** |
| Impressions / Product Page Views | App Store views (>1 s) / product page views. | No |

Opt-in limitation (verbatim): "Usage data is based on users who have opted in to share their analytics with you." Usage metrics are "available when you have at least five active devices within the selected date range." So: **download metrics are complete; usage metrics (Installations, Sessions, Active Devices, Active in Last 30 Days, Deletions) cover opted-in users only** and are hidden below 5 active devices. App Store Opt-in Report (Analytics Reports API) gives the opt-in percentage.

### Analytics Reports API vs dashboard
Source: [Download app analytics reports](https://developer.apple.com/help/app-store-connect/view-app-analytics/download-app-analytics-reports).
- Categories: App Store engagement; App Store commerce (**App Store Downloads Report**, Pre-orders, Purchases, Subscription Event/State); App usage (App Clip Usage, App Crashes, **App Store Installations and Deletions**, **App Store Opt-in**, **App Sessions**).
- App Store Downloads Report: "Measures how often your app is downloaded from the App Store." Third-party connectors read it as "App Downloads Standard" (Airbyte docs, not Apple; exact Apple report name UNCONFIRMED).
- Format: gzip tab-delimited. Data for a day is complete two days after the reporting date. ONGOING first delivery ~24-48 h after request. Admin role needed to request a report type the first time; then Sales and Reports or Finance keys can download.
- Privacy: rows with <5 users/devices are omitted and noise is added to usage metrics. Page does **not** state parity with the dashboard. Developer forum (not primary) reports Standard downloads match the dashboard while Detailed reports are lower due to thresholds. Treat as "close, not guaranteed identical".
- UNCONFIRMED: exact column names and Download Type values of the Downloads report (Apple doc pages for it returned 404 to our fetcher; inspect a real file). UNCONFIRMED: whether App Sessions report carries a unique-device column usable for a 30-day active count.
- Gotcha: daily unique-device counts cannot be summed into a 30-day unique count (devices repeat). A true "active in last 30 days" needs monthly/rolling granularity or the dashboard metric; whether the API exposes it is UNCONFIRMED.

## 2. Google Play Console statistics

Source: [Statistics glossary, Play Console Help](https://support.google.com/googleplay/android-developer/answer/139628).
- **User acquisitions**: users who installed the app and did not have it on any other device at the time.
- **New users**: users who installed the app for the first time.
- **Monthly Active Users (MAU)**: "users who opened your app in a rolling 28-day period" (28 days, not 30).
- **Daily Active Users (DAU)**: users who opened the app on a given day.
- **Install events**: times the app was installed, including devices that had it before. **Device acquisition**: devices users installed on. **Install base**: active devices with the app installed.
- Notes: installation data is on Pacific Time; some metrics are adjusted for users who opted out of data sharing; some legacy metrics dropped from Jan 2025.
- "Installs" in the older UI: "Current installs by user" = users with the app on at least one active device; "Total user installs" = unique users who ever installed (Android Central quoting Google; secondary, not primary).

### API reachability
| Metric | Reachable? |
|---|---|
| Installs / user installs / device installs | **Yes, GCS CSV export** ([Download reports](https://support.google.com/googleplay/android-developer/answer/6135870)) |
| MAU / DAU / New users / User acquisition | **No API found.** [Reporting API](https://developers.google.com/play/developer/reporting/reference/rest) exposes only vitals metric sets (crash, ANR, wakeups, rendering, startup, memory, errorCount) plus anomalies/error reports. Console UI only. |

GCS export details (answer/6135870): bucket `pubsite_prod_rev_<id>`; file `gs://<bucket>/stats/installs/installs_<package>_yyyyMM_<dimension>.csv` (monthly files; dimensions: app version, carrier, country, device, language, OS version; overall file exists). Columns: Date, Package Name, (dimension), Current Device Installs, Installs on active devices, Daily Device Installs, Daily Device Uninstalls, Daily Device Upgrades, Current User Installs, Total User Installs, Daily User Installs, Daily User Uninstalls. Needs "View app information" (global) permission, scope `devstorage.read_only`. Posted within 3-7 days. Files observed as UTF-16 (BigQuery tip). Per-column semantic definitions are UNCONFIRMED (not found on a primary page); "Daily User Installs" is presumed to correspond to the Console's user-installs series, verify against the Console chart once.

## 3. Recommendation

| | Downloads (30d) | Active users (30d) |
|---|---|---|
| **Apple** | Sum of daily Total Downloads (First-Time + Redownloads) from the App Store Downloads Report, last 30 complete days (lag 2 days). Complete, not opt-in. | Dashboard "Active in Last 30 Days" if the API exposes it (UNCONFIRMED); fallback: Active Devices from App Sessions/Installations reports at monthly granularity. Opted-in only. |
| **Google** | Sum of `Daily User Installs` over last 30 days from `stats/installs` CSV (also lists Daily Device Installs; pick user installs to align with "new users"). Lag 3-7 days. | **No API source.** Do not fake MAU. Show `Current User Installs` (install base) from the same CSV under a different label, or show "n/a". |

Setup cost: Apple needs a one-time ONGOING request per app by an Admin key; Google needs the GCS bucket id + `devstorage.read_only` on the existing service account (no extra product enablement beyond Play permission).

### UI labels (+ tooltip)
- Apple downloads: **"Downloads (30d)"** tooltip: "First-time downloads plus redownloads from the App Store, last 30 complete days (UTC, ~2 day lag). Excludes updates and device restores."
- Google downloads: **"Installs (30d)"** tooltip: "Daily user installs from Play Console export, last 30 days of available data (Pacific Time, up to 7 days lag). Counts users, includes reinstalls (UNCONFIRMED), not directly comparable with Apple downloads."
- Apple active: **"Active devices (30d)"** tooltip: "Unique devices with at least one session in the last 30 days. Only users who opted in to share analytics are counted, so this undercounts. Hidden below 5 devices."
- Google active: **"Installed base (users)"** tooltip: "Users with the app on at least one active device (Current User Installs). Not active users: Play's 28-day MAU is not available via API." Do not label it "Active users".
- Never sum or compare the Apple and Google figures into one total without noting definitions differ.

## 4. Apple Sales Reports "Units" vs Analytics "Downloads"
Sources: [View units, proceeds, sales, and pre-orders](https://developer.apple.com/help/app-store-connect/measure-app-performance/view-units-proceeds-sales-and-pre-orders/), [Differences in reporting tools](https://developer.apple.com/help/app-store-connect/measure-app-performance/differences-in-reporting-tools/).
- App unit = first-time Buy/Get of the app or bundle. Excludes updates, downloads to other devices on the same Apple Account, redownloads on the same device; Family Sharing counted for free apps only. Default Units also includes in-app purchases and bundles unless filtered. Pre-orders count at fulfilment.
- Analytics Total Downloads = first-time + redownloads (so higher than first-time units by the redownload count).
- Sales and Trends counts restores as redownloads; App Analytics does not. App Analytics excludes watchOS sales/redownloads and TestFlight sales metrics; Sales and Trends includes TestFlight sales.
- Time zone: App Analytics is UTC; Sales and Trends defaults to UTC, switchable to PT. Processing-time differences can put a transaction on different dates.
- Consequence: numbers will not match exactly. Sales Reports API (needs vendor number, Sales/Finance role) is an alternative source only if we want "units"; its endpoint/columns were not verified here (UNCONFIRMED). Choose Analytics Downloads for consistency with the dashboard definition above.

## Gap fill: Apple active-users computation and label contradict, and nothing gives a true 30d number

Decision (2026-10-13): ship **"Active devices (daily avg, 30d)"** = mean of per-day summed App Sessions `Unique Devices` over the last 30 complete days (ending today-5), opted-in only. Do NOT ship a "unique devices in last 30 days" label or tooltip for Apple.

Primary-source facts:
- [App Sessions report](https://developer.apple.com/documentation/analytics-reports/app-sessions) (read via developer.apple.com/tutorials/data/documentation/analytics-reports/app-sessions.json, since the HTML page is JS-rendered): `Unique Devices` = "The number of unique devices contributing to the total number of sessions being reported." So it is unique **per row** (per Date x dimension combination), not "unique over the period". Weekly/monthly: `Date` = first day of week/month; monthly available on the 5th of the following month; completeness within five days; data only when events from >=5 users; opted-in users only.
- Nothing on that page says a weekly/monthly instance dedupes devices across the whole week/month. The sentence only defines the count relative to the sessions in that report row. Monthly dedupe is therefore still **UNCONFIRMED** (not contradicted either). Verify once against a live monthly file vs. the ASC dashboard "Active Devices" for the same month.
- The Analytics Reports catalog ([index](https://developer.apple.com/documentation/analytics-reports)) lists App Sessions, App Sessions Context, App Usage, App Store Installations and Deletions, App Installs Performance, etc. No report is documented as "Active in Last 30 Days" or rolling 30d. Fetched title list only; absence of a rolling-30d report is based on titles, not a full read of every page.
- The dashboard metrics are defined in [Metric definitions](https://developer.apple.com/help/app-store-connect-analytics/reference/metrics-definitions) (via search summary, page not fully fetched): Active Devices = devices with at least one session in the **selected period**; "Active in Last 30 Days" = active devices with a session during the previous 30 days (rolling); usage metrics need >=5 active devices. These are dashboard (UI) metrics; no API field for them is documented. The "at least one session in the last 30 days" wording belongs to "Active in Last 30 Days" only, which the API does not expose.

Comparison of options for the number:
| Option | Is it a unique 30d count? | Verdict |
|---|---|---|
| Avg of daily summed `Unique Devices` (30 days) | No; it is average DAU-like devices | Ship, labeled honestly. Stable, smooth, computable now. Summing rows within a day can still double-count a device across rows (versions/territories), so it slightly overstates DAU. |
| Latest daily value | No; single noisy day | Reject (weekday noise, threshold dropouts). |
| Monthly instance (calendar month) | Maybe (dedupe UNCONFIRMED); calendar month, not rolling | Not rolling 30d, stale by up to ~5 weeks. Do not use until dedupe verified; if verified, could be offered as a secondary "Active devices (last full month)". |
| Sum of dailies | No; counts repeat devices | Never. |

Shipping spec for Apple:
- Value: mean over the 30 complete days [today-34, today-5] of sum(`Unique Devices`) per `Date`; treat days with no rows as missing (threshold), not 0; null if no data in window. Latest instance/batch wins per `Date`.
- Label: **"Avg. daily active devices (30d)"**. Tooltip: "Average number of devices per day with at least one session, over the last 30 days. Not a unique count of devices in 30 days. Only users who opted in to share analytics are counted, so this undercounts. Hidden below 5 devices." Remove the earlier "Unique devices with at least one session in the last 30 days" tooltip and the "Active devices (30d)" label.
- Store the daily series (date, summed devices) so the unique-30d question can be revisited without refetching; store window end date next to the value.
- Google keeps its own label ("Installed base (users)"); the two platforms' active numbers are not comparable, so do not total them.
- If the live-key test confirms monthly `Unique Devices` is deduped, add a secondary monthly figure; otherwise leave as is.
