# Store Manager: Architecture

Status: built 2026-10-13 (v1, verified in mock mode; Apple read path validated live 2026-10-13, see §12; Google and all mutations pending).
v1.1 usage stats built 2026-10-13 ([stats](docs/design/stats.md), ADR-0018, ADR-0019; verified in mock mode, live stats run pending, §12).
v2 rework (six primary functions) built 2026-12-06 ([v2-rework](docs/design/v2-rework.md), ADR-0023…0027; §13).
Backup and restore built 2026-10-14 ([backup](docs/design/backup.md), ADR-0022; verified against an S3 emulator, a real S3 bucket pending). Design of 2026-10-12. Inputs: `BRIEF.md`, ADR-0001…0010 (`docs/adr/`),
`docs/research/*`. Synthesized from two design candidates: the domain-first candidate as the base, with the
runtime seam, the post-action re-sync, the strict Play review policy, the partial-acceptance flow and the security
headers taken from the workflow-first candidate.
Detail docs: [domain-model](docs/design/domain-model.md) · [db-schema](docs/design/db-schema.md) ·
[store-adapter](docs/design/store-adapter.md) · [sync](docs/design/sync.md) · [screens](docs/design/screens.md) ·
[security](docs/design/security.md) · [testing](docs/design/testing.md) · [work-breakdown](docs/design/work-breakdown.md) ·
[stats](docs/design/stats.md) (usage stats, v1.1) · [backup](docs/design/backup.md) (backup and restore) ·
[v2-rework](docs/design/v2-rework.md) (the six functions; the change request the v2 code was built from).

## 1. Shape
One Next.js 16.3 process (App Router, Turbopack, `proxy.ts`, async request APIs; pinned 16.3.8 per ADR-0007,
the security patch over the 16.3.6 research baseline), React 19.3, TypeScript 5.9.3, Tailwind 4.3.3. It serves
pages, server actions and a background sync, with one SQLite file (better-sqlite3 13, WAL, drizzle-orm 0.45.3) on a
`/data` volume (ADR-0001, ADR-0002).
The design starts from the stores:
- Each store is one typed adapter interface with LIVE and MOCK implementations (ADR-0009).
- A pure domain layer turns normalized store state into channel rows, release stages and request plans.
- Services compose guards, adapters, audit and refresh.
- Screens are thin views over snapshots, plus one server action per allowed domain action.

## 2. Domains
| Domain | Owns | Code |
|---|---|---|
| Platform | env, runtime seam, DB handle, logger, boot | `src/lib/{env,runtime,log,boot}.ts`, `src/lib/db/*`, `src/instrumentation.ts` |
| Identity | User, Session, Invite, roles admin/member, login throttle | `src/lib/auth/*`, `src/lib/crypto/tokens.ts`, `src/proxy.ts` |
| Store connections | StoreAccount, encrypted secret, adapter construction | `src/lib/stores/registry.ts`, `src/lib/crypto/secretbox.ts` |
| Store adapters | AppleStore / GoogleStore, LIVE + MOCK, errors, http, edit lock, Play track planner | `src/lib/stores/**` |
| Catalog | Product, StoreApp (AppleApp / GoogleApp) | `src/lib/services/products.ts`, `src/lib/services/accounts.ts` |
| Store state | Snapshot, classification, channel rows (`channels.ts`), release stages, Apple draft planner, build usage and expire guards, store-user rules | `src/lib/domain/**` (pure), `src/lib/sync/**` |
| Operations | Production (Apple one-step send, Play send), channels (TestFlight groups, Play tracks), testers and public links, builds and bulk expire (all mutations) | `src/lib/services/{apple-release,google-release,testflight,play-tracks,play-links,builds}.ts` |
| Store-account users | App Store Connect team users and invitations, Play developer-account users and grants; Developer ID; admin-only, account-level | `src/lib/services/store-users.ts`, `src/lib/domain/store-users.ts`, `src/lib/stores/{apple,google}/live/users.ts`, `src/app/(app)/admin/{store-users,accounts/[accountId]/users}/**` (ADR-0025, ADR-0027) |
| Audit | AuditEntry (pending → ok/error), incl. the System actor of scheduled setup calls | `src/lib/audit/*` |
| Backup | BackupTarget (one row: S3 settings, encrypted secret, last run), `.smbak` file, restore | `src/lib/backup/*`, `src/app/(app)/admin/backup/**` ([backup](docs/design/backup.md), ADR-0022) |
| Usage stats | AppStats (one summary row per app), AppStatsDaily (per-date values), report cursor | `src/lib/domain/stats/*` (pure), `src/lib/sync/stats-{app,job}.ts`, `src/lib/services/stats.ts`, `src/lib/stores/{apple,google}/live/stats.ts`, `google/live/gcs.ts`, `src/lib/stores/download.ts` |
| UI | routes, primitives | `src/app/**`, `src/components/**` |

## 3. Components
```
 Browser ──HTTPS──▶ reverse proxy (TLS, HSTS; forwards Host)
                         │
 ┌───────────────────────▼──────────────────── Node process (container, uid node) ───────────────────────┐
 │ next.config headers(): CSP, frame/referrer/permissions policies                                        │
 │ src/proxy.ts  cookie-presence gate (GET → /login, other methods → 401)                                 │
 │      │                                                                                                 │
 │ src/app pages (RSC) ──read──▶ services/*queries ──▶ db() ──▶ /data/store-manager.db (WAL)              │
 │      │                                    ▲                       ▲                                    │
 │ server actions ─▶ guards (role from users row) ─▶ services ─▶ runStoreAction:                          │
 │                                   fresh read ─▶ allowedActions ─▶ withAudit(pending) ─▶ adapter        │
 │                                   ─▶ audit ok/error ─▶ refreshApp(app,'action') (+20 s)               │
 │                                   │                                                                    │
 │                                   ├─▶ domain (classify, stages, planners)   ◀── pure, no I/O           │
 │                                   └─▶ stores/registry ─decrypt─▶ AppleStore │ GoogleStore               │
 │                                                                   LIVE │ MOCK (STORE_MODE)             │
 │ instrumentation.ts ─▶ boot(): migrate ─▶ reclassify ─▶ audit sweep ─▶ bootstrap admin ─▶ croner        │
 │                                 ├─▶ runAll ─▶ refreshApp ─▶ snapshots upsert                           │
 │                                 └─▶ daily runStatsCycle ─▶ refreshStats ─▶ app_stats(+_daily) upsert   │
 │                                        (Apple: ensureStatsSetup via withAudit as System, ADR-0019)     │
 │                                                                                                        │
 │ runtime() = globalThis.__sm : db · env · editLocks · inflight · scheduler · stats · mockWorld ·        │
 │                adapterCache · rateLimits · timers · stop · actions (shared by instrumentation + routes)│
 └───────────────────────────────────────────────┬───────────────────────────┬────────────────────────────┘
          LIVE Apple: ES256 JWT (jose) ──────────┘                           └── LIVE Google: google-auth-library
          api.appstoreconnect.apple.com                                           token + androidpublisher v3 REST
          + Analytics Reports, pre-signed segment                                 + 2nd token (read-only storage
            downloads (no Authorization header)                                     scope) for storage/v1 (GCS)
```

## 4. Layering rules
These are enforced by review, plus grep guards in `tests/guards.test.ts` (incl. the usage-stats guards: no
`Date.now`/`new Date()` in `domain/stats`, the storage scope only in `gcs.ts`, no DB or audit value import in
`stores/**`, `ensureStatsSetup(` called only from `sync/stats-app.ts` inside `withAudit`):
- **Runtime seam (ADR-0011).** Next.js bundles `instrumentation.ts` (the scheduler) separately from route code
  (server actions), so module-level variables are *not* shared between them. All process-wide mutable state
  lives on one object, `runtime()` in `src/lib/runtime.ts` (`globalThis.__sm`). This covers the DB handle, the
  per-account Google edit locks, the in-flight sync map, the scheduler status, the mock world, the adapter and
  token cache, and the login counters. Nothing else in `src/lib` keeps mutable module state. Only this makes
  the fixed rule "sync and actions never hold two edits for one package" true in production.
- `src/lib/domain` imports only types. It has no DB, no fetch and no `Date.now()`; time is a parameter.
- Adapters never touch the DB or the audit log. They throw `StoreError` only.
- Only `stores/registry.ts` reads `store_accounts.secretEnc` and calls `decryptSecret`. The one other caller is
  `backup/target.ts`, for the S3 secret of `backup_target` (ADR-0022). A grep guard pins both.
- Pages read snapshots, not stores (ADR-0005). The exceptions are explicit on-demand reads, never cached:
  tester lists, Play tester Google Groups, production context, channel details, the builds inventory
  (`listBuilds`), store-account user lists and the app list when linking (ADR-0015).
- Every mutating store call goes through `runStoreAction`. That path is: fresh read, then the
  `allowedActions` guard (a refusal is audited as kind `guard`), then the audit row is written as `pending`,
  then the adapter call, then the audit row is finalized, then `refreshApp(…, 'action')` runs.
  **One named exception (ADR-0019):** `AppleStore.ensureStatsSetup` (create, or DELETE + re-create when Apple
  stopped it, the ONGOING analytics report request) is called only from `src/lib/sync/stats-app.ts`, inside a
  pending-first `withAudit('apple.stats.setup')` as `SYSTEM_ACTOR` (or the user of a manual refresh). Its guards
  replace `allowedActions`: no usable request exists, and no 403 was recorded for the current secret
  (`cursor.apple.setupBlocked`). There is no `refreshApp` afterwards; the stats row records the outcome.
- **Two more mutation paths (ADR-0027), both defined in `services/common.ts`.** `runStoreBatch` is the
  per-app path for bulk operations (one fresh read in `prepare`, then per item guard, one pending-first audit
  row, run; the rest is skipped after an `auth`, `permission` or `rate_limited` error; one refresh at the end).
  `runAccountAction` is the account-level path for store-user mutations: keyed on the store account, admin-only
  (`assertAdmin`), pending-first, no `refreshApp` (store users are never snapshotted), and it writes
  `health.usersAccess` through `patchAccountHealth`. Grep guards pin who may call what: `expireBuild(` outside
  the stores only in `services/builds.ts` (with `runStoreBatch(`); the store-user mutation methods and
  `runAccountAction(` only in `services/store-users.ts`; no code path deletes a build (`DELETE /v1/builds`) or
  sends `expired: false`; Play testers stay read-only; no audit param key matches email, username or name.
- **No build delete (ADR-0024).** Neither store can delete a build. Apple builds are expired, irreversibly, by an
  admin-only bulk action whose guards fail closed; Play artifacts are list-only.
- **Store-user audit rows are admin-only.** `queryAudit` and `auditFilterOptions` take the viewer and exclude
  `ADMIN_ONLY_AUDIT_PREFIXES` (`apple.user.`, `google.user.`, `google.grant.`) for a non-admin in SQL.
- Usage stats: `src/lib/domain/stats` is pure (no `Date.now()`); pages read `app_stats` only; the Cloud Storage
  scope is named only in `google/live/gcs.ts`; pre-signed URLs never reach logs, audit or `app_stats.error`.
- Every Google commit uses `changesInReviewBehavior=ERROR_IF_IN_REVIEW`; there is no in-app cancel of a
  review (ADR-0013).

## 5. Data flow: scheduled sync
```
croner tick (protect) → runAll()
  → per account (≤4 parallel, jitter) → per app sequentially → refreshApp(app,'schedule')
      → registry.<store>(account)                      # decrypt secret, cached token/JWT on runtime
      → store.readAppState(ref)
           Apple: A versions · B builds (PROCESSING and VALID) + beta · C betaGroups   (3 GETs, parallel)
           Google: [account lock] insert edit · GET tracks · DELETE edit [unlock] · releases.list per track (T)
      → classify<Store>(state, prev) → StoreSnapshot {entries, channels, stage, normalized state}   (SNAPSHOT_SCHEMA 2)
      → upsert snapshots (ok) + account.health      | on StoreError: snapshot status=error, data kept
  auth error → rest of the account skipped · permission → only that app fails · Apple 429 → account deferred
Dashboard/product pages → SELECT snapshots → domain/dashboard.ts aggregation (one row per channel) → render
```
An action that finishes while a sync of the same app is in flight marks the app dirty; one more sync runs after
the in-flight read, so the post-action snapshot never shows pre-mutation state. Details, budgets, failure
table: [sync.md](docs/design/sync.md).

## 5.1 Data flow: daily usage stats (v1.1, [stats](docs/design/stats.md) §5)
```
croner STATS_CRON (UTC, protect) | boot catch-up +120 s (apps not attempted for 24 h) | deferral retry timer
  → runStatsCycle → runStats: accounts with linked apps (≤2 parallel), apps of an account in sequence
      Apple guards: deferredUntil · budget < 25 % reserve → skip account; auth → same error to the rest
      → refreshStats(app)                           (also "Refresh stats": refreshStatsManual, 1/h per app)
          Apple: findStatsRequest → [none/stopped: withAudit(System) ensureStatsSetup, 403 → setupBlocked]
                 → fetchStats(requestId, cached reportIds, seen instances) → reports → unseen DAILY
                   instances → segments → fetchBytes (no auth header) → gunzip → decode → parse
          Google: no bucket → needs_setup · fetchStats(pkg, bucket, months, known generations) → objects.list
                  per month → download only a changed generation
          → tx: upsert app_stats_daily (Apple: latest processingDate wins; Play: replace changed months)
                · cursor · summarize (30-day windows, lags) · reasons → status · app_stats row
Pages: dashboard cell + product card ← app_stats via queries.ts → statsView (stale after 7 d) — never a store call
```

## 5.2 Data flow: app icons ([ADR-0020](docs/adr/0020-app-icons-cached-locally.md), [sync](docs/design/sync.md) §10)
```
runCycle → runAll (above) → refreshIcons: apps with no icon, or ok/none ≥ 24 h, error ≥ 1 h (sequential)
  → store.readIcon(ref, sourceKey)   Apple: newest VALID iOS build iconAssetToken · Google: E{details, listings/{lang}/icon}
  → key changed: download (no auth, ≤ 2 MiB, PNG/JPEG/WebP sniffed) → upsert app_icons (bytes, fetched_at)
Dashboard Product column ← <img src=/icons/<storeAppId>?v=<fetchedAt>> ← route handler (session required) ← app_icons
```

## 5.3 Data flow: backup and restore ([backup](docs/design/backup.md), ADR-0022)
```
Download  GET /admin/backup/download (admin) → VACUUM INTO tmp → gzip → AES-GCM(HKDF(master key)) → .smbak
S3        croner backup_target.cron | "Back up to S3 now" → snapshot → withAudit('backup.upload') { SigV4 PutObject
          → ListObjectsV2 → DeleteObject beyond `keep` } → backup_target.last* (System actor when scheduled)
Restore   POST /admin/backup/restore (multipart, Origin check) | restoreFromS3Action (GetObject)
          → validate (keyFp, tag, sha256, integrity_check, tables, migration level) → pause + drain
          → VACUUM INTO pre-restore-<ts>.db → close · rename · reopen → migrate · reclassify · sweep
          → audit 'backup.restore' in the restored DB → resume jobs
```

## 6. Data flow: release actions
Google production release (start or hotfix; v2 route `/products/<id>/production/google`):
```
view:   getReleaseContext(pkg) [edit, read-only, under lock] + planTrackUpdate dry-run in the confirm dialog
        (lists releases that will be superseded, e.g. a halted 20 % rollout; the package name is typed only
        when at least one release is superseded, otherwise a plain confirm; ADR-0013 dated amendment)
production/google actions → requireUser → zod → services/google-release.sendPlayBuildToProduction
  → runStoreAction: fresh stage check → withAudit(pending 'google.release.submit')
     → GoogleStore.promote(pkg, {track:'production', status, userFraction, notes, expectSuperseded})
         LIVE: editLock(account) { POST edits · GET tracks/production · GET listings · plan (must match
               expectSuperseded) · PUT tracks/production · POST :validate
               · POST :commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW }
               finally DELETE edit if not committed; edit_invalid → re-run once
     → audit ok | error{kind, code, detail}
     → refreshApp(app,'action') now (dirty re-run if needed) and +20 s
  → CHANGES_ALREADY_IN_REVIEW → "Changes already in review: wait, or cancel the review in Play Console"
```
Apple one-step send (v2, `/products/<id>/production/apple`, ADR-0014 dated amendment):
```
view:   getReleaseContext(appId) [all builds, any state] → build picker (ineligible builds disabled with the reason)
        + describeAppleSend dry-run (the planned steps) in the confirm dialog
sendAppleBuildAction → requireUser → zod → services/apple-release.sendAppleBuildToReview
  → runStoreAction 'apple.release.send': fresh read → sendToReviewRefusal · appleSendEligibility · planAppleDraft
     · submit rules (submitRefusal, chooseDraft) — every predictable refusal before the first write
  → executeDraftPlan (create/rename version → attach build → what's new → release type → phased) → submitForReview
  → resumable: a later call plans only the missing steps (stage draft / ready_for_review allow sendToReview)
```
Apple release after approval:
```
view: getReleaseContext(appId) → pending stage = awaiting_release (PENDING_DEVELOPER_RELEASE)
releaseAppleVersionAction (C2: type the version) → services/apple-release.release
  → fresh context → allowedActions('releaseVersion') → withAudit(pending 'apple.release.release')
  → AppleStore.releaseVersion(vid): POST /v1/appStoreVersionReleaseRequests   (irreversible, no retry)
  → refreshApp → pending becomes releasing → live, with the phased rollout ACTIVE if it was armed
```
Bulk expire of Apple builds (admin only, ADR-0024):
```
builds page: listBuilds(appId) ∥ getReleaseContext(appId) → appleBuildRows(inventory, protectedBuilds(versions))
expireBuildsAction → requireAdmin → zod (token `expire <N>`, 1..50 ids) → services/builds.expireAppleBuilds
  → assertAdmin → runStoreBatch 'apple.build.expire': prepare = the two reads; guard per build = allowedExpire
     (live / in review / unknown version state / Beta App Review refuse; in-group builds need confirmInUseIds)
  → one pending-first audit row per build → store.expireBuild(id) (PATCH expired=true; irreversible)
```
Store-account user change (admin only, ADR-0025, ADR-0027):
```
users page: getStoreUsers(accountId) [fresh list, never cached; 403 or no Developer ID → SetupHint, not an error]
action → requireAdmin → zod → services/store-users.<mutation> → runAccountAction:
  admin check → check (fresh list + pure guard: appleUserRefusal / appleRolesRefusal / playUserRefusal)
  → withAudit(pending 'apple.user.*' | 'google.user.*' | 'google.grant.set') → adapter → health.usersAccess
```
Apple rejection: the submission becomes UNRESOLVED_ISSUES. The production view offers four actions: edit the version,
"resolve & resubmit" (items `resolved:true`, then `submitted:true`), "remove item" (`removed:true`; this is also
the path for a partially ACCEPTED submission) and cancel.

## 7. Runtime and boot
`register()` runs only in the nodejs runtime, never during `next build`, and only once (`globalThis` guard).
It calls `boot()`:
1. Parse env; fail fast on errors.
2. Open the DB through `runtime()`.
3. Back up the DB if migrations are pending.
4. `runMigrations()`.
5. `reclassifyAll()` (`src/lib/sync/reclassify-all.ts`): loads snapshot rows with an older schema version,
   re-derives them with the pure `domain/reclassify.ts` and rewrites them in one transaction.
6. `sweepInterrupted()`: audit rows still `pending` become `interrupted`.
7. `bootstrapAdmin()`.
8. Start the scheduler, unless `SYNC_ENABLED=false`. The first cycle runs 15 s later via `setTimeout`.
9. `startBackupJob()`: the S3 backup cron (`backup_target.cron`, UTC), only when the target is enabled and
   configured. Independent of `SYNC_ENABLED`. Saving the settings re-creates it.

A restore ([backup](docs/design/backup.md) §4) re-runs steps 4–6 and 8–9 on the restored file in place:
`runtime().stop` aborted, jobs stopped, in-flight work drained (`waitForPendingWork`), the file swapped
synchronously, then a fresh `stop` controller. `runStoreAction` refuses while `runtime().backup.restoring`.

Docker: `node:22-bookworm-slim`, `output: 'standalone'`, copies `drizzle/`, runs as `node`, `VOLUME /data`.
`HEALTHCHECK` is a node script that calls `/api/health`, which checks the DB only, never the scheduler. One
replica only. pnpm with exact pins and a 7-day release-age delay (ADR-0007).
CI (`.github/workflows/docker.yml`, ADR-0021) builds the image on PRs and pushes it to GHCR from main and `v*` tags.

## 8. Configuration (env, validated in `src/lib/env.ts`)
| Var | Required | Default | Purpose |
|---|---|---|---|
| `STORE_MANAGER_MASTER_KEY` | yes | — | 32-byte AES key, 64 hex chars (or base64) ([security](docs/design/security.md) §1) |
| `STORE_MODE` | **yes in production** (boot fails if unset) | `mock` in dev/test | `mock` \| `live`; a forgotten var never shows fake data in production |
| `DATABASE_PATH` | no | `./data/store-manager.db` (`/data/store-manager.db` in Docker) | SQLite file; backups go next to it |
| `BASE_URL` | yes in production | `http://localhost:3000` | invite links, `__Host-` cookie + Secure when https, server-action allowed origin |
| `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` | first start | — | bootstrap admin (password ≥ 12 chars) |
| `TRUST_PROXY` | no | `false` | take the client IP from `X-Forwarded-For` for login throttling; off = email-only throttling |
| `SYNC_ENABLED` / `SYNC_INTERVAL_MINUTES` | no | `true` / `10` | scheduler |
| `MOCK_REVIEW_SECONDS` | no | `20` | mock mode: delay of each simulated review step |
| `STATS_ENABLED` | no | `true` | daily usage-stats job, catch-up and all stats UI (v1.1) |
| `STATS_CRON` | no | `30 4 * * *` | stats job schedule, UTC, 5 fields (checked at boot) |
| `LOG_LEVEL` | no | `info` | JSON-lines logger |
No session secret is needed: sessions are opaque DB-backed tokens (ADR-0008 amends ADR-0002 and ADR-0004).

## 9. Decisions
Existing and accepted: 0001 stack, 0002 Docker, 0003 encrypted write-only secrets, 0004 local auth with two
roles, 0005 background sync snapshots, 0006 products without binary upload, 0007 pinned dependencies (pnpm,
release-age delay), 0008 opaque DB sessions, 0009 hand-written clients behind LIVE + MOCK adapters with one
contract suite, 0010 no component library.

Proposed by this design and written by WP8 as `docs/adr/0011…0017-*.md` with status **Proposed** (the owner
confirms):
| # | Decision | Why |
|---|---|---|
| 0011 | Runtime seam: all process-wide mutable state on `globalThis.__sm` via `runtime()` | instrumentation and route bundles do not share module state; the edit lock must be one lock |
| 0012 | Snapshot = normalized state + derived entries in JSON. Builds, channels and releases are not tables. Boot reclassifies older schema rows | store changes need no SQL migrations; no blank dashboard after an upgrade |
| 0013 | Play edit policy: per-store-account mutex, `ERROR_IF_IN_REVIEW` on every commit with no in-app cancel-and-resubmit, full read-back PUT via `planTrackUpdate`, explicit typed-confirmed supersede (pending live verification of replace/merge) | edit invalidation, silent review cancel, and hotfix after a halted rollout |
| 0014 | Derived release stages + `allowedActions` gate both UI and services; wizard state lives in the stores. Apple has independent `pending` and `rollout` values, including an `unresolved` stage | resumable after partial failure; no drift |
| 0015 | On-demand store reads for drill-downs (testers, Play groups, wizard context, app picker): a narrow exception to ADR-0005 | data needed rarely and must be fresh before mutating |
| 0016 | Product management is admin-only; members operate channels and releases | strict reading of the BRIEF role split; confirm with owner |
| 0017 | Audit row written `pending` before the store call, `progress` per step, boot sweep to `interrupted` | irreversible calls always leave a trace |

v2 rework (2026-12-06, all Accepted, decider Ladislav Soukup): 0023 the scope (six functions; Apple builds are
expired, not deleted; Google builds and testers read-only; store-account users fully managed), 0024 expire, never
delete, 0025 store-account user management and key escalation, 0026 the per-channel dashboard model, 0027 the
account-level action path. ADR-0013, 0014, 0015 and 0016 carry dated amendments (2026-12-06).

Usage stats (v1.1): 0018 (Accepted) sources: Apple Analytics Reports + the Play statistics export in Cloud
Storage, once a day; 0019 (Proposed) the scheduler creates Apple analytics report requests outside
`runStoreAction`, audited as the System actor (§4 exception).

## 10. Deviations and open points to confirm
- BRIEF says `npm test`; the fixed package manager is pnpm, so the command is `pnpm test`.
- Playwright from the research is dropped for v1 (vitest only). pino is dropped for a small hand-written logger
  (no extra dependency).
- Google: halt is offered only for `inProgress` releases. Halting a `completed` release is not in v1.
  Superseding an inProgress or halted release keeps every `completed` release. What Play does with the dropped
  release is UNCONFIRMED and is checked by the live probe before production writes.
- Apple: groups with `hasAccessToAllBuilds` have add/remove disabled (behaviour UNCONFIRMED). Whether
  `cancelReview` works on an UNRESOLVED_ISSUES submission is UNCONFIRMED. The semantics of `resolved:true` are
  UNCONFIRMED.
- Also UNCONFIRMED: Google track id `qa` vs `internal`, PUT replace/merge, bundles listing, the Apple phased
  fallback state. Each is designed for both outcomes and closed by the live contract run
  ([testing](docs/design/testing.md) §3). The Next 16.3 server-action allowed-origins key was closed by F0:
  `experimental.serverActions.allowedOrigins` ([security](docs/design/security.md) §12).

## 11. As built (2026-10-13)
All work packages landed; `pnpm typecheck`, `pnpm lint`, `pnpm test` (unit, mock contract and the nine flow tests
in `tests/flows/`) and `pnpm build` are green. The BRIEF "Done when" walk was run by hand against the built app in
mock mode (`next start`, curl-driven server-action form posts): bootstrap admin login, Apple and Google accounts
from throwaway mock credentials, a product with both apps linked, the dashboard populated, a TestFlight build
added to a group, a Play build promoted to `beta`, an Apple release (draft → submit → approved → release with the
typed version → live, phased) and a Play release (staged → approved → complete), all visible in the audit log;
plus invite → accept → member denied from `/admin`, logout, and a foreign-Origin server action rejected.
The same walk passed against the Docker image (`docker build --build-arg BASE_URL=…` + `docker run` with a
`/data` volume: HEALTHCHECK healthy, data kept across a restart); `docker compose up` itself was not run.
Notable differences from the design, each detailed in the "As built" section of the named doc:
- `env()` is a lazily parsed, cached function (`env().X`), so `next build` needs no secrets; `BASE_URL` and
  `STORE_MODE` are required when `NODE_ENV=production` ([security](docs/design/security.md) §12).
- The server-action allowed origin is baked at build time from `BASE_URL` (Docker build argument).
- Google LIVE `promote` reads `releases.list` inside the edit to supersede NOT_APPROVED releases
  ([store-adapter](docs/design/store-adapter.md) §6); omitted notes are reused from the target track only.
- Apple `readAppState` never retries a 429, so run-all can defer the account ([store-adapter](docs/design/store-adapter.md) §6).
- `runStoreAction` refreshes after a failed mutation too; `health.lastError` is written for auth, permission and
  rate_limited only ([sync](docs/design/sync.md) §8).
- Snapshot entry keys get a `:<bucket>` suffix when one store object yields two entries
  ([domain-model](docs/design/domain-model.md) §6).
- The Play promote form is a GET form with a server-side dry-run; release C2 tokens are checked in the services;
  an extra `setApplePhasedArmedAction` exists ([screens](docs/design/screens.md) §4).
- Still UNCONFIRMED (closed only by the live contract run): everything listed in §10.

Usage stats v1.1 (S0–S5, 2026-10-13): built as [stats](docs/design/stats.md) §1–§9 with the differences in its §11.
`pnpm typecheck`, `pnpm lint`, the offline `pnpm test` (incl. flow 10 `tests/flows/10-usage-stats.flow.test.ts`
and the four stats grep guards) and `pnpm build` are green. A mock-mode walk (`pnpm start`, seeded through the
real services and one `runStats()`) showed all four numbers on the dashboard and the product cards, and the n/a
reasons collecting, admin_required, below_threshold, country_only, no_files and bucket_missing, the account
"Usage stats" cards and the health card.


## 12. Live validation log
- **2026-10-13, Apple, read-only, real team key (App Manager role, 14 apps).** `pnpm test:live` passed 7 of 7
  read-only contract cases (testConnection, listApps, readAppState, getReleaseContext, listGroupTesters, bad
  credentials → auth/permission, unknown app → not_found); the two mutation cases stayed skipped. A throwaway probe
  then drove the real services (`createAppleAccount` → `linkAppleApp` for all 14 apps → `refreshApp` →
  `getDashboard`, `getProductView`, `getAppleWizard`, `betaReviewInfo`): every app synced with `status=ok` in
  0.3–1.9 s, buckets matched the raw API (live versions, external and internal TestFlight groups incl.
  "all builds" groups, `REJECTED` versions mapped to the `unresolved` wizard stage, draft versions, apps with no
  builds or no versions), and the rate-limit header parsed (`user-hour-lim:3600`). Closed: JWT auth, every combined
  `include`/`fields` read query, pagination fields, the error envelope mapping. Still UNCONFIRMED: every Apple
  mutation (group add/remove, tester add/remove, beta review submit, version create/submit/release, phased states)
  and everything Google.
- **2026-10-13, Apple usage stats, read-only (S1, Admin team key).** `findStatsRequest` on the test app found the
  ONGOING request (created 2026-10-13 with the Admin key; per the owner all 14 apps have one), both reports
  resolved by name with the real names (`App Downloads Standard`, COMMERCE; `App Sessions Standard`, APP_USAGE;
  the `App Sessions Context` decoy not matched), and both DAILY instance lists were empty (request < 48 h old), so
  the app is `pending / collecting`. No request was deleted or recreated.
- **2026-10-13, S5 integration: live stats run NOT performed.** The integration sandbox had no network
  (`getaddrinfo ENOTFOUND api.appstoreconnect.apple.com`; the full `pnpm test` fails only in the two live suites
  for that reason). Still open: `pnpm test:live` stats cases, a service-level probe of `refreshStats` for the test
  app (expected: existing request found, 0 instances, `pending / collecting`, no setup audit row), and, once
  instances exist (≥ 48 h after creation), `LIVE_RECORD=1 pnpm test:live` to record the real file columns,
  delimiter and encoding as `live-*` fixtures. Google stats: no credentials yet (needs `gcsBucketId` in
  `.local-credentials/google.json`).

## 13. As built v2 (2026-12-06)
The rework of [v2-rework](docs/design/v2-rework.md) is built: six primary functions (production, channels,
testers and public links, store-account users, builds, dashboard). The code is the truth; where this section or a
detail doc differs from the design doc, the detail doc and the code win.
- **Routes.** `/products/<id>/{production,channels,builds}/{apple,google}` (function index pages redirect to the
  first linked store, Apple first), channel detail `/channels/apple/<groupId>` and `/channels/google/<track>`,
  `/admin/store-users` and `/admin/accounts/<id>/users`. The old `/apple`, `/google`, `/release/apple` and
  `/release/google` pages are redirects. A product layout renders the tabs Overview · Production · Channels ·
  Builds · Settings. See [screens](docs/design/screens.md).
- **Dashboard model (ADR-0026).** The snapshot (`SNAPSHOT_SCHEMA = 2`) gains `channels`: one row per channel
  (Apple production, each TestFlight group; Play production, internal, each closed track, open only when used)
  with a fixed ten-state vocabulary (available, in review, waiting for review, rejected, rolling out, halted,
  approved, processing, needs action, empty), a `current` slot and a `next` slot. Buckets remain only for the
  attention count. Boot `reclassifyAll` rewrites schema-1 rows; a row whose reclassify failed has no `channels`
  and readers use `snapshot.channels ?? []`. See [domain-model](docs/design/domain-model.md) §7.
- **Database.** One migration, `0004_v2_rework`: `store_accounts.developer_id` and the table `play_join_links`
  (primary key store app + track). See [db-schema](docs/design/db-schema.md).
- **Adapters.** New methods: Apple `listBuilds`, `listBetaGroups`, `expireBuild`, `updateGroupPublicLink`,
  `listTeamUsers`, `listTeamInvitations`, `listUserVisibleApps`, `inviteTeamUser`, `updateTeamUser`,
  `removeTeamUser`, `cancelTeamInvitation`; Google `listBuilds`, `listDeveloperUsers`, `createDeveloperUser`,
  `updateDeveloperUser`, `deleteDeveloperUser`, `createGrant`, `updateGrant`, `deleteGrant`. There is no build
  delete and no Play tester write. See [store-adapter](docs/design/store-adapter.md).
- **API limits (stated verbatim).** No build delete on either store. Play testers and join links are not in the
  API. Play has no upload date.
- **Security.** Store-user management needs a team key with the Admin role (Apple) and Admin permission plus a
  stored Developer ID (Google); the escalation is opt-in and a 403 is a setup hint. Store-user audit rows are
  admin-only; emails never reach audit params. See [security](docs/design/security.md) §16.
- **Tool limits (not store limits).** The Apple production page offers the newest 50 uploads
  (`getReleaseContext`), the "Send a build" picker of a TestFlight group the newest 200 (`listBuilds`, one page);
  both pages say so, and an older build is sent in App Store Connect. One expire run takes at most 50 builds. In
  the one-step send the version string is the build's marketing version and is read-only.
- **Deviations from the design doc.** (1) The row actions of a group page (Remove, Submit for beta review, export
  compliance) check on `listBuilds` (by group, then the newest 200), not on `readAppState`, so every build the page
  lists can be acted on. (2) `getReleaseContext` reads the items of each READY_FOR_REVIEW draft submission again
  with `include=appStoreVersion`, so the pre-check of the one-step send sees which items are version items and a
  failed send can be resumed. (3) An unused open-testing track is refused on its channel page and as a send target,
  not only hidden from the list. (4) Apple build attention entries carry `refs.groupId` and link to the group page.
  (5) Dialogs that carry inputs (invite / edit store users, grants) and the add-testers form keep what was typed
  when the action fails; the dialog stays open and shows the error (`ConfirmDialog` form mode, `keepFormOnSubmit`).
- **Known gap.** The sync still pages builds per audience (sync.md §3.1): with two or more groups of one audience
  that do not receive all builds, a group whose newest build is older than the builds read (50, at most 150) shows
  as "Empty" on the dashboard and the channel list, while its detail page (a fresh read by group) shows the build.
- **Still UNCONFIRMED until a live run:** the items of the design doc §9 (for example whether an expired build
  is listed without `filter[expired]`, the `PATCH /v1/users` visibleApps behaviour, the Play invitation shape),
  each designed for both outcomes. The first live run of the new calls is recorded in §12 when it happens.
