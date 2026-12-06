# Google Play Developer API (androidpublisher v3) research

Date: 2026-10-12. Scope: Store Manager brief (Play tracks, releases, testers, review state; no binary upload).

Source legend: [DISC] = official Discovery doc `https://androidpublisher.googleapis.com/$discovery/rest?version=v3` (machine-readable, authoritative field/enum/description text, fetched 2026-10-12). Other URLs are developers.google.com pages. Anything not confirmed is marked UNCONFIRMED.

Base URL: `https://androidpublisher.googleapis.com/androidpublisher/v3/` (all paths below are relative to it). Scope for everything below: `https://www.googleapis.com/auth/androidpublisher` [DISC].

## 1. Auth

- Service account (Google Cloud IAM) -> JSON key -> server-to-server OAuth2, scope above. Note that google-auth-library JWT client with `keyFile`/`credentials` + `scopes: ['https://www.googleapis.com/auth/androidpublisher']` is the standard way (library behaviour; not on the Play pages).
- Grant access in Play Console: Users & permissions -> Invite new users -> enter the service account email -> set permissions -> Invite. Page says you should then be able to use the API. https://developers.google.com/android-publisher/getting_started
- Propagation delay after invite: not documented on that page. UNCONFIRMED (community reports up to hours; treat "permission denied right after invite" as retryable and tell the user).
- Per-app permission enum (Grant.appLevelPermissions) [DISC, `grants`/`users` resources]:
  - `CAN_MANAGE_TRACK_APKS` = "Release to testing tracks"
  - `CAN_MANAGE_PUBLIC_APKS` = "Release to production, exclude devices, and use app signing by Google Play"
  - `CAN_MANAGE_TRACK_USERS` = "Manage testing tracks and edit tester lists"
  - `CAN_MANAGE_PUBLIC_LISTING` = Manage store presence; `CAN_VIEW_NON_FINANCIAL_DATA` = View app information (read-only); `CAN_ACCESS_APP` (deprecated read-only); `CAN_MANAGE_PERMISSIONS` = Admin (all)
  - Console wording and enum mapping confirmed via Play Console Help https://support.google.com/googleplay/android-developer/answer/9844686 (search snippet).
- Required for our features (derived; exact per-method requirement not documented in the reference. UNCONFIRMED per method):
  - Read tracks/listings/bundles (via an edit): at least view app info (`CAN_VIEW_NON_FINANCIAL_DATA`); note `edits.insert` itself likely needs a release permission. UNCONFIRMED.
  - Testing-track release (internal/alpha/beta/custom): `CAN_MANAGE_TRACK_APKS`.
  - Production release/rollout/halt: `CAN_MANAGE_PUBLIC_APKS`.
  - Tester Google Groups: `CAN_MANAGE_TRACK_USERS`.
  - Simplest instruction to user: grant the service account these three permissions per app (or account-wide).
- Node options (npm view, 2026-10-12):
  | pkg | version | unpacked | last publish | notes |
  |---|---|---|---|---|
  | `googleapis` | 185.0.0 | ~246 MB | 2026-10-08 | all Google APIs bundled; depends on google-auth-library ^11, googleapis-common ^9 |
  | `@googleapis/androidpublisher` | 42.2.0 | ~2.6 MB | 2026-10-03 | only this API; depends on googleapis-common ^9 (which pulls google-auth-library) |
  | `google-auth-library` | 11.2.0 | ~0.6 MB | 2026-10-07 | engines.node >=22; deps jws, gaxios ^7, gcp-metadata, etc. |
  - Recommendation: `google-auth-library` (JWT client) + plain `fetch`/`gaxios` against REST, or `@googleapis/androidpublisher` for typed methods. Never the full `googleapis`. Apply dependency-safety release-age delay (all three published < 2 weeks ago; pick prior releases: check `npm view <pkg> time`). Node >=22 required by auth-library 11.
  - Raw REST is only ~12 endpoints for us (see section 11); raw fetch with `JWT.getAccessToken()` is a viable zero-typings option. Decision for ADR.

## 2. Listing apps in an account

- Confirmed from [DISC]: androidpublisher v3 resources are `purchases, generatedapks, grants, applications, orders, reviews, externaltransactions, inappproducts, internalappsharingartifacts, apprecovery, appstorecatalog, appstoreappsreview, monetization, users, appsigning, edits, systemapks`. `applications.*` only has dataSafety, deviceTierConfigs, tracks.releases.list. There is NO "list apps" method in androidpublisher v3.
- WORKAROUND A (best, new): Play Developer Reporting API `GET https://playdeveloperreporting.googleapis.com/v1beta1/apps:search` "Searches for Apps accessible by the user." Query: `pageSize` (default 50, max 1000), `pageToken`. Response: `{apps:[{name:"apps/{app}", packageName, displayName}], nextPageToken}`. Scope `https://www.googleapis.com/auth/playdeveloperreporting` (different scope; API must be enabled in the GCP project separately). Source: [DISC of playdeveloperreporting v1beta1] https://playdeveloperreporting.googleapis.com/$discovery/rest?version=v1beta1 ; overview https://developers.google.com/play/developer/reporting/overview . Whether it returns apps with no vitals data / draft apps: UNCONFIRMED. Needs "view app quality data" style permission: UNCONFIRMED. v1beta1 = may change.
- WORKAROUND B: `users.list` `GET developers/{developer}/users` returns users with `grants[].packageName` (empty for drafts); `partial:true` if caller cannot see all. Needs developer ID (from Play Console URL) and permission to manage users; incomplete by design. **Superseded 2026-12-06 (ADR-0025):** it is no longer "impractical": the v2 rework manages store-account users through exactly these calls, as an opt-in escalation (service account with Admin permission, Developer ID stored per account; see the last section). It is still not used to discover apps.
- WORKAROUND C: edits.insert on a known package name is the validation probe (200 = accessible, 404/403 = not). Delete the edit afterwards (`DELETE edits/{editId}`).
- Design: UI takes package names manually (primary), with optional "discover via Reporting API" button that suggests package names; validate each with edits.insert/delete probe.

## 3. Edits flow

Concept: edit = transactional scratch copy of app's deployed state; nothing live until commit. https://developers.google.com/android-publisher/edits
| call | HTTP | path | notes |
|---|---|---|---|
| insert | POST | `applications/{packageName}/edits` | body AppEdit (empty ok); returns `{id, expiryTimeSeconds}` |
| get | GET | `applications/{packageName}/edits/{editId}` | returns AppEdit; use to check expiry |
| validate | POST | `applications/{packageName}/edits/{editId}:validate` | returns AppEdit; validates without commit |
| commit | POST | `applications/{packageName}/edits/{editId}:commit` | body must be empty; returns AppEdit |
| delete | DELETE | `applications/{packageName}/edits/{editId}` | abandon edit |
- AppEdit [DISC]: `id` (string, output only), `expiryTimeSeconds` (string, seconds since epoch, output only). Edit TTL value: UNCONFIRMED (not in docs; read `expiryTimeSeconds`). Never keep edits across requests; one edit per operation.
- commit query params [DISC + https://developers.google.com/android-publisher/api-ref/rest/v3/edits/commit]:
  - `changesNotSentForReview` (bool): "When a rejection happens, the parameter will make sure that the changes in this edit won't be reviewed until they are explicitly sent for review from within the Google Play Console UI. These changes will be added to any other changes that are not yet sent for review." Behaviour when false/omitted: not stated (default = changes sent for review).
  - `changesInReviewBehavior` (enum): `CHANGES_IN_REVIEW_BEHAVIOR_TYPE_UNSPECIFIED` (= default), `CANCEL_IN_REVIEW_AND_SUBMIT` (default: cancels changes in review and submits all), `ERROR_IF_IN_REVIEW` (HTTP 400, status `FAILED_PRECONDITION`, reason `CHANGES_ALREADY_IN_REVIEW`; edit stays valid). We should send `ERROR_IF_IN_REVIEW` by default to avoid silently cancelling an in-flight review.
- Concurrency https://developers.google.com/android-publisher/concurrency-considerations :
  - One active edit per user (service account) per app; inserting a new one invalidates the previous.
  - Several users may hold edits; the first commit invalidates all other edits for that app. A Play Console change also invalidates API edits.
  - Do not use Console and API concurrently. A commit sends ALL pending changes for review incl. ones queued in the Console.
  - Commit of invalid edit throws and has no effect. Changes "can take several hours to take effect".
  - Implication: serialize mutating operations per package name (in-process mutex/queue per package + store account) and retry once on invalidated-edit error.
- Only works for existing apps with at least one APK/AAB already uploaded via Console; cannot publish/unpublish app or do legal consents. https://developers.google.com/android-publisher/edits

## 4. Tracks

- Endpoints [DISC]: under `applications/{packageName}/edits/{editId}/`
  - `GET tracks` -> `{kind:"androidpublisher#tracksListResponse", tracks:[Track]}` "All tracks (including tracks with no releases)". No pagination.
  - `GET tracks/{track}` -> Track
  - `PUT tracks/{track}` (update, body Track, returns Track), `PATCH tracks/{track}` (patch)
  - `POST tracks` (create; body TrackConfig `{track, type: "CLOSED_TESTING", formFactor: DEFAULT|WEAR|AUTOMOTIVE}`) - out of scope (brief forbids track creation).
- Track names https://developers.google.com/android-publisher/tracks : `production`; open testing `beta`; closed testing = custom names created in Console; "alpha" is mentioned as a testing track name; internal testing: the page's table lists "Internal Testing" = `qa` (as returned by the page fetch). NOTE: many tools use `internal`; whichever, the safe approach is to enumerate via `tracks.list` and classify rather than hardcode: UNCONFIRMED which of `internal`/`qa` the API actually returns today. Form factor prefixes: `wear`, `automotive`, `tv`, `android_xr`, `google_play_games_pc` -> `wear:production`, `wear:beta`, `wear:qa`. Our v1: ignore prefixed tracks (or show as "other").
- Track [DISC]: `track` (string), `releases[]` ("In a read request, represents all active releases in the track. In an update request, represents desired changes").
- TrackRelease [DISC]:
  - `name` string (not unique; default derived from versionName)
  - `versionCodes[]` string(int64) - "Version codes of all APKs in the release. Must include version codes to retain from previous releases."
  - `status` enum: `statusUnspecified`; `draft` (not served); `inProgress` (served to `userFraction`); `halted` (no longer served; existing installs unaffected); `completed` (no further changes; served to all eligible users)
  - `userFraction` number (double) 0 < f < 1, "Can only be set when status is inProgress or halted"
  - `countryTargeting` `{countries[] (CLDR 2-letter), includeRestOfWorld}` - only for inProgress releases on production
  - `releaseNotes[]` `{language (BCP-47), text}`
  - `inAppUpdatePriority` int 0..5, default 0; cannot be updated once rolled out
- Promote build to another track: edits.insert -> `PUT tracks/{target}` with `{track, releases:[{versionCodes:["N"], status:"completed"|"draft"|"inProgress", releaseNotes:[...]}]}` -> commit. No separate "promote" call; the same version code is just referenced from the target track. No re-upload. (Pattern per tracks guide; no explicit "promote" doc.)
- Staged rollout (production): `status:"inProgress", userFraction:0.05` -> commit. Increase: new edit, update userFraction, commit. Finish: `status:"completed"` (userFraction omitted). Halt: `status:"halted"` (+ userFraction retained per rules above); resume: back to `inProgress` with userFraction. https://developers.google.com/android-publisher/tracks
- Halt gotchas (same page): halting a `completed` release requires a previous `completed` release to exist as fallback; cannot halt the "serving fallback release"; cannot halt a fully rolled-out release if the fallback release has blocking policy issues. Staged rollout on non-production tracks: UNCONFIRMED (docs say staged examples on production; countryTargeting explicitly production-only).
- Use `PATCH` vs `PUT`: PUT replaces whole track (all releases listed become the state); PATCH merges. Safer to read the track in the same edit and send PUT with full intended releases list. Exact PATCH merge semantics for `releases[]` (replace array vs merge by name): UNCONFIRMED.
- Number of releases per track: not documented in the reference. Known: `applications.tracks.releases.list` returns max 20 releases [DISC]. Practical: a track normally holds one `completed` release plus at most one pending (`draft`/`inProgress`/`halted`). UNCONFIRMED as hard limit.
- Draft release: `status:"draft"` (+ `name`) can be finished in Console or API.

## 5. Bundles, APKs, listing locales

- `GET edits/{editId}/bundles` -> `{kind, bundles:[{versionCode:int32, sha1, sha256}]}`; no pagination. Bundle fields [DISC]: `versionCode`, `sha1` (hex), `sha256` (hex). NOTE: no versionName/upload date in Bundle; versionName not available from this API (UNCONFIRMED elsewhere). The dashboard can only show version codes (and release `name`, which defaults to versionName).
- `GET edits/{editId}/apks` -> `{apks:[{versionCode, binary:{sha1,sha256}}]}`. `apks.upload`/`bundles.upload` exist but are out of scope (brief: no binary upload).
- Existing bundles list = candidates for "pick an uploaded build"; list = bundles in the edit (copied from deployed state). Bundles uploaded via CI after the last commit appear only if they were committed/attached to some track or still in the edit store: UNCONFIRMED whether uploaded-but-unassigned bundles from other (committed) edits are listed. Test with live credentials.
- Locales: `GET edits/{editId}/listings` -> `{kind, listings:[{language (BCP-47 e.g. "de-AT"), title, shortDescription, fullDescription, video}]}` [DISC]. Use `listings[].language` as the set of locales; write `releaseNotes:[{language,text}]` for each. Also `GET edits/{editId}/details` -> `defaultLanguage`. Release notes language must match a listing language: UNCONFIRMED (likely error otherwise). Release note length limit (500 chars in Console): UNCONFIRMED in API docs.

## 6. Testers

- `GET|PUT|PATCH applications/{packageName}/edits/{editId}/testers/{track}` ; body/response `Testers = { googleGroups: [string] }` ("All testing Google Groups, as email addresses") [DISC].
- Confirmed: "while it is possible in the Play Console UI to add testers via email lists, email lists are not supported by this resource." [DISC]. Individual emails are NOT supported in v3. Brief only needs show Google Groups: read-only `GET`; modifying uses PUT (replaces list) or PATCH.
- `track` param is "The track to update"; allowed values (internal/alpha/beta/custom) not enumerated in the reference. UNCONFIRMED whether open testing (`beta`) supports testers (open testing has no tester list in Console; expect empty/error).
- Track kinds: internal = up to 100 testers via email lists in Console only; closed (alpha / custom) = email lists and/or Google Groups; open = anyone via opt-in. (Console behaviour; from knowledge, UNCONFIRMED against primary page.)
- Requires `CAN_MANAGE_TRACK_USERS` for writes.

## 7. Review status

- `TrackRelease.status` has NO review states: `inProgress` means being served to a fraction of users, not "in review" (enum descriptions above). A release "under review" is not visible in edits.tracks.
- Dedicated endpoint (found in [DISC], not widely known): `GET applications/{packageName}/tracks/{track}/releases` (path param form `{+parent}` = `applications/{packageName}/tracks/{track}`; no edit needed). Description: "Returns the list of all releases for a given track. This excludes any releases that are obsolete." Response `{releases:[ReleaseSummary]}`, "A maximum of 20 releases can be returned." Reference: https://developers.google.com/android-publisher/api-ref/rest/v3/applications.tracks.releases/list
  - ReleaseSummary: `releaseName`, `track`, `activeArtifacts[{versionCode}]`, `releaseLifecycleState` enum:
    - `RELEASE_LIFECYCLE_STATE_UNSPECIFIED`
    - `RELEASE_LIFECYCLE_STATE_DRAFT` - not yet ready, editable
    - `RELEASE_LIFECYCLE_STATE_NOT_SENT_FOR_REVIEW` - ready to be sent for review, developer action needed
    - `RELEASE_LIFECYCLE_STATE_IN_REVIEW` - submitted and in review
    - `RELEASE_LIFECYCLE_STATE_APPROVED_NOT_PUBLISHED` - passed review, ready to be published manually (managed publishing)
    - `RELEASE_LIFECYCLE_STATE_NOT_APPROVED` - rejected
    - `RELEASE_LIFECYCLE_STATE_PUBLISHED` - available to users incl. partial rollouts and halted-resumable releases
  - Caveats: the summary does not carry userFraction/status; combine with `edits.tracks.get`. Needs a track name per call (iterate known tracks). Rejection reason text is not exposed: UNCONFIRMED. Stability/age of this method: reference says last updated 2025; no beta flag seen in [DISC].
- Managed publishing + `changesNotSentForReview`: with managed publishing, approved changes wait as "Changes ready to publish" until published from Publishing overview in Console; after a rejection, changes may need "Send for review" in Console. https://support.google.com/googleplay/android-developer/answer/9859654 . API cannot trigger the manual "publish approved changes" step: UNCONFIRMED (no such method in [DISC] edits resource). So in managed-publishing apps our "release" is not complete until the owner publishes in Console; surface `APPROVED_NOT_PUBLISHED` as "waiting for manual publish in Play Console".
- Commit also pushes all queued Console changes to review (see section 3). Offer a toggle "do not send for review" (`changesNotSentForReview=true`) default off; only meaningful after a rejection.
- Not every track change triggers review (internal testing typically skips review). Console behaviour; UNCONFIRMED in API docs.

## 8. Pagination, quotas, errors

- Pagination: none for edits.tracks.list, bundles.list, apks.list, listings.list [DISC]. Paginated: `users.list`, `applications.deviceTierConfigs.list` (pageToken/pageSize).
- Quotas https://developers.google.com/android-publisher/quotas : buckets; default "3000 queries per minute for each bucket"; "Publishing, Monetization, and Reply to Reviews" (all Publishing APIs) is one bucket. Page states no daily quota (the 200k/day number is NOT on this page; treat as UNCONFIRMED/obsolete). Check usage in Cloud Console Quotas; increase via quota request form. Exceeded-quota behaviour/retry guidance: not documented there -> assume HTTP 429 `RESOURCE_EXHAUSTED` / 403 `rateLimitExceeded` (Google API standard; UNCONFIRMED) and back off exponentially.
- Per-sync cost estimate for the 10-minute sync: per app = insert + tracks.list + (bundles.list optional) + delete edit, plus releases.list per track. Dozens of apps stay far under 3000/min.
- Error envelope: standard Google JSON `{error:{code, message, status, errors:[{message, domain, reason}], details:[...]}}` (e.g. `FAILED_PRECONDITION` / `CHANGES_ALREADY_IN_REVIEW` documented on edits.commit). The dedicated Play errors page returned 404 for the URLs tried (`/api_errors`, `/errors`), so the list below is UNCONFIRMED from primary docs.
- Common error strings (UNCONFIRMED, from field experience; do not hardcode, match loosely and always surface raw `error.message`):
  - "APK specifies a version code that has already been used."
  - "Version code N has not been uploaded / Version N not found" style when versionCodes references an unknown build.
  - "Only releases with status draft may have no version codes" / "Release not found".
  - "The caller does not have permission" (403) / "Package not found: <pkg>" (404) / "Invalid request: edit ... not found/expired" (404/400 for stale edit).
  - Concurrency: edit invalidated -> error on commit or later calls; recover by new edit.
  - First-time/never-published apps: "Cannot update app unless a first release has been created in Console" style (UNCONFIRMED).

## 9. Reviews / stats (out of scope, one paragraph)

The Play Developer Reporting API (`playdeveloperreporting.googleapis.com/v1beta1`, scope `.../auth/playdeveloperreporting`) exposes vitals only: crashrate, anrrate, slowstartrate, slowrenderingrate, excessivewakeuprate, stuckbackgroundwakelockrate, lmkrate, memory usage, errors, anomalies, plus `apps.search`; it does NOT expose install/download counts [DISC of that API]. Installs/statistics come from the Console "Download reports" CSV exports in a Cloud Storage bucket (`pubsite_prod_rev_<id>`, per-package monthly CSV in `stats/installs/`), read with the `devstorage.read_only` scope: UNCONFIRMED here (not fetched from primary page). androidpublisher `reviews` resource covers user reviews. Brief says no install analytics in v1.

## 10. Gotchas summary

1. Edit per operation; serialize per package; never leave edits open (they invalidate Console edits and each other).
2. `commit` sends everything queued (including Console changes) to review. Use `changesInReviewBehavior=ERROR_IF_IN_REVIEW`.
3. `tracks.update` is a PUT of the whole Track: read-modify-write inside the same edit to keep existing `versionCodes`.
4. `versionCodes` strings; `Bundle.versionCode` ints. Normalize.
5. No versionName in Bundle; no review state in tracks (use `tracks.releases.list`).
6. No app listing in androidpublisher; use package names (+ Reporting `apps.search` suggestion).
7. Testers: Google Groups only, no emails.
8. Changes take hours to appear live; "live version" on dashboard = `completed`/`inProgress` release in production per tracks.get, review state per releases.list.
9. Cannot create/delete tracks needed; we only call `tracks.list/get/update`.
10. Service account just invited may 401/403 for a while.

## 11. How we will use it (brief mapping)

| Brief feature | Calls |
|---|---|
| Add Google store account | Validate JSON (`client_email`, `private_key`, `type=service_account`); get token with scope above; per package probe `POST edits` + `DELETE edits/{id}` |
| Link app to product | Manual package name; optional `GET reporting v1beta1/apps:search` suggestions |
| Dashboard sync (10 min) | per package: `POST edits`; `GET tracks`; (`GET bundles`); `GET applications/{pkg}/tracks/{t}/releases` per track; `DELETE edits/{id}`. Map: production `completed`/`inProgress` -> live; `beta` -> public testing; internal + alpha + custom closed -> private testing; ReleaseSummary state IN_REVIEW/NOT_SENT/APPROVED_NOT_PUBLISHED/NOT_APPROVED -> pending review |
| Tracks / tester groups view | `GET tracks`, `GET testers/{track}` (read-only groups) |
| Promote build to track | edit -> `GET tracks/{target}` -> `PUT tracks/{target}` with releases including the versionCode (+ notes) -> `:validate` -> `:commit` |
| Promote to production + staged rollout | same, `status:"inProgress"`, `userFraction` in (0,1); or `completed` for 100% |
| Increase rollout / complete | new edit, PUT production with same versionCodes, new userFraction or `completed` |
| Halt / resume | PUT `status:"halted"` / `"inProgress"` (+ `userFraction`) |
| Release notes to all locales | `GET listings` -> languages; `releaseNotes` = languages.map(l => ({language:l, text})) |
| Pick an uploaded build | `GET bundles` (versionCode, sha) |
| Audit log | record package, track, versionCodes, status, userFraction, edit id, raw error |
| Contract tests / mocks | model Track/TrackRelease/ReleaseSummary/Testers/AppEdit exactly per [DISC] schemas; fixtures for 400 `FAILED_PRECONDITION`/`CHANGES_ALREADY_IN_REVIEW` |

## 12. Open items to verify with live credentials

- Exact internal track id (`internal` vs `qa`) and tester support on `beta`.
- Whether `tracks.patch` merges releases; max releases per track.
- Whether uploaded-but-unassigned bundles appear in `bundles.list`.
- Per-method permission requirements and propagation delay.
- Error message strings; quota-exceeded response codes.
- `apps.search` coverage (draft apps, required permission).
- Edit TTL.

## Gap fill: Play production PUT body for staged rollout, increase, halt and resume is not pinned down

Source: https://developers.google.com/android-publisher/tracks (fetched raw HTML 2026-10-12; sections "Edits Workflow", "Staged Rollouts", "Halt a completed rollout"); https://developers.google.com/android-publisher/api-ref/rest/v3/edits.tracks/patch ; Track/TrackRelease fields as in section 4 above.

### Resolution of the contradiction
- The tracks guide uses `Edits.tracks: update` (PUT) for EVERY example and each example body lists ONLY the single release being changed. It never shows a body that also lists a coexisting `completed` release, and never states that omitted releases are retained or dropped. => Whether PUT of one release leaves the existing `completed` release serving is UNCONFIRMED from the docs text (the guide's halt example implies the fallback `completed` release survives a body listing only the halted one, but it does not say so).
- PATCH (`edits.tracks.patch`): reference says only "Patches a track." / "The request body contains an instance of Track." No merge semantics for repeated field `releases[]` are documented. => UNCONFIRMED. Do not use PATCH.
- `TrackRelease.versionCodes` description (section 4): "Must include version codes to retain from previous releases." That is about versionCodes inside one release, not about listing other releases.
- Whether a whole-`releases[]` PUT replaces the track state is documented nowhere explicitly; section 4 "PUT replaces whole track" is an inference (UNCONFIRMED).

### Safe recommendation (design decision, not documented)
Within the same edit: `GET tracks/production`, then PUT the full `releases[]` read back, with only the target release's `status`/`userFraction` changed (strip read-only fields as needed, keep `name`, `versionCodes`, `releaseNotes`, `countryTargeting`). Listing the existing `completed` release is harmless under either replace or merge semantics; omitting it is risky under replace semantics. The doc examples (below) omit it, so a single-release body is evidently accepted at least for in-place edits of the pending release. Verify on a real test app before production use; always check the commit response and re-GET the track afterwards.

### Documented examples (verbatim, all `PUT .../edits/{editId}/tracks/production`, then `edits.commit`)
(a) New staged rollout (start `inProgress`; guide shows no completed release in body):
```
{
"releases": [{
  "versionCodes": ["99"],
  "userFraction": 0.05,
  "status": "inProgress"
}]
}
```
(b) Increase userFraction (new edit; guide text: "Change the "inProgress" staged release on the production track ... Increase fraction"):
```
{
"releases": [{
  "versionCodes": ["99"],
  "userFraction": 0.1,
  "status": "inProgress"
}]
}
```
(c) Complete to 100% ("Set the status to "completed"."; no userFraction):
```
{
"releases": [{
  "versionCodes": ["99"],
  "status": "completed"
}]
}
```
(d) Halt a staged rollout (no userFraction in example):
```
{
"releases": [{
  "versionCodes": ["99"],
  "status": "halted"
}]
}
```
(e) Resume: guide text only, no JSON: "If you later decide to resume a halted release you can do so by setting its status back to "inProgress"." Whether `userFraction` must be re-sent on resume is UNCONFIRMED. The Track reference says userFraction "Can only be set when status is inProgress or halted" and 0 < f < 1, and the inProgress description is "served to userFraction", so a resume body should include the intended `userFraction` (send it explicitly; recommended, UNCONFIRMED as required).

Halt a `completed` release (same example, versionCodes ["99"], status "halted", no other release in body). Guide text: "The release that will begin serving in place of the "completed" release will be the previous "completed" release on the track that has been published and is not halted. ... you can only halt a "completed" release on a track if there has already been one or more "completed" releases published on the track." GetTrack afterwards (verbatim shape): releases = [{"name":"2 (2.0)","versionCodes":["2"],"status":"halted"},{"name":"1 (1.0)","versionCodes":["1"],"status":"completed"}] (the fallback appears as the completed release).
Resume a halted `completed` release: "setting its status back to "inProgress" or "completed". Note that you can create a new "inProgress" status release on top of the "completed" release but you will then only be able to resume the "completed" release back to 100% (i.e. to a status of "completed")."
Limits: "You cannot halt a "serving fallback release". You cannot halt a fully rolled out release if the release that would become the serving fallback release has blocking policy issues."

### Not documented / UNCONFIRMED
- PATCH vs PUT semantics for `releases[]`; whether unlisted existing releases are retained, retired or rejected on PUT.
- Whether resume to `inProgress` needs `userFraction`.
- Behaviour of (a) when a completed release exists and only the new release is sent (guide example implies accepted; effect on completed release unstated).
- Examples are APK-worded ("upload a new APK"); same `versionCodes` mechanism is assumed for AABs (version codes from bundles.upload).

### How we will use it
- Release/rollout/halt/resume/complete: per action, new edit -> GET production track -> PUT full read-back releases[] with only the target release modified (a: status inProgress + userFraction; b: new userFraction; c: status completed, drop userFraction; d: status halted; e: status inProgress + userFraction) -> commit -> re-GET and verify. Pre-check halting a completed release: require an earlier completed release exists (else block in UI).
- Test the replace/merge question on a throwaway Play app and record the result in an ADR before enabling production writes.

## Gap fill: Play 'pick an uploaded build': whether bundles.list shows CI uploads not assigned to a track

Verdict: NOT CONFIRMED by any primary source, and docs only support "bundles in the edit". Design the picker so it does not depend on unassigned bundles being listed.

Facts (quoted/paraphrased from primary docs, fetched 2026-10-12):
- `edits.bundles.list`: "Lists all current Android App Bundles of the app and edit." Response `{kind: "androidpublisher#bundlesListResponse", bundles[]: "All app bundles."}`. "current" is not defined, no filter/pagination params. https://developers.google.com/android-publisher/api-ref/rest/v3/edits.bundles/list
- `Bundle` fields: only `versionCode`, `sha1`, `sha256`. No versionName, no upload date, no track info. https://developers.google.com/android-publisher/api-ref/rest/v3/edits.bundles
- Edit semantics: "When you first create an edit, the edit is a copy of the current deployed state of the app." Upload "puts the APK in a storage area, so it can be assigned to a track in this or a subsequent edit." Docs do not say what happens to an upload that is unassigned at commit, nor that it is listed later. https://developers.google.com/android-publisher/edits
- Tracks guide: "If the edit is deleted or discarded, any APKs uploaded to that edit are also lost." Unassigned-after-commit retention is not documented. https://developers.google.com/android-publisher/tracks
- Therefore: whether a fresh edit's `bundles.list` returns a CI-uploaded, committed-but-unassigned bundle is UNCONFIRMED (docs imply "deployed state" copy + "subsequent edit" assignment; only live testing can settle it). A CI bundle uploaded inside an edit that was never committed (or was abandoned/invalidated) is lost and will never appear.
- `apks.list`: "Lists all current APKs of the app and edit." Same wording; Apk fields not shown on that page (versionName absent as far as seen; UNCONFIRMED). https://developers.google.com/android-publisher/api-ref/rest/v3/edits.apks/list

Sources of versionName for a versionCode (none usable):
- `generatedapks.list` (`GET /androidpublisher/v3/applications/{packageName}/generatedApks/{versionCode}`): returns download metadata only (`generatedApks[]` per signing key: certificateSha256Hash, split/standalone/universal APK download info, targetingInfo). No versionName. Needs the versionCode as input, so it cannot enumerate builds. A universal APK download would require downloading and parsing the manifest (heavy, UNCONFIRMED viability). https://developers.google.com/android-publisher/api-ref/rest/v3/generatedapks/list
- Internal app sharing: only `uploadapk` / `uploadbundle` (upload = binary upload, out of scope); no list method; docs show no versionName. https://developers.google.com/android-publisher/api-ref/rest/v3/internalappsharingartifacts/uploadbundle
- Release `name` on TrackRelease is free text (docs show examples only; default to versionName is UNCONFIRMED on these pages), set at release time, so it is the only human label available, and only for builds already on a track.

How we will use it:
1. Picker source = union of (a) `tracks.list` releases (versionCodes + release name + status, per track) and (b) `bundles.list` versionCodes. Label: release `name` when a track release references the code, else "versionCode N (sha256 prefix)" and flag "not on any track".
2. Treat unassigned entries in (b) as best effort; add a manual "enter versionCode" input as fallback, validated by checking it appears in `bundles.list` within the edit.
3. Cache last-seen name per (app, versionCode) in SQLite from past releases so labels survive after a track moves on.
4. Recommend CI convention: set release name = versionName when assigning to internal track, so the label exists.
5. Live-credentials test to close the gap: CI-upload + commit with no track, then new edit + `bundles.list`.

## Gap fill: Play managed publishing: the API may be unable to finish a release

Verified 2026-10-12 against primary sources.

### Answers
1. **Any method/param that publishes managed-publishing-approved changes? NO (confirmed by absence).** Full androidpublisher v3 method inventory (https://developers.google.com/android-publisher/api-ref/rest) has no publish/release-approved method. Closest: `edits.commit`, `edits.validate`, `applications.tracks.releases.list`, `applications.dataSafety`. `appstoreappsreview.updateappstorehostedapppublishstatus` is for third-party app-store-hosted apps, NOT Google Play managed publishing (do not use). `edits.commit` params are only `changesNotSentForReview` (bool) and `changesInReviewBehavior` (enum) (https://developers.google.com/android-publisher/api-ref/rest/v3/edits/commit). Publishing approved changes is a Console action: Publishing overview -> "Publish changes" (https://support.google.com/googleplay/android-developer/answer/9859654). The Edits guide states "To publish the app, you have to use the Play Console." (https://developers.google.com/android-publisher/edits).
2. **Can the API read whether managed publishing is enabled? NO (confirmed by absence).** `AppEdit` has only `id`, `expiryTimeSeconds` (https://developers.google.com/android-publisher/api-ref/rest/v3/edits); `edits.details` / `applications` expose nothing about it; the commit, tracks and releases pages never mention "managed publishing". Console-only setting (Publishing overview -> "Managed publishing status"; can be toggled any time, even during review). Indirect detection only: observing a release in `RELEASE_LIFECYCLE_STATE_APPROVED_NOT_PUBLISHED` (via `applications.tracks.releases.list`) proves it is on (or that the change was held), absence proves nothing. Treat as per-app manual flag in our DB (`managedPublishing: unknown|on|off`), inferred = on when state seen.
3. **Does production `edits.commit` always trigger review? Not guaranteed to be stated; effectively yes by default.** Commit doc: `changesInReviewBehavior` default `CANCEL_IN_REVIEW_AND_SUBMIT` "will cancel the changes in review and then send all the changes for publishing"; alt `ERROR_IF_IN_REVIEW` returns error "You already have changes in review. Cancel this review or wait for it to complete before you try again." `changesNotSentForReview=true` only takes effect "When a rejection happens": the changes are then held until sent from Console and are merged with other unsent changes. Whether every production commit is reviewed (vs. instant for non-reviewed change types) is UNCONFIRMED; Play Console help says managed publishing holds back "the vast majority of changes", implying some are not held/reviewed. Edits guide also says changes "can take several hours to take effect". Commit also sends other queued Console changes (see section 3 above) and, by default, CANCELS anything currently in review: our app should default to `ERROR_IF_IN_REVIEW` and let the user opt into cancel.
4. **releaseLifecycleState sequence** (enum from `applications.tracks.releases.list`; the live doc page fetched today did not re-print the ReleaseSummary enum, see enum above, source https://developers.google.com/android-publisher/api-ref/rest/v3/applications.tracks.releases/list). The doc does not define transitions: the sequences below are INFERRED from state descriptions, UNCONFIRMED as transition guarantees.
   - Managed publishing OFF: `DRAFT` (edit not committed, via edits only) -> commit -> `IN_REVIEW` -> `PUBLISHED` (auto on approval; `TrackRelease.status` then `inProgress` for staged / `completed`). Rejected: `IN_REVIEW` -> `NOT_APPROVED`.
   - Managed publishing ON: `IN_REVIEW` -> `APPROVED_NOT_PUBLISHED` -> (manual Console publish) -> `PUBLISHED`. Rejected: `NOT_APPROVED`.
   - With `changesNotSentForReview=true` after a rejection: `NOT_SENT_FOR_REVIEW` until user clicks "Send for review" in Console (no API to send).
   - `PUBLISHED` includes partial rollouts and halted-resumable releases; staged rollout progress/halt/complete is then driven via `edits.tracks.update` (status `inProgress` / `halted` / `completed`, `userFraction`) as in earlier sections.
   - Note `releases.list` returns max 20 and excludes obsolete releases; polling interval 10 min per existing sync plan.

### How we will use it
- Google "Release" step = `edits.insert` -> `tracks.update` (production, status `inProgress`/`completed`) -> `edits.commit` (`changesInReviewBehavior=ERROR_IF_IN_REVIEW` default) = effectively "submit for review". There is no separate "release after approval" API call on Google.
- UI states for Google production release: Submitting -> In review (`IN_REVIEW`) -> Approved, awaiting manual publish in Play Console (`APPROVED_NOT_PUBLISHED`; show deep link to Play Console Publishing overview, no action button) -> Live (`PUBLISHED`) / Rejected (`NOT_APPROVED`) / Needs sending in Console (`NOT_SENT_FOR_REVIEW`).
- Disable any "Release now" button for Google; if app is configured/inferred managed-publishing-on, the Done-when walk for Google ends at `APPROVED_NOT_PUBLISHED` + manual Console publish; with it off, it ends automatically at `PUBLISHED`. Staged rollout controls (increase %, halt, resume, complete) are only enabled once `PUBLISHED`.
- Store a per-app user-editable "managed publishing" hint plus auto-inference from observed `APPROVED_NOT_PUBLISHED`.
- Remaining UNCONFIRMED: transition guarantees above; whether any production commit skips review; whether a non-production (testing track) commit ever lands in `APPROVED_NOT_PUBLISHED`; Console "Publish changes" naming (help page truncated in fetch).

## Gap fill: Play error reasons and per-method permissions are almost entirely UNCONFIRMED

Researched 2026-10-12. Method: discovery doc re-read, developers.google.com reference + guide pages (raw HTML), Play Console Help, google.rpc `code.proto`, and error bodies quoted in public issue trackers (googlesamples / Triple-T / vendor docs). No Play service-account credentials were available, so NO live probe against a real app was done. Headline: Google publishes NO per-method permission table and NO Play error-reason catalogue. The "Error codes" table on the edits reference page is empty (page last updated 2026-09-28). Everything below is tagged by evidence level: CONFIRMED-PRIMARY (Google doc/proto), OBSERVED (verbatim error body in a third-party issue/doc), UNCONFIRMED.

### A. Error envelope (CONFIRMED-PRIMARY)
- Unauthenticated probe (done live): `POST https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.example.x/edits` with no token -> `401`, `{error:{code:401, message:"Request is missing required authentication credential...", status:"UNAUTHENTICATED", details:[{"@type":"type.googleapis.com/google.rpc.ErrorInfo", reason:"CREDENTIALS_MISSING", domain:"googleapis.com", metadata:{method:"google.play.publishingapi.v3.EditsService.Insert", service:"androidpublisher.googleapis.com"}}]}}`. So the new-style envelope has `error.status` (canonical google.rpc.Code name) and `error.details[].reason` (ErrorInfo). The legacy `error.errors[]` array (`domain`, `reason`, `message`, `location`, `locationType`) is also still emitted by Play for many errors (see OBSERVED rows). Classify on `status` + HTTP code first, `errors[].reason` / `details[].reason` second, message text last.
- Canonical status -> HTTP mapping, https://github.com/googleapis/googleapis/blob/master/google/rpc/code.proto (fetched): NOT_FOUND 404; PERMISSION_DENIED 403; UNAUTHENTICATED 401; RESOURCE_EXHAUSTED 429; FAILED_PRECONDITION 400; INVALID_ARGUMENT 400; ALREADY_EXISTS 409; ABORTED 409; UNAVAILABLE 503; DEADLINE_EXCEEDED 504; INTERNAL 500.
- Edits reference https://developers.google.com/android-publisher/api-ref/rest/v3/edits : "Potential HTTP error codes include 5xx for server errors and 409 for concurrency issues." (no reason strings given). Generic search-snippet text also mentions `400 invalidValue`/`required`, `403 userInsufficientPermission` for the older Edits docs: UNCONFIRMED (not on the current page; could not re-fetch the table).

### B. Requested cases

| Case | HTTP / status / reason | Evidence |
|---|---|---|
| Edit expired / invalidated / unknown edit id | `404` `{errors:[{domain:"androidpublisher", reason:"editNotFound", message:"Edit not found for this application."}], message same}` for an edit id the server does not know (verbatim in https://github.com/googlesamples/android-play-publisher-api/issues/39 and https://github.com/Triple-T/gradle-play-publisher/issues/777). Whether an edit invalidated by someone else's commit / Console change returns exactly this, or `409` (`ABORTED`, "concurrency issues" per edits page), or `400`: UNCONFIRMED. | OBSERVED for unknown id; invalidation case UNCONFIRMED |
| versionCode not found / not uploaded | No confirmed reason or message. Best primary hint: bad `versionCodes` in a release -> `400 INVALID_ARGUMENT`-class error. Only confirmed related string: `apkUpgradeVersionConflict: "APK specifies a version code that has already been used."` (upload path, not ours; https://github.com/ulizama/TiFastlane/issues/44). Another observed 403: `domain:"androidpublisher", reason:"multiApkApiLevelInversion", message:"UPGRADE_TRIGGERS_DOWNGRADE: from version 70000 to version 60200."` (https://github.com/googleapis/google-api-nodejs-client/issues/820). | UNCONFIRMED reason; do not hard-match |
| `CHANGES_ALREADY_IN_REVIEW` | `400`, `status:"FAILED_PRECONDITION"`, ErrorInfo `reason:"CHANGES_ALREADY_IN_REVIEW"`, message "You already have changes in review. Cancel this review or wait for it to complete before you try again." Returned by `edits.commit` only when `changesInReviewBehavior=ERROR_IF_IN_REVIEW`. "this won't invalidate the edit" (so no retry with a new edit needed; re-commit after cancelling). Default behaviour (unset) is `CANCEL_IN_REVIEW_AND_SUBMIT`, which silently cancels the existing review. | CONFIRMED-PRIMARY https://developers.google.com/android-publisher/api-ref/rest/v3/edits/commit + [DISC] `changesInReviewBehavior` enum (`CHANGES_IN_REVIEW_BEHAVIOR_TYPE_UNSPECIFIED`, `CANCEL_IN_REVIEW_AND_SUBMIT`, `ERROR_IF_IN_REVIEW`) |
| Missing Play Console permission / service account not invited | `403`, `status:"PERMISSION_DENIED"`, `reason:"forbidden"`, message "The caller does not have permission". Same body is returned when the app is not visible to the account or the API is not yet propagated. Also `403` when Android Publisher API is disabled in the GCP project: message "Google Play Android Developer API has not been used in project N before or it is disabled" (wait minutes after enabling). | OBSERVED (https://pugpig.helpjuice.com/google-play-store/troubleshooting-google-play-service-account-errors-and-permissions-problems ; bitrise report https://discuss.bitrise.io/t/failed-to-perform-edit-insert-call-error-googleapi-error-403-the-caller-does-not-have-permission-forbidden/18649). Cannot distinguish "no permission" from "app not in account" by status alone |
| Package not found | Two shapes seen: (1) `404`, `errors:[{domain:"global", reason:"applicationNotFound", location:"packageName", locationType:"parameter"}]`, message "No application was found for the given package name." (https://github.com/googlesamples/android-play-publisher-api/issues/2 , https://github.com/Triple-T/gradle-play-publisher/issues/441; 2018-era). (2) newer: `404`, `status:"NOT_FOUND"`, `reason:"notFound"`, message "Package not found: <pkg>." (pugpig page above). Treat HTTP 404 on `edits.insert` as "package not found / not accessible"; match either reason. Google: API only works for an existing app "that has at least one APK uploaded" (https://developers.google.com/android-publisher/edits). | OBSERVED |
| Quota exceeded | Not documented for Play. https://developers.google.com/android-publisher/quotas says only: default 3000 queries/minute per bucket, buckets independent, view in Cloud Console, request increase (no status/reason, no retry guidance). By google.rpc mapping it should be `429 RESOURCE_EXHAUSTED`; `403 rateLimitExceeded` / `userRateLimitExceeded` (legacy Google API reasons) not confirmed for Play. Implement: treat 429 AND (403 whose reason/message contains `rateLimit`/`quota`) as retryable with exponential backoff + jitter (Google EMM API guidance: ~2 s + jitter, doubling; https://developers.google.com/android/work/play/emm-api/v1/usage). Discovery doc text for Orders still says quota "defaults to 200K daily"; quotas page (as fetched) has no daily cap; treat daily cap as possible and unconfirmed. | UNCONFIRMED reason |

### C. Edit lifecycle facts (CONFIRMED-PRIMARY, https://developers.google.com/android-publisher/edits and /edits/workflow)
- "Each user may have only a single edit open at a time." Creating a new edit invalidates the user's existing edit.
- "if anyone commits an edit or makes changes to an app through the Play Console ... all other edits for the app (owned by any user) are invalidated." Console changes made during an edit discard it.
- Invalid commit "will throw an exception and have no effect."
- `AppEdit.expiryTimeSeconds` = "time (as seconds since Epoch) at which the edit will expire" [DISC]; TTL length is not documented (UNCONFIRMED). Gotcha: a node issue shows a script computing `Date.now()+120` (ms) as expiry; irrelevant to us because the server sets it.
- Implication for us: the sync's per-app `edits.insert` invalidates any edit that the same service account has open for that app, including one a release operation is mid-flight on. Serialize ALL Play edit use per (account, package) with an in-process mutex/queue; never run sync concurrently with a release for the same app. Different service accounts on the same app also invalidate each other.

### D. Permissions for a read-only service account
- [DISC] `Grant.appLevelPermissions` enum (complete, 2026-10-12): `CAN_ACCESS_APP` (deprecated, view app info), `CAN_VIEW_FINANCIAL_DATA`, `CAN_MANAGE_PERMISSIONS` (Admin), `CAN_REPLY_TO_REVIEWS`, `CAN_MANAGE_PUBLIC_APKS` (production release), `CAN_MANAGE_TRACK_APKS` (testing-track release), `CAN_MANAGE_TRACK_USERS` (testing tracks + tester lists), `CAN_MANAGE_PUBLIC_LISTING` (store presence), `CAN_MANAGE_DRAFT_APPS`, `CAN_MANAGE_ORDERS`, `CAN_MANAGE_APP_CONTENT`, `CAN_VIEW_NON_FINANCIAL_DATA` (View app information, read-only), `CAN_VIEW_APP_QUALITY` (vitals/crashes), `CAN_MANAGE_DEEPLINKS`. (Supersedes the section 1 list; adds `CAN_VIEW_APP_QUALITY`, `CAN_MANAGE_DRAFT_APPS`, `CAN_MANAGE_APP_CONTENT`, `CAN_MANAGE_ORDERS`, `CAN_MANAGE_DEEPLINKS`.)
- Play Console Help https://support.google.com/googleplay/android-developer/answer/9844686 : "View app information (read-only)" = read-only access to all app info, not financial; "View app quality information (read-only)" = Android vitals, pre-launch reports and "basic information about artifacts, tracks, and releases"; "Release apps to testing tracks" = upload drafts, create/edit/roll out testing releases, edit release notes for apps not active in production, "doesn't allow users to publish apps to production"; "Release to production..." = create/edit/roll out production releases; "Manage testing tracks and edit tester lists" = tester lists/testing config.
- Per-method requirement: NOT DOCUMENTED by Google. The reference pages for `edits.insert`, `edits.tracks.list`, `edits.tracks.get`, `edits.tracks.releases.list` list only the OAuth scope `https://www.googleapis.com/auth/androidpublisher` and say nothing about Console permissions (verified for edits.insert and edits.commit). So:
  - `edits.insert`: whether it succeeds for a user holding only `CAN_VIEW_NON_FINANCIAL_DATA` / `CAN_VIEW_APP_QUALITY`: UNCONFIRMED. Edit semantics (a writable draft) suggest it may be rejected with 403 `forbidden` for view-only accounts; the only way to know is a live probe.
  - `edits.tracks.list` / `tracks.get`: Help text implies `CAN_VIEW_APP_QUALITY` covers "tracks and releases" basic info; but these methods require an edit id, so they inherit the `edits.insert` question. UNCONFIRMED.
  - `applications.tracks.releases.list` (no edit; "returns max 20 releases" [DISC] per earlier section): the edit-free path. Most promising for a view-only sync. Permission requirement UNCONFIRMED; probe it first.
- Confirmed upper bounds (documented meaning): testing-track release ops need `CAN_MANAGE_TRACK_APKS`; production release/rollout/halt need `CAN_MANAGE_PUBLIC_APKS`; testers need `CAN_MANAGE_TRACK_USERS`.

### E. Live probe protocol (to turn UNCONFIRMED into CONFIRMED; needs one test app + 2 service accounts)
1. SA-viewer: invited with only "View app information (read-only)"; SA-quality: only "View app quality information"; SA-track: only "Release apps to testing tracks". For each run, log full JSON body: `POST edits` -> `GET edits/{id}/tracks` -> `GET applications/{pkg}/tracks/{track}/releases` (verify exact path against [DISC]) -> `DELETE edits/{id}`.
2. Edit invalidation: insert edit E1; insert edit E2 with the same SA; `GET E1/tracks`, `POST E1:commit`; record HTTP/status/reason. Repeat with E1 invalidated by a Console change.
3. Unknown versionCode: PUT a track with `releases:[{status:"draft", versionCodes:["999999"]}]` then validate/commit; record body.
4. Package typo, and valid package not shared with SA: compare `404` vs `403` bodies.
5. CHANGES_ALREADY_IN_REVIEW: commit with `changesInReviewBehavior=ERROR_IF_IN_REVIEW` while a prod release is in review.
6. Quota: not worth provoking; implement generic 429/403-rate-limit backoff.

### F. How we will use it (adapter classification; match on status + reason, always keep raw body in the audit log)
- `PlayError.kind` derivation, in order:
  1. HTTP 401 (`UNAUTHENTICATED`, or `invalid_grant` from token endpoint) -> `auth` (bad/revoked key); no retry; show "check service account JSON".
  2. HTTP 429, or 403 with reason/message containing `rateLimit`|`quota` -> `rate_limited`; retry with backoff (max ~5), honour `Retry-After` if present.
  3. HTTP 403 `PERMISSION_DENIED`/`forbidden` -> `permission_denied`; message "service account lacks permission or app not shared; also check API enabled in the GCP project and wait for invite propagation"; one delayed retry only for accounts invited < 1 h ago (propagation UNCONFIRMED).
  4. HTTP 404 `applicationNotFound`/`notFound` on `edits.insert` -> `package_not_found`; 404 `editNotFound` on any edit-scoped call -> `edit_invalid`.
  5. HTTP 409, or `editNotFound` -> `edit_invalid`: the planned "retry once" = discard stale edit id, `edits.insert` a fresh edit, re-read the track, re-apply the intended change, commit. Only auto-retry when the operation is idempotent against re-read state (PUT full releases list computed from the fresh read); otherwise surface to user.
  6. HTTP 400 `FAILED_PRECONDITION` + reason `CHANGES_ALREADY_IN_REVIEW` -> `already_in_review`: use `ERROR_IF_IN_REVIEW` explicitly on production submits so we never silently cancel a review; ask user to confirm cancel (re-commit with `CANCEL_IN_REVIEW_AND_SUBMIT`). Edit remains valid.
  7. Other 400 -> `invalid_request` (includes unknown versionCode; surface `error.message`).
  8. 5xx / 503 -> `transient`; retry with backoff.
- Setup docs: instruct "Users and permissions -> invite service account email -> app permissions". Minimum for dashboard read-only sync: UNCONFIRMED; safe recommendation until probed = "View app information (read-only)" + "View app quality information (read-only)" + "Release apps to testing tracks" (the last because `edits.insert` may need a write-capable role); add "Release to production..." only for accounts that should submit/rollout production; add "Manage testing tracks and edit tester lists" only for tester management. Also: enable Google Play Android Developer API in the service account's GCP project; app needs at least one uploaded build.
- Sync design change: prefer the edit-free `applications.tracks.releases.list` (if probe confirms view-only works) to avoid invalidating in-flight edits; fall back to insert/tracks.list/delete otherwise.

## v2 rework: developer-account users, grants, artifacts (2026-12-06; ADR-0024, ADR-0025)
Checked against androidpublisher v3 discovery revision 20261203 (the feasibility check of the rework).

- **Users API (usable).** Resources `users` and `grants`, all under `developers/{developer}` (the Developer ID is the
  number after `/developers/` in a Play Console URL). `users.list` (`pageSize=-1` for all, `nextPageToken`),
  `users.create` (`{email, developerAccountPermissions}`), `users.patch` (`updateMask=developerAccountPermissions`),
  `users.delete`; `grants.create` (`{packageName, appLevelPermissions}`), `grants.patch`
  (`updateMask=appLevelPermissions`), `grants.delete` (by package). There is no `users.get` and no `grants.list`:
  every read is `users.list`, with `User.grants` (output only; `packageName` empty = a draft app). `User.partial`
  is true when the caller cannot manage the user fully (always the owner). `accessState` values INVITED,
  INVITATION_EXPIRED, ACCESS_GRANTED, ACCESS_EXPIRED; unknown values pass through. The caller needs the account
  permission Admin (all permissions), `CAN_MANAGE_PERMISSIONS_GLOBAL`; changes can take up to 48 hours. A caller
  without it gets 403, which the tool turns into a setup hint. The permission enums (developer level, about 20
  values with the `_GLOBAL` suffix; app level, about 14 values without it) are copied verbatim from the discovery
  document into a test fixture. UNCONFIRMED until a live run: whether `users.create` sends an invitation, the error
  shape for a non-admin caller, and whether the service account appears in `users.list`.
- **Artifacts: no delete.** `bundles.list` and `apks.list` (inside an edit) list artifacts with `versionCode` and
  `sha256`; there is **no delete or deactivate method for bundles or APKs**, and no upload date. The tool's Play
  builds page is read-only and says so.
- **Testers: not in the API.** `edits.testers` exposes only `googleGroups` per track. Individual testers, email
  lists and the opt-in (join) link of a track are not in the API, so the tool shows the groups read-only and an
  admin stores the join link by hand (it is never derived from the package name).
