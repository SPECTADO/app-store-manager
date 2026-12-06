# Domain model

Status: built 2026-10-13 (design of 2026-10-12; see "As built" at the end for deviations). **v2 rework built 2026-12-06: §8 adds the channel model and supersedes the dashboard contract of §2 (buckets stay only for attention); see [v2-rework.md](v2-rework.md).** Pure types live in `src/lib/domain/types.ts`; classification in
`src/lib/domain/classify-apple.ts` and `classify-google.ts`; release stages in `src/lib/domain/release-stage.ts`;
planners in `src/lib/domain/plan-apple-draft.ts` and `src/lib/stores/google/plan-track-update.ts`.
`src/lib/domain` does no I/O: no DB, no fetch, no `Date.now()` (time is a parameter). Store-normalized input
types (`AppleAppState`, `GoogleAppState`, ...) are defined in [store-adapter.md](store-adapter.md).

## 1. Entities

| Entity | Persisted as | Key fields | Notes |
|---|---|---|---|
| User | `users` | id, email (lowercase, unique), name, role, status, passwordHash?, lastLoginAt | `status: invited -> active <-> disabled`. passwordHash is null until the invite is accepted. `totpSecretEnc` is reserved (ADR-0004). Role is read from this row on every request. |
| Session | `sessions` | id = sha256(token), userId, expiresAt (sliding 7 d), absoluteExpiresAt (30 d), lastSeenAt | Only the opaque token is in the cookie (ADR-0008). `mfaVerifiedAt` is reserved for TOTP. |
| Invite | `invites` | id = sha256(token), userId, createdById, expiresAt (72 h), usedAt | Also the password-reset mechanism. |
| StoreAccount | `store_accounts` | id, store, label, keyIdentity, issuerId?, secretEnc, health | Apple: keyIdentity = Key ID, issuerId = Issuer ID, secret = .p8. Google: keyIdentity = client_email, secret = service-account JSON (ADR-0003). |
| Product | `products` | id, name | Groups 0..1 AppleApp + 0..1 GoogleApp (ADR-0006). |
| AppleApp | `store_apps` row, store='apple' | storeRef = ASC app id, bundleId, name | Picked from `listApps()` of its account. iOS platform only. |
| GoogleApp | `store_apps` row, store='google' | storeRef = packageName, name, managedPublishing | Package typed by hand and verified by `verifyPackage()`. |
| Snapshot | `snapshots` (1 row per store_app) | status, dataFetchedAt, attemptedAt, error, data: StoreSnapshot | Upserted by sync; pages read only this (ADR-0005). |
| Build | inside Snapshot.data | Apple: `AppleBuild`; Google: versionCode (+ label) | Not a table. Builds come from CI (ADR-0006). |
| Channel | inside Snapshot.data | Apple: `AppleBetaGroup`; Google: `PlayTrack` | No create or delete (BRIEF). |
| Release | inside Snapshot.data | Apple: `AppleVersion` (+ phased); Google: `PlayTrackRelease` + `PlayReleaseSummary` | Stage is derived, never stored. |
| AuditEntry | `audit_log` | at, user, action, target ids, params, outcome, error*, progress | Written `pending` before the store call and finalized after (security.md §8). |

`AppleApp` and `GoogleApp` share one table (`store_apps`) with a `store` discriminator. The only
store-specific columns are `bundleId` (Apple) and `managedPublishing` (Google).

### Enums
```ts
type Role = 'admin' | 'member';                      // admin ⊇ member
type UserStatus = 'invited' | 'active' | 'disabled';
type Store = 'apple' | 'google';
type ManagedPublishing = 'unknown' | 'on' | 'off';    // Google only; set to 'on' automatically when APPROVED_NOT_PUBLISHED is seen
type SnapshotStatus = 'ok' | 'error';                 // error keeps the previous data
type AuditOutcome = 'pending' | 'ok' | 'error';
type Bucket = 'live' | 'public_testing' | 'private_testing' | 'pending_review' | 'needs_action' | 'rejected';
type LiveRole = 'current' | 'rolling_out';            // rolling_out = phased (Apple) or staged (Play)
```

## 2. Snapshot entries (the dashboard contract)
```ts
interface SnapshotEntry {
  bucket: Bucket | 'draft';      // 'draft' = in preparation; shown on the product page only, never counted on the dashboard
  key: string;                   // stable: 'asv:<versionId>' | 'build:<buildId>' | 'play:<track>:<maxVersionCode>'
  label: string;                 // "3.2.0 (812)" / "Release 3.3 (330)"
  version: string | null;        // Apple versionString or preReleaseVersion.version; Play release name
  build: string | null;          // Apple build number; Play max(versionCodes)
  rawState: string;              // store state that drove the mapping, e.g. 'IN_REVIEW', 'inProgress/PUBLISHED'
  channel?: string;              // group names (comma separated) or track name
  liveRole?: LiveRole;
  rollout?: { kind: 'phased'; state: 'INACTIVE'|'ACTIVE'|'PAUSED'|'COMPLETE'; day: number|null; pauseDays: number|null }
          | { kind: 'staged'; status: 'inProgress'|'halted'; fraction: number|null };
  hint?: string;                 // user-facing next step, e.g. "Approved, awaiting manual publish in Play Console"
  since?: string | null;         // ISO; createdDate / uploadedDate / submittedDate when known
  refs: { versionId?: string; buildId?: string; submissionId?: string; phasedId?: string;
          track?: string; versionCodes?: string[] };   // deep links to the screen that resolves the entry
}
```
**v2:** the dashboard no longer shows these buckets; it shows one row per channel (§8). Entries, `stage` and the
`attention` count keep their meaning. The deprecated bucket fields (`live`, `publicTesting`, `privateTesting`,
`pendingReview`) of the v1 aggregation were removed from `DashboardCell` once the screens moved to `channels`.

v1 aggregation per product per store (`src/lib/domain/dashboard.ts`): `live[]` (current + rolling_out),
`publicTesting` (newest), `privateTesting` (newest, plus a count of channels), `pendingReview[]`,
`needsAction[]`, `rejected[]`, `attention = needsAction.length + rejected.length`.

## 3. Apple mapping (exact)

Input: `AppleAppState` = versions (iOS, all states, up to 20 newest), builds (PROCESSING and VALID since v2,
unexpired, up to 50 newest) and groups. The state field is `appVersionState`. If it is null, use the deprecated `appStoreState`,
mapping `READY_FOR_SALE` and `PREORDER_READY_FOR_SALE` to `READY_FOR_DISTRIBUTION` and
`PROCESSING_FOR_APP_STORE` to `PROCESSING_FOR_DISTRIBUTION` (equivalence UNCONFIRMED). Other names pass through
unchanged. Versions are sorted by `createdDate` descending (the API does not document an order).

### 3.1 App Store versions
| appVersionState | Bucket | hint |
|---|---|---|
| READY_FOR_DISTRIBUTION (newest) | live, role per §3.2 | — |
| READY_FOR_DISTRIBUTION (older, while the newest is phased ACTIVE/PAUSED) | live, `current` | "Served to users not yet in the phased rollout" |
| READY_FOR_DISTRIBUTION (older, otherwise) | ignored | — |
| REPLACED_WITH_NEW_VERSION | ignored, except as the §3.2 fallback | — |
| WAITING_FOR_REVIEW, IN_REVIEW | pending_review | — |
| WAITING_FOR_EXPORT_COMPLIANCE | pending_review | "Export compliance review" |
| PENDING_APPLE_RELEASE | pending_review | "Held until the matching OS release" |
| PROCESSING_FOR_DISTRIBUTION | pending_review | "Going live (up to 24 h)" |
| READY_FOR_REVIEW | needs_action | "Assembled, not submitted" |
| PENDING_DEVELOPER_RELEASE | needs_action | "Approved: release when ready" |
| ACCEPTED | needs_action | "Partially accepted: another item in the submission was rejected. Resolve or remove it." |
| DEVELOPER_REJECTED | needs_action | "Removed from review by developer" |
| REJECTED, METADATA_REJECTED, INVALID_BINARY | rejected | "Rejected: see Resolution Center in App Store Connect, then resolve in the release wizard" |
| PREPARE_FOR_SUBMISSION | draft | — |
| DEVELOPER_REMOVED_FROM_SALE, REMOVED_FROM_SALE, PENDING_CONTRACT (legacy field only) | needs_action | "Removed from sale" / "Pending contract" |
| anything else or unknown | needs_action | "Unknown state <X>" (new enum values are tolerated) |

Only the newest version per non-live row is emitted.

### 3.2 Phased release on the live version
Take the newest READY_FOR_DISTRIBUTION version V and its `phased`:
- `phased` null, INACTIVE or COMPLETE: V is live `current`, no rollout.
- ACTIVE: V is live `rolling_out` with `rollout.kind='phased'` and day = `currentDayNumber`.
  The previous version (an older READY_FOR_DISTRIBUTION, else the newest REPLACED_WITH_NEW_VERSION) is live
  `current`. Which state Apple reports for it during a phase is UNCONFIRMED; both cases are handled.
- PAUSED: same as ACTIVE **plus** a needs_action entry "Phased release paused (day N)".
- Pause budget: 30 days in total (Apple Help). `totalPauseDuration` is shown raw because its unit is UNCONFIRMED.
- A PENDING_DEVELOPER_RELEASE version with an INACTIVE phased release gets the hint "Phased release armed".

### 3.3 TestFlight builds
Builds considered: `processingState=VALID`, `expired=false`, preReleaseVersion.platform=IOS, newest first by
`uploadedDate`. An "external group" has `isInternal=false` and an "internal group" has `isInternal=true`. A build
is *in an internal group* if `groupIds` contains one, **or** (mitigation, because include behaviour is
UNCONFIRMED) the app has an internal group with `hasAccessToAllBuilds=true` and the build's `internalState` is
READY_FOR_BETA_TESTING or IN_BETA_TESTING.

| Rule (first matching build, newest first) | Bucket |
|---|---|
| in ≥1 external group ∧ externalState ∈ {IN_BETA_TESTING, READY_FOR_BETA_TESTING, BETA_APPROVED} | public_testing (channel = external group names) |
| in ≥1 internal group ∧ internalState ∈ {IN_BETA_TESTING, READY_FOR_BETA_TESTING} | private_testing (channel = internal group names; all-builds groups shown as "Name (all builds)") |
| newest build with externalState ∈ {WAITING_FOR_BETA_REVIEW, IN_BETA_REVIEW} or betaReview.state ∈ {WAITING_FOR_REVIEW, IN_REVIEW} | pending_review ("Beta App Review") |
| newest build with externalState=BETA_REJECTED or betaReview.state=REJECTED, uploaded after the public_testing build | rejected ("Beta App Review rejected") |
| newest build with either state = MISSING_EXPORT_COMPLIANCE | needs_action ("Missing export compliance") |
| newest build in an external group with externalState=READY_FOR_BETA_SUBMISSION, newer than the public_testing build | needs_action ("Ready to submit for beta review") |
| newest build with either state = PROCESSING_EXCEPTION | needs_action ("Processing exception") |
| newest build with either state = IN_EXPORT_COMPLIANCE_REVIEW | pending_review ("Export compliance review") |
| EXPIRED, PROCESSING, NOT_APPLICABLE | ignored |

Only the single newest build per row is emitted, so one stuck old build never floods the dashboard. The
meaning of READY_FOR_BETA_TESTING / BETA_APPROVED / NOT_APPLICABLE is UNCONFIRMED; the raw state is always shown.

## 4. Google Play mapping (exact)

### 4.1 Track classification (`classifyTrack(name)`)
| Track name | Kind | Audience |
|---|---|---|
| `production` | production | live |
| `beta` | open | public_testing |
| `qa` or `internal` (both accepted; which one the API returns is UNCONFIRMED) | internal | private_testing |
| contains `:` (e.g. `wear:production`) | form_factor | ignored in v1 (listed read-only on the product page) |
| any other name (incl. `alpha`, custom) | closed | private_testing |

### 4.2 Release to bucket
Join each `PlayTrackRelease` R with the `PlayReleaseSummary` S of the same track whose `versionCodes`
intersect R's: prefer equal sets, then intersection, then `releaseName == name` (join semantics UNCONFIRMED).
Summaries with no matching R are still classified from S alone (label from `releaseName`). Internal tracks have
no summaries (not fetched). If `releases.list` failed for a track, `reviewStateKnown=false` and only R.status is used.

| S.lifecycle (or R.status if there is no S) | Bucket |
|---|---|
| DRAFT, or R.status=draft | draft |
| NOT_SENT_FOR_REVIEW | needs_action: "Send for review in Play Console" |
| IN_REVIEW | pending_review |
| APPROVED_NOT_PUBLISHED | needs_action: "Approved, awaiting manual publish in Play Console"; sets the app's `managedPublishing='on'` if it was 'unknown' |
| NOT_APPROVED | rejected: "Rejected in review; see Play Console" |
| PUBLISHED (or no S) ∧ R.status=completed | the track's audience bucket; production: live `current` |
| PUBLISHED (or no S) ∧ R.status=inProgress | production: live `rolling_out`, staged rollout with `userFraction`; testing tracks: the audience bucket |
| PUBLISHED (or no S) ∧ R.status=halted | production: live `rolling_out` (status halted) **and** needs_action "Rollout halted"; testing: needs_action "Release halted" |
| UNSPECIFIED or unknown | needs_action "Unknown state <X>" |

Per track only the release with the highest max(versionCode) per bucket is emitted. Production may emit both a
`current` (completed) and a `rolling_out` (inProgress/halted) live entry. If production has only an inProgress
release (first rollout), it is live `rolling_out` with no `current`. `private_testing` emits one entry per
internal or closed track; the dashboard shows the newest plus a count.

Display label: `R.name ?? S.releaseName ?? versionLabels[maxVC] ?? "build <maxVC>"`, always followed by
`(<maxVC>)`. `versionLabels` (versionCode to the last seen release name) is carried forward between snapshots, so
labels survive after a track moves on. versionName is not available from the API.

## 5. Release stages (state machines)

Stages are *derived* from the latest snapshot (dashboard) or from a fresh read (wizard, and again inside the
service before every mutation). `allowedActions(state)` gates buttons in the UI **and** is re-checked in the
service before any store call. The wizards store no state of their own: leaving and coming back always resumes
from the store's state.

### 5.1 Apple (iOS)
Apple has two independent derived values, because a phased rollout of the live version can run while the next
version is being prepared:
- `pending`: the stage of the newest version that is neither live (READY_FOR_DISTRIBUTION) nor
  REPLACED_WITH_NEW_VERSION, combined with the app's open review submission from the release context (states
  READY_FOR_REVIEW, WAITING_FOR_REVIEW, IN_REVIEW, UNRESOLVED_ISSUES, CANCELING, COMPLETING).
- `rollout`: the phased state of the live version (§3.2), or null.

```
 (no pending) ─createVersion─▶ draft ─submit─▶ in_review ─approve─▶ awaiting_release ─release─▶ releasing ─▶ (live)
                                 ▲  │             │   │ (AFTER_APPROVAL) ─────────────────────▶ releasing
                                 │  └─submit fails┘   └─reject─▶ unresolved ─resolveAndResubmit─▶ in_review
                                 │   (ready_for_review)               │ └─removeItem (all rejected removed)─▶ awaiting_release / releasing
                                 └── settling ◀── cancelReview ◀──────┘
 rollout: ACTIVE ⇄ PAUSED ─completePhased─▶ COMPLETE
```
| `pending` stage | Condition | Allowed actions |
|---|---|---|
| settling (checked first) | the open submission is CANCELING or COMPLETING. During a cancel the version can still read WAITING_FOR_REVIEW or already read as a draft, and a new submit would collide with it | none (wait, Refresh; the adapter also refuses submit while settling) |
| none | no such version | createVersion (via saveDraft) |
| draft | PREPARE_FOR_SUBMISSION or DEVELOPER_REJECTED; or REJECTED / METADATA_REJECTED / INVALID_BINARY with **no** open submission (state UNCONFIRMED after a cancel) | saveDraft (version string, release type, build, whatsNew, phased on/off), submitForReview (needs a build) |
| ready_for_review | READY_FOR_REVIEW, or a READY_FOR_REVIEW draft submission already holds this version (a submit that failed between adding the item and `submitted:true`) | saveDraft, submitForReview (reuses the draft submission and skips the existing item) |
| in_review | WAITING_FOR_REVIEW, IN_REVIEW, WAITING_FOR_EXPORT_COMPLIANCE; or REJECTED / METADATA_REJECTED / INVALID_BINARY still held by a WAITING_FOR_REVIEW / IN_REVIEW submission (the version state lags a resolveAndResubmit) | cancelReview |
| unresolved | open submission in UNRESOLVED_ISSUES; the version is REJECTED / METADATA_REJECTED / INVALID_BINARY, or ACCEPTED (partially accepted: another item was rejected) | saveDraft (edit the rejected version; Apple allows one edit before resubmission), resolveAndResubmit (marks REJECTED items `resolved`, then `submitted:true`), removeSubmissionItem (one REJECTED item; removing every rejected item completes the submission), cancelReview (may be refused for this state: UNCONFIRMED) |
| awaiting_release | PENDING_DEVELOPER_RELEASE | releaseVersion (irreversible), enablePhased (Apple Help allows it here; API UNCONFIRMED), disablePhased (only while INACTIVE) |
| releasing | PENDING_APPLE_RELEASE, PROCESSING_FOR_DISTRIBUTION | none (wait) |

| `rollout` | Allowed actions |
|---|---|
| ACTIVE | pausePhased, completePhased |
| PAUSED | resumePhased, completePhased |
| null / INACTIVE / COMPLETE | none |

Rules:
- The phased PATCH is sent only while the version is READY_FOR_DISTRIBUTION (research: 409 before release).
  Disabling phased release is a DELETE, sent only while `INACTIVE`. The phased POST sends **no attributes**
  (research: the state is always INACTIVE).
- `releaseType` is always sent explicitly on create. The UI default is MANUAL, so the release step stays ours.
- `planAppleDraft(context, desired)` (pure) turns the wizard form into the minimal ordered step list: reuse the
  editable version or `createVersion`; `updateVersion` only for changed fields; `setVersionBuild` if the build
  differs; `setWhatsNew` if the text differs in any locale (disabled on an app's first version, i.e. when no
  version was ever READY_FOR_DISTRIBUTION or REPLACED_WITH_NEW_VERSION). The form also sends the text it was
  prefilled with (`whatsNewPrefill`, one locale's existing note); when the submitted text equals it (line breaks
  normalized), the field was not edited and `setWhatsNew` is planned only if no locale holds a different non-empty
  note, so an unedited prefill fills blank locales but never overwrites localized notes; `enablePhasedRelease` /
  `disablePhasedRelease` (the latter only while INACTIVE). Re-running it after a partial failure is safe because
  each step is computed from a fresh read.

### 5.2 Google (`PlayReleaseStage`, production track)
"Pending" = the highest-versionCode production release that is not yet fully live.

| Stage | Condition | Allowed actions |
|---|---|---|
| idle / live | no pending release; live = completed | startRelease |
| draft | pending is DRAFT / status=draft (for example left in Play Console) | startRelease (supersedes the draft; the confirmation lists it) |
| in_review | any production release IN_REVIEW | none. Message: "Changes already in review: wait, or cancel the review in Play Console" (ADR-0013: every commit uses ERROR_IF_IN_REVIEW, no in-app cancel) |
| not_sent | NOT_SENT_FOR_REVIEW | none (Play Console link) |
| approved_unpublished | APPROVED_NOT_PUBLISHED | none ("Awaiting manual publish in Play Console", Console link) |
| rejected | NOT_APPROVED | startRelease (supersedes the rejected release) |
| rolling_out | PUBLISHED ∧ inProgress | setFraction (increase only), halt, complete, startRelease (supersede, typed confirmation) |
| halted, fraction kept | PUBLISHED ∧ halted ∧ `userFraction` set (a halted staged rollout) | resume (inProgress + fraction), complete, startRelease (hotfix supersede, typed confirmation) |
| halted, no fraction | PUBLISHED ∧ halted ∧ no `userFraction` (probably a `completed` release halted in Play Console, which Play resumes only to `completed`: research halt section) | complete (labelled "Resume to 100 %"), startRelease (hotfix supersede, typed confirmation) |

Rules:
- There is no Google "release after approval" API. With managed publishing the last step happens in Play Console.
- Staged rollout and halt are offered only on production. Halt is offered only for `inProgress` releases.
  Halting a `completed` release needs a fallback release and is not offered in v1. The fraction test that splits
  the two halted rows is UNCONFIRMED (live probe); a refused resume shows Play's detail verbatim.
- Supersede is explicit: `planTrackUpdate` returns the releases it drops (`superseded`), the confirmation dialog
  lists them ("Replaces 3.3.0 (330), halted at 20 %"), and the user must type the package name. Every start
  drops the pending draft / inProgress / halted / rejected release. A staged start keeps the live `completed`
  release (it serves everyone outside the fraction); a full start sends only the new `completed` release, so the
  old one retires (`retired`, listed as "Replaces live X"; store-adapter.md §2.2). How Play treats the dropped release is UNCONFIRMED; it is closed by the live probe.
- A commit fails with `CHANGES_ALREADY_IN_REVIEW` whenever *any* change of the app is in review, including
  listing changes made in the Console. The UI then shows the same in_review message; nothing is retried.

### 5.3 TestFlight action guards (`allowedBuildActions(build, group)`)
- addBuildToGroup: build VALID, not expired; group `hasAccessToAllBuilds=false`; not (`audience=INTERNAL_ONLY` ∧ external group).
- removeBuildFromGroup: build is in the group; group `hasAccessToAllBuilds=false`.
- submitBetaReview: build in ≥1 external group ∧ externalState=READY_FOR_BETA_SUBMISSION ∧ the precheck has no blockers.
- declareEncryption: either state = MISSING_EXPORT_COMPLIANCE (explicit user click, never automatic).
- addTester / removeTester: any group. Internal groups accept only App Store Connect users: before addTester to
  an internal group the service calls `findAscUser(email)` and refuses (guard) when it returns null; on a
  `permission` error it skips the check and relies on the mapped 409 (research gap fill b).

### 5.4 Promote to a testing track (`allowedPromote(track, versionCode)`)
Target kind ∈ {internal, closed, open}; versionCode ∈ the build candidates (track releases ∪ bundles); production
is reachable only through the release wizard. Commits use ERROR_IF_IN_REVIEW like every other commit.

## 6. As built (WP8 reconciliation, 2026-10-13)
- Entry keys are unique per snapshot: when one store object drives two entries, the second key gets a
  `:<bucket>` suffix (e.g. `play:production:199` live and `play:production:199:needs_action` for a halted
  rollout; `asv:<id>:needs_action` for a paused phased release; `build:<id>:private_testing`).
- A PENDING_DEVELOPER_RELEASE version with an INACTIVE phased release has the combined hint "Approved: release
  when ready. Phased release armed". The fallback live entry under an ACTIVE/PAUSED phased release has the hint
  "Served to users not yet in the phased rollout" (whether the fallback is READY_FOR_DISTRIBUTION or REPLACED).
- Apple `pending`: an UNRESOLVED_ISSUES submission holding the version gives `unresolved` whatever the version
  state; ACCEPTED without submission data gives `unresolved`. `pending: null` = a state the table does not cover
  (legacy removed-from-sale, unknown enum value); no action is offered.
- `allowedAppleActions(detail)` takes the full stage detail: submit needs `version.build`, enable-phased needs no
  phased release, disable-phased needs phased INACTIVE. `allowedBuildActions(build, group|null, { groups,
  precheckBlockers? })` needs every group (external membership); adding a build to a group it is already in is
  refused.
- Google: releases in an unknown state (UNSPECIFIED lifecycle) never count as pending; a PUBLISHED summary with
  no track release is treated as completed. `ClassifyContext` is `{ app: { id }, now, durationMs?, prev? }`.
- Deep links from dashboard chips (`refs`): Apple versionId / submissionId / phasedId → `/release/apple`,
  buildId → `/apple#build-<id>`; Google production → `/release/google`, other tracks → `/google`.

## 7. Usage stats (v1.1, 2026-10-13; [stats.md](stats.md) §1, §4)
- **AppStats** (one per store app): two metrics. Apple: *Downloads (30d)* = first-time downloads over 30 complete
  UTC days (window ends at `min(todayUTC−2, maxPD−2, newest date)`), *Avg. daily active devices (30d)* = mean of
  the daily Unique Devices sums over the dates present (window ends `−5`). Google: *Installs (30d)* = Σ Daily User
  Installs over the last 30 dates (PT), *Active devices (30d)* = Installs on active devices on the newest date,
  overview file only. Apple and Google are never totalled.
- **Reasons → status** (`labels.ts` `REASON_STATUS`): pending = not_run, collecting, no_files; needs_setup =
  admin_required, reporting_role_required, bucket_missing, bucket_forbidden, bucket_not_found; error =
  report_not_found, format, store_error, no_data_after_72h, stale; ok (that metric is n/a by design) =
  below_threshold, country_only. The app's status is the most severe metric (needs_setup > error > pending > ok);
  one metric in error keeps the other's value.
- **Stale** is derived on render only (`present.ts statsView`): `computedAt` older than 7 days turns null, ok and
  pending reasons into `stale`, keeping the values.
- Pure modules in `src/lib/domain/stats/` (dates, decode, delimited, apple-reports, play-installs, aggregate,
  status, labels, present) take time as a parameter; a grep guard forbids `Date.now`/`new Date()` there.
- **SystemActor** (`domain/types.ts`): the scheduler as an audit actor (`userId null`, email
  `system (scheduler)`), used only for the ADR-0019 setup call.

## 8. v2 rework (2026-12-06; [v2-rework.md](v2-rework.md) §3, ADR-0024, ADR-0026)

Terms: a **channel** is production, one TestFlight beta group or one Play track. A **store user** is a user of
the App Store Connect team or of the Play Console developer account; a **tool user** is a login of this app.

### 8.1 Channel model (`channels.ts`, schema 2)
```ts
type ChannelState = 'available' | 'in_review' | 'waiting_for_review' | 'rejected' | 'rolling_out' | 'halted'
                  | 'approved' | 'processing' | 'needs_action' | 'empty';
interface ChannelSlot { version; build; state; rawState; rollout?; hint?; since?; quiet?: true; refs }
interface ChannelRow { key; store; kind; name; state; current: ChannelSlot | null; next: ChannelSlot | null;
                       groupId?; track?; publicLink?; allBuilds? }
```
`StoreSnapshot.channels` is optional (`SNAPSHOT_SCHEMA = 2`; readers use `snapshot.channels ?? []`). Labels and
tones: Available green, In review blue, Waiting for review blue, Rejected red, Rolling out blue, Halted amber,
Approved amber, Processing gray, Needs action amber, Empty gray. A plain draft is a slot with `quiet: true`: shown
gray as "Draft", not counted as attention. `PENDING_DEVELOPER_RELEASE` is `approved` in the row and stays a
`needs_action` entry. Invariant (tested in `dashboard.test.ts`): every slot in state `rejected`, or `needs_action`
without `quiet`, belongs to a cell with `attention > 0`.

Row selection (every channel): order the items newest first; `L` = the newest item that is `available`,
`rolling_out` or `halted`. (1) `L` is rolling out or halted and an older `available` item exists: `current` = the
newest older `available` item, `next` = `L`. (2) Otherwise `current = L`, `next` = the newest item newer than `L`
in another state. (3) No `L`: `current` = the newest item. (4) No items: `current = null`, state `empty`. The row
state is `next.state` when `next` is rolling out or halted, else `current.state`.

Rows: Apple = `Production`, then internal groups by name, then external groups by name. Google = `production`,
the internal track (two rows when the API returns both `internal` and `qa`), every closed track by name, `beta`
only when it has a release or summary; form-factor tracks (names with `:`) never. Items: Apple production = live,
pending and, during an ACTIVE/PAUSED phased release, the previous version; a TestFlight group = unexpired
PROCESSING/VALID builds in the group (or all builds for an internal all-builds group); a Play track = joined
releases and summaries.

### 8.2 State mapping (anything not listed is `needs_action`, hint `Unknown state <raw>`)
Apple production: READY_FOR_DISTRIBUTION is `available` (phased ACTIVE `rolling_out`, PAUSED `halted`);
WAITING_FOR_REVIEW `waiting_for_review`; IN_REVIEW and WAITING_FOR_EXPORT_COMPLIANCE `in_review`;
PENDING_DEVELOPER_RELEASE and PENDING_APPLE_RELEASE `approved`; PROCESSING_FOR_DISTRIBUTION `processing`;
REJECTED, METADATA_REJECTED, INVALID_BINARY `rejected`; READY_FOR_REVIEW, DEVELOPER_REJECTED, ACCEPTED, the
removed-from-sale states and PENDING_CONTRACT `needs_action`; PREPARE_FOR_SUBMISSION with a build `needs_action`
and `quiet` ("Draft").

TestFlight build in a group: external groups read `externalState`, internal groups `internalState`. For an
external group whose `externalState` is null or READY_FOR_BETA_SUBMISSION, `betaReview.state` decides
(`effectiveExternalState`). First match: an expired build `needs_action` "Expired" (only the group page lists
one, with the badge "Expired"; the rows filter expired builds out); PROCESSING `processing`; IN_BETA_TESTING, READY_FOR_BETA_TESTING (and
BETA_APPROVED external) `available`; WAITING_FOR_BETA_REVIEW `waiting_for_review`; IN_BETA_REVIEW and
IN_EXPORT_COMPLIANCE_REVIEW `in_review`; BETA_REJECTED `rejected`; READY_FOR_BETA_SUBMISSION,
MISSING_EXPORT_COMPLIANCE, PROCESSING_EXCEPTION and a null state `needs_action` with a hint.

Play release (`playPhase`): completed `available`; inProgress `rolling_out`; halted `halted`; in review
`in_review`; approved-unpublished `approved`; not approved `rejected`; not sent `needs_action`; draft
`needs_action` and `quiet`; unknown `needs_action`. Google never yields `waiting_for_review` or `processing`.

### 8.3 Build usage and guards (`build-usage.ts`; ADR-0024)
- `BuildListState`: processing, valid, invalid, failed, expired (expired wins).
- `versionRole(state)` fails closed: live = READY_FOR_DISTRIBUTION and the removed-from-sale states; in_review =
  WAITING_FOR_REVIEW, IN_REVIEW, WAITING_FOR_EXPORT_COMPLIANCE, READY_FOR_REVIEW, the three rejected states and
  ACCEPTED; approved = PENDING_DEVELOPER_RELEASE, PENDING_APPLE_RELEASE, PROCESSING_FOR_DISTRIBUTION; editable =
  PREPARE_FOR_SUBMISSION, DEVELOPER_REJECTED; past = REPLACED_WITH_NEW_VERSION; anything else unknown.
- `protectedBuilds(versions)` is a second, independent source (the versions of `getReleaseContext`): the builds
  of live, in-review, approved and unknown-state versions, and of the previous version during a phased release.
  A build is protected when **either** source says so.
- `allowedExpire`, first match: already expired; not processed (only VALID builds can be expired); protected;
  live version; version in review or approved; unknown version state; a use as `beta_review` (Beta App Review
  blocks). Otherwise allowed, with one `confirmReasons` line per group use and per editable version. A build with
  confirm reasons is expired only when its id is in the request's `confirmInUseIds`.
- Not detected: builds assigned to individual testers (not through a group); the dialog says "Testers lose access
  to these builds".
- `playBuildRows`: bundles and APKs with the tracks that carry them; Play has no upload date.

### 8.4 One-step send and channel guards (`release-stage.ts`, `play-candidates.ts`)
- Apple: `sendToReviewRefusal(stage)`; `appleSendEligibility(build, versions)` (expired, processing, invalid,
  internal-only, no marketing version, used by another version, version already used). The version string is
  always the build's marketing version. `allowedAppleActions` keeps `saveDraft` and `submitForReview`.
- Google: `playSendEligibility` (not newer than the live release; already rolling out).
- Channels: `groupSendRefusal` (external-group refusals; one build per version in Beta App Review),
  `needsBetaReview` (external group and READY_FOR_BETA_SUBMISSION and no review in flight), `publicLinkRefusal`
  (internal groups have no link; limit 1 to 10,000). `TestFlightBuildAction` has no `addTester` / `removeTester`.

### 8.5 Store-user rules (`store-users.ts`; ADR-0025)
- Apple: `APPLE_ASSIGNABLE_ROLES` (all but ACCOUNT_HOLDER), `APPLE_LIMITABLE_ROLES` (APP_MANAGER, DEVELOPER,
  MARKETING, SALES, CUSTOMER_SUPPORT). `appleUserRefusal` blocks the Account Holder. `appleRolesRefusal` refuses
  empty or unassignable roles, limited app access with any role outside the limitable list, with provisioning, or
  with an empty app list.
- Google: `PLAY_DEVELOPER_PERMISSIONS` and `PLAY_APP_PERMISSIONS` (copied from the discovery document, asserted
  against a fixture; deprecated values shown, never newly ticked; unknown values preserved).
  `playUserRefusal` blocks `partial` users (the owner) and the tool's own service account: remove, dropping
  `CAN_MANAGE_PERMISSIONS_GLOBAL`, and every grant operation ("This would lock the tool out").
- Apple self-lockout: the Account Holder is blocked and always keeps admin rights, so no last-Admin guard exists.
  The tool cannot tell which team user owns an individual key, so it warns in the dialogs and requires a team key.
- `STORE_USER_SETUP[store]` holds the setup-hint text for a 403 (security.md §16).

### 8.6 Reclassify compatibility (ADR-0012)
`reclassify` maps stored groups to carry the three public-link fields with defaults (`null`, `false`, `null`)
before classifying; a schema-1 row gains `channels` on boot. `isGroup` stays tolerant. The link fields become real
on the next sync.
