# Version state mapping and sync algorithm

Researched 2026-10-12. Primary sources only. Items not confirmed by a primary source are marked **UNCONFIRMED**.

Sources used (all primary):
- App Store Connect OpenAPI spec 4.5.1 (downloaded 2026-10-12): https://developer.apple.com/sample-code/app-store-connect/app-store-connect-openapi-specification.zip . Every enum, filter, `fields[]`, `include`, `limit` below was read from this file.
- Apple docs JSON behind developer.apple.com/documentation/appstoreconnectapi (rate limits, JWT, endpoint pages).
- App Store Connect Help: https://developer.apple.com/help/app-store-connect/reference/app-and-submission-statuses , https://developer.apple.com/help/app-store-connect/reference/app-uploads/app-build-statuses , https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview
- Play Developer API v3 discovery document (revision 20261012): https://androidpublisher.googleapis.com/$discovery/rest?version=v3 , plus reference pages under https://developers.google.com/android-publisher/api-ref/rest/v3/ , guides https://developers.google.com/android-publisher/tracks , /edits , /quotas .

Note: Apple's API reference gives NO prose for enum values (the doc pages for `AppVersionState` etc. list names with empty descriptions). Semantics below come from the App Store Connect Help pages (cited) or are inferred from names and flagged.

---

## 1. Headline findings

1. **Google Play DOES expose review state.** `GET .../applications/{packageName}/tracks/{track}/releases` returns `releaseLifecycleState` (DRAFT, NOT_SENT_FOR_REVIEW, IN_REVIEW, APPROVED_NOT_PUBLISHED, NOT_APPROVED, PUBLISHED). The "no review state in the API" assumption is wrong. See 4.3. Doc page last updated 2026-03-17.
2. **Play `versionName` is not available** from bundles/apks/tracks. Only `versionCode` is. Best effort name = `TrackRelease.name` (defaults to APK versionName, else date, can be anything). See 4.4.
3. **Play read needs an edit** (`edits.insert` -> `edits.tracks.list` -> `edits.delete`), and inserting an edit invalidates the same user's other open edit. Sync must be serialised against release actions per Play account. See 4.5.
4. **Apple `appStoreState` is deprecated**; use `appVersionState`. Apple's `AppVersionState` has no REMOVED_FROM_SALE value (only the deprecated enum does).
5. **Apple marketing version of a TestFlight build lives on `preReleaseVersion.version`; `build.version` is the build number.** Both come in one call via `include=preReleaseVersion`.
6. Play docs say the internal track is named `"qa"`; real-world tooling commonly uses `"internal"`. **UNCONFIRMED which string the API returns**; discover from `tracks.list` and accept both.

---

## 2. Auth and limits (needed for call-budget maths)

### Apple
- Base `https://api.appstoreconnect.apple.com`. Header `Authorization: Bearer <JWT>`.
- JWT: header `alg=ES256`, `kid=<Key ID>`, `typ=JWT`; payload `iss=<Issuer ID>`, `iat`, `exp`, `aud="appstoreconnect-v1"`; optional `scope` array of `"GET /v1/apps?filter[platform]=IOS"` strings. Lifetime (`exp - iat`) must be <= 20 min for most requests. Individual keys use `sub` instead of `iss`. Source: https://developer.apple.com/documentation/appstoreconnectapi/generating-tokens-for-api-requests
- Rate limit: per API key, rolling hour. Every response carries header `X-Rate-Limit: user-hour-lim:3500;user-hour-rem:500;` (doc example; "actual limits can vary"). Exceeding returns HTTP 429 `RATE_LIMIT_EXCEEDED`. Source: https://developer.apple.com/documentation/appstoreconnectapi/identifying-rate-limits
- Pagination: JSON:API. `limit` max **200** on every list endpoint used here; response `links.next` (full URL), `meta.paging.{total,limit,nextCursor}`. Included-resource limits: `limit[betaGroups]` on `/v1/builds` max **50**.

### Google
- Base `https://androidpublisher.googleapis.com`. OAuth2 service account, scope `https://www.googleapis.com/auth/androidpublisher`.
- Quota: "default quota is 3000 queries per minute for each bucket"; one shared bucket for all Publishing APIs (edits, tracks, releases). No per-day figure given. Source: https://developers.google.com/android-publisher/quotas
- Service account must be invited in Play Console with app access; permissions not re-verified here (**UNCONFIRMED** minimal permission set for read-only).

---

## 3. Apple: deriving the dashboard facts

### 3.1 Enums (from OpenAPI 4.5.1)

`AppVersionState` (current; used on `appStoreVersions.attributes.appVersionState` and filter `filter[appVersionState]`):
`ACCEPTED, DEVELOPER_REJECTED, IN_REVIEW, INVALID_BINARY, METADATA_REJECTED, PENDING_APPLE_RELEASE, PENDING_DEVELOPER_RELEASE, PREPARE_FOR_SUBMISSION, PROCESSING_FOR_DISTRIBUTION, READY_FOR_DISTRIBUTION, READY_FOR_REVIEW, REJECTED, REPLACED_WITH_NEW_VERSION, WAITING_FOR_EXPORT_COMPLIANCE, WAITING_FOR_REVIEW`

`AppStoreVersionState` (DEPRECATED, attribute `appStoreState`; doc says "Use AppVersionState instead"):
`ACCEPTED, DEVELOPER_REMOVED_FROM_SALE, DEVELOPER_REJECTED, IN_REVIEW, INVALID_BINARY, METADATA_REJECTED, PENDING_APPLE_RELEASE, PENDING_CONTRACT, PENDING_DEVELOPER_RELEASE, PREPARE_FOR_SUBMISSION, PREORDER_READY_FOR_SALE, PROCESSING_FOR_APP_STORE, READY_FOR_REVIEW, READY_FOR_SALE, REJECTED, REMOVED_FROM_SALE, WAITING_FOR_EXPORT_COMPLIANCE, WAITING_FOR_REVIEW, REPLACED_WITH_NEW_VERSION, NOT_APPLICABLE`
Legacy to current equivalence (inferred by name, **UNCONFIRMED** by Apple): READY_FOR_SALE = READY_FOR_DISTRIBUTION; PROCESSING_FOR_APP_STORE = PROCESSING_FOR_DISTRIBUTION.

Other `appStoreVersions` attributes: `platform` (IOS, MAC_OS, TV_OS, VISION_OS), `versionString`, `copyright`, `reviewType` (APP_STORE, NOTARIZATION), `releaseType` (MANUAL, AFTER_APPROVAL, SCHEDULED), `earliestReleaseDate`, `downloadable`, `createdDate`. Relationships: `app, appStoreVersionLocalizations, build, appStoreVersionPhasedRelease, appStoreVersionSubmission, appStoreReviewDetail, ...`.

`PhasedReleaseState`: `INACTIVE, ACTIVE, PAUSED, COMPLETE`. `appStoreVersionPhasedReleases` attributes: `phasedReleaseState, startDate, totalPauseDuration, currentDayNumber`.

`ReviewSubmission.state`: `READY_FOR_REVIEW, WAITING_FOR_REVIEW, IN_REVIEW, UNRESOLVED_ISSUES, CANCELING, COMPLETING, COMPLETE`. Endpoint `GET /v1/apps/{id}/reviewSubmissions` (filter[state], filter[platform], include `items,appStoreVersionForReview`).

TestFlight enums:
- `BuildBetaDetail.externalBuildState` (`ExternalBetaState`): `PROCESSING, PROCESSING_EXCEPTION, MISSING_EXPORT_COMPLIANCE, READY_FOR_BETA_TESTING, IN_BETA_TESTING, EXPIRED, READY_FOR_BETA_SUBMISSION, IN_EXPORT_COMPLIANCE_REVIEW, WAITING_FOR_BETA_REVIEW, IN_BETA_REVIEW, BETA_REJECTED, BETA_APPROVED, NOT_APPLICABLE`
- `BuildBetaDetail.internalBuildState` (`InternalBetaState`): `PROCESSING, PROCESSING_EXCEPTION, MISSING_EXPORT_COMPLIANCE, READY_FOR_BETA_TESTING, IN_BETA_TESTING, EXPIRED, IN_EXPORT_COMPLIANCE_REVIEW`
- `BetaAppReviewSubmission.betaReviewState` (`BetaReviewState`): `WAITING_FOR_REVIEW, IN_REVIEW, REJECTED, APPROVED`
- `Build.processingState`: `PROCESSING, FAILED, INVALID, VALID`. `Build.buildAudienceType`: `INTERNAL_ONLY, APP_STORE_ELIGIBLE`.
- `BuildBetaDetail` other attribute: `autoNotifyEnabled`.
- `BetaGroup` attributes: `name, createdDate, isInternalGroup, hasAccessToAllBuilds, publicLinkEnabled, publicLinkId, publicLinkLimitEnabled, publicLinkLimit, publicLink, feedbackEnabled, iosBuildsAvailableForAppleSiliconMac, iosBuildsAvailableForAppleVision`.
- `Build` attributes: `version` (build number), `uploadedDate, expirationDate, expired, minOsVersion, processingState, buildAudienceType, usesNonExemptEncryption`; relationships `preReleaseVersion, betaGroups, buildBetaDetail, betaAppReviewSubmission, appStoreVersion, app, ...`. `PrereleaseVersion` attributes: `version` (marketing version string), `platform`.

### 3.2 Meaning of states (Apple Help, verbatim where quoted)

From https://developer.apple.com/help/app-store-connect/reference/app-and-submission-statuses :
- PREPARE_FOR_SUBMISSION: app record exists, "still preparing information".
- READY_FOR_REVIEW: "entered all required metadata ... indicated intent to submit ... but haven't submitted it yet."
- WAITING_FOR_REVIEW: "Apple received your submission, but hasn't started the review."
- IN_REVIEW: "App Review is reviewing your app."
- ACCEPTED: "accepted, but one or more items in your submission were rejected" (partial acceptance of a multi-item submission).
- PENDING_DEVELOPER_RELEASE: "accepted, but you still need to release it".
- PENDING_APPLE_RELEASE: Apple holds the version until the matching OS version ships.
- PROCESSING_FOR_DISTRIBUTION: "will be ready for distribution within 24 hours".
- READY_FOR_DISTRIBUTION: "accepted and is ready for distribution ... agreements must be in effect".
- REJECTED, METADATA_REJECTED, DEVELOPER_REJECTED ("You removed your app from review"), INVALID_BINARY, WAITING_FOR_EXPORT_COMPLIANCE ("CCATS file in export compliance review").
- REPLACED_WITH_NEW_VERSION, and legacy REMOVED_FROM_SALE: not described on the Help page (**UNCONFIRMED**; REPLACED_WITH_NEW_VERSION is the superseded former live version by name).
- **Caveat:** Help does not say READY_FOR_DISTRIBUTION == live. Store availability (country-level "Available") is a separate concept (`appAvailabilityV2`, not fetched). Treat READY_FOR_DISTRIBUTION as live; it can in theory be not live if agreements lapsed or the app was pulled from sale. Optional verification: `GET /v1/apps/{id}/appAvailabilityV2` (**UNCONFIRMED** shape; not researched, out of scope for v1).

### 3.3 Classification rules (per app, per platform; v1 uses IOS only by default, `filter[platform]=IOS`)

Input: all `appStoreVersions` of the app (usually a handful; limit 200 is plenty). Order is NOT guaranteed: the endpoint has no `sort` parameter in the spec, so sort client-side by `createdDate` desc.

| Dashboard fact | Rule |
|---|---|
| LIVE | version with `appVersionState = READY_FOR_DISTRIBUTION`. If more than one (should not happen per platform), take newest `createdDate`. Attach phased release info (`appStoreVersionPhasedRelease.phasedReleaseState/currentDayNumber`): ACTIVE/PAUSED means it is still rolling out; older READY_FOR_DISTRIBUTION is replaced to REPLACED_WITH_NEW_VERSION only once superseded (**UNCONFIRMED** which version is "live" for users on day N of a phased release; Apple serves old to remaining users). |
| PENDING REVIEW | `appVersionState in {WAITING_FOR_REVIEW, IN_REVIEW}` -> "in review". Show as "awaiting your action": `READY_FOR_REVIEW` (not yet submitted), `PENDING_DEVELOPER_RELEASE` (approved, manual release), `PENDING_APPLE_RELEASE`, `PROCESSING_FOR_DISTRIBUTION` (about to go live), `WAITING_FOR_EXPORT_COMPLIANCE`, `ACCEPTED` (partial). |
| REJECTED / blocked | `REJECTED, METADATA_REJECTED, INVALID_BINARY, DEVELOPER_REJECTED`. |
| IN PREPARATION | `PREPARE_FOR_SUBMISSION`. |
| ignore | `REPLACED_WITH_NEW_VERSION`. |

Suggested UI grouping of `pendingReview[]`: `inReview` (WAITING_FOR_REVIEW, IN_REVIEW), `needsAction` (READY_FOR_REVIEW, PENDING_DEVELOPER_RELEASE, REJECTED family, INVALID_BINARY, ACCEPTED), `releasing` (PENDING_APPLE_RELEASE, PROCESSING_FOR_DISTRIBUTION). Keep the raw `appVersionState` in the snapshot so the UI can re-map without a resync.

### 3.4 TestFlight: "public" vs "private" testing

Definitions (project decision, aligned to brief): **public testing = external groups** (`betaGroups.isInternalGroup=false`, includes groups with `publicLinkEnabled=true`); **private testing = internal groups** (`isInternalGroup=true`). Internal = up to 100 App Store Connect users; external = up to 10,000 testers; builds expire after 90 days; the first build added to an external group goes to Beta App Review (Help: testflight-overview).

Per-app data comes from one query on builds (see 5.1). For each returned build (VALID, `expired=false`), we have: `version` (build number), `uploadedDate`, `preReleaseVersion.version` (marketing version), `betaGroups[]` (with `isInternalGroup`, `name`, `publicLinkEnabled`), `buildBetaDetail.{internalBuildState,externalBuildState}`, optionally `betaAppReviewSubmission.betaReviewState`.

Rules:
- **PUBLIC TESTING version** = the newest build (by `uploadedDate`) that belongs to >=1 external group AND `externalBuildState in {IN_BETA_TESTING, READY_FOR_BETA_TESTING, BETA_APPROVED}`. Report the external groups it is in.
- **PUBLIC pending beta review** = newest build in an external group with `externalBuildState in {WAITING_FOR_BETA_REVIEW, IN_BETA_REVIEW}` (equivalently `betaReviewState in {WAITING_FOR_REVIEW, IN_REVIEW}`). Show under "pending review". `BETA_REJECTED` / `betaReviewState=REJECTED`: show as rejected.
- **PRIVATE TESTING version** = the newest build that belongs to >=1 internal group AND `internalBuildState in {IN_BETA_TESTING, READY_FOR_BETA_TESTING}`.
- `EXPIRED`, `PROCESSING*`, `MISSING_EXPORT_COMPLIANCE`, `IN_EXPORT_COMPLIANCE_REVIEW`: not testable; surface as warnings on the newest build ("needs export compliance").
- Different groups may carry different builds. Dashboard shows the single newest per audience, with group list expandable. Newest by `uploadedDate` (marketing version ordering is ambiguous across train versions).
- Semantics of `READY_FOR_BETA_TESTING` vs `IN_BETA_TESTING`, `BETA_APPROVED`, `NOT_APPLICABLE`, `READY_FOR_BETA_SUBMISSION`: Apple's API reference gives no descriptions. Help build statuses (https://developer.apple.com/help/app-store-connect/reference/app-uploads/app-build-statuses) define UI statuses "Ready to Submit" (internal OK, can be submitted for external), "Waiting for Review", "In Beta Review" (external blocked until approved), "Ready to Test" (testable, no testers yet), "Testing" (at least one tester/group testing), "Expired" (90 days). Mapping enum->UI name (READY_FOR_BETA_SUBMISSION = Ready to Submit, READY_FOR_BETA_TESTING = Ready to Test, IN_BETA_TESTING = Testing) is **UNCONFIRMED** (inferred).
- **UNCONFIRMED:** whether an internal group with `hasAccessToAllBuilds=true` lists all builds in `build.relationships.betaGroups` (include) and in `GET /v1/betaGroups/{id}/builds`. Mitigation: if a build has no internal group via include but `internalBuildState in {READY_FOR_BETA_TESTING, IN_BETA_TESTING}` and the app has an internal group with `hasAccessToAllBuilds=true`, count it as private testing. Verify with live credentials before trusting.
- **UNCONFIRMED:** whether `buildBetaDetail.externalBuildState=IN_BETA_TESTING` can be true without membership of an external group (individual testers). Group membership is therefore required in the rule above.

Alternative that avoids `include=betaGroups` (more calls, more certain): `GET /v1/apps/{id}/betaGroups?limit=200` then per group `GET /v1/betaGroups/{id}/builds?limit=200&sort not supported`. Cost 1 + G calls. Spec shows no `sort` on `/v1/betaGroups/{id}/builds`; sort client-side. Use only as fallback.

---

## 4. Google Play: deriving the dashboard facts

### 4.1 Track names
(https://developers.google.com/android-publisher/tracks)
| Console concept | API `track` |
|---|---|
| Production | `production` |
| Open testing | `beta` |
| Closed testing (default) | `alpha` |
| Closed testing (custom) | custom name chosen in Console |
| Internal testing | documented `qa`; commonly `internal` (**UNCONFIRMED** which) |
| Form-factor tracks | `<prefix>:<name>`, prefixes `automotive, wear, tv, android_xr, google_play_games_pc`, e.g. `wear:production` |
Discovery: tracks are discovered via `edits.tracks.list` ("All tracks (including tracks with no releases)"). Classify: `production` -> production; `beta` -> open; `qa`|`internal` -> internal; any other name without prefix -> closed. Form-factor tracks: v1 ignores (flag UNCONFIRMED whether the user wants them).

### 4.2 `Track` / `TrackRelease` (discovery doc)
`Track { track: string, releases: TrackRelease[] }`. `TrackRelease { name, versionCodes[] (int64 as string), releaseNotes[] {language (BCP-47), text}, status, userFraction (double), countryTargeting {countries[], includeRestOfWorld}, inAppUpdatePriority (0-5) }`.
`status` enum: `statusUnspecified, draft, inProgress, halted, completed`:
- `draft`: APKs not served.
- `inProgress`: served to a fraction of users set by `userFraction` (0 < f < 1; settable only when inProgress/halted).
- `halted`: no longer served to users; existing installs unaffected.
- `completed`: no further changes; served to all users unless eligible for a more recent release.
`countryTargeting` allowed only for inProgress on production.

Staged rollout facts (guide): a track can hold a `completed` release plus a newer `inProgress` release at the same time. Halting a `completed` release is only possible if an earlier `completed` release exists (the "serving fallback"); then `tracks.get/list` shows the fallback as `completed`. Resuming = set status back to `inProgress` or `completed`. Changes take "several hours" to appear after commit. All from https://developers.google.com/android-publisher/tracks .

### 4.3 Review state: `applications.tracks.releases.list` (no edit required)
`GET https://androidpublisher.googleapis.com/androidpublisher/v3/applications/{packageName}/tracks/{track}/releases`
Response: `{ releases: ReleaseSummary[] }`, **max 20 releases**, excludes obsolete releases. Doc: https://developers.google.com/android-publisher/api-ref/rest/v3/applications.tracks.releases/list
`ReleaseSummary { releaseLifecycleState, track, activeArtifacts: [{versionCode:int}], releaseName }`.
`releaseLifecycleState` enum (descriptions verbatim from discovery doc):
- `RELEASE_LIFECYCLE_STATE_DRAFT`: "not yet ready and can still be edited."
- `..._NOT_SENT_FOR_REVIEW`: "ready to be sent for review and an action is required from developer."
- `..._IN_REVIEW`: "Submitted and in review."
- `..._APPROVED_NOT_PUBLISHED`: "Passed review and is ready to be published manually by developer."
- `..._NOT_APPROVED`: "App was rejected in review."
- `..._PUBLISHED`: "Available to users on the track. This includes fully- or partially-rolled out releases and any halted release that can be resumed."
- `..._UNSPECIFIED`.
Limitation: no `status`, `userFraction`, `versionName`, `releaseNotes`. Join with `edits.tracks.list` on the set of `versionCode`s (and/or name). Join keys of a given release across the two endpoints: `activeArtifacts[].versionCode` vs `TrackRelease.versionCodes[]` (**UNCONFIRMED** exact equality semantics; implement as "set intersection non-empty, prefer equal sets").
Open question (**UNCONFIRMED**): whether a release in review also appears in `edits.tracks.list` with a `status`; and whether internal testing releases ever show IN_REVIEW (internal testing generally has no review per Play Console behaviour, not documented in API docs). Plan: call `releases.list` for production, `beta`, and all closed tracks; skip internal.
Related: `edits.commit` params `changesNotSentForReview` (bool; "changes won't be reviewed until explicitly sent for review from the Console") and `changesInReviewBehavior` enum `CANCEL_IN_REVIEW_AND_SUBMIT` (default!), `ERROR_IF_IN_REVIEW`. **Gotcha:** default commit cancels changes already in review and resubmits. Release actions must pass `ERROR_IF_IN_REVIEW` unless the user confirms.

### 4.4 `versionCode` -> `versionName`
- `edits.bundles.list` (`GET .../edits/{editId}/bundles`, response `{kind, bundles[]}`) returns `Bundle {versionCode:int32, sha1, sha256}` only. `edits.apks.list` returns `Apk {versionCode, binary}` only. A grep of the discovery document finds `versionName` only on ExternallyHostedApk, UserComment (`appVersionName`) and CatalogAppView (`activeVersionNames`, not about our app). **Conclusion: no versionName endpoint for own artifacts.**
- Use `TrackRelease.name` as display version. Doc: "If not set, the name is generated from the APK's version_name. If the release contains multiple APKs, the name is generated from the date." Console-created releases normally auto-name like `"2 (2.0)"` (guide example); CI-created releases may set any string. Therefore: display `name ?? "build " + max(versionCodes)`, always also show `versionCode`. Never parse `name` into a version.
- `ReleaseSummary.releaseName` carries the same name for lifecycle join.

### 4.5 Edits (read path)
Reading tracks requires an edit:
1. `POST /androidpublisher/v3/applications/{packageName}/edits` -> `AppEdit {id, expiryTimeSeconds}`. "New edit starts as a copy of the app's currently deployed state."
2. `GET /androidpublisher/v3/applications/{packageName}/edits/{editId}/tracks` -> `{kind, tracks[]}`.
3. `DELETE /androidpublisher/v3/applications/{packageName}/edits/{editId}` (abandon; discovery doc lists `delete`; the Edits guide says "you can abandon the edit" without naming it).
Gotchas (https://developers.google.com/android-publisher/edits): "Each user may have only a single edit open at a time. If you create a new edit, any existing edit you may have open is invalidated." Committing any edit or changing the app in the Console invalidates all other open edits of that app. **Consequence:** the background sync (same service account) can silently invalidate a release flow's open edit. Rule: per (account, package) mutex; release flows do insert->update->commit in one request handler under that lock; sync waits or skips that app for the cycle. Edit expiry time is exposed (`expiryTimeSeconds`) but no TTL is documented (**UNCONFIRMED**). API only works on an app with at least one uploaded APK/bundle.

### 4.6 Classification rules (per package)
Data: `tracks[]` from 4.5, `releaseSummaries[track]` from 4.3.

| Dashboard fact | Rule |
|---|---|
| LIVE (production) | In `production`: the release with `status=completed` with highest max(versionCode). If an `inProgress` release also exists: report `liveStaged = {versionCodes, name, userFraction}` and keep `live` = the completed one (it still serves the (1 - fraction) remainder). If only `inProgress` (first-ever release) exists: live = that, with fraction. |
| HALTED | production release `status=halted` -> show halted flag with `userFraction`; fallback `completed` release remains live (guide). |
| DRAFT | `status=draft` on production -> "draft" (not live, not in review). |
| PUBLIC TESTING | `beta` track: release with `status in {completed, inProgress}` (newest versionCode). `halted`/`draft` shown as such. |
| PRIVATE TESTING | `qa`/`internal` track newest `completed|inProgress` release; plus closed tracks (`alpha` + custom) newest per track. Brief groups "internal + closed" as private testing, so report `internal` and `closed[]` separately and let the UI merge. |
| PENDING REVIEW | any track whose `releases.list` has a summary with `releaseLifecycleState in {IN_REVIEW}` -> in review; `{NOT_SENT_FOR_REVIEW, DRAFT}` -> needs action; `APPROVED_NOT_PUBLISHED` -> approved awaiting manual publish; `NOT_APPROVED` -> rejected. |

Tester groups (brief, "show tester Google Groups"): `GET .../edits/{editId}/testers/{track}` -> `Testers {googleGroups: string[]}`. "Testers resource does not support email lists." Same edit can serve this read (extra call per track shown, on demand only).

---

## 5. Sync algorithm (every 10 minutes)

Principles: one snapshot per (app, store); per-account sequential execution (Play mutex, Apple one worker per key); jitter start by random 0-60 s per account; on 429/5xx exponential back-off and keep the previous snapshot (mark `stale`); failure of one app never blocks others.

### 5.1 Apple: 2 calls per app (minimum), 3 with review detail

Call A (versions; also gives live, in-review, rejected, build attached, phased release):
```
GET /v1/apps/{appId}/appStoreVersions
  ?filter[platform]=IOS
  &limit=20
  &fields[appStoreVersions]=versionString,platform,appVersionState,releaseType,earliestReleaseDate,downloadable,createdDate,build,appStoreVersionPhasedRelease,appStoreVersionSubmission
  &include=build,appStoreVersionPhasedRelease
  &fields[builds]=version,uploadedDate,processingState,expired,preReleaseVersion
  &fields[appStoreVersionPhasedReleases]=phasedReleaseState,currentDayNumber,startDate,totalPauseDuration
```
`limit=20` is enough because older versions are REPLACED_WITH_NEW_VERSION; if `links.next` exists and no READY_FOR_DISTRIBUTION was seen, follow it. Optionally `filter[appVersionState]` to exclude `REPLACED_WITH_NEW_VERSION` is impossible (filter is an inclusion list); pass all states except it: `filter[appVersionState]=ACCEPTED,DEVELOPER_REJECTED,IN_REVIEW,INVALID_BINARY,METADATA_REJECTED,PENDING_APPLE_RELEASE,PENDING_DEVELOPER_RELEASE,PREPARE_FOR_SUBMISSION,PROCESSING_FOR_DISTRIBUTION,READY_FOR_DISTRIBUTION,READY_FOR_REVIEW,REJECTED,WAITING_FOR_EXPORT_COMPLIANCE,WAITING_FOR_REVIEW`. Included `build` resources carry the build number (`version`), not the marketing version; the marketing version is `versionString` on the appStoreVersion.

Call B (TestFlight, one call yields public + private + beta-review state):
```
GET /v1/builds
  ?filter[app]={appId}
  &filter[expired]=false
  &filter[processingState]=VALID
  &sort=-uploadedDate
  &limit=50
  &include=preReleaseVersion,buildBetaDetail,betaGroups,betaAppReviewSubmission
  &limit[betaGroups]=50
  &fields[builds]=version,uploadedDate,expirationDate,expired,processingState,preReleaseVersion,buildBetaDetail,betaGroups,betaAppReviewSubmission
  &fields[preReleaseVersions]=version,platform
  &fields[buildBetaDetails]=internalBuildState,externalBuildState,autoNotifyEnabled
  &fields[betaGroups]=name,isInternalGroup,publicLinkEnabled,publicLink,hasAccessToAllBuilds
  &fields[betaAppReviewSubmissions]=betaReviewState,submittedDate
```
All of these filters/fields/includes exist in the 4.5.1 spec for `/v1/builds`. `filter[app]` could be replaced by `GET /v1/apps/{id}/builds` (same `limit` max 200; its filter/include list not verified, so `/v1/builds?filter[app]` is the verified form). `limit=50` newest valid builds almost always covers the newest build per audience; if either public or private audience is undetermined after page 1 and `links.next` exists, follow up to 2 more pages (cap 200 builds). Platform: add `filter[preReleaseVersion.platform]=IOS`.

Optional Call C (only when a version is REJECTED/UNRESOLVED and the UI needs submission detail): `GET /v1/apps/{appId}/reviewSubmissions?filter[state]=WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES,READY_FOR_REVIEW&include=appStoreVersionForReview`. Not needed for v1 dashboard.

Not called during sync: `GET /v1/apps` (do on account connect and on "link app"), `GET /v1/apps/{id}/betaGroups` (only on TestFlight pages), tester lists (on demand).

Apple count: `2 * N` calls per sync (3 pages worst case: `2N + extra`). Per hour at a 10-min cadence: `12 * N` calls (+ user actions). Against the documented example ceiling of 3500/hr per key (not guaranteed): N <= ~290 apps per key at full utilisation; plan to read `X-Rate-Limit` on every response, store `user-hour-rem` per account, and skip optional pages when `rem < 20%`.

### 5.2 Google Play: 4 to 3+T calls per app, T = non-internal tracks that need review state
```
POST   /androidpublisher/v3/applications/{pkg}/edits                          (1)
GET    /androidpublisher/v3/applications/{pkg}/edits/{editId}/tracks          (1)  -> statuses, userFraction, versionCodes, name
DELETE /androidpublisher/v3/applications/{pkg}/edits/{editId}                 (1)  abandon the read-only edit
GET    /androidpublisher/v3/applications/{pkg}/tracks/{track}/releases        (T)  -> review state; track in {production, beta, closed...}
```
Minimum useful: production only -> 4 calls. Recommended: production + beta + each closed track (typically 2-4 tracks). `releases.list` calls need no edit and can run in parallel with the edit trio, except the edit mutex covers only insert..delete (hold for ~2 round trips). Bundles/apks lists are NOT part of sync (only when the user picks a build to promote: `GET .../edits/{editId}/bundles`).
Play count: `(3 + T) * N` per sync, e.g. T=3 -> `6N`, `36N` per hour; under 3000/min bucket for any realistic N (tens of apps). The bucket is shared with all publishing writes. No per-day quota is stated in docs.

### 5.3 Combined load example
N_apple = 20, N_play = 20: Apple 40 calls/sync (240/hr); Play ~120 calls/sync (720/hr). Both far below limits. "Refresh now" repeats the same set for one product only.

### 5.4 Snapshot shape (one row per app per store; SQLite JSON column + indexed columns)
```jsonc
{
  "schema": 1,
  "store": "apple" | "google",
  "storeAccountId": "...",
  "appRef": "6444...",          // Apple app id | Play packageName
  "fetchedAt": "2026-10-12T20:10:03Z",
  "durationMs": 1830,
  "status": "ok" | "error" | "stale",
  "error": { "code": "RATE_LIMIT_EXCEEDED", "message": "...", "at": "..." },   // when stale/error, previous data retained
  "rateLimit": { "remaining": 3120, "limit": 3500 },                          // Apple only
  "live": { "version": "2.4.1", "build": "812", "versionCode": null, "state": "READY_FOR_DISTRIBUTION",
            "rollout": { "kind": "phased", "state": "ACTIVE", "day": 3 } | { "kind": "staged", "fraction": 0.2 } | null },
  "publicTesting":  { "version": "2.5.0", "build": "820", "state": "IN_BETA_TESTING", "groups": ["Beta Public"], "uploadedAt": "..." } | null,
  "privateTesting": { "internal": {...}|null, "closed": [ { "track": "alpha", ... } ] },
  "pending": [ { "version": "2.5.0", "build": "820", "state": "WAITING_FOR_REVIEW", "bucket": "inReview", "since": "..." } ],
  "problems": [ { "kind": "rejected", "version": "...", "state": "REJECTED" }, { "kind": "missingCompliance", "build": "..." } ],
  "raw": { "appStoreVersions": [ ... trimmed ... ], "builds": [ ... ] }   // optional, bounded (<64KB), for re-classification and debugging
}
```
Rules: write snapshot atomically; keep last good snapshot on failure (set `status=stale`, keep old `fetchedAt` of data in `dataFetchedAt` plus `attemptedAt`); dashboard shows `fetchedAt`; "refresh now" re-runs one app and returns the new snapshot. Store classification inputs (raw state names) alongside derived fields so rule changes do not need a resync.

---

## 6. How we will use it (brief mapping)

| Brief feature | Source |
|---|---|
| Dashboard live version | Apple Call A `READY_FOR_DISTRIBUTION`; Play production `completed` (+ `inProgress` fraction) |
| Public testing | Apple external-group build (Call B); Play `beta` track |
| Private testing | Apple internal-group build (Call B); Play `qa|internal` + closed tracks |
| Pending review | Apple `WAITING_FOR_REVIEW/IN_REVIEW` (+ beta review states); Play `releaseLifecycleState` IN_REVIEW etc. (4.3) |
| Release flow guards | Apple: `reviewSubmissions` + `appStoreVersionReleaseRequests` (POST) + `appStoreVersionPhasedReleases` (POST) exist in the spec (details out of this document). Play: always `changesInReviewBehavior=ERROR_IF_IN_REVIEW`; edit mutex shared with sync |
| Halt / resume | Play: set release `status` halted / inProgress via `edits.tracks.patch|update` + commit (halting `completed` requires a fallback release) |
| Tester Google Groups | `edits.testers.get` per track |
| Last synced stamp | `fetchedAt` in snapshot |

## 7. UNCONFIRMED list (verify with live credentials)
1. Play internal track name string (`internal` vs `qa`).
2. Apple: internal groups with `hasAccessToAllBuilds=true` visible in `build.betaGroups` include.
3. Apple: semantics of ExternalBetaState values (BETA_APPROVED, NOT_APPLICABLE, READY_FOR_BETA_SUBMISSION) and exact UI mapping.
4. Apple: REMOVED_FROM_SALE representation under the non-deprecated `appVersionState`.
5. Play: whether in-review releases appear in `edits.tracks.list` and with which `status`; releases.list <-> tracks.list join semantics.
6. Play: whether internal-testing releases ever carry IN_REVIEW lifecycle state.
7. Play: minimal IAM/Console permission for read-only sync; edit TTL.
8. Apple: actual `user-hour-lim` of real keys (docs say "can vary").
9. Apple: which version counts as "live" during an ACTIVE phased release.
