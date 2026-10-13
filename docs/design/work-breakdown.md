# Work breakdown

Status: built 2026-10-13 (design of 2026-10-12; see "As built" at the end for deviations). Rules:
- One package = one agent. Each file is owned by exactly one package; nobody else edits it. Importing another
  package's exports is allowed; editing them is not.
- F0 lands first and alone. It fixes every shared contract (types, interfaces, signatures) and may create
  **stubs** whose ownership then transfers to a named package (marked ⇒). A stub exports the final signature and
  throws `NotImplemented`.
- Phase 1 packages run in parallel after F0; FS starts when FA, FD and FM are merged. Phase 2 packages start as
  soon as their listed inputs are merged (no global barrier). WP8 runs last and may patch any file to fix
  integration defects, listing each such edit in its PR.
- Every package ends green on `pnpm typecheck && pnpm lint && pnpm test`, adds no dependency without the
  release-age rule (ADR-0007), updates the docs it owns, and ends with a short hand-off note (stubs left,
  UNCONFIRMED items met). A package that needs a contract change stops and asks the integrator instead of
  editing a foundation file.
- Suggested models: F0, FD, FM, WP1, WP2, WP7 = Opus (API and domain nuance); FA, FU, FS, WP3–WP6, WP8 = Sonnet.

```
Phase 0   F0 ─────────────────────────────────────────────────────────────┐
Phase 1   FA     FD     FM     FU                (parallel)               │
             └──────┴──────┴──▶ FS                                         │
Phase 2   WP1 (F0,FM)  WP2 (F0,FM)  WP4 (FA,FU)                            │ start as inputs land
          WP3 (FS)  WP5 (FA,FM,FS,FU)  WP6 (FD,FS,FU)  WP7 (FD,FS,FU)      │
Phase 3   WP8 (everything) ◀───────────────────────────────────────────────┘
Critical path: F0 → FD/FM → FS → WP7 → WP8
```

## Phase 0

### F0: Skeleton and contracts (one agent, kept short)
Owns:
- Root: `package.json` (keep the scaffold pins of ADR-0007, incl. next 16.3.8; scripts `dev build start test
  test:live typecheck lint db:generate`; no new runtime dependency: the logger is hand-written), `pnpm-lock.yaml`,
  `tsconfig.json`, `next.config.ts` (standalone, `serverExternalPackages`, `headers()` per security.md §9,
  server-action allowed origins from `BASE_URL` after verifying the 16.3 key), `postcss.config.mjs`,
  `eslint.config.mjs`, `vitest.config.ts`, `tests/setup.ts`, `drizzle.config.ts`, `.env.example` ⇒ WP8.
  Removes the scaffold `src/app/page.tsx` and `src/lib/smoke.test.ts`.
- Platform: `src/lib/runtime.ts` (`runtime()`, `resetRuntime()`; holds db, editLocks, inflight, scheduler,
  mockWorld, adapterCache, rateLimits), `src/lib/env.ts`, `src/lib/log.ts` (+ redaction), `src/db/schema.ts`,
  `drizzle/0000_init.sql` + `drizzle/meta/*`, `src/lib/db/index.ts`, `src/lib/db/migrate.ts`.
- Contracts: `src/lib/domain/types.ts` (entities, enums, `SnapshotEntry`, `StoreSnapshot`, stages, `AuditAction`,
  `AccountHealth`), `src/lib/stores/errors.ts`, `src/lib/stores/http.ts`, `src/lib/stores/apple/{types,interface}.ts`,
  `src/lib/stores/google/{types,interface}.ts`, `src/lib/stores/google/plan-track-update.ts` (pure, full table
  tests: the single place to change after the live PUT probe), `src/lib/stores/mock/fixture.ts` (raw seeded store
  state only), `src/lib/actions/result.ts` (`ActionResult`, `fromZod`, `fromStoreError`).
- Stubs: `src/lib/crypto/secretbox.ts` ⇒ FA, `src/lib/audit/audit.ts` ⇒ FA, `src/lib/auth/guards.ts` ⇒ FA, `src/lib/stores/registry.ts` ⇒ FM,
  `src/lib/sync/sync-app.ts` ⇒ FS, `src/lib/services/common.ts` ⇒ FS, `src/app/(app)/actions.ts` ⇒ WP4,
  `src/app/(app)/products/[productId]/actions.ts` ⇒ WP6.
- Tests and helpers: `src/test/{db,actors,builders,fake-fetch,fake-clock}.ts`, `src/lib/runtime.test.ts`,
  `tests/guards.test.ts` (grep guards of testing.md §2).
Must verify and record in the hand-off: drizzle migrator import path; the 16.3 server-action allowed-origins key;
that `register()` is skipped during `next build`.
Acceptance:
- `pnpm install` respects `.npmrc`; `pnpm typecheck && pnpm lint && pnpm test && pnpm build` green.
- The in-memory DB migrates; the schema has the 8 tables and indexes of db-schema.md.
- The runtime test proves that two module instances share one lock map (testing.md §2).
- `planTrackUpdate` covers every row of store-adapter.md §2.2.

## Phase 1 (parallel after F0)

### FA: Crypto, auth core, audit
Owns `src/lib/crypto/{secretbox,tokens}.ts`, `src/lib/auth/{password,session,guards,invites,rate-limit,bootstrap}.ts`,
`src/lib/audit/{audit,params}.ts` (`withAudit`: pending row → fn(onProgress) → finalize; `sweepInterrupted()`;
per-action params allow-lists) + co-located tests.
Acceptance: unit rows of testing.md §2 for crypto, tokens, password, sessions, invites, rate limit, guards,
bootstrap, audit; role read from `users` on every validation; rate limits use XFF only with `TRUST_PROXY=true`.

### FD: Domain
Owns `src/lib/domain/{classify-apple,classify-google,release-stage,dashboard,plan-apple-draft,reclassify,play-candidates}.ts`
+ tests, `src/lib/domain/golden.test.ts`.
Inputs: F0 types and fixture; domain-model.md.
Acceptance: every mapping row and stage of domain-model.md has a table test; the golden snapshot of
`classify*(seedFixture())` shows every bucket and stage; `play-candidates` builds the picker list (track releases
∪ bundles, labels from `versionLabels`).

### FM: Store plumbing, mock, contract suites
Owns `src/lib/stores/registry.ts` (decrypt via FA's `secretbox`, MOCK by `STORE_MODE`, LIVE factories as stubs
`src/lib/stores/apple/live/adapter.ts` ⇒ WP1 and `src/lib/stores/google/live/adapter.ts` ⇒ WP2),
`src/lib/stores/google/edit-lock.ts`, `src/lib/stores/mock/{world,apple,google,transitions,credentials}.ts`,
`src/lib/stores/contract/{apple,google}.contract.ts`, `src/lib/stores/contract/{apple,google}.mock.test.ts` + tests.
Acceptance: mock contract suites green; every mock rule and timed transition of store-adapter.md §5 tested with
the fake clock (incl. `[reject]`, `advanceReview`, second edit invalidates the first); the mock applies
`planTrackUpdate`; the world lives on the runtime object.

### FU: UI primitives and shell
Owns `src/app/layout.tsx`, `src/app/globals.css`, `src/app/(app)/layout.tsx`,
`src/components/shell/{app-shell,nav,user-menu,mode-badge}.tsx`,
`src/components/ui/{cn.ts,button,input,textarea,select,checkbox,field,dialog,confirm-dialog,badge,card,table,alert,
empty-state,submit-button,form-message,relative-time,state-badge,sync-age,bucket-chip}.tsx`,
`src/components/play/build-picker.tsx` (presentational; data from `play-candidates`).
Native elements only: `confirm-dialog` = `<dialog>` with C1 and C2 (typed token posted as `confirm`) modes;
menus = `<details>`. Acceptance: the shell renders for a signed-in test user; no third-party UI dependency;
keyboard and focus behaviour of `<dialog>` checked by hand.

### FS: Sync core and service plumbing (after FA, FD, FM)
Owns `src/lib/sync/sync-app.ts` (`refreshApp` with join / dirty re-run / throttle, sync.md §3),
`src/lib/sync/reclassify-all.ts` (`reclassifyAll()`, the DB side of the boot step: older-`schemaVersion` rows →
FD's pure `reclassify` → one transaction; unreadable → error row, data kept; db-schema.md §5),
`src/lib/services/common.ts` (`loadStoreApp`, `storeFor`, `assertAllowed`, `runStoreAction` = fresh read → guard
(refusal audited as kind `guard`) → `withAudit` → adapter → `refreshApp(…, 'action')` now and +20 s) + tests.
Acceptance: the sync, reclassify-all and audit rows of testing.md §2; flow 8 (lock and dirty re-run) passes
against the mock.

## Phase 2 (each starts when its inputs are merged)

### WP1: Apple LIVE adapter (inputs F0, FM)
Owns `src/lib/stores/apple/live/{client,errors,adapter}.ts` (+ tests), `src/lib/stores/contract/apple.live.test.ts`,
`src/lib/stores/__fixtures__/apple/*.json`.
Acceptance: fake-fetch tests assert the exact method/path/query/body for every row of store-adapter.md §1.1; JWT
claims (ES256, kid, iss, aud, exp ≤ 20 min) + cache; `X-Rate-Limit` parsed; `links.next` paging; error mapping;
the live suite skips without `./.local-credentials/apple.json` and passes read-only against a real key.

### WP2: Google LIVE adapter (inputs F0, FM)
Owns `src/lib/stores/google/live/{client,errors,edit-session,adapter}.ts` (+ tests),
`src/lib/stores/contract/google.live.test.ts`, `src/lib/stores/__fixtures__/google/*.json`.
Acceptance: call order insert → reads → PUT → validate → commit with `ERROR_IF_IN_REVIEW`; the edit is always
deleted when not committed (incl. thrown errors); `edit_invalid` re-runs once with the same `expectSuperseded`
check; the sync read holds the lock only for the edit trio; no `PATCH tracks`; error mapping incl.
`CHANGES_ALREADY_IN_REVIEW`, `editNotFound`, `applicationNotFound`/`notFound`, 403 rate limit vs permission.

### WP3: Sync runtime, boot, ops screens, Docker (input FS)
Owns `src/lib/sync/{run-all,scheduler}.ts` (+ tests), `src/lib/boot.ts`, `src/instrumentation.ts`,
`src/app/api/health/route.ts`, `src/app/(app)/health/{page.tsx,actions.ts}`, `src/lib/services/health.ts`,
`src/app/(app)/audit/page.tsx`, `src/lib/services/audit-queries.ts`, `src/components/{audit,health}/*`,
`Dockerfile`, `docker-compose.yml`, `.dockerignore`, `scripts/healthcheck.mjs`.
Acceptance: `register()` guarded (runtime, build phase, globalThis); boot order env → db → backup-if-pending →
migrate → `reclassifyAll` (imported from FS, not re-implemented) → `sweepInterrupted` → bootstrap → scheduler; `protect` prevents overlap (fake timers);
per-account sequencing; auth stops an account, permission does not; Apple deferral; scheduler status on the
runtime and visible on `/health`; housekeeping; audit page filters, pagination and `<details>` rows; mock controls
404 in live mode; `/api/health` independent of the scheduler; `docker compose up` starts with the `/data` volume
and the container `HEALTHCHECK` passes.

### WP4: Identity UI (inputs FA, FU)
Owns `src/proxy.ts`, `src/app/(public)/login/{page.tsx,actions.ts}`, `src/app/(public)/invite/[token]/{page.tsx,actions.ts}`,
`src/app/(app)/actions.ts` (logoutAction), `src/app/(app)/admin/users/{page.tsx,actions.ts}`,
`src/lib/services/users.ts` (+ test), `src/components/users/*`.
Acceptance: the proxy redirects GET without a cookie, answers 401 to other methods, passes `/login`, `/invite/*`,
`/api/health`; login rate-limited with generic errors and the cookie flags of security.md; invite accept sets the
password and logs in; users admin (invite URL shown once, reissue, role change with session revoke,
disable/enable, revoke sessions) with last-admin and self protections; every admin action audited; members are
redirected from `/admin/*`.

### WP5: Store accounts and product catalog (inputs FA, FM, FS, FU)
Owns `src/app/(app)/admin/accounts/{page.tsx,actions.ts}`, `src/app/(app)/admin/accounts/new/page.tsx`,
`src/app/(app)/admin/accounts/[accountId]/page.tsx`, `src/app/(app)/products/new/page.tsx`,
`src/app/(app)/products/actions.ts` (incl. `setManagedPublishingAction`),
`src/app/(app)/products/[productId]/settings/page.tsx`, `src/lib/services/{accounts,products}.ts` (+ tests),
`src/components/{accounts,products}/*`.
Acceptance: secret validation rules (security.md §2); in mock mode only, a "Fill with throwaway mock credentials"
button on `/admin/accounts/new` uses FM's `mockCredentials()` (absent in live mode); test connection before save; the secret never reaches page
props (test); replace requires the same key identity; link an Apple app from `listApps`, a Google package via
`verifyPackage`; one app per store per product; store/account match; managed publishing editable here; unlink
drops the snapshot; deleting a linked account refused; typed confirmations checked in zod; all audited;
`refreshApp(…, 'link')` after linking.

### WP6: Dashboard, product overview, TestFlight and Play channel screens (inputs FD, FS, FU)
Owns `src/app/(app)/page.tsx`, `src/app/(app)/products/[productId]/{page.tsx,actions.ts}` (refreshAppAction),
`src/app/(app)/products/[productId]/apple/**`, `src/app/(app)/products/[productId]/google/**`,
`src/lib/services/{queries,testflight,play-tracks}.ts` (+ tests), `src/components/{dashboard,product,testflight,play}/*`
(except `play/build-picker.tsx`, owned by FU).
Acceptance: the dashboard renders seeded mock data in all six buckets with sync-age chips and attention sort;
attention chips deep-link via `refs`; the product overview lists entries by bucket incl. drafts and hints;
TestFlight actions (build add/remove, beta review with precheck, encryption declare, tester add/remove) enforce
`allowedBuildActions` server-side and are audited; `testflight.ts` merges the adapter's precheck blockers with
the snapshot and audit-log warnings (store-adapter.md §1.1) and runs the internal-group `findAscUser` precheck; Play promote to testing tracks with the planner dry-run and
supersede list; tester groups read on demand; the in-review message on `CHANGES_ALREADY_IN_REVIEW`.

### WP7: Release wizards (inputs FD, FS, FU)
Owns `src/app/(app)/products/[productId]/release/**`, `src/lib/services/{apple-release,google-release}.ts`
(+ tests), `src/components/release/*`.
Acceptance: Apple: both panels (`pending`, `rollout`) derived from a fresh context; saveDraft executes only the
planner diffs and is re-runnable after a partial failure; submit reuses a READY_FOR_REVIEW draft and records
`submissionId` progress; cancel; unresolved panel with resolve & resubmit and remove item (incl. the ACCEPTED
fixture); release behind C2; phased pause/resume/complete. Google: submit full/staged with notes copied to all
languages; supersede of draft / inProgress / halted / rejected releases behind C2 with the dry-run list;
increase-only %, halt, resume, complete only in allowed stages; in_review and `approved_unpublished` show Console
guidance and no button; managed publishing shown read-only with a link to settings. Every mutation re-checks the
stage on fresh data and is audited; the mock walk submit → approve → release completes on both stores.

## Phase 3

### WP8: Integration and docs (last)
Owns (new): `tests/flows/*.flow.test.ts` (testing.md §5), `README.md`, updates to `ARCHITECTURE.md` and
`docs/design/*` where the build deviated, `docs/adr/0011…0017-*.md` + `docs/adr/README.md`, `.env.example` (from F0).
May patch any file to fix integration defects (all other packages are closed).
Acceptance: flow tests 1–9 green; the BRIEF "Done when" walk works by hand in mock mode via `docker compose up`
(bootstrap admin → accounts → product → dashboard → TestFlight/Play moves → both releases → audit entries), incl.
the foreign-Origin server-action check (security.md §5); README covers env, the mock credentials button, master-key loss, backups and restore,
proxy Host forwarding, store roles, the live credential file format, `pnpm test` / `pnpm test:live`; ADRs written
with date and deciders; `pnpm typecheck && pnpm lint && pnpm test && pnpm build` green.

## Outcome (2026-10-13)
All packages landed. WP8 found no cross-package integration defect: `pnpm typecheck`, `pnpm lint`, `pnpm test`
and `pnpm build` were green before and after the flow tests were added. Deviations from the package specs are
recorded in the "As built" section of each design doc and in ARCHITECTURE.md §10.
