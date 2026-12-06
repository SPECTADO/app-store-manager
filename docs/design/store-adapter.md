# Store adapters

Status: built 2026-10-13 (design of 2026-10-12; see "As built" at the end for deviations). v2 additions (builds, public links, store users) are in §9. One interface per store, a LIVE and a MOCK implementation each, selected by
`STORE_MODE=mock|live` in `src/lib/stores/registry.ts` (ADR-0009). Adapters are pure I/O: no DB, no audit, no
classification. They return normalized types (below), and `src/lib/domain` classifies them. Methods are bound
to one store account: `registry.apple(accountRow): AppleStore`, `registry.google(accountRow): GoogleStore`. The
secret is decrypted there and only there (ADR-0003). Adapter instances and token caches are cached on the
runtime object, keyed by `accountId:secretUpdatedAt`.

Every path below was re-verified against `docs/research/app-store-connect-api.md` (spec 4.5.1) and
`docs/research/google-play-developer-api.md` (discovery doc). Apple base `https://api.appstoreconnect.apple.com`;
Google base `https://androidpublisher.googleapis.com/androidpublisher/v3/`.

## 1. Apple

```ts
type ISO = string;
interface AppleAppSummary { id: string; name: string; bundleId: string; sku: string }
interface AppleVersion {
  id: string; versionString: string; state: string;            // appVersionState ?? mapped appStoreState
  legacyState: string | null;                                  // raw appStoreState, for display
  releaseType: 'MANUAL' | 'AFTER_APPROVAL' | 'SCHEDULED' | null; earliestReleaseDate: ISO | null; createdDate: ISO;
  build: { id: string; number: string } | null;
  phased: { id: string; state: 'INACTIVE'|'ACTIVE'|'PAUSED'|'COMPLETE'; startDate: ISO|null;
            day: number|null; totalPauseDuration: number|null } | null;
}
interface AppleBuild {
  id: string; number: string; marketingVersion: string | null; uploadedDate: ISO; expirationDate: ISO | null;
  expired: boolean; processingState: string; audience: 'INTERNAL_ONLY' | 'APP_STORE_ELIGIBLE' | null;
  usesNonExemptEncryption: boolean | null; internalState: string | null; externalState: string | null;
  betaReview: { state: string; submittedDate: ISO | null } | null; groupIds: string[];
}
interface AppleBetaGroup { id: string; name: string; isInternal: boolean; hasAccessToAllBuilds: boolean;
  publicLinkEnabled: boolean; publicLink: string | null }
interface AppleAppState { appId: string; versions: AppleVersion[]; builds: AppleBuild[]; groups: AppleBetaGroup[];
  rateLimit: { limit: number; remaining: number } | null }
interface AppleTester { id: string; email: string | null; firstName: string | null; lastName: string | null;
  inviteType: string | null; state: string | null }
interface AppleSubmissionItem { id: string; state: string /* READY_FOR_REVIEW|ACCEPTED|APPROVED|REJECTED|REMOVED|unknown */;
  versionId: string | null }
interface AppleSubmission { id: string;
  state: string /* READY_FOR_REVIEW|WAITING_FOR_REVIEW|IN_REVIEW|UNRESOLVED_ISSUES|CANCELING|COMPLETING */; versionId: string | null /* appStoreVersionForReview */;
  items: AppleSubmissionItem[] }
interface AppleLocalization { id: string; locale: string; whatsNew: string | null }
interface AppleReleaseContext { versions: AppleVersion[]; submissions: AppleSubmission[];
  localizations: AppleLocalization[] /* of the editable version, [] if none */; builds: AppleBuild[];
  hasLiveHistory: boolean /* some version was ever live → whatsNew allowed */ }
interface BetaReviewPrecheck { blockers: string[]; warnings: string[] /* store data only; [] in v1 */ }

interface AppleStore {
  testConnection(): Promise<void>;
  listApps(): Promise<AppleAppSummary[]>;
  readAppState(appId: string): Promise<AppleAppState>;                   // sync
  getReleaseContext(appId: string): Promise<AppleReleaseContext>;        // wizard, fresh
  listGroupTesters(groupId: string): Promise<AppleTester[]>;
  findAscUser(email: string): Promise<{ id: string; username: string } | null>;   // internal-group precheck
  betaReviewPrecheck(appId: string, buildId: string): Promise<BetaReviewPrecheck>;
  addBuildToGroup(groupId: string, buildId: string): Promise<void>;
  removeBuildFromGroup(groupId: string, buildId: string): Promise<void>;
  submitBetaReview(buildId: string): Promise<{ state: string }>;
  declareEncryption(buildId: string, usesNonExemptEncryption: boolean): Promise<void>;
  addTester(appId: string, groupId: string, t: { email: string; firstName?: string; lastName?: string }): Promise<AppleTester>;
  removeTester(groupId: string, testerId: string): Promise<void>;
  createVersion(appId: string, v: { versionString: string; releaseType: 'MANUAL'|'AFTER_APPROVAL'; buildId?: string }): Promise<AppleVersion>;
  updateVersion(versionId: string, p: { versionString?: string; releaseType?: 'MANUAL'|'AFTER_APPROVAL' }): Promise<void>;
  setVersionBuild(versionId: string, buildId: string): Promise<void>;
  setWhatsNew(versionId: string, text: string): Promise<{ locales: string[] }>;
  enablePhasedRelease(versionId: string): Promise<{ phasedId: string }>;
  disablePhasedRelease(phasedId: string): Promise<void>;
  submitForReview(appId: string, versionId: string): Promise<{ submissionId: string; reused: boolean }>;
  cancelReview(submissionId: string): Promise<void>;
  resolveAndResubmit(submissionId: string): Promise<{ resolvedItemIds: string[] }>;
  removeSubmissionItem(itemId: string): Promise<void>;
  releaseVersion(versionId: string): Promise<void>;                     // irreversible
  setPhasedState(phasedId: string, state: 'PAUSED' | 'ACTIVE' | 'COMPLETE'): Promise<void>;
}
```

### 1.1 Method → API calls (LIVE)
| Method | Calls (method, path, key params / body) |
|---|---|
| testConnection | `GET /v1/apps?limit=1` |
| listApps | `GET /v1/apps?limit=200&fields[apps]=name,bundleId,sku,primaryLocale`, follow `links.next` |
| readAppState | see sync.md §3.1 (calls A, B, C) |
| getReleaseContext | call A; `GET /v1/apps/{id}/reviewSubmissions?filter[platform]=IOS&filter[state]=READY_FOR_REVIEW,UNRESOLVED_ISSUES,WAITING_FOR_REVIEW,IN_REVIEW,CANCELING,COMPLETING&include=items,appStoreVersionForReview&limit[items]=50`; for every READY_FOR_REVIEW submission with items, `GET /v1/reviewSubmissions/{sid}/items?include=appStoreVersion` (the item → version linkage `chooseDraft` needs; the first read does not carry it); if an editable version exists, `GET /v1/appStoreVersions/{vid}/appStoreVersionLocalizations?limit=200`; builds `GET /v1/builds?filter[app]={id}&filter[processingState]=VALID&filter[expired]=false&filter[buildAudienceType]=APP_STORE_ELIGIBLE&filter[preReleaseVersion.platform]=IOS&sort=-uploadedDate&limit=50&include=preReleaseVersion` |
| listGroupTesters | `GET /v1/betaGroups/{gid}/betaTesters?limit=200` (+ `links.next`) |
| betaReviewPrecheck | `GET /v1/apps/{id}?include=betaAppLocalizations,betaAppReviewDetail` (fallback `GET /v1/apps/{id}/betaAppReviewDetail`); `GET /v1/builds?filter[id]={bid}&include=buildBetaDetail`; `GET /v1/betaAppReviewSubmissions?filter[build]={bid}`. Blockers: encryption unanswered, a betaAppLocalization without `description` or `feedbackEmail`, review contact incomplete, demo account required but missing. No warnings in v1. The snapshot/audit warnings (other builds of the same marketing version in beta review; ≥6 beta submissions for this app in 24 h, Apple's per-app limit) are computed by `services/testflight.ts` (WP6), because adapters never read the DB or the audit log (ARCHITECTURE.md §4) |
| addBuildToGroup | `POST /v1/betaGroups/{gid}/relationships/builds` `{"data":[{"type":"builds","id":bid}]}` → 204 |
| removeBuildFromGroup | `DELETE /v1/betaGroups/{gid}/relationships/builds`, same body → 204 |
| submitBetaReview | `POST /v1/betaAppReviewSubmissions` `relationships.build` → 201 |
| declareEncryption | `PATCH /v1/builds/{bid}` `attributes.usesNonExemptEncryption` |
| findAscUser | `GET /v1/users?limit=200` (+ `links.next`), match `attributes.username` case-insensitively (research gap fill b: the `/v1/users` filter set is UNCONFIRMED, so none is used). 403 → `permission`; the service then skips the precheck |
| addTester | `GET /v1/betaTesters?filter[email]={e}&filter[apps]={appId}&limit=1`; if none, `GET /v1/betaTesters?filter[email]={e}&limit=1` (team-wide: a tester of another app of the same account is one resource, research §4; linking it to this app's group is UNCONFIRMED). If found, `POST /v1/betaGroups/{gid}/relationships/betaTesters` `{"data":[{"type":"betaTesters","id":tid}]}` → 204; else `POST /v1/betaTesters` attrs `email,firstName,lastName` + `relationships.betaGroups` → 201 |
| removeTester | `DELETE /v1/betaGroups/{gid}/relationships/betaTesters` `{"data":[{"type":"betaTesters","id":tid}]}` → 204. **Never** `DELETE /v1/betaTesters/{id}` (removes the tester from all apps) |
| createVersion | `POST /v1/appStoreVersions` attrs `platform:"IOS", versionString, releaseType` (always explicit) + `relationships.app` (+ `relationships.build`) → 201 |
| updateVersion | `PATCH /v1/appStoreVersions/{vid}` attrs `versionString`, `releaseType` |
| setVersionBuild | `PATCH /v1/appStoreVersions/{vid}/relationships/build` `{"data":{"type":"builds","id":bid}}` → 204 |
| setWhatsNew | `GET /v1/appStoreVersions/{vid}/appStoreVersionLocalizations?limit=200`; then per locale, sequentially, `PATCH /v1/appStoreVersionLocalizations/{lid}` `attributes.whatsNew`. Locales that already have the text are skipped, so a re-run is idempotent |
| enablePhasedRelease | `POST /v1/appStoreVersionPhasedReleases` with **no attributes**, `relationships.appStoreVersion` → 201 (state INACTIVE) |
| disablePhasedRelease | `DELETE /v1/appStoreVersionPhasedReleases/{pid}` (only while INACTIVE) |
| submitForReview | re-read: `GET /v1/apps/{appId}/reviewSubmissions?filter[platform]=IOS&filter[state]=READY_FOR_REVIEW,UNRESOLVED_ISSUES,WAITING_FOR_REVIEW,IN_REVIEW,CANCELING,COMPLETING&include=items,appStoreVersionForReview`. Any CANCELING / COMPLETING submission → `state_conflict` "the previous submission is still settling: wait and refresh". Only submissions that include an app version (`appStoreVersionForReview` set, or a live item linked to an appStoreVersion) refuse on review states, because Apple allows one non-version submission (in-app events, custom product pages, …) beside the version one: WAITING_FOR_REVIEW / IN_REVIEW → `state_conflict` "already in review"; UNRESOLVED_ISSUES → `state_conflict` "resolve the rejected items first". For each non-empty READY_FOR_REVIEW draft, `GET /v1/reviewSubmissions/{sid}/items?include=appStoreVersion` (an item without that linkage is a non-version item; submitting a draft submits all its items). Reuse the draft that holds this version, else one with no live non-version items; a draft holding only non-version items is left alone; a draft holding this version plus non-version items → `state_conflict` "The draft submission also holds N item(s) that are not an app version (…): submit or remove them in App Store Connect first". With no reusable draft, `POST /v1/reviewSubmissions` `attributes.platform:"IOS"`, `relationships.app` → 201. Then `POST /v1/reviewSubmissionItems` `relationships.reviewSubmission`, `relationships.appStoreVersion` → 201 (skipped if the draft already holds an item for this version). Then `PATCH /v1/reviewSubmissions/{sid}` `attributes.submitted:true`. The rules live in `apple/submit-plan.ts`, shared with the mock |
| cancelReview | `PATCH /v1/reviewSubmissions/{sid}` `attributes.canceled:true` → submission CANCELING, then terminal (research §6). Meanwhile the version may still read WAITING_FOR_REVIEW: stage `settling` (domain-model.md §5.1) |
| resolveAndResubmit | `GET /v1/reviewSubmissions/{sid}/items`; for each item with state REJECTED `PATCH /v1/reviewSubmissionItems/{iid}` `attributes.resolved:true`; then `PATCH /v1/reviewSubmissions/{sid}` `attributes.submitted:true` (semantics UNCONFIRMED; field names confirmed in the spec) |
| removeSubmissionItem | `PATCH /v1/reviewSubmissionItems/{iid}` `attributes.removed:true` (removed items cannot be re-added to that submission) |
| releaseVersion | `POST /v1/appStoreVersionReleaseRequests` `relationships.appStoreVersion` → 201. No retry, ever |
| setPhasedState | `PATCH /v1/appStoreVersionPhasedReleases/{pid}` `attributes.phasedReleaseState` |

Auth (`apple/live/client.ts`): ES256 JWT via `jose` (`kid`=Key ID, `typ`=JWT, `iss`=Issuer ID,
`aud`=`appstoreconnect-v1`, `iat`=now, `exp = iat + 19 min`, no `scope`). It is cached on the runtime per
`accountId:secretUpdatedAt` and re-minted when less than 2 min remain. Every response: parse `X-Rate-Limit`
(`user-hour-lim:3500;user-hour-rem:500;`) into `rateLimit`. Paging: follow `links.next` verbatim.

Multi-step methods (`submitForReview`, `setWhatsNew`, `resolveAndResubmit`) report progress through an optional
`onProgress(p)` callback (e.g. `{ submissionId, itemCreated: true }`) that `withAudit` persists before the next
call, and attach the same object to a thrown `StoreError.progress`. Re-running is safe because every method
re-reads the store state it depends on (submission lookup, locale text, item states).

## 2. Google

```ts
type PlayTrackKind = 'production' | 'open' | 'internal' | 'closed' | 'form_factor';
type PlayStatus = 'draft' | 'inProgress' | 'halted' | 'completed' | 'statusUnspecified';
interface PlayTrackRelease { name: string | null; versionCodes: string[]; status: PlayStatus; userFraction: number | null;
  releaseNotes: { language: string; text: string }[]; countryTargeting?: unknown; inAppUpdatePriority?: number }
interface PlayTrack { track: string; kind: PlayTrackKind; releases: PlayTrackRelease[] }
type PlayLifecycle = 'DRAFT'|'NOT_SENT_FOR_REVIEW'|'IN_REVIEW'|'APPROVED_NOT_PUBLISHED'|'NOT_APPROVED'|'PUBLISHED'|'UNSPECIFIED';
interface PlayReleaseSummary { releaseName: string | null; track: string; versionCodes: string[]; lifecycle: PlayLifecycle }
interface GoogleAppState { packageName: string; tracks: PlayTrack[];
  summaries: Record<string, PlayReleaseSummary[] | { error: StoreErrorJson }> }
interface PlayReleaseContext { tracks: PlayTrack[]; bundles: { versionCode: string; sha256: string }[];
  languages: string[]; defaultLanguage: string | null; productionSummaries: PlayReleaseSummary[] }
interface PromoteInput { track: string; versionCode: string; status: 'completed' | 'inProgress' | 'draft';
  userFraction?: number; releaseName?: string; notes?: string;
  expectSuperseded: string[] /* versionCode keys the user confirmed; plan must match or the call is refused */ }
interface RolloutInput { track: 'production'; versionCodes: string[]; op: 'set_fraction'|'halt'|'resume'|'complete';
  userFraction?: number }
interface PlayCommitResult { editId: string; sent: PlayTrackRelease[]; superseded: PlayTrackRelease[]; retired: PlayTrackRelease[] }

interface GoogleStore {
  testConnection(): Promise<void>;
  verifyPackage(pkg: string): Promise<void>;
  readAppState(pkg: string): Promise<GoogleAppState>;                    // sync
  getReleaseContext(pkg: string): Promise<PlayReleaseContext>;           // wizard / promote form
  getTrackTesters(pkg: string, track: string): Promise<{ googleGroups: string[] }>;
  promote(pkg: string, input: PromoteInput): Promise<PlayCommitResult>;
  updateRollout(pkg: string, input: RolloutInput): Promise<PlayCommitResult>;
}
```
There is no "in review" option: every commit is sent with `changesInReviewBehavior=ERROR_IF_IN_REVIEW`
(ADR-0013). The string `CANCEL_IN_REVIEW_AND_SUBMIT` must not appear in `src/` (grep test).

### 2.1 Method → API calls (LIVE). `E{…}` = inside `editSession` (lock + insert + finally delete)
| Method | Calls |
|---|---|
| testConnection | google-auth-library JWT `getAccessToken()` (scope `https://www.googleapis.com/auth/androidpublisher`) |
| verifyPackage | E{ `POST applications/{pkg}/edits` → `DELETE applications/{pkg}/edits/{editId}` } |
| readAppState | E{ `POST applications/{pkg}/edits`; `GET applications/{pkg}/edits/{editId}/tracks`; `DELETE applications/{pkg}/edits/{editId}` }, then **outside** the lock `GET applications/{pkg}/tracks/{track}/releases` for every listed track of kind ∈ {production, open, closed}, with or without releases (max 3 in parallel; sync.md §3.2) |
| getReleaseContext | E{ insert; `GET …/edits/{editId}/tracks`; `GET …/edits/{editId}/bundles`; `GET …/edits/{editId}/listings`; `GET …/edits/{editId}/details`; delete }, then `GET applications/{pkg}/tracks/production/releases` |
| getTrackTesters | E{ insert; `GET …/edits/{editId}/testers/{track}`; delete } (on demand only, never in sync) |
| promote / updateRollout | E{ insert; promote: `GET …/edits/{editId}/tracks` (all tracks, for notes / name reuse; `GET …/tracks/{track}` only if the target is not listed), updateRollout: `GET …/edits/{editId}/tracks/{track}`; `GET …/edits/{editId}/listings` (only if notes are given); `planTrackUpdate()`; `PUT …/edits/{editId}/tracks/{track}` body `{track, releases}`; `POST …/edits/{editId}:validate`; `POST …/edits/{editId}:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW` } |

`editSession(accountId, pkg, fn)` (`google/live/edit-session.ts`) takes the per-store-account mutex
(`google/edit-lock.ts`), inserts the edit, runs `fn`, and in `finally` deletes the edit unless it was committed
(a 404 on delete is ignored). Tracks are never PATCHed.

The edit lock (`google/edit-lock.ts`) is an async FIFO mutex keyed by `storeAccountId`. Its map lives on the
runtime object (`runtime().editLocks`), **not** in module scope: Next.js bundles `instrumentation.ts` (the
scheduler) separately from route code (server actions), so module state would give each bundle its own lock and
a sync `edits.insert` could invalidate a release action's open edit (ADR-0011). Acquire timeout 60 s → `transient`
"busy, another Play operation is running for this account". Released in `finally`, also when `fn` throws. The
lock is per account, which is stricter than Play's one-edit-per-user-per-app rule and keeps reasoning simple.

### 2.2 `planTrackUpdate(current, intent)` (`src/lib/stores/google/plan-track-update.ts`, pure)
The one place to change after the live replace-vs-merge probe (PUT semantics are UNCONFIRMED). Returns
`{ releases: PlayTrackRelease[]; superseded: PlayTrackRelease[]; retired: PlayTrackRelease[] }` (`retired` = live `completed`
releases a full rollout replaces; shown in the dry-run as "Replaces live X", not part of `expectSuperseded`). Bodies send the full intended state, which is
safe under both replace and merge semantics (research gap fill, "safe recommendation").

| Intent | Releases sent | Superseded |
|---|---|---|
| promote completed (testing track) | `[new completed]` (documented example shape) | every release previously on the track |
| promote draft (testing track) | existing non-draft releases unchanged + `[new draft]` | an existing draft |
| startRelease completed (production) | `[new completed]` only: the documented example (c) shape; no research example has two `completed` releases in one body | pending draft / inProgress / halted / NOT_APPROVED release; the live `completed` → `retired` (as in `complete`) |
| startRelease inProgress (production) | existing `completed` releases unchanged + `[new inProgress, userFraction]` | pending draft / inProgress / halted / NOT_APPROVED release |
| set_fraction | full read-back; target (versionCodes set-equal) gets the new `userFraction` | none |
| halt | full read-back; target inProgress → `halted` (fraction kept) | none |
| resume | full read-back; target halted **with** a `userFraction` → `inProgress` + `userFraction` (input, else retained; always sent). Without one it was probably `completed` before the halt, which Play resumes only to `completed` (research halt section): `validation` "can only resume to 100 %: use Complete" | none |
| complete | `[target as completed]`, `userFraction` and `countryTargeting` removed (documented example (c); countryTargeting is allowed only on inProgress production releases), plus any other pending release (e.g. a Console draft) unchanged | none; older `completed` → `retired` |

Release notes: `notes` is copied to every `listings[].language`. If omitted, reuse the `releaseNotes` of any
release that already references that versionCode. Kept fields: name, versionCodes, status, userFraction,
releaseNotes, countryTargeting, inAppUpdatePriority.
Validation (throws `validation`): 0 < fraction < 1; set_fraction must exceed the current fraction (Play Console
only increases; API behaviour UNCONFIRMED); inProgress and halt only on production; halt only from inProgress;
resume only from halted with a `userFraction`; the target must exist for rollout ops; the versionCode must be a known candidate.
Guard: if `superseded` differs from `input.expectSuperseded` (the store changed after the user confirmed),
throw `state_conflict` "Track changed since you confirmed: review again". Nothing is ever dropped silently.
Live probe (first cases, result → ADR): full start `[new completed]` over a live `completed`; resume of a
halted-from-completed release. If Play rejects either body, change only its row here.

## 3. Error taxonomy (`src/lib/stores/errors.ts`)
```ts
type StoreErrorKind = 'auth' | 'permission' | 'not_found' | 'rate_limited' | 'state_conflict'
  | 'edit_invalid' | 'validation' | 'transient' | 'unknown';
class StoreError extends Error {
  kind: StoreErrorKind; store: 'apple' | 'google'; op: string;           // op = adapter method name
  httpStatus?: number; code?: string;                                     // Apple errors[0].code | Google reason/status
  details: { code?: string; title?: string; detail: string; pointer?: string }[];  // all errors[], verbatim
  retryAfterMs?: number; progress?: Record<string, unknown>;
  get retryable(): boolean { return this.kind === 'rate_limited' || this.kind === 'transient'; }
  toJSON(): StoreErrorJson;                                               // safe for DB/UI; no request bodies
}
```
| kind | Apple (status / code prefix) | Google (status / reason) | UI message |
|---|---|---|---|
| auth | 401 | 401 `UNAUTHENTICATED`, token `invalid_grant` | "Credentials rejected: replace the key" |
| permission | 403 `FORBIDDEN_ERROR` | 403 `PERMISSION_DENIED` / `forbidden` (not rate limit) | Apple: "Key revoked or role too low (needs App Manager)"; Google: "No permission, app not shared, API disabled, or invite still propagating" |
| not_found | 404 `NOT_FOUND`, `PATH_ERROR` | 404 `applicationNotFound` / `notFound` on insert | "Not found in store" |
| rate_limited | 429 `RATE_LIMIT_EXCEEDED` | 429 `RESOURCE_EXHAUSTED`, or 403 with reason/message ~ `rateLimit`/`quota` | "Store rate limit: try later" |
| state_conflict | 409 or `STATE_ERROR.*` (incl. `CONCURRENT_REVIEW_SUBMISSION_LIMIT_EXCEEDED` in `meta.associatedErrors`) | 400 `FAILED_PRECONDITION` + `CHANGES_ALREADY_IN_REVIEW` (code kept); 409 `ALREADY_EXISTS` | store detail verbatim. For `CHANGES_ALREADY_IN_REVIEW`: "Changes already in review: wait, or cancel the review in Play Console" |
| edit_invalid | — | 404 `editNotFound`, 409 `ABORTED` on edit-scoped calls | internal (recovered once, §4) |
| validation | 400 `PARAMETER_ERROR.*`, 422, `ENTITY_ERROR.*`, `ENTITY_UNPROCESSABLE.*` (e.g. `BETA_CONTRACT_MISSING`) | other 400 `INVALID_ARGUMENT` | detail verbatim + hint by `source.pointer` |
| transient | 5xx, network, timeout (30 s) | 5xx, `UNAVAILABLE`, `DEADLINE_EXCEEDED`, edit lock busy | "Store unavailable: retry" |
| unknown | anything else | anything else | raw message |
Classification order: Apple code prefix first (`STATE_ERROR` → state_conflict, `ENTITY_*` → validation), then HTTP
status. Google: HTTP status + `error.status`, then `details[].reason` / `errors[].reason`, message text last.
Special case: `ENTITY_UNPROCESSABLE.BETA_CONTRACT_MISSING` adds the hint "Check agreements in App Store Connect
or contact Apple Support".

## 4. Retry / backoff (`src/lib/stores/http.ts`)
- GET (and the Google token fetch): retry `transient` and `rate_limited` up to 3 attempts, delay
  `min(30 s, 1 s·2^n) + rand(0..500 ms)`, honouring `Retry-After` (seconds or HTTP date) if present. Scheduled
  Apple sync does **not** retry a 429: the account is deferred for the rest of the cycle (sync.md §2).
- Mutations: **never** auto-retried (no idempotency keys; POST retries can leak review-submission drafts toward
  Apple's concurrency limit).
- Exception: a Google `edit_invalid` inside `promote`/`updateRollout` re-runs the whole `editSession` once (fresh
  insert, re-read the track, re-plan, same `expectSuperseded` check). This is safe because the plan is recomputed
  from the fresh read. With the shared lock it can only be caused by Play Console users or other tools.
- `CHANGES_ALREADY_IN_REVIEW` is never retried and never escalated to a cancelling commit.
- Timeouts: `AbortSignal.timeout(30_000)` per request. Logs: method, path template, status, ms (no query values,
  bodies or tokens).

## 5. MOCK implementation (`src/lib/stores/mock/*`)
Deterministic, stateful, in memory. One `MockWorld` on the runtime object (`runtime().mockWorld`), built from the
seed on first use, so the scheduler and the server actions see the same world; it resets on restart. Tests call
`createMockWorld(seedFixture(), { clock })` per test. Same interfaces, same `StoreError`s.
```ts
interface MockWorld {
  clock: () => number;                 // Date.now in dev; a fake clock in tests
  seq: number;                         // id counter → ids like 'm-17' (deterministic)
  reviewDelayMs: number;               // MOCK_REVIEW_SECONDS (default 20) × 1000
  apple: Record<string /*appId*/, { summary: AppleAppSummary; versions: AppleVersion[]; builds: AppleBuild[];
    groups: AppleBetaGroup[]; testers: Record<string /*groupId*/, AppleTester[]>; ascUsers: string[];
    submissions: AppleSubmission[]; localizations: Record<string /*versionId*/, AppleLocalization[]>;
    betaInfoComplete: boolean; hasLiveHistory: boolean }>;
  google: Record<string /*pkg*/, { tracks: PlayTrack[]; summaries: Record<string, PlayReleaseSummary[]>;
    bundles: string[]; languages: string[]; testers: Record<string, string[]>; managedPublishing: boolean;
    openEdit: { id: string; accountId: string } | null }>;
  scheduled: { at: number; store: Store; ref: string; transition: string }[];   // e.g. 'asv:m-12:IN_REVIEW'
  calls: { store: Store; op: string; args: unknown[] }[];                       // assertion log
  faults: { op: string; kind: StoreErrorKind; code?: string; times: number }[];  // injected failures
}
advanceReview(world, store, ref, outcome?: 'approve' | 'reject'): void   // applies the next scheduled transition now
```
Review progress is scheduled and applied lazily on read when `clock() >= at`, so reads stay idempotent:
- Apple submit → WAITING_FOR_REVIEW, +1 delay IN_REVIEW, +2 delays PENDING_DEVELOPER_RELEASE (MANUAL) or
  READY_FOR_DISTRIBUTION (AFTER_APPROVAL; phased INACTIVE → ACTIVE day 1). Release request →
  PROCESSING_FOR_DISTRIBUTION, +1 delay READY_FOR_DISTRIBUTION (the old live version becomes
  REPLACED_WITH_NEW_VERSION; phased INACTIVE → ACTIVE). Beta review → WAITING_FOR_BETA_REVIEW → IN_BETA_REVIEW →
  BETA_APPROVED.
- Play production commit → IN_REVIEW, +2 delays PUBLISHED, or APPROVED_NOT_PUBLISHED when `managedPublishing`.
- Rejection is deterministic: What's New / release notes containing `[reject]` end in REJECTED (submission
  UNRESOLVED_ISSUES, item REJECTED) / NOT_APPROVED. `advanceReview(…, 'reject')` forces the same outcome.

Credentials: any are accepted, except Apple Key ID `MOCKBAD000` or a Google `client_email` starting with `bad@`
(→ `auth`). `mockCredentials()` (`mock/credentials.ts`) makes a throwaway set that passes security.md §2: Issuer ID
`crypto.randomUUID()`, Key ID `MOCK000001`, `.p8` = a fresh P-256 key (`generateKeyPairSync('ec', { namedCurve:
'P-256' })`, exported PKCS#8 PEM, so `jose.importPKCS8(…, 'ES256')` accepts it); Google JSON `{ type:
'service_account', client_email: 'mock-sa@mock.iam.gserviceaccount.com', private_key: <fresh RSA-2048 PKCS#8 PEM> }`.
The add-account form offers it in mock mode only (screens.md), so the mock walk never needs a real key.

Seed fixture (`mock/fixture.ts`, raw store state only, no derived data) covers every bucket and stage:
- Apple `Acme Tickets`: live 3.2.0 phased ACTIVE day 3 over 3.1.4; external 3.3.0 (415); internal 3.3.1 (420)
  via an auto-distribution group; draft 3.3.1.
- Apple `Acme Scanner`: 1.9.0 PENDING_DEVELOPER_RELEASE (MANUAL); newest build MISSING_EXPORT_COMPLIANCE.
- Apple `Acme Wallet`: 2.0.0 METADATA_REJECTED with submission UNRESOLVED_ISSUES; build BETA_REJECTED.
- Apple `Acme Promo`: 1.2.0 ACCEPTED in an UNRESOLVED_ISSUES submission whose other item (in-app event) is REJECTED.
- Apple `Acme Kiosk`: first version, PREPARE_FOR_SUBMISSION, no live history (whatsNew disabled).
- Google `com.acme.tickets`: production completed 320 + inProgress 330 @ 0.2; `beta` 331; `internal` 335;
  `alpha` 334; `wear:production`.
- Google `com.acme.scanner`: managed publishing; 190 APPROVED_NOT_PUBLISHED.
- Google `com.acme.wallet`: production halted 199 over completed 198; NOT_APPROVED 200 on `beta`.
- Google `com.acme.kiosk`: IN_REVIEW 10.
Every Apple app also has a VALID APP_STORE_ELIGIBLE build newer than live, and every Google app a bundle not on
any track, so "create version" and "start release" can always be walked. An unknown package → `not_found`.

Mock rules mirror the research, pessimistic where UNCONFIRMED:
- add/remove build on a `hasAccessToAllBuilds` group → `state_conflict`; INTERNAL_ONLY build to an external group → `validation`.
- Internal-group tester not in `ascUsers` → `state_conflict` `STATE_ERROR` "Tester(s) cannot be assigned"; `findAscUser` reads `ascUsers`.
- Testers are one record per email across the account's apps: addTester of a known email links it, never duplicates.
- A second editable version → `state_conflict`; whatsNew on the first version → `validation`.
- Release unless PENDING_DEVELOPER_RELEASE → `state_conflict`; phased PATCH unless READY_FOR_DISTRIBUTION →
  `state_conflict`; phased DELETE unless INACTIVE → `state_conflict`.
- submitForReview while a submission that includes an app version is UNRESOLVED_ISSUES / in review → `state_conflict`
  (a non-version submission, item `versionId: null`, never blocks); items cannot be added to an UNRESOLVED_ISSUES
  submission; draft reuse follows `apple/submit-plan.ts` as LIVE does.
- cancelReview → submission CANCELING (version stays WAITING_FOR_REVIEW), +1 delay COMPLETE and version
  DEVELOPER_REJECTED; submit or cancel while CANCELING / COMPLETING → `state_conflict`.
- Play: inserting an edit for a package replaces `openEdit`; any later call with the old edit id → `edit_invalid`.
  This makes a lock violation visible in flow tests.
- Play commit while any release of the package is IN_REVIEW → `state_conflict` `CHANGES_ALREADY_IN_REVIEW`.
- Play commit with an unknown versionCode → `validation`. The mock applies the same `planTrackUpdate` as LIVE.

## 6. As built (WP8 reconciliation, 2026-10-13)
Apple LIVE (`src/lib/stores/apple/live/*`):
- `createLiveAppleStore({ credentials, fetch?, now?, sleep?, random? })`; `fetch` is typed `FetchLike`
  (`stores/http.ts`). The JWT cache lives in the adapter closure, which the registry caches per
  `accountId:secretUpdatedAt`. An unreadable `.p8` is `StoreError` auth (op `token`).
- `readAppState` GETs never retry a 429 (thrown at once as `rate_limited`, so run-all can defer the account),
  for manual refreshes too: the adapter cannot tell the trigger apart. Other GETs keep 3 attempts.
- `betaReviewPrecheck` adds a blocker not listed in §1.1: "This build was already submitted for beta review"
  when `GET /v1/betaAppReviewSubmissions?filter[build]` returns WAITING_FOR_REVIEW / IN_REVIEW / APPROVED, and a
  "beta app description is missing" blocker when no `betaAppLocalization` exists. `warnings` is always `[]`;
  `services/testflight.ts` adds the snapshot and audit-log warnings.
- `findAscUser`: a 403 is `permission`; the service then skips the internal-group precheck.
- Refusal messages of `submitForReview` match the mock exactly. `StoreError.progress` shapes: submitForReview
  `{submissionId, itemCreated?}`, setWhatsNew `{locales}`, resolveAndResubmit `{submissionId, resolvedItemIds}`.
- `LIVE_RECORD=1` writes to `src/lib/stores/__fixtures__/apple/live-<method>-<path>.json`.

Google LIVE (`src/lib/stores/google/live/*`):
- `createLiveGoogleStore({ credentials, accountId, fetch?, tokenProvider?, sleep?, random?, lockTimeoutMs? })`.
- `promote` also reads `GET …/tracks/{track}/releases` inside the edit (production, open and closed tracks) to
  find NOT_APPROVED releases for the planner; if that call fails, `notApprovedKeys = []` and the
  `expectSuperseded` guard refuses any plan that differs from what the user confirmed. `updateRollout` never
  makes it. `promote` makes no `bundles` call: Play rejects an unknown versionCode at PUT or `:validate`.
- Omitted notes and name are reused from the releases of every track (edits.tracks.list in the same edit, list
  order), as the mock, the service dry-run and previewPromote do.
- Error mapping choices left open by §3: FAILED_PRECONDITION other than CHANGES_ALREADY_IN_REVIEW →
  `state_conflict`; a 409 outside an edit-scoped call → `state_conflict`; a 400 whose message looks like a stale
  edit → `edit_invalid` (edit-scoped calls only); a 403 mentioning rateLimit/quota → `rate_limited` before the
  permission rule.
- `edits.insert`, `:validate` and `:commit` are POSTed with no body. PUT bodies omit null name, null
  userFraction and empty releaseNotes. An edit DELETE in `finally` ignores 404 / not_found / edit_invalid and
  logs (op, kind, status only) and swallows any other failure.
- `LIVE_RECORD=1` writes to `src/lib/stores/__fixtures__/live/`.

MOCK (`src/lib/stores/mock/*`), choices the table above left open:
- `advanceReview(world, store, ref, outcome?)` returns the applied transition strings. With an outcome it
  applies until the decision; with nothing scheduled it decides reviews that came with the seed (Play IN_REVIEW,
  Play APPROVED_NOT_PUBLISHED → published, waiting Apple submissions and beta builds). Seeded reviews never move
  on their own.
- A terminal Apple submission is `COMPLETE`. Removing the last REJECTED item of an UNRESOLVED_ISSUES submission
  completes it (ACCEPTED → PENDING_DEVELOPER_RELEASE, or live for AFTER_APPROVAL); a removed version item makes
  the version DEVELOPER_REJECTED.
- `[reject]` is checked only for App Store review and Play production review; beta review is rejected only via
  `advanceReview(…, 'reject')`.
- Testing-track Play commits are PUBLISHED at once; production commits go IN_REVIEW (rollout ops and untouched
  releases keep their lifecycle); internal and form-factor tracks get no summaries. A release IN_REVIEW blocks
  every commit of the package with CHANGES_ALREADY_IN_REVIEW.
- `promote`/`updateRollout` re-run the whole edit once on `edit_invalid`, as LIVE does. ASC users are team-wide.
  `readAppState` reports `rateLimit { limit: 3500, remaining: 3500 }`.
- The registry turns a `SecretKeyMismatch` or an unreadable secret into `StoreError` auth (op `registry`) in both
  modes; mock accounts are stored encrypted like live ones. `appleFromCredentials` / `googleFromCredentials` build
  uncached adapters for the test-connection-before-save of new accounts.
- The contract suites call `t.skip()` at runtime for mutation cases (`it.runIf(ctx.mutations)` cannot see a
  context assigned in `beforeAll`).

## 7. Usage stats methods (v1.1, 2026-10-13; [stats.md](stats.md) §3)
- `AppleStore.findStatsRequest(appId)` (read; non-stopped ONGOING request preferred), `ensureStatsSetup(appId,
  existing)` (**mutation**, ADR-0019: DELETE a stopped request, POST ONGOING; 409 → re-list; 403 → `permission`
  with code `FORBIDDEN_ERROR`; called only by `sync/stats-app.ts`), `fetchStats(input)` (reports by category +
  name, cached ids re-resolved once on 404; DAILY instances newest 40, unseen ids only; per instance the segments
  list, then each pre-signed URL through `download.ts fetchBytes` **without** an Authorization header; size and,
  when 32 hex chars, MD5 checked; an expired URL re-lists segments once; a failed instance is skipped and retried
  next run). Per-report errors come back as `{ error }` outcomes (REPORT_NOT_FOUND / REPORT_AMBIGUOUS /
  REPORT_FORMAT); a 429 is thrown as `rate_limited` and never retried.
- `GoogleStore.fetchStats({ pkg, bucket, months, known })`: `google/live/gcs.ts` mints a second token for the
  same service account with the read-only storage scope only (`GCS_READ_SCOPE`, the only place it is named);
  `objects.list` per month, `_overview.csv` preferred over `_country.csv`, a download only for a changed
  generation. List 403 → `permission`, list 404 → `not_found` code `notFound`, an object gone after listing →
  `not_found` code `GCS_OBJECT_NOT_FOUND`, a bad file → `unknown` code `format`.
- `src/lib/stores/download.ts`: `fetchBytes` (size caps 50 MiB Apple segment / 32 MiB GCS object, 60 s timeout,
  transient errors retried twice, error messages carry the host only) and `gunzipBytes` (256 MiB output cap).
- MOCK (`mock/apple-stats.ts`, `mock/google-stats.ts`): deterministic from the world clock and `mockStatValue`;
  seeds per [stats.md](stats.md) §8; extra fault hooks `apple.instance.republish` and `fetchStats.instance`;
  downloads logged as `fetchStats.instance` / `fetchStats.download` calls.

## 8. App icons (2026-10-13; ADR-0020)
`readIcon(ref, knownKey): IconRead` on both stores. It returns `{kind:'none'}`, `{kind:'unchanged', key}` (key equals
`knownKey`, nothing downloaded) or `{kind:'icon', icon:{key, contentType, bytes}}`. Shared helpers live in
`src/lib/stores/icon.ts`: `downloadIcon` (`fetchBytes` with no auth header, 2 MiB cap, transient retries) and
`sniffImageType` (PNG/JPEG/WebP only, else StoreError `unknown` / `ICON_INVALID`).
- Apple LIVE: `GET /v1/builds?filter[app]={id}&filter[processingState]=VALID&filter[preReleaseVersion.platform]=IOS&sort=-uploadedDate&limit=1&fields[builds]=iconAssetToken`
  (a 429 is not retried). Key = `iconAssetToken.templateUrl`, downloaded as `128x128bb.png`.
- Google LIVE: `E{ GET details; GET listings/{defaultLanguage}/icon }`, then the first image's `url` is downloaded
  outside the lock. Key = `sha256` (else `sha1`, else the URL).
- MOCK (`mock/icon.ts`): a solid 64 px PNG coloured by the ref, key `mock-<store>:<ref>`. Faults go on op `readIcon`
  (Google: also `readIcon.images.list`).

## 9. v2 rework methods (2026-12-06; [v2-rework.md](v2-rework.md) §2, ADR-0024, ADR-0025)

New methods are built in separate files and spread into the adapter object like the stats methods
(`AppleBuildMethods`, `AppleUserMethods`, `GoogleBuildMethods`, `GoogleUserMethods`). All throw only `StoreError`.
There is **no build delete** on either adapter and none is written; `expired: false` is never sent; Play has **no
tester write** (`getTrackTesters` stays the only tester method, read-only Google Groups).

### 9.1 Apple (`apple/live/builds.ts`, `apple/live/users.ts`)
| Method | Call |
|---|---|
| `listBuilds(appId, { groupId?, maxPages? })` | `GET /v1/builds?filter[app]=<id>&filter[preReleaseVersion.platform]=IOS&sort=-uploadedDate&limit=200&include=preReleaseVersion,buildBetaDetail,betaGroups,appStoreVersion,betaAppReviewSubmission&limit[betaGroups]=50` with `fields[...]`; no `filter[expired]`, no `filter[processingState]`. Follows `links.next`, at most 5 pages (1000 builds, then `truncated: true`; `maxPages` lowers the cap). `groupId` adds `filter[betaGroups]`. In parallel `GET /v1/apps/<id>/betaGroups?limit=200`. Returns `AppleBuildInventory { builds, groups, truncated }`; a build carries `storeVersion` |
| `listBetaGroups(appId)` | `GET /v1/apps/<id>/betaGroups?limit=200` (sync call C alone) |
| `listUserVisibleApps(userId)` | `GET /v1/users/<id>/visibleApps?limit=200&fields[apps]=name`, all pages |
| `expireBuild(buildId)` | `PATCH /v1/builds/<id>` `{attributes:{expired:true}}`; irreversible; 409 `state_conflict`, 422 `validation` |
| `updateGroupPublicLink(groupId, patch)` | `PATCH /v1/betaGroups/<id>`, only the keys present of `publicLinkEnabled`, `publicLinkLimitEnabled`, `publicLinkLimit` |
| `listTeamUsers()` | `GET /v1/users?limit=200&include=visibleApps&limit[visibleApps]=50`, all pages; `visibleAppsTruncated` when more than 50 apps |
| `listTeamInvitations()` | `GET /v1/userInvitations?limit=200&include=visibleApps&limit[visibleApps]=50`, all pages |
| `inviteTeamUser(input)` | `POST /v1/userInvitations`; `relationships.visibleApps` only when not all apps; 409 `state_conflict` |
| `updateTeamUser(id, patch)` | `PATCH /v1/users/<id>`; `relationships.visibleApps` (the full list) only when `visibleAppIds` is defined and not all apps; a role-only change sends no relationship |
| `removeTeamUser(id)` | `DELETE /v1/users/<id>`, never retried (a different resource from the TestFlight tester guard) |
| `cancelTeamInvitation(id)` | `DELETE /v1/userInvitations/<id>` |

Changed: `readAppState` call B filters `PROCESSING,VALID` (was `VALID`) and calls B and C parse the public-link
fields (still 3 calls); `getReleaseContext` reads the newest 50 iOS builds in **any** state (eligibility is a
domain decision). A 403 on the user methods is `permission` (a setup hint, security.md §16). `AppleBetaGroup`
gains `publicLinkId`, `publicLinkLimitEnabled`, `publicLinkLimit`.

### 9.2 Google (`google/live/builds.ts`, `google/live/users.ts`, `client.ts` PATCH)
| Method | Call (relative to the Play base URL) |
|---|---|
| `listBuilds(pkg)` | inside one edit (no commit): `GET bundles`, `GET apks`, `GET tracks`; returns `PlayBuildInventory { artifacts, tracks }` |
| `getReleaseContext` (changed) | also `GET .../edits/<id>/apks` in the same edit; `PlayReleaseContext.apks` |
| `listDeveloperUsers(developerId)` | `GET developers/<id>/users?pageSize=-1`, `nextPageToken` followed |
| `createDeveloperUser` | `POST developers/<id>/users` `{email, developerAccountPermissions}` |
| `updateDeveloperUser` | `PATCH developers/<id>/users/<email>?updateMask=developerAccountPermissions` |
| `deleteDeveloperUser` | `DELETE developers/<id>/users/<email>` |
| `createGrant` / `updateGrant` / `deleteGrant` | `POST` / `PATCH ...?updateMask=appLevelPermissions` / `DELETE developers/<id>/users/<email>/grants[/<package>]` |

`PlayRequest.method` gains `PATCH`. The log `pathTemplate` of these calls is the literal template, so no email
reaches a log line. There is no `users.get` and no `grants.list`: every read is `users.list`. The user methods
take no edit and no edit lock (ADR-0013 does not apply). `partial` users (always the owner) cannot be managed
through the API.

### 9.3 MOCK rules
World additions: one `appleTeam` (users, invitations, `canManageUsers`) and one `playDeveloper` (users,
`canManageUsers`) serve every mock account; `MockAppleApp.ascUsers` is gone (an ASC user of an app is a team user
with all apps visible or the app in `visibleApps`); `MockGoogleApp.apks`. `setMockUserManagement(world, store,
enabled)` flips the two flags, so the setup-hint path can be walked from the health-page mock controls.
- A build attaches only to a version whose `versionString` equals the build's `marketingVersion` (new rule, as
  LIVE; `validation` "The build's version does not match"). `readAppState` keeps PROCESSING and VALID unexpired
  builds; `getReleaseContext` returns all builds, newest first, at most 50.
- `expireBuild`: unknown `not_found`; already expired `state_conflict`; else `expired=true`, states `EXPIRED`,
  groups cleared. The mock does not refuse live or in-review builds (Apple's rule is unverified): the service
  guard does.
- `updateGroupPublicLink`: internal group `state_conflict`; limit outside 1..10000 `validation`; enabling creates
  the link `https://testflight.apple.com/join/<id>`; disabling clears it and keeps the limit fields.
- Team user methods: `!canManageUsers` `permission` (403 `FORBIDDEN_ERROR`) on all six; invite of a known email
  `state_conflict`; the Account Holder cannot be updated or removed; limited app access with a role outside the
  limitable list `validation`.
- Developer user methods: wrong developer id `not_found`; `!canManageUsers` `permission`; create of an existing
  email `state_conflict`; update or delete of a `partial` user `permission`; every mutation shows in the next list.
  The mock service account is `MOCK_GOOGLE_CLIENT_EMAIL`, so the self-lockout guard is exercisable.
- Seed: Acme Tickets has builds `b-t-430` (PROCESSING), `b-t-418` (internal only), `b-t-360` (expired), `b-t-355`
  (INVALID), a public group with a link limited to 500, apks `['300']` and an empty closed track `partners`; the
  team has an account holder, an admin, a finance user, the former per-app users and one invitation.

### 9.4 Contract cases
New MOCK-always cases: `listBuilds` (both stores), `listBetaGroups`, the version-train rule, user lists
(`permission` is an accepted outcome). LIVE: read-only cases always; `updateGroupPublicLink` and `expireBuild` with
`LIVE_MUTATIONS=1` and their ids; invite/cancel (Apple) and the Play user round trip with `LIVE_USERS=1` and
`inviteEmail`. `removeTeamUser` and `updateTeamUser` are never run live by the suite.
