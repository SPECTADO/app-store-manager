# Usage stats (v1.1)

Status: design of 2026-10-13 (inputs: BRIEF.md amendment, ADR-0018, the three stats research files). Keeps ARCHITECTURE.md
§4: state on `runtime()`, pure domain with injected time, adapters throw `StoreError` only and never touch the DB,
services compose, pages read the DB, one interface per store with LIVE + MOCK and one contract suite.

## 1. The four numbers
| Store | Label (exact) | Value | Window / as of | Daily metric rows |
|---|---|---|---|---|
| Apple | Downloads (30d) | Σ `Counts` where `lower(Download Type)='first-time download'`, App Downloads **Standard** DAILY | 30 dates ending `min(todayUTC−2, maxPD−2, newest date)` | `apple_first_time_downloads`, `apple_redownloads` (stored, shown as detail) |
| Apple | Avg. daily active devices (30d) | mean over dates present of Σ`Unique Devices` per Date, App Sessions Standard DAILY; missing date = missing, not 0; rounded; no rows at all → n/a `below_threshold` | 30 dates ending `min(todayUTC−5, maxPD−5, newest date)` | `apple_active_devices` |
| Google | Installs (30d) | Σ `Daily User Installs` (the only column ever summed across country rows) | 30 dates ending at the newest date in the files (PT) | `play_user_installs` |
| Google | Active devices (30d) | `Installs on active devices` on the newest date, **overview file only**; newest month country-only → n/a `country_only` (stock column, never summed across countries; google-play-reporting.md gap fill) | same date | `play_active_devices` |
`maxPD` = newest ingested `processingDate` of that report. Instance D holds D−2 (complete) and D−1 (provisional); the
04:30 UTC cron can run before Apple publishes D, so the window ends at `maxPD − lag`, never on a provisional date.
Tooltips (`src/lib/domain/stats/labels.ts`, verbatim from research): Apple downloads "First-time downloads from the
App Store (per Apple Account), last 30 complete days (UTC, ~2 day lag). Excludes redownloads, updates and
restores." Apple active "Average number of devices per day with at least one session, over the last 30 days. Not a
unique count of devices in 30 days. Only users who opted in to share analytics are counted, so this undercounts.
Hidden below 5 devices." Google installs "New users who installed the app (Daily User Installs, Play Console
statistics export), last 30 days of available data (Pacific Time, 3–7 days lag). Not comparable with Apple
downloads." Google active "Devices that checked in with Google at least once in the past 30 days (Play Console
export, up to 7 days lag). Counts devices, not people. Not comparable with App Store active devices." When the
source is `play_country` the Google installs tooltip appends " Summed from the per-country file." A window with fewer than
30 days of data shows "(n of 30 days)". Apple and Google figures are never totalled.

## 2. Data model (`src/db/schema.ts`, migration `drizzle/0001_*.sql` via `pnpm db:generate`)
```ts
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'; // + types from domain/stats/types
// store_accounts: one new nullable column
    gcsBucketId: text('gcs_bucket_id'), // Google only, 'pubsite_prod_rev_<digits>'; not a secret

/** One summary row per store app: what pages read. Errors never erase values (like snapshots). */
export const appStats = sqliteTable('app_stats', {
  storeAppId: text('store_app_id').primaryKey().references(() => storeApps.id, { onDelete: 'cascade' }),
  status: text('status', { enum: ['ok', 'pending', 'needs_setup', 'error'] }).notNull(), // most severe metric state
  reason: text('reason').$type<StatsReason | null>(),            // reason of that state (pane alert); null when ok
  downloadsReason: text('downloads_reason').$type<StatsReason | null>(), // per metric: why n/a or degraded; null = fine
  activeReason: text('active_reason').$type<StatsReason | null>(),       // e.g. below_threshold, country_only, format
  downloads30d: integer('downloads_30d'),                          // Apple first-time downloads | Play user installs
  downloadsDays: integer('downloads_days'),                        // days of data inside the window (≤ 30)
  downloadsAsOf: text('downloads_as_of'),                          // 'YYYY-MM-DD' window end (UTC Apple, PT Google)
  redownloads30d: integer('redownloads_30d'),                      // Apple only
  activeDevices: integer('active_devices'),                        // Apple rounded daily average | Play latest
  activeDays: integer('active_days'),
  activeAsOf: text('active_as_of'),
  source: text('source', { enum: ['apple_analytics', 'play_overview', 'play_country'] }),
  error: text('error', { mode: 'json' }).$type<SnapshotError | null>(),   // display only
  cursor: text('cursor', { mode: 'json' }).$type<StatsCursor>().notNull().$defaultFn(() => ({})), // never queried
  computedAt: ts('computed_at'),                                   // last successful computation ("computed 3 h ago")
  attemptedAt: ts('attempted_at').notNull(),                       // last attempt; drives the boot catch-up
  manualAt: ts('manual_at'),                                       // last "Refresh stats" (1/h throttle)
  durationMs: integer('duration_ms').notNull().default(0),
}, (t) => [index('app_stats_attempted_idx').on(t.attemptedAt)]);

/** Per-date values for incremental fetch and recomputation; pruned after 400 days by housekeeping. */
export const appStatsDaily = sqliteTable('app_stats_daily', {
  storeAppId: text('store_app_id').notNull().references(() => storeApps.id, { onDelete: 'cascade' }),
  metric: text('metric', { enum: ['apple_first_time_downloads', 'apple_redownloads', 'apple_active_devices',
    'play_user_installs', 'play_active_devices'] }).notNull(),
  date: text('date').notNull(),                                    // 'YYYY-MM-DD', report time zone
  value: integer('value').notNull(),
  processingDate: text('processing_date').notNull(),               // Apple instance processingDate | GCS generation
  source: text('source', { enum: ['apple_analytics', 'play_overview', 'play_country'] }).notNull(),
  fetchedAt: ts('fetched_at').notNull(),
}, (t) => [primaryKey({ columns: [t.storeAppId, t.metric, t.date] }), index('app_stats_daily_date_idx').on(t.date)]);
export type AppStatsRow = typeof appStats.$inferSelect; export type AppStatsDailyRow = typeof appStatsDaily.$inferSelect;
```
```ts
// src/lib/domain/stats/types.ts (S0)
export type StatsStatus = 'ok' | 'pending' | 'needs_setup' | 'error';
export type StatsReason =
  | 'not_run' | 'collecting' | 'no_files'                                       // pending
  | 'admin_required' | 'reporting_role_required'                               // needs_setup (Apple)
  | 'bucket_missing' | 'bucket_forbidden' | 'bucket_not_found'                  // needs_setup (Google)
  | 'report_not_found' | 'format' | 'store_error' | 'no_data_after_72h'         // error
  | 'stale'                                   // error, derived in statsView only: computedAt older than 7 d (values kept)
  | 'below_threshold' | 'country_only';       // ok: that metric is n/a by design (Apple < 5 devices; no overview file)
// REASON_STATUS (labels.ts) maps reason → status; app status = most severe metric (needs_setup > error > pending > ok)
export type StatsMetric = AppStatsDailyRow['metric'];
export type StatsSource = AppStatsDailyRow['source'];
export interface StatsDailyRow { metric: StatsMetric; date: string; value: number; processingDate: string; source: StatsSource }
export interface DailyPoint { date: string; value: number }
export type AppleReportKind = 'downloads' | 'sessions';
export interface StatsCursor {
  apple?: { requestId?: string; requestedAt?: number; reportIds?: Partial<Record<AppleReportKind, string>>;
            reportsResolvedAt?: number;   // ids, reportsResolvedAt and seen belong to requestId; seen pruned to 36 d
            seen?: Partial<Record<AppleReportKind, Record<string /* instance id */, string /* processingDate */>>>;
            setupBlocked?: { secretUpdatedAt: number; at: number } };                    // POST got 403 with this key
  google?: { months?: Record<string /* yyyyMM */, { object: string; generation: string }> };
}
```
Rules: Apple upsert `onConflictDoUpdate({ target: [storeAppId, metric, date], set: {value, processingDate, source,
fetchedAt}, setWhere: sql\`excluded.processing_date >= app_stats_daily.processing_date\` })` = latest processingDate
wins per Date (`>=`: a later-processed instance with the same processingDate replaces), never added across instances.
Google: per changed month file, delete that month's `play_*` rows and insert the file's rows in one transaction (Play
revises rows). `reason`/`status` text is derived in `labels.ts`; `error` keeps the `StoreErrorJson` for the detail.

## 3. Adapter additions
```ts
// src/lib/stores/apple/types.ts
export interface AppleStatsRequest { id: string; stoppedDueToInactivity: boolean }
export interface AppleStatsInput {
  appId: string; requestId: string;
  reportIds: Partial<Record<AppleReportKind, string>>;   // cached; a missing id is resolved by name
  seen: Partial<Record<AppleReportKind, Record<string, string>>>; // ingested ids skipped; any other id fetched (any date)
  maxInstances?: number;                                 // per report, newest first; default 40 (35-day retention)
}
export type AppleReportOutcome =
  | { reportId: string; rows: StatsDailyRow[]; processed: { id: string; processingDate: string }[] }
  | { error: StoreErrorJson; candidates?: string[] };   // report_not_found / ambiguous / format: this report only
export interface AppleStatsResult { reports: Record<AppleReportKind, AppleReportOutcome>; rateLimit: AppleRateLimit | null }
// AppleStore (interface.ts)
  /** read: GET /v1/apps/{id}/analyticsReportRequests?filter[accessType]=ONGOING; non-stopped preferred; null if none */
  findStatsRequest(appId: string): Promise<AppleStatsRequest | null>;
  /** MUTATION (caller audits 'apple.stats.setup'): DELETE `existing` if stopped, then POST ONGOING. 409 → re-list and
   *  return the found request, else state_conflict. 403 → StoreError permission (body kept: FORBIDDEN_ERROR). */
  ensureStatsSetup(appId: string, existing: AppleStatsRequest | null): Promise<AppleStatsRequest>;
  /** read: reports → DAILY instances → segments → gunzip → parse. 429 is never retried (job defers the account). */
  fetchStats(input: AppleStatsInput): Promise<AppleStatsResult>;

// src/lib/stores/google/types.ts
export interface PlayStatsInput { pkg: string; bucket: string; months: string[]; known: NonNullable<StatsCursor['google']>['months'] }
export interface PlayStatsMonth { month: string; object: string | null; file: 'overview' | 'country' | null;
  generation: string | null; changed: boolean; rows: StatsDailyRow[] /* only when changed */ }
export interface PlayStatsResult { months: PlayStatsMonth[] }
// GoogleStore (interface.ts)
  /** read: per month objects.list prefix stats/installs/installs_<pkg>_<yyyyMM>; download only a changed generation */
  fetchStats(input: PlayStatsInput): Promise<PlayStatsResult>;
```
Error → status (pure `classifyStatsError(store, phase, e)`, `domain/stats/status.ts`, S3):
| Store / phase | StoreError | Status / reason | Account effect |
|---|---|---|---|
| any | auth | error / store_error | stop the account's stats run; other apps get the same error, no calls |
| any | rate_limited | unchanged row (not attempted) | Apple: `health.deferredUntil = now+15 min`, retry timer |
| Apple find / fetch | permission | needs_setup / reporting_role_required | — |
| Apple ensureStatsSetup | permission (observed 2026-10-13: 403 `FORBIDDEN_ERROR` "The API key in use does not allow this request") | needs_setup / admin_required, hint "the API key needs the Admin role"; `cursor.apple.setupBlocked` | — |
| Apple fetch, per report | `{error}` outcome (report_not_found, format) | that metric's reason only (app status error via the severity rule); other metric stored and shown | — |
| Apple fetch, per instance | instance has rows for the app but none gives a parseable value | that report's `format` reason; the instance is not marked seen (re-read next run); a partial row failure is only a logged warning | — |
| Google list | permission | needs_setup / bucket_forbidden | — |
| Google list | not_found (bucket) | needs_setup / bucket_not_found | — |
| any | transient, unknown, not_found (app) | error / store_error | — |
LIVE Apple (`src/lib/stores/apple/live/stats.ts`, uses the existing `AppleClient`): reports via
`GET /v1/analyticsReportRequests/{id}/reports?filter[category]=COMMERCE|APP_USAGE&limit=200`, unfiltered `getAll`
fallback; instances `GET /v1/analyticsReports/{rid}/instances?filter[granularity]=DAILY&limit=200` sorted by
processingDate ascending; per instance `GET /v1/analyticsReportInstances/{iid}/segments` then **immediately** each
`url` through `fetchBytes` with no Authorization header; a 403 from the segment host (5-minute URL expired) re-lists
segments once. `sizeInBytes` must match; `checksum` checked as MD5 when it is 32 hex chars (UNCONFIRMED). Segments
of one instance are summed per Date; instances run processingDate then id ascending; only fully processed ones enter
`processed` (a failure is retried tomorrow). LIVE Google (`google/live/{gcs,stats}.ts`): a second token for the same
service account with scope `https://www.googleapis.com/auth/devstorage.read_only` only (`serviceAccountTokenProvider`
gains a `scopes` parameter; the Play client keeps `PLAY_SCOPE` alone); `GET storage/v1/b/{bucket}/o?prefix=…&fields=
items(name,generation,size)` and `GET storage/v1/b/{bucket}/o/{encodeURIComponent(name)}?alt=media`; `_overview.csv`
if listed, else `_country.csv` (only `Daily User Installs` summed per date, no `play_active_devices` rows); no file
→ `file:null`. Errors via `googleErrorMapper`.
Shared `src/lib/stores/download.ts` (S0): `fetchBytes(url, { op, store, headers?, maxBytes, timeoutMs, fetch })
→ Uint8Array`, retries transient twice, error messages carry the host only (pre-signed URLs never reach logs,
audit or `app_stats.error`). gunzip: `promisify(zlib.gunzip)(buf, { maxOutputLength: 256 MiB })`; cap 50 MiB
compressed (Apple), 32 MiB (GCS object).

## 4. Pure modules (`src/lib/domain/stats/`, no I/O, no `Date.now()`)
```ts
// dates.ts (S0)
export function utcDate(nowMs: number): string;                    // 'YYYY-MM-DD'
export function ptDate(nowMs: number): string;                     // America/Los_Angeles via Intl
export function addDays(date: string, n: number): string;
export function playMonths(todayPt: string): string[];             // yyyyMM covering [todayPt−40, todayPt], newest first
// decode.ts (S0): FF FE → utf-16le, FE FF → utf-16be, EF BB BF → utf-8 (BOM stripped);
//   NUL at odd offsets of the first 64 bytes → utf-16le; else utf-8. TextDecoder only.
export function decodeText(bytes: Uint8Array): { text: string; encoding: 'utf-8' | 'utf-16le' | 'utf-16be' };
// delimited.ts (S0): RFC-4180 quotes, CRLF/LF, trailing newline; delimiter sniffed on the header line (tab first)
export interface Table { header: string[]; rows: string[][]; delimiter: '\t' | ',' }
export function parseDelimited(text: string): Table;
export function columnIndex(t: Table, name: string): number;       // case-insensitive, trimmed; −1 if absent
export function toInt(cell: string | undefined): number | null;    // '' → null, '1,234' → null (no locale guessing)
// apple-reports.ts (S1)
export function pickReport(reports: { id: string; name: string; category: string }[], kind: AppleReportKind):
  { id: string } | { error: 'report_not_found' | 'report_ambiguous'; candidates: string[] };
  // category COMMERCE / APP_USAGE required (the FRAMEWORK_USAGE decoy "App Sessions Context" never matches, also in the
  // unfiltered fallback), then downloads /^app (store )?downloads?\b/i, sessions /^app sessions\b/i; exactly one with
  // /standard/i wins, else exactly one candidate overall; 0 or >1 → error (fail closed, candidates logged)
export function parseAppleDownloads(t: Table, appId: string): { byDate: Map<string, { firstTime: number; redownload: number }>;
  unknownTypes: Record<string, number> } | { error: 'format'; missing: string[] };   // needs Date, Download Type, Counts
export function parseAppleSessions(t: Table, appId: string): { byDate: Map<string, number> } | { error: 'format'; missing: string[] };
// play-installs.ts (S2): needs Date, Daily User Installs, Installs on active devices; Package Name filter if present;
//   'country' files: only userInstalls summed per date, activeDevices always null; returns one entry per date
export function parsePlayInstalls(t: Table, pkg: string, file: 'overview' | 'country'):
  { days: { date: string; userInstalls: number; activeDevices: number | null }[] } | { error: 'format'; missing: string[] };
// aggregate.ts (S3)
export interface StatsSummary { downloads30d: number | null; downloadsDays: number; downloadsAsOf: string | null;
  redownloads30d: number | null; activeDevices: number | null; activeDays: number; activeAsOf: string | null;
  downloadsReason: StatsReason | null; activeReason: StatsReason | null }
export function summarizeApple(s: { firstTime: DailyPoint[]; redownloads: DailyPoint[]; active: DailyPoint[];
  maxProcessing: Partial<Record<AppleReportKind, string>>; sessionsOk: boolean; firstDataDate: string | null;
  nowMs: number }): StatsSummary; // window per §1 (maxPD); sessionsOk ∧ no active point → below_threshold
export function summarizePlay(s: { installs: DailyPoint[]; active: DailyPoint[]; source: StatsSource }): StatsSummary;
  // active only from a point on the newest installs date; newest month country-only → null + country_only
// labels.ts (S0): STATS_LABELS, STATS_TOOLTIPS, REASON_TEXT: Record<StatsReason, { short: string; hint: string }>
```
Fixtures (S0) under `src/lib/stores/__fixtures__/{apple,google}/stats/` with `PROVENANCE.json` (`{ file: { kind:
'synthesized' | 'observed', source, date } }`, a test fails on any unlisted file). Synthesized files carry a `synth-`
prefix until a real file replaces them: Apple `synth-report-requests{,-empty}.json`, `synth-instances.json` (two share
a processingDate), `synth-segments.json`, `synth-app-downloads-standard.tsv`, `synth-app-sessions-standard.csv`
(comma, covers the sniff). **Observed**: `error-stats-forbidden.json` (live 403 body); `reports-page.json`
(names/categories from research "Live observations" 2026-10-13, ids `r<n>-<requestId>`, filler synthesized): one
page of ~190 reports incl. COMMERCE `App Downloads Standard`/`Detailed`, APP_USAGE `App Sessions Standard`/`Detailed`,
FRAMEWORK_USAGE decoy `App Sessions Context`; no "App Store Downloads". Google `synth-objects-list{,-country-only,
-empty}.json`, `synth-installs_com.acme.tickets_202609_{overview,country}.csv`, `synth-gcs-error-{403,404}.json`.
Text fixtures are stored UTF-8; `src/test/stats-fixtures.ts` gzips and re-encodes them (UTF-16LE ± BOM, BE) at
test time. S5's live run records `live-*` files (`LIVE_RECORD=1`) and flips their provenance to observed.

## 5. Daily job
Code (S3): `src/lib/sync/stats-app.ts` `refreshStats(storeAppId, trigger: 'schedule' | 'catchup' | 'manual',
opts?: { actor?: Actor; now?: () => number }): Promise<AppStatsRow | null>` (never throws for store errors; joins an
in-flight run of the same app via `runtime().stats.inflight`), `src/lib/sync/stats-job.ts` `runStats(opts)` /
`runStatsCycle(opts)` (status on `runtime().stats = { enabled, running, lastStart, lastEnd, lastCounts, nextRun,
job, catchupTimer, cycle, inflight: Map<string, Promise<AppStatsRow | null>> }`).
Apple app (call list):
```
1 req = findStatsRequest(appId)                                                         GET (1)
2 if !req or req.stopped:
    if trigger ≠ manual ∧ cursor.setupBlocked.secretUpdatedAt = account.secretUpdatedAt → needs_setup/admin_required, stop (no POST)
    withAudit({actor: opts.actor ?? SYSTEM_ACTOR, action:'apple.stats.setup', target:'<product> · Apple usage stats',
               params:{appId, mode: req ? 'recreate' : 'create', trigger}}) → ensureStatsSetup(appId, req)   DELETE? + POST
    permission → write needs_setup/admin_required + setupBlocked, stop; ok → req = result, requestedAt: now
3 cursor.requestId ≠ req.id (recreated here or outside the tool) → reset reportIds, reportsResolvedAt, seen; requestId = req.id
  reportIds = cursor ids if reportsResolvedAt > now−7 d, else {} (re-resolved: 2–3 GETs)
4 r = fetchStats({appId, requestId, reportIds, seen: cursor.seen})    2 instance lists + 1 segments call per unseen instance
5 tx: upsert rows · cursor (ids, seen += processed, pruned) · summarizeApple(last 40 days, maxProcessing) · per metric
      reason: report error → its reason (other metric kept) | summary reason | no rows ever ∧ request < 72 h → collecting
      | no rows ever ∧ ≥ 72 h → no_data_after_72h · status = most severe · computedAt if any metric ok · health.rateLimit
```
Exception to ARCHITECTURE §4 (ADR-0019, written by S0): `ensureStatsSetup` is the only store mutation outside
`runStoreAction` and the first without a user (SYSTEM_ACTOR). An analytics request is no release/listing state: no
snapshot to fresh-read, no `allowedActions` stage, no `refreshApp`. Kept: pending-first `withAudit`; guards =
`setupBlocked` + `!req ∨ stopped`. S5 records it in ARCHITECTURE §4 and adds the guard test (§10).
Google app: no `gcsBucketId` → needs_setup/bucket_missing, no calls. Else `fetchStats({pkg, bucket, months:
playMonths(ptDate(now)), known: cursor.google.months})` = 2–3 list calls + one download per changed month; tx: replace
changed months' rows, update cursor, `summarizePlay` over the last 45 days; no file in any month and no rows →
pending/no_files; source = file kind of the newest month (country → activeReason country_only, status ok).
Cycle: accounts with linked apps, ≤ 2 accounts in parallel, apps of one account strictly sequential (oldest
`attemptedAt` first), stop signal checked before each app. Apple guards before each app: `deferredUntil > now` →
deferred; existing `appleBudgetLow()` (run-all.ts) or `remaining < 25 % of limit` observed < 60 min ago → stop the
account for this run (stats keep a 25 % reserve for the 10-minute sync). `auth` stops the account (same error
written to its remaining apps); Apple `rate_limited` sets `deferredUntil = now+15 min` like sync. Deferred apps are
not written; a one-off catch-up timer at `deferredUntil + 60 s` (at most one pending, on `runtime()`) retries them.
Counts `{ ok, pending, needsSetup, error, deferred, skipped }` go to the log and `runtime().stats`.
Budget: Apple ≈ 4–6 calls/app/day (+2–3 weekly for report ids), first data run ≤ 3 + 2·40/app; Google ≤ 6/app/day.
Scheduler (`scheduler.ts`): when `SYNC_ENABLED ∧ STATS_ENABLED`, `new Cron(env().STATS_CRON, { protect: true,
timezone: 'UTC', unref: true, catch }, () => runStatsCycle({ trigger: 'schedule' }))` and a catch-up timer
`STATS_CATCHUP_DELAY_MS = 120_000` after boot running `runStatsCycle({ trigger: 'catchup' })`, which processes only
apps whose `attemptedAt` is null or older than 24 h (all fresh → zero store calls). `runStatsCycle` skips while a
stats cycle runs. `shutdown()` also waits for `runtime().stats.cycle` and its inflight runs; `stopScheduler()` stops
the stats job and timers. Housekeeping deletes `app_stats_daily` rows with `date < todayUTC − 400 d`.
Manual (`src/lib/services/stats.ts` `refreshStatsManual(actor, storeAppId, now)`): `STATS_ENABLED=false` → GuardError
"Usage stats are disabled"; `manualAt > now − 1 h` → GuardError "Stats were refreshed N min ago; try again in M
min"; else set `manualAt` (before the run: double clicks are throttled), then `refreshStats(id, 'manual', { actor })`;
a deferred run (rate limit: nothing read) restores the previous `manualAt` and the action says "The store rate limit is reached. Try again in a few minutes; the next scheduled run also refreshes these stats". It retries a blocked POST (audited as the user); the refresh itself is not audited. Saving a bucket id or
replacing a secret clears `manualAt` of the account's apps, so the admin can verify at once.

## 6. Accounts
- `gcsBucketId`: optional on the Google create form and editable on the account detail page
  (`setBucketIdAction`, admin, audited `account.bucket_set` params `{ from, to }`). Input accepts
  `pubsite_prod_rev_123…` or `gs://pubsite_prod_rev_123…/…`; normalised (strip `gs://`, keep up to the first `/`),
  validated `^pubsite_prod_rev_\d+$` (our convention), empty clears. Help text: "Play Console › Download reports ›
  Copy Cloud Storage URI. The service account needs 'View app information' set to Global."
- Apple secret replacement: the new key must have the **same Issuer ID** (was: same Key ID). A different Key ID is
  accepted when unique among other Apple accounts; `keyIdentity` is updated with the secret; the audit entry
  `account.secret_replace` keeps `{ store, keyIdentity }` and adds `newKeyIdentity`; `testConnection` and the
  envelope (`v1:<keyFp>:…`) logic are unchanged. Google keeps "same client_email".
- `SYSTEM_ACTOR` (S0, `audit.ts`): `AuditStart.actor: Actor | SystemActor`, written as `userId null`,
  `userEmail 'system (scheduler)'`; the audit page shows "System".

## 7. UI (pages read `app_stats` only; never a store call on render)
- Dashboard cell (`store-cell.tsx`): below "Pending review", two lines with the exact labels, e.g. "Downloads
  (30d) 12,345" and "as of Oct 11"; `title` = tooltip + "as of <date>, n of 30 days". n/a: "n/a" + short reason
  chip ("pending", "setup needed", "error") whose `title` is the hint. No stats row → "n/a · pending" (not_run).
- Product pane: card "Usage (last 30 days)" per store: both numbers with label, info-icon tooltip, as-of date,
  "(n of 30 days)"; Apple detail "Redownloads (30d): N"; "computed 3 h ago"; status alert: needs_setup shows the
  hint (admins get a link to `/admin/accounts/<id>`), error shows message + details; "Refresh stats" button
  (`refreshStatsAction`, admin and member) with the throttle message from the guard.
- Account detail (A): "Usage stats" card with the bucket field (Google) or the Admin-role note (Apple: "Creating
  the analytics report request needs the Admin role once per app; afterwards Sales and Reports is enough").
- Replace-secret form (Apple): "Same Issuer ID required; the Key ID may change (e.g. rotate to an Admin key)".
  Health system card: stats last/next run and counts. `STATS_ENABLED=false` hides all stats UI.
- View model `domain/stats/present.ts` (S4): `statsView(row: AppStatsRow | null, store, enabled, nowMs): StatsView` →
  per metric `{ label, tooltip, value: string | 'n/a', asOf, days, reason?: { short, hint } }` from its reason column;
  `computedAt < nowMs − 7 d` → reason `stale` on both, values kept (research: alert after > 7 days without a
  successful poll); the health card counts stale apps. Formatting `Intl.NumberFormat('en')`.

## 8. Mock behaviour (deterministic)
`MockSeed.stats` (S0, `fixture.ts`) + `mockStatValue(ref, metric, date): number | null` (hash of ref+metric+date →
weekday-modulated value; Apple sessions for `promo` always null). Apple seeds: `tickets` ONGOING with 40 days of
instances; `scanner` none (POST succeeds, first instance `3 × reviewDelayMs` later: collecting until then); `wallet`
POST → 403 with the observed body; `promo` below threshold (active n/a); `kiosk` `stoppedDueToInactivity` (recreate).
One instance per mock day at 06:00 UTC (after the 04:30 cron: a scheduled run sees D−1 as newest), holding D−2 (final)
and D−1 (provisional, −10 %, replaced next day); `injectFault('apple.instance.republish')` adds an instance with an
existing processingDate and corrected values. Report names = `reports-page.json`. Google seeds (keyed by pkg, not
account): `tickets` overview, `scanner` country only, `wallet` no files, `kiosk` overview; newest date = todayPT−4;
generation = `<yyyyMM>-<newest date>`. Buckets: any valid id works except `pubsite_prod_rev_403` (permission) and
`pubsite_prod_rev_404` (not_found). Mock methods record calls (`world.calls`) and honour `injectFault`.

## 9. Tests
- Unit (pure): dates (PT/DST, month and year edges), decode (all BOM cases, NUL heuristic, UTF-8 fallback),
  delimited (quotes, embedded delimiter/newline, CRLF, case-insensitive columns, sniff), pickReport (on
  `reports-page.json`: observed names win, `App Sessions Context` never matches incl. unfiltered, Detailed+Context
  only → error, 0/>1 → error), parseAppleDownloads/Sessions (app filter, type case, unknown types, missing columns),
  parsePlayInstalls (overview, country: installs summed + activeDevices null), summarizeApple (lags, partial windows,
  missing active days, rounding, below_threshold, **run before today's instance**: D 04:30 UTC, maxPD = D−1 →
  downloads end D−3, sessions D−6, provisional D−2 excluded), summarizePlay (country_only), classifyStatsError (every
  §3 row), statsView (every reason incl. stale; one metric in error, the other still shows its value), labels.
- Adapter fake-fetch (LIVE): Apple chain incl. 409 → re-list, stopped → DELETE + POST, observed 403 body →
  permission, segment fetched without Authorization, expired segment URL → one re-list, size mismatch, 429 not
  retried, failed instance not in `processed`, unseen instance with an already-seen processingDate fetched, seen ids
  skipped, empty filtered list → unfiltered `getAll` (~190 reports, one page) still picks Standard; GCS token
  with `devstorage.read_only` only and the Play client still only `androidpublisher` (assert the JWT `scopes`),
  prefix + `alt=media` encoding, overview preferred, country fallback, unchanged generation → no download, 403/404.
- Contract (`apple.contract.ts`, `google.contract.ts`): findStatsRequest shape; fetchStats result shape for an app with
  a request (rows have valid dates, non-negative ints); ensureStatsSetup only when `ctx.statsSetup` (MOCK always;
  LIVE only with `LIVE_STATS_SETUP=1`, asserting either a request or `permission`); Google stats only when
  `.local-credentials/google.json` has `gcsBucketId`. LIVE Apple stats cases skip without `.local-credentials/apple.json`.
- Job/service: incremental (second run fetches only unseen instances), latest processingDate wins (same-date
  republish replaces), requestId change (kiosk recreate; find returns another request) resets reportIds,
  reportsResolvedAt, seen; collecting → no_data_after_72h; no re-POST after 403 until the secret changes, system-actor
  audit, auth stops account, 429 defers + timer, budget reserve, catch-up skips fresh apps, 1 h throttle + reset on
  bucket/secret change, STATS_ENABLED off, shutdown waits, prune; accounts: bucket rules/audit, Issuer-ID replace.
- Flow `tests/flows/10-usage-stats.flow.test.ts`: `connectAccounts` + `connectSecondGoogle` (distinct client_email);
  link all seeds, Google kiosk on account 2 → `runStats()` → all Google bucket_missing → set account 1's bucket →
  `runStats()` → Apple + Google tickets values, Google scanner active n/a country_only, Google wallet pending/no_files,
  Apple promo active n/a below_threshold, Apple scanner pending (audit `apple.stats.setup` ok, actor System), Apple
  wallet needs_setup (audit error permission, hint), Google kiosk still bucket_missing; account 2 bucket
  `pubsite_prod_rev_403` → refresh → bucket_forbidden, `…_404` → bucket_not_found; clock +2 days → `runStats()` →
  scanner has data, only unseen instances fetched; refresh twice → throttled; member refreshes, cannot set a bucket.
- Live (S5): `pnpm test:live` read cases with the owner's key; `LIVE_STATS_SETUP=1` once (expected today: the 403
  mapped to admin_required); record report names, delimiter, real file shapes; results go to research files + §11.

## 10. Work breakdown (one file, one owner; importing is fine, editing another package's file is not)
`S0 → (S1 ∥ S2 ∥ S3 ∥ S4) → S5`. S3 and S4 test against hand-built fakes and DB rows, not S1/S2 code.
Each package ends green on `pnpm typecheck && pnpm lint && pnpm test`, adds no dependency, writes a hand-off note. Models: S0–S3 Opus; S4, S5 Sonnet.

**S0 contracts, schema, migration, mock fixture (lands first).** Owns `src/db/schema.ts`, `drizzle/0001_*.sql`,
`drizzle/meta/*`, `src/lib/domain/types.ts` (AuditAction `apple.stats.setup`, `account.bucket_set`),
`src/lib/domain/stats/{types,labels,dates,decode,delimited}.ts` + tests, `src/lib/stores/{apple,google}/{types,
interface}.ts`, `src/lib/stores/download.ts` + test, `src/lib/runtime.ts` (`stats` status), `src/lib/env.ts`
(`STATS_ENABLED` default true, `STATS_CRON` default `30 4 * * *`, 5-field check) + `.env.example`,
`src/lib/audit/{audit,params}.ts` (SYSTEM_ACTOR, param allow-lists), `src/lib/stores/mock/fixture.ts` (seeds,
`mockStatValue`), fixtures + `PROVENANCE.json`, `src/test/stats-fixtures.ts`, `docs/adr/0019-*.md` (§5 exception).
Wires stubs that throw `NotImplemented`: `apple/live/stats.ts`, `mock/apple-stats.ts` ⇒ S1, `google/live/stats.ts`,
`mock/google-stats.ts` ⇒ S2, spread into `apple/live/adapter.ts`, `mock/apple.ts`, `google/live/adapter.ts`,
`mock/google.ts` (one-line edits). Accept: `pnpm db:generate` yields one migration adding exactly 2 tables + 1
column; in-memory DB migrates; existing tests green; provenance test lists every fixture.
**S1 Apple stats adapter.** Owns `src/lib/domain/stats/apple-reports.ts`, `apple/live/stats.ts`,
`mock/apple-stats.ts` (+ tests), `contract/apple.{contract,mock.test,live.test}.ts` (stats cases, `statsSetup`).
Inputs S0. Accept: §9 Apple unit + fake-fetch + mock contract cases; live stats cases skip without credentials.
**S2 Google stats adapter.** Owns `src/lib/domain/stats/play-installs.ts`, `google/live/{gcs,stats}.ts`,
`google/live/client.ts` (`scopes` parameter only), `mock/google-stats.ts` (+ tests),
`contract/google.{contract,mock.test,live.test}.ts`. Inputs S0. Accept: §9 Google cases incl. the scope assertion.
**S3 job, scheduler, services, actions.** Owns `src/lib/domain/stats/{aggregate,status}.ts`,
`src/lib/sync/{stats-app,stats-job}.ts`, `src/lib/sync/{scheduler,run-all}.ts` (cron, catch-up, shutdown,
housekeeping; run-all only exports helpers + `gcsBucketId` in account columns), `src/lib/services/{stats,accounts,
health}.ts`, `src/app/(app)/products/[productId]/actions.ts` (`refreshStatsAction`), `src/app/(app)/admin/accounts/
actions.ts` (`setBucketIdAction`, bucket on Google create, Issuer-ID replace) (+ tests). Inputs S0. Accept: §9
job/service cases with fake stores; no store call from any page path.
**S4 UI.** Owns `src/lib/domain/stats/present.ts`, `src/lib/domain/dashboard.ts` (`cell.stats`),
`src/lib/services/queries.ts` (left join `app_stats`, `statsEnabled`), `src/components/stats/*` (new),
`src/components/dashboard/{store-cell,dashboard-table}.tsx`, `src/components/product/store-pane.tsx`,
`src/components/accounts/{account-form,account-actions,secret-fields}.tsx`, `src/app/(app)/admin/accounts/
[accountId]/page.tsx`, `src/app/(app)/admin/accounts/new/page.tsx`, `src/components/health/system-card.tsx`,
`src/components/audit/audit-table.tsx` ("System") (+ tests). Inputs S0 (actions imported by name from S3's files;
until S3 lands, S4 tests render with stubbed props). Accept: render tests for every reason, exact labels and tooltips.
**S5 integration, docs, flow, live run (last).** Owns `tests/flows/10-usage-stats.flow.test.ts`,
`tests/flows/support.ts` (`connectSecondGoogle`), `tests/guards.test.ts` (no `Date.now` in `domain/stats`;
`devstorage` only in `gcs.ts`; no DB import in `stores/**`; `ensureStatsSetup(` only in `sync/stats-app.ts`), README
("Usage stats": Admin key once per app, bucket id, View app information Global, read-only storage scope, lags,
`STATS_ENABLED`/`STATS_CRON`), ARCHITECTURE.md (component, data flow, §4 ADR-0019 exception, §8 env, §12 log),
`docs/design/{domain-model,db-schema,store-adapter,sync,screens,security,testing}.md`, this file's §11, research files
(live findings), ADR-0018 amendment note (Issuer-ID rule), `live-*` fixtures + provenance. May patch any file for
integration defects, listing each edit. Accept: `pnpm typecheck && pnpm lint && pnpm test && pnpm build` green; flow
10 green; mock-mode walk shows all four numbers and every n/a reason; live read run recorded.

## 11. As built (2026-10-13, S0–S5)
All packages landed. `pnpm typecheck`, `pnpm lint`, `pnpm test` offline (108 files incl. flow 10 and the guards)
and `pnpm build` are green; a mock-mode walk (`pnpm start`) showed all four numbers and the n/a reasons collecting,
admin_required, below_threshold, country_only, no_files and bucket_missing (bucket_forbidden / bucket_not_found
are covered by flow 10). Differences from §1–§10:
- **Names.** Apple reports are matched as "App Downloads Standard" (COMMERCE) and "App Sessions Standard"
  (APP_USAGE). `pickReport` never picks a name containing "Detailed", even as the only candidate (reconciles §4
  "exactly one candidate overall" with the §9 case "Detailed + Context only → error"); a single unsuffixed name
  (a future rename) still wins.
- **Apple adapter.** `ensureStatsSetup(appId, existing)` returns a non-stopped `existing` without a call; a DELETE
  answered 404 still POSTs; a 409 returns a non-stopped request from the re-list, else rethrows `state_conflict`.
  An instance-level failure (size/MD5 mismatch, corrupt gzip, twice-expired URL, too large, segment 404) skips that
  instance; fatal kinds from the segment host and any App Store Connect error fail the call. A cached report id
  answering 404 is re-resolved by name once. `processed` lists fully ingested instances in processing order.
- **Google adapter.** `objects.list` also asks for `nextPageToken` (≤ 10 pages); rows dated outside the month are
  dropped; a gzip-magic file is gunzipped first; a bad file throws `unknown` code `format` (no per-month error
  field); an object gone after listing is `not_found` code `GCS_OBJECT_NOT_FOUND` (→ store_error, not a bucket
  problem). `serviceAccountTokenProvider` gained a `scopes` parameter (default `[PLAY_SCOPE]`).
- **Job.** Health exposes the job as `HealthReport.stats` (`StatsJobView`), not inside `SystemHealth`. The 25 %
  budget reserve only skips the Apple account for this run (no `deferredUntil`); Google `rate_limited` defers the
  account's remaining apps with a retry at +15 min (no `deferredUntil`). The deferral retry runs apps not attempted
  since the deferring run's own cutoff (a scheduled run's start, or the cutoff a catch-up selected with, so a
  catch-up that defers again stays on its apps); the boot catch-up uses the 24 h `attemptedAt` rule. A deferred
  manual refresh restores the previous `manualAt` (nothing was read, so the 1 h throttle does not apply); a caller
  joining a run in flight gets that run's full outcome (deferral, auth stop). Step 5 is one transaction (rows,
  cursor, summary, `health.rateLimit`; Google: changed months, cursor, summary). The summaries read rows from
  40 (Apple) / 45 (Play) days before the older of today and the metric's newest date, so a window that ends
  weeks ago still holds its 30 dates. Apple `downloadsDays`
  counts window dates from the first Apple data date (Apple omits zero rows); a delivered downloads report with no
  rows gives 0, not n/a. Play `activeDays` is 30 (a stock value) and `activeAsOf` the newest installs date. The
  first manual refresh inserts a placeholder row (pending / not_run, `attemptedAt` epoch 0) to hold `manualAt`.
  `refreshStatsAction` returns ok for pending and needs_setup (with the hint) and an error result only for status
  error. `runHousekeeping` returns `{ sessions, invites, statsDaily }`.
- **Seen retention.** `cursor.apple.seen` is pruned to 36 days of processingDate while the mock lists 40 days of
  instances, so in MOCK an instance aged 37–40 days is fetched again (values unchanged: an older processingDate
  never overwrites). Real Apple keeps instances ~35 days, so LIVE is unaffected.
- **UI.** `SystemCard` takes a separate `stats` prop; `StorePane` an `isAdmin` prop; `statsView` takes a
  `StatsRowInput` (no cursor). REASON_TEXT short texts: stale → "stale", below_threshold → "below threshold",
  country_only → "not in export".
- **Integration edits (S5).** `app/(app)/health/page.tsx` passes `stats={report.stats}`; the product page passes
  `isAdmin`; `StoreAccountPublic` is `Omit<StoreAccountRow, 'secretEnc'>` (gcsBucketId required); the comments in
  `google/interface.ts` and `google/live/adapter.ts` no longer spell the storage scope (guard: only `gcs.ts`).
- **Live.** S1 read the test app with the Admin key: request found, both reports resolved, 0 instances (pending /
  collecting). The S5 live run (stats contract cases, a service-level `refreshStats` probe, `LIVE_RECORD` of the
  real file shapes and `live-*` fixtures) did not happen: the integration sandbox had no network. Google stats have
  not run live (no bucket credentials). See ARCHITECTURE.md §12.
