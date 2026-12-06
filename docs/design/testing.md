# Testing

Status: built 2026-10-13 (design of 2026-10-12; see "As built" at the end for deviations). v2 rework tests (contract flags, flows 11 to 14, grep and doc guards): §10. vitest 5 (node environment), no browser/E2E in v1. `pnpm test` = `vitest run`;
it runs offline and needs no env beyond what `tests/setup.ts` sets (`STORE_MODE=mock`, a test master key,
`SYNC_ENABLED=false`, `DATABASE_PATH=:memory:` per test via `createTestDb()`, `MOCK_REVIEW_SECONDS=1` with a fake
clock). LIVE contract tests skip themselves unless `./.local-credentials/` holds credentials. BRIEF says
`npm test`; pnpm is the fixed package manager, so `pnpm test` is the equivalent.

## 1. Layout
- Unit tests are co-located: `foo.ts` → `foo.test.ts` (owned by the work package that owns `foo.ts`).
- Contract suites: `src/lib/stores/contract/apple.contract.ts`, `google.contract.ts` (suite *definitions*);
  runners `apple.mock.test.ts`, `google.mock.test.ts` (FM) and `apple.live.test.ts`, `google.live.test.ts` (WP1/WP2).
- Flow tests (service layer + mock + in-memory DB): `tests/flows/*.flow.test.ts` (WP8).
- Helpers (F0): `src/test/db.ts` (`createTestDb()` in memory + migrations, installed via `resetRuntime`),
  `src/test/actors.ts`, `src/test/builders.ts` (`aVersion({state:'IN_REVIEW'})`, `aBuild(…)`, `aTrack(…)`),
  `src/test/fake-fetch.ts` (scripted HTTP transport for LIVE adapter tests: request matcher → response; an
  unexpected request fails the test), `src/test/fake-clock.ts`.
- `vitest.config.ts` (scaffold, extended by F0): `environment: 'node'`, alias `@/` → `src/`,
  `include: ['src/**/*.test.ts', 'tests/**/*.test.ts']`, `setupFiles: ['tests/setup.ts']`, `pool: 'forks'`
  (better-sqlite3 is native), `testTimeout: 10_000` (the live suites override to 60 s).
- Every test starts from a fresh runtime object (`resetRuntime()` in `beforeEach`), so no lock, in-flight entry,
  mock world or counter leaks between tests.

## 2. Unit tests (must exist)
| Area | File under test | Cases |
|---|---|---|
| runtime seam | `lib/runtime.ts`, `stores/google/edit-lock.ts`, `sync/sync-app.ts` | `vi.resetModules()` then import `edit-lock` twice (two module instances, as with the separate instrumentation bundle): both resolve the **same** lock map and serialize on one account; same for the in-flight map, scheduler status, mock world and DB handle |
| crypto | `crypto/secretbox.ts` | roundtrip; tampered iv/ct/tag/AAD → throws; wrong key → `SecretKeyMismatch`; format parse; key parsing hex/base64, wrong length rejected |
| tokens | `crypto/tokens.ts` | 43-char base64url; `tokenId` stable hex; uniqueness over 10k |
| password | `auth/password.ts` | hash/verify; dummy-hash path for an unknown user returns false; re-hash on param change |
| sessions | `auth/session.ts` | create/validate; idle expiry; absolute cap; sliding renewal throttled to 1 h; revokeAll; disabled user rejected; role change visible on the next request |
| invites | `auth/invites.ts` | issuing deletes old ones; expired/used rejected; accept sets password, activates, revokes sessions |
| rate limit | `auth/rate-limit.ts` | 5 fails/email lock; IP limit only with `TRUST_PROXY=true`; XFF ignored otherwise; window reset (fake timers); success clears |
| guards | `auth/guards.ts` | member redirected from admin; last-admin and self protections (in `services/users.ts`) |
| bootstrap | `auth/bootstrap.ts` | creates once; ignores env when users exist; short password rejected |
| env | `env.ts` | required vars; STORE_MODE required when `NODE_ENV=production`; defaults |
| log | `log.ts` | redacts by key regex (nested, arrays) and by value pattern (PEM, JWT, `ya29.`); never throws on cycles |
| classify Apple | `domain/classify-apple.ts` | table-driven: every row of domain-model §3.1 (incl. ACCEPTED → needs_action) and §3.3; phased ACTIVE/PAUSED/COMPLETE with the fallback as READY_FOR_DISTRIBUTION and as REPLACED; appStoreState fallback; unknown state; only the newest build per row; `hasAccessToAllBuilds` mitigation |
| classify Google | `domain/classify-google.ts` | `classifyTrack` for all names incl. `qa`/`internal`/`wear:*`; every lifecycle row of §4.2; summary/track join (equal, intersect, name, summary-only); `reviewStateKnown=false` fallback; staged + completed in production; halted; label precedence + versionLabels carry-forward and cap |
| stages | `domain/release-stage.ts` | Apple `pending` per state × submission state, incl. ready_for_review via a draft submission, `unresolved` (REJECTED and ACCEPTED) and `settling` (CANCELING / COMPLETING over a WAITING_FOR_REVIEW and over a draft version: no action); Google halted with and without `userFraction` (resume only with one); `rollout` independent of `pending`; Google stages incl. supersede actions in rolling_out/halted and no action in in_review; `allowedActions` matrix snapshot for both stores; TestFlight build guards |
| dashboard | `domain/dashboard.ts` | aggregation, attention count, sort order |
| reclassify | `domain/reclassify.ts` | older schema row → same entries as a fresh classify; unreadable state → error row, data kept |
| reclassify-all | `sync/reclassify-all.ts` | only older-`schemaVersion` rows are rewritten, in one transaction; current rows untouched; an unreadable row keeps its data with `status='error'` |
| golden | `domain/golden.test.ts` | `classify*(seedFixture())` → `toMatchInlineSnapshot`; every bucket and every stage appears at least once |
| Apple draft planner | `domain/plan-apple-draft.ts` | reuse vs create; only diffs; first version skips whatsNew; phased on/off by state; re-run after each possible partial failure yields only the remaining steps |
| Play planner | `stores/google/plan-track-update.ts` | each intent row of store-adapter §2.2 incl. `superseded` for draft / inProgress / halted / NOT_APPROVED; staged start keeps the live completed release, full start sends only `[new completed]` and reports the old one as `retired`; resume without `userFraction` → validation; set_fraction must increase; `expectSuperseded` mismatch → state_conflict; notes copy & reuse |
| error mapping | `stores/apple/live/errors.ts`, `stores/google/live/errors.ts` | every row of store-adapter §3 from captured bodies (research examples: editNotFound, CHANGES_ALREADY_IN_REVIEW, forbidden, applicationNotFound, notFound, Apple ENTITY_ERROR, STATE_ERROR with associatedErrors, BETA_CONTRACT_MISSING) |
| http | `stores/http.ts` | GET retries on 429/5xx with backoff (fake timers), Retry-After honoured, mutations never retried, 30 s timeout |
| Apple client | `stores/apple/live/client.ts` | JWT header/claims (decoded with jose), exp ≤ 20 min, cache reuse and re-mint, `X-Rate-Limit` parsing, `links.next` paging |
| Apple adapter | `stores/apple/live/adapter.ts` | fake-fetch: exact method/path/query/body for each row of store-adapter §1.1; submitForReview: reuse of a READY_FOR_REVIEW draft, skip of an existing item, refusal on IN_REVIEW, UNRESOLVED_ISSUES (version submissions only; a non-version submission never blocks), CANCELING and COMPLETING; a draft holding non-version items is never reused (left alone, or refused when it also holds the version); addTester falls back to the team-wide email lookup before creating; `progress` on mid-flow failure; removeSubmissionItem sends `removed:true`; phased POST has no `attributes`; removeTester never calls `DELETE /v1/betaTesters/{id}` |
| Google adapter | `stores/google/live/adapter.ts` | fake-fetch: insert → read → PUT → validate → commit order; commit query is always `changesInReviewBehavior=ERROR_IF_IN_REVIEW`; edit deleted in `finally` on error; `edit_invalid` → one full re-run; lock held from insert to commit/delete; no PATCH ever |
| edit lock | `stores/google/edit-lock.ts` | FIFO per account; different accounts in parallel; 60 s acquire timeout → transient; released on throw |
| sync | `sync/sync-app.ts`, `sync/run-all.ts` | ok write; error keeps data; schedule joins an in-flight run; action during an in-flight run triggers exactly one re-run that starts after the first finished (deferred promises); manual throttle; auth stops the account; **permission does not**; Apple deferral guard; managedPublishing inference |
| audit | `audit/audit.ts` | row is `pending` before the adapter is called (assert inside the fake adapter); finalized ok/error; progress persisted per step; params allow-list drops unknown keys; boot sweep turns old pending rows into `interrupted` |
| grep guards | `tests/guards.test.ts` | no `CANCEL_IN_REVIEW_AND_SUBMIT` and no `DELETE /v1/betaTesters/{` under `src/`; no top-level `new Map(` / `let` state in `src/lib/{stores,sync,auth}` outside `runtime.ts` (simple regex lint) |

## 3. Adapter contract tests (same suite, MOCK and LIVE)
```ts
// src/lib/stores/contract/apple.contract.ts
export function appleContract(name: string, setup: () => Promise<AppleContractCtx>) {
  describe(`AppleStore contract: ${name}`, () => {
    let ctx: AppleContractCtx; beforeAll(async () => { ctx = await setup(); });
    it('testConnection succeeds', …);
    it('listApps contains the fixture app with id/name/bundleId', …);
    it('readAppState returns normalized, classifiable state', …);   // + classifyApple() does not throw
    it('getReleaseContext returns versions, submissions and builds', …);
    it('listGroupTesters returns an array of AppleTester', …);
    it.runIf(ctx.mutations)('build add/remove on a manual group round-trips', …);
    it.runIf(ctx.mutations)('tester add then remove (group only)', …);
    it('bad credentials → StoreError kind auth|permission', …);
    it('unknown app id → StoreError kind not_found', …);
  });
}
interface AppleContractCtx { store: AppleStore; badStore: AppleStore; appId: string; manualGroupId?: string;
  testerEmail?: string; mutations: boolean }
```
Google mirrors it: testConnection; verifyPackage ok / unknown → not_found; readAppState shape + `classifyGoogle`;
getReleaseContext has ≥1 language and ≥1 bundle or release; getTrackTesters returns `googleGroups[]`; mutations
(opt-in): promote an existing versionCode to a throwaway closed track as `draft`, then verify via readAppState.
- **MOCK runner** (always): `setup` = `createMockWorld(seedFixture(), { clock: fakeClock })` + the mock adapters;
  `mutations: true`. Extra mock-only tests assert the pessimistic rules and timed transitions of
  store-adapter §5 (incl. `[reject]`, `advanceReview`, and "second edit invalidates the first").
- **LIVE runner**: `describe.skipIf(!creds)`; reads `./.local-credentials/apple.json`
  `{ issuerId, keyId, p8Path, testAppId, manualGroupId?, testerEmail? }` and `./.local-credentials/google.json`
  `{ serviceAccountPath, testPackage, scratchTrack? }`. Read-only by default; mutating cases only with
  `LIVE_MUTATIONS=1` **and** the ids above (a dedicated test app/group/track). It never touches production tracks
  or App Store versions. 60 s timeout, sequential (`describe.sequential`).
- Recording: `LIVE_RECORD=1` writes redacted response bodies to `src/lib/stores/__fixtures__/live/*.json` (ids
  kept, emails/names replaced), so UNCONFIRMED behaviours become fake-fetch fixtures for unit tests.
- The live run is also the protocol that closes the research UNCONFIRMED items: `qa` vs `internal`, include of
  auto-distribution groups, the phased fallback state, PUT replace vs merge, what Play does with a superseded
  inProgress/halted release, `bundles.list` coverage, the Apple `resolved:true` semantics, App Manager role
  sufficiency. Each result is recorded in an ADR and, where needed, flips a mock rule or a planner row.

## 4. Fixture strategy
- One seeded world (`mock/fixture.ts`, raw store state only, written in F0) is the single source for: mock-mode
  dev UI, the mock contract runner, service flow tests, and the golden classification test. The mapping is
  interpreted in exactly one place (the classifiers, FD); the golden snapshot is generated from them and reviewed,
  never hand-written in parallel.
- Classification table tests use small hand-built states via builders, not the big seed.
- LIVE adapter tests use fake-fetch scripts built from the research request/response shapes and, later, recorded
  fixtures.
- Deterministic: an injectable mock clock + id counter; no `Date.now()` inside domain code (time is passed in).

## 5. Flow tests (service + mock + DB), mirroring the BRIEF "Done when"
1. Admin bootstrap → create Apple + Google accounts (mock) → product → link apps → `runAll()` → dashboard
   aggregation shows the seeded buckets.
2. TestFlight: add a build to an external group → refresh → public testing updated; add/remove tester; adding a
   non-ASC-user email to an internal group is refused before any write.
3. Play: promote 335 to `beta` → refresh → public testing = 335.
4. Apple release: saveDraft → submit → cancel → `settling` (submit refused) → advance clock → draft → submit
   again → advance clock (approve) → release (C2 token checked) → phased ACTIVE → pause → resume → complete; each
   step leaves exactly one `ok` audit row (the refused submit: one `error` row of kind `guard`).
5. Apple recovery: submit fails after the item was created (fault injection) → stage ready_for_review → submit
   again reuses the draft submission and completes; `[reject]` → unresolved → resolve & resubmit; ACCEPTED fixture
   (Acme Promo) → remove rejected item → awaiting_release.
6. Google release: submit staged 10 % → in_review → approve → rolling_out → set 50 % → halt → **hotfix supersede**
   with a newer versionCode (C2) → the halted release is gone, the completed fallback kept; then complete. The
   managed-publishing app ends at `approved_unpublished` with no action available.
7. Conflict paths: Play commit while a release is in review → `state_conflict` with the "wait or cancel in Play
   Console" message and no second commit attempted; Apple release in the wrong stage refused before any store
   call (guard error, audit row `error` kind `guard`).
8. Lock: a sync of the same Play account started while a release action holds the lock waits (no edit
   invalidation in the mock); an action during an in-flight sync gets a post-mutation snapshot.
9. Member cannot call admin services; audit rows carry user, target, outcome, error.

## 6. Running
```
pnpm test            # unit + mock contract + flow; live auto-skipped
pnpm test:live       # vitest run src/lib/stores/contract/*.live.test.ts (needs ./.local-credentials/)
LIVE_MUTATIONS=1 pnpm test:live
pnpm typecheck       # tsc --noEmit (part of the ship check)
pnpm lint            # eslint (next lint is removed in 16)
```

## 7. As built (WP8 reconciliation, 2026-10-13)
- Flow tests: `tests/flows/01-onboarding … 09-roles-audit.flow.test.ts`, one file per flow of §5, sharing
  `tests/flows/support.ts` (fresh DB + mock world on a fake clock, accounts and links created through the real
  admin services). Flows 1, 7 and 9 drive the real server actions with `next/headers` and `next/cache` mocked.
  Flow 8 records every open/close of the mock packages' edits and asserts that the account lock serialized
  the release and the syncs of both packages (no edit ever replaced an open one); the syncs start from the edit
  tracker at the moment the promote edit opens. Its dirty re-run case gates the mock `readAppState`, so the
  scheduled sync is provably in flight when the release commits, and asserts the stale snapshot first, then the
  one shared post-mutation re-read. Never rely on microtask counts of the mock to place an event.
- FS also covers flow 8 at unit level (`sync-app.test.ts`, `common.test.ts`).
- `pnpm test:live` is `vitest run live.test` (a filename filter), not a glob.
- Recorded live fixtures: Apple under `src/lib/stores/__fixtures__/apple/live-*.json`, Google under
  `src/lib/stores/__fixtures__/live/`.
- Contract mutation cases skip at runtime with `t.skip()`; vitest 5 has no `describe.sequential` option on
  suites, so the live suites rely on the default sequential order within a file (60 s timeout).
- Component tests render with `react-dom/server` in `.test.ts` files (node environment); `<dialog>` focus and
  keyboard behaviour is not covered by tests.
- `next build` type-checks test files (tsconfig includes `**/*.ts`), so they must compile for the Docker build.

## 8. Live runs
- 2026-10-13 Apple read-only suite: 7 passed, 2 skipped (mutations), real team key, test app Tiny Slots
  (6752514794). Full read path also exercised through the services for all 14 apps of the team; see
  ARCHITECTURE.md §12. No mutation has been run against a real store yet; `LIVE_MUTATIONS=1` needs a dedicated
  `manualGroupId` (and `testerEmail`) in `.local-credentials/apple.json`.

## 9. Usage stats tests (v1.1, 2026-10-13; [stats.md](stats.md) §9)
- Unit: every pure module in `src/lib/domain/stats/` (dates, decode, delimited, apple-reports, play-installs,
  aggregate, status, labels, present), plus `download.ts`, the S3 job/service tests with hand-built fake stores
  (`stats-app.test.ts`, `stats-job.test.ts`, `services/stats.test.ts`), and UI render tests for every reason.
- Adapter fake-fetch: `apple/live/stats.test.ts`, `google/live/{gcs,stats}.test.ts` (incl. the JWT scope claims).
- Contract: stats cases in `apple.contract.ts` / `google.contract.ts`; MOCK always (incl. `ensureStatsSetup`), LIVE
  Apple read-only unless `LIVE_STATS_SETUP=1` (POST only for an app without a request, never DELETE), LIVE Google
  only with `gcsBucketId` in `.local-credentials/google.json`.
- Fixtures under `src/lib/stores/__fixtures__/{apple,google}/stats/` with `PROVENANCE.json` (a test fails on any
  unlisted file; `synth-` prefix = synthesized). `src/test/stats-fixtures.ts` gzips and re-encodes them at test time.
- Flow 10 `tests/flows/10-usage-stats.flow.test.ts`: two Google accounts (`connectSecondGoogle`, distinct
  client_email), every seed linked; bucket_missing → bucket set (normalised, audited) → all values and n/a
  reasons, the System-actor setup audit (create, recreate, 403), no re-POST after a 403, the dashboard reads
  without store calls, forbidden / missing bucket, +2 days → only unseen instances downloaded; the manual refresh
  throttle through the server actions, member refresh allowed and bucket refused.
- Grep guards (`tests/guards.test.ts`): no `Date.now`/`new Date()` in `domain/stats`, the storage scope only in
  `gcs.ts`, no DB or audit value import in `stores/**`, `ensureStatsSetup(` only in `sync/stats-app.ts` inside the
  audited call.
- Live: see §8 and ARCHITECTURE.md §12 (the S5 live stats run is still open).

## 10. v2 rework tests (2026-12-06; [v2-rework.md](v2-rework.md) §7)
**Unit (co-located).** `domain/channels.test.ts` (every row of the three mapping tables through the three slot
functions, the betaReview fallback, the four cases of the current/next rule, quiet drafts, empty rows, summary-only
tracks, `internal` and `qa`, hidden open and form-factor tracks); `domain/build-usage.test.ts` (every
`versionRole` row, `protectedBuilds`, a build protected by only the second source, every `allowedExpire` row incl.
`in_beta_review`, `confirmReasons`, `playBuildRows`); `domain/release-stage.test.ts` (`sendToReviewRefusal`,
`appleSendEligibility` order, `needsBetaReview`, `groupSendRefusal`, `publicLinkRefusal`);
`domain/play-candidates.test.ts`; `domain/store-users.test.ts` (role rules, Play self-lockout for remove, update and
grant, catalogues equal the enum fixture `domain/__fixtures__/play-permission-enums.json`);
`domain/reclassify.test.ts` and `golden.test.ts` (schema 1 to 2 with `channels`); `domain/dashboard.test.ts` (the
row-state and attention invariant); `services/audit-queries.test.ts` (a member sees no store-user row, count,
page or filter option); `services/common.test.ts` (`runStoreBatch`: per-item rows, refusal row, stop on
permission, one refresh; `runAccountAction`: non-admin refused and audited, pending-first, `usersAccess`, no
refresh, restore lock); one test file per new service; action tests for roles and zod (C2 tokens, tester list
parsing, limit range); component tests with `renderToStaticMarkup`.

**Contract flags.** New optional context fields: `publicLinkGroupId`, `expireBuildId`, `inviteEmail`,
`developerId`, `users`. Read-only cases (`listBuilds`, `listBetaGroups`, `listTeamUsers`, `listTeamInvitations`,
`listUserVisibleApps`, Google `listBuilds`, `listDeveloperUsers`) run always (a `permission` answer is accepted
for the user lists); `updateGroupPublicLink` and `expireBuild` need `LIVE_MUTATIONS=1` and their id; the invite and
Play user round trips need `LIVE_USERS=1` and `inviteEmail`. The suite never runs `removeTeamUser` or
`updateTeamUser` live; the first real role change is checked by hand and recorded in the live validation log.
The cross-check "the build of the live version carries `storeVersion`" closes (or reports) the unconfirmed
`include=appStoreVersion` query; the expire guard does not depend on it.

**Flow tests (`tests/flows`).** 01 to 07 and 09 are updated (channels instead of the removed dashboard fields;
send to a group submits beta review in the same audit row; the one-step Apple send and its resume; Play send
without a token unless a release is superseded; a member is redirected from expire and every store-user action,
and sees no store-user audit row). New: `11-builds-expire` (list states, bulk expire with one refused live build and
an in-use build confirmed by id, one audit row each, a build in Beta App Review refused), `12-store-users` (Apple
and Google round trips, the weak-key setup view, self-lockout refused), `13-testers-links` (five emails, emails
only in targets, public link, admin-stored Play link) and `14-dashboard-channels` (one row per channel after
`runAll`, states from the vocabulary, links resolve to existing routes).

**Grep guards (`tests/guards.test.ts`; comments are stripped, the regex is proven against a sample line).**
`expireBuild(` outside `stores/` only in `services/builds.ts`, which contains `runStoreBatch(`; no `expired: false`
in the Apple live adapter and no `DELETE /v1/builds` call anywhere; the store-user mutation methods and
`runAccountAction(` only in `services/store-users.ts`; no Play tester write; `ADMIN_ONLY_AUDIT_PREFIXES` covers
every store-user audit action; no audit param key matches email, username or name. The existing "never deletes a
TestFlight tester from the whole team" guard stays; `DELETE /v1/users/{id}` is a different resource.
**Doc guard.** `README.md` and `docs/design/security.md` must contain the title of `STORE_USER_SETUP.apple`
("Store-account users need a team key with the Admin role").
