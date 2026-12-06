# Sync

Status: built 2026-10-13 (design of 2026-10-12; see "As built" at the end for deviations). Implements ADR-0005. Code: `src/lib/sync/sync-app.ts` (one app, `refreshApp`),
`src/lib/sync/run-all.ts` (cycle), `src/lib/sync/scheduler.ts` (croner), started from `src/instrumentation.ts`
via `src/lib/boot.ts`. All mutable sync state (in-flight map, scheduler status, the croner handle) lives on the
runtime object (`runtime()` = `globalThis.__sm`, ARCHITECTURE.md §4), because `instrumentation.ts` is bundled
separately from route code and would otherwise get its own copy of every module-level variable (ADR-0011).

## 1. Scheduler
```ts
// src/instrumentation.ts
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;          // not during build (need UNCONFIRMED; cheap)
  const g = globalThis as { __smBooted?: boolean };
  if (g.__smBooted) return; g.__smBooted = true;                              // dev double-register / HMR guard
  const { boot } = await import('./lib/boot');
  await boot();                    // env → db → backup → migrate → reclassify → audit sweep → bootstrap → scheduler
}
```
- `new Cron(`*/${env.SYNC_INTERVAL_MINUTES} * * * *`, { protect: true, catch: logError, unref: true }, runAll)`;
  the handle is stored in `runtime().scheduler.job`. `protect` = a cycle never overlaps the previous one.
  The first cycle runs via `setTimeout(runAll, 15_000).unref()` so `register()` stays fast.
- Housekeeping cron `15 3 * * *` (db-schema.md §5).
- `SYNC_ENABLED=false` disables both (tests, maintenance). SIGTERM (`shutdown()`): abort `runtime().stop` (no new
  cycle; a running cycle starts no further account or app and its start jitter wakes; `refreshApp` starts no new
  store read), `job.stop()`, wait up to 10 s for the running cycle, in-flight syncs and running `runStoreAction`
  calls (re-checked until nothing new is pending), `sqlite.close()`.
- Status on the runtime for the health page: `runtime().scheduler = { enabled, running, lastStart, lastEnd,
  lastDurationMs, lastCounts: { ok, error, deferred }, nextRun }`. `/api/health` does **not** depend on it (a
  disabled or not-yet-run scheduler must not make the container unhealthy).
- Exactly one container replica (ADR-0002); no cross-process lock.

## 2. Cycle (`runAll`)
```
accounts = store accounts having ≥1 linked store_app
for each account, in parallel (max 4 accounts at once):
  sleep(rand 0..30 s)                                   # spread load; scheduled cycles only
  if apple ∧ health.deferredUntil > now: count its apps 'deferred' (no write), continue
  for each app of the account, sequentially (oldest dataFetchedAt first):
    r = await refreshApp(app.id, 'schedule')
    if r.error.kind = auth → stop this account; write the same error to its remaining apps' snapshots (no calls)
    if r.error.kind = rate_limited ∧ apple → health.deferredUntil = now + 15 min; stop this account
    (permission, not_found, transient, …: only this app fails; continue with the next app)
```
`permission` deliberately does **not** stop the account: on Google a 403 usually means one package is not shared
with the service account, and it must not leave every other app of that account unsynced.
Apple budget guard before each Apple app: if `health.rateLimit` was observed less than 60 min ago and
`remaining < max(50, 5 % of limit)`, set `deferredUntil = rateLimit.at + 60 min` and stop the account. User
actions are never blocked by the guard (at worst they hit a 429).

## 3. One app (`refreshApp(storeAppId, trigger)`)
```
trigger ∈ 'schedule' | 'manual' | 'action' | 'link'
inflight = runtime().inflight                       # Map<storeAppId, { promise, rerun?: Promise }>
entry = inflight.get(id)
if entry:
  if trigger = 'schedule': return await entry.promise                 # join the running read
  # 'action' / 'manual' / 'link' must not reuse a read that may predate the mutation ("dirty" re-run):
  entry.rerun ??= entry.promise.then(() => refreshApp(id, 'action'))  # at most one re-run, shared by all late callers
  return await entry.rerun
if runtime().stop aborted (shutting down): return snapshot                # no new store read
if trigger = 'manual' ∧ snapshot.attemptedAt > now − 30 s ∧ snapshot.status = 'ok': return snapshot (throttle)
load store_app + account (public columns); store = registry.<store>(account)
t0 = now
try
  state = await store.readAppState(app.storeRef)                      # calls in §3.1 / §3.2
  prev  = snapshot.data
  snap  = classify<Store>(state, { prev, app, now })                  # pure: entries, stage, versionLabels carry-forward
  tx: upsert snapshots{status:'ok', data:snap, dataFetchedAt:now, attemptedAt:now, error:null,
                       durationMs, attention, schemaVersion}
      update account.health {lastOkAt:now, rateLimit (apple)}; clear lastError if it was auth/permission
      if google ∧ snap saw APPROVED_NOT_PUBLISHED ∧ app.managedPublishing='unknown' → set 'on'
catch e (StoreError | Error → kind 'unknown', logged with stack)
  tx: upsert snapshots{status:'error', attemptedAt:now, error:toJSON(e), durationMs}   # data, dataFetchedAt kept
      update account.health.lastError
finally inflight.delete(id) (the shared re-run registers its own entry when it starts)
return snapshot row
```
Triggers: `schedule` (cycle), `manual` ("Refresh now"), `action` (after every mutation: immediately, plus one
delayed `setTimeout(() => refreshApp(id, 'action'), 20_000).unref()` because store reads are eventually
consistent, delay UNCONFIRMED), `link` (right after an app is linked). The dirty re-run guarantees that the
immediate post-action refresh starts *after* the mutation returned, even if a scheduled sync of the same app was
already in flight; the delayed refresh only covers store-side lag.

### 3.1 Apple calls per app (3)
| # | Call | Yields |
|---|---|---|
| A | `GET /v1/apps/{id}/appStoreVersions?filter[platform]=IOS&limit=20&include=build,appStoreVersionPhasedRelease&fields[appStoreVersions]=versionString,platform,appVersionState,appStoreState,releaseType,earliestReleaseDate,createdDate,build,appStoreVersionPhasedRelease&fields[builds]=version,uploadedDate,processingState,expired&fields[appStoreVersionPhasedReleases]=phasedReleaseState,currentDayNumber,startDate,totalPauseDuration` | versions in all states (incl. REPLACED_WITH_NEW_VERSION for the phased fallback; not filtered by state), attached build, phased state |
| B | `GET /v1/builds?filter[app]={id}&filter[expired]=false&filter[processingState]=VALID&filter[preReleaseVersion.platform]=IOS&sort=-uploadedDate&limit=50&include=preReleaseVersion,buildBetaDetail,betaGroups,betaAppReviewSubmission&limit[betaGroups]=50&fields[builds]=version,uploadedDate,expirationDate,expired,processingState,buildAudienceType,usesNonExemptEncryption,preReleaseVersion,buildBetaDetail,betaGroups,betaAppReviewSubmission&fields[preReleaseVersions]=version,platform&fields[buildBetaDetails]=internalBuildState,externalBuildState,autoNotifyEnabled&fields[betaGroups]=name,isInternalGroup,publicLinkEnabled,publicLink,hasAccessToAllBuilds&fields[betaAppReviewSubmissions]=betaReviewState,submittedDate` | TestFlight builds, marketing version, beta states, group membership, beta review |
| C | `GET /v1/apps/{id}/betaGroups?limit=200` | all groups, incl. empty ones and `hasAccessToAllBuilds` groups that builds may not list (UNCONFIRMED include visibility) |
Every filter, include and field above exists in spec 4.5.1 (research §3, §5, version-state-mapping §5.1); the
combined URLs have not been executed live yet, so the live contract run is their first execution.
A and B follow `links.next` only when needed: A if no READY_FOR_DISTRIBUTION was seen and `links.next` exists
(max 1 extra page); B if public or private audience is still undetermined (max 2 extra pages, cap 150 builds).
Extra pages are skipped while the account's remaining budget is under 20 %. A, B and C run in parallel
(3 concurrent requests per Apple key).

### 3.2 Google calls per app (3 + T)
| # | Call | Lock |
|---|---|---|
| 1 | `POST applications/{pkg}/edits` | edit lock (per store account) |
| 2 | `GET applications/{pkg}/edits/{editId}/tracks` | edit lock |
| 3 | `DELETE applications/{pkg}/edits/{editId}` (in `finally`) | edit lock |
| T | `GET applications/{pkg}/tracks/{track}/releases` for every track in the call-2 response (it lists tracks with no releases too, research §4) of kind ∈ {production, open, closed}, with or without releases; max 3 in parallel | **no** lock (no edit) |
The lock is held only for calls 1–3 (about 3 round trips). Tester Google Groups are **not** read in sync (they
are read on demand on the tracks page), so the lock window stays minimal. A release action holding the lock
delays this account's sync by up to the 60 s acquire timeout; on timeout the app's attempt is recorded as
`transient` "busy" and the data stays as it was. A failed `releases.list` for a track is stored as
`summaries[track] = { error }`; the snapshot is still `ok`, with `reviewStateKnown=false` (badge "review state
unknown"). Internal tracks get no `releases.list` (internal testing is not reviewed; UNCONFIRMED). The release
count in call 2 is never used to skip a track: an IN_REVIEW release may be missing from `edits.tracks.list`
(version-state-mapping.md §7 item 5), so a first production release or a closed track whose only release is in
review is seen only in `releases.list` and classified from its summary alone (domain-model.md §4.2).
Future (after the live probe, research §D): if `releases.list` works for view-only accounts and is complete
enough, drop the edit trio from sync. Not in v1.

## 4. Snapshot JSON (`snapshots.data`, `StoreSnapshot`; schema 1 as described here, schema 2 adds `channels`, §11)
```ts
interface StoreSnapshot {
  schema: 1;
  store: 'apple' | 'google';
  storeAppId: string; appRef: string;                      // ASC app id | package name
  fetchedAt: string; durationMs: number;
  entries: SnapshotEntry[];                                 // domain-model.md §2: what the dashboard renders
  stage: { apple?: { pending: ApplePendingStage | null; rollout: PhasedState | null };   // domain-model.md §5
           google?: PlayReleaseStage };
  apple?: { versions: AppleVersion[]; builds: AppleBuild[]; groups: AppleBetaGroup[];
            rateLimit: { limit: number; remaining: number } | null };
  google?: { tracks: PlayTrack[]; summaries: GoogleAppState['summaries'];
             reviewStateKnown: boolean; versionLabels: Record<string, string> /* versionCode → name, ≤200 */ };
}
```
The snapshot stage for Apple is computed without submission data (sync does not read review submissions), so
the dashboard shows the version state; the wizard re-derives the full stage from its fresh release context.
Example (trimmed):
```json
{ "schema": 1, "store": "google", "storeAppId": "5f…", "appRef": "com.acme.tickets",
  "fetchedAt": "2026-10-12T20:10:03Z", "durationMs": 1830, "stage": { "google": "rolling_out" },
  "entries": [
    { "bucket": "live", "key": "play:production:320", "label": "3.2.0 (320)", "version": "3.2.0", "build": "320",
      "rawState": "completed/PUBLISHED", "channel": "production", "liveRole": "current", "refs": { "track": "production" } },
    { "bucket": "live", "key": "play:production:330", "label": "3.3.0 (330)", "version": "3.3.0", "build": "330",
      "rawState": "inProgress/PUBLISHED", "channel": "production", "liveRole": "rolling_out",
      "rollout": { "kind": "staged", "status": "inProgress", "fraction": 0.2 }, "refs": { "track": "production", "versionCodes": ["330"] } },
    { "bucket": "public_testing", "key": "play:beta:331", "label": "3.3.1 (331)", "rawState": "completed/PUBLISHED", "channel": "beta", "refs": { "track": "beta" } },
    { "bucket": "private_testing", "key": "play:internal:335", "label": "3.4.0 (335)", "rawState": "completed", "channel": "internal", "refs": { "track": "internal" } } ],
  "google": { "tracks": [ … ], "summaries": { "production": [ … ], "beta": [ … ] },
              "reviewStateKnown": true, "versionLabels": { "320": "3.2.0", "330": "3.3.0" } } }
```
Size bound: normalized state only (no raw JSON:API), ≤ 150 builds, ≤ 20 versions, ≤ 200 labels, typically under
40 KB. `entries` and `stage` are recomputable from `apple`/`google` with `reclassify(snapshot)` (pure, no store
calls); boot runs it for every row with an older `schemaVersion` (db-schema.md §5).

## 5. Call budget
| N apps per account | Apple calls / cycle | Apple calls / hour | % of 3500/h per key | Play calls / cycle (T=3) | Play calls / min peak |
|---|---|---|---|---|---|
| 10 | 30 | 180 | 5 % | 60 | ≤ 60 (cycle ≈ 1 min) |
| 50 | 150 | 900 | 26 % | 300 | ≤ 300 |
| 150 | 450 | 2700 | 77 %; the guard kicks in near the limit | 900 | ≤ 900 |
Formulas: Apple `3N` (+ up to `3N` extra pages worst case) per cycle, `18N` per hour; Play `(3+T)N` per cycle
against the shared 3000/min Publishing bucket. User actions add about 2–12 calls each. 3500/h is Apple's
*example* figure ("actual limits can vary"); the guard uses the live `X-Rate-Limit` header, not the constant.
The health page flags an Apple account whose projected hourly use exceeds 80 % (raise `SYNC_INTERVAL_MINUTES`).

## 6. Staleness (UI)
Age = now − `dataFetchedAt`.
| Age / state | Display |
|---|---|
| ≤ 15 min | "synced 4 min ago" (neutral) |
| 15–60 min | amber "synced 25 min ago" |
| > 60 min or never | red "stale" / "never synced" |
| no snapshot row yet | "waiting for first sync" |
| `status='error'` | red error chip with the `error.kind` message + "data from <age>"; the data is still shown |
| account `deferredUntil` > now | grey "paused: Apple rate budget" |
Every product page has "Refresh now" (member). The dashboard never triggers store calls.

## 7. Failure handling
| Error kind | Sync behaviour | Account health | Next cycle |
|---|---|---|---|
| auth | stop the account; all its apps get the error | lastError | retried (the key may have been replaced) |
| permission | this app fails; continue with the account's other apps | lastError | retried |
| not_found | this app fails ("app/package not found or not shared"); product page suggests unlink | — | retried |
| rate_limited | Apple: stop the account, `deferredUntil = +15 min`; Google: http backoff, then app error | lastError | after the deferral |
| transient (incl. lock busy) | http retries (3), then app error | — | retried |
| edit_invalid (sync) | app error; no retry inside sync | — | retried |
| unknown / classifier bug | app error kind `unknown`, logged with stack | — | retried |
No failure of one app blocks other apps or accounts. Errors never erase data. Store error bodies are kept in
`snapshots.error.details` (redacted; no credentials can appear in them).

## 8. As built (WP8 reconciliation, 2026-10-13)
- `refreshApp(storeAppId, trigger, opts?: { now? })`: the optional clock is for tests. It never throws for store
  errors and returns null for an unknown app. A `manual` refresh while a read is in flight takes the shared
  re-run path; the 30 s throttle applies only when nothing is in flight and the last attempt was ok.
- The `managedPublishing` inference `unknown → on` happens inside `refreshApp` when a Google snapshot has an
  APPROVED_NOT_PUBLISHED summary.
- `account.health.lastError` is written by `refreshApp` (not by run-all) and only for auth, permission and
  rate_limited (the §7 table; the §3 pseudo-code said any error). run-all writes only `health.deferredUntil`.
- When an Apple 429 or the budget guard stops an account, its remaining apps count as deferred with no snapshot
  write. When auth stops it, the remaining apps get the same error written (data kept) and count as errors.
- `runCycle()` keeps its own `running` guard because the first-cycle `setTimeout` is not covered by croner's
  `protect`. Scheduler options (interval, first delay, clock, jitter, concurrency) are injectable for tests.
- `runStoreAction` refreshes the app (now and +20 s) after the mutation even when the mutation failed, because a
  multi-step mutation may have changed the store partly. There is no refresh when the guard refused.
- SIGTERM/SIGINT handlers are installed once in `boot()` as `process.once` listeners; they call `shutdown()` and
  exit(0) only when no other listener is registered. Node removes a `once` listener before calling it, so the
  check is `listenerCount(signal) === 0`. In production Next's start-server registers its own `cleanup` first;
  it drains the HTTP server and owns the exit (143/130). `shutdown()` waits for running store actions so it does
  not close the DB under a mutation that Next is still draining; while stopping, `runStoreAction` schedules no
  +20 s refresh.

## 9. Daily usage stats job (v1.1, 2026-10-13; [stats.md](stats.md) §5)
- `startScheduler` also starts the stats job when `SYNC_ENABLED` and `STATS_ENABLED`: croner `STATS_CRON`
  (default `30 4 * * *`, UTC, protect, unref) → `runStatsCycle({ trigger: 'schedule' })`, plus a catch-up 120 s
  after boot that runs only apps whose `attemptedAt` is null or older than 24 h. `runStatsCycle` skips while a
  stats cycle runs, after shutdown began and when `STATS_ENABLED=false`; status lives on `runtime().stats`.
- `runStats`: accounts with linked apps, at most 2 in parallel, apps of one account in sequence (oldest attempt
  first), the stop signal checked before each app. Apple: `deferredUntil` or a rate budget below a 25 % reserve
  (observed < 60 min ago) skips the account for this run; a 429 sets `deferredUntil = now + 15 min`; `auth` writes
  the same error to the account's remaining apps without calls. Deferred apps are not written; one catch-up timer
  at the retry time re-runs every app not attempted since the deferring run's own cutoff (a scheduled run's start;
  the cutoff a catch-up selected with), so a catch-up that defers again never widens into a full fleet run.
- `refreshStats(app, trigger)` (`sync/stats-app.ts`) never throws for store errors and joins a run in flight
  for the same app. Calls per app per day: Apple ≈ 4–6 (+2–3 weekly to re-resolve report ids), Google ≤ 6.
- Manual "Refresh stats" (`services/stats.ts refreshStatsManual`): admin and member, 1 h throttle per app
  (`manualAt` set before the run, restored when the store defers the run, since nothing was read); saving a bucket
  id or a new secret clears the throttle of the account's apps.
- `shutdown()` waits for the stats cycle and its in-flight runs; `stopScheduler()` stops the job and timers.
  Housekeeping also prunes `app_stats_daily` rows older than 400 days.

## 10. App icons (2026-10-13; ADR-0020)
`runCycle` runs `refreshIcons()` (`src/lib/sync/icons.ts`) after `runAll`, inside the same cycle promise, so
shutdown waits for it. Due: an app with no `app_icons` row, `ok`/`none` attempted ≥ 24 h ago, or `error` attempted
≥ 1 h ago. Accounts run one after another, and so do the apps inside each. A deferred Apple account is skipped, and
`auth`/`rate_limited` stops the account for this run. Each app calls `readIcon(ref, sourceKey)` once. An icon
download replaces the bytes and sets `fetched_at`; `none` clears them; `error` keeps them. Icon failures are only
logged: they never change snapshots, account health or the cycle counts.

## 11. v2 rework (2026-12-06; [v2-rework.md](v2-rework.md) §3.3, §3.6, ADR-0026)
- **Call B filter.** Apple call B now filters `filter[processingState]=PROCESSING,VALID` (it was `VALID`), so a
  build that is still processing shows as `processing` in its channel. Calls B and C parse the three public-link
  fields (`publicLinkId`, `publicLinkLimitEnabled`, `publicLinkLimit`; call B adds them to `fields[betaGroups]`).
  Still three calls per app; the budget of §5 is unchanged. Sync never reads the builds inventory (`listBuilds`),
  the store users or the join links: those are on-demand reads (ADR-0015) or DB rows.
- **Snapshot schema 2.** `StoreSnapshot.schema` is `2` and the snapshot gains `channels?: ChannelRow[]`, written by
  `classifyApple` and `classifyGoogle` (domain-model.md §8.1). `entries`, `stage` and the `attention` column keep
  their meaning. Readers use `snapshot.channels ?? []`.
- **Reclassify.** Boot `reclassifyAll` rewrites every row with a lower schema version; no SQL migration touches
  `snapshots`. A schema-1 row holds everything `channels` needs (`apple.versions/builds/groups`,
  `google.tracks/summaries`). Stored groups get default link fields before classifying. A row whose reclassify
  failed stays on schema 1 without `channels` (ADR-0012) and the next sync rewrites it. A restore of an older
  backup runs the same reclassify.
- **Health writes.** `account.health` is one JSON column written by several paths, so every write is a
  transactional read-modify-write through `patchAccountHealth` (`src/lib/sync/account-health.ts`), including the
  two writes of `sync-app.ts` and `run-all.ts`. A `usersAccess` written by a store-user read during a sync
  survives the sync's own health write. `usersAccess` never affects sync health or `lastError`; replacing the
  account secret clears it.
