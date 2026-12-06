# v2 rework: six primary functions

Status: design of 2026-12-06, **built** on 2026-12-06 (as-built notes and deviations: `ARCHITECTURE.md` §13, and the
"As built" paragraphs in §4.5, §4.6 and §4.8 below). Scope: `BRIEF.md` "Amendment 2026-12-06" (binding). Inputs: the code gap
analysis and the store-API feasibility check (App Store Connect OpenAPI 4.6.1, androidpublisher v3 discovery
revision 20261203). Where this doc and the code disagree, the code is the truth and this doc is the change request.
Everything already built (usage stats, backup, audit log, health, icons, advanced release controls) stays.

Fixed constraints: no SDKs (ADR-0009), **no new dependency** (ADR-0007; nothing here needs one), no component
library (ADR-0010), every Play commit `ERROR_IF_IN_REVIEW` (ADR-0013), on-demand reads for drill-downs (ADR-0015),
layering of ARCHITECTURE.md §4. Roles stay `admin | member` (no `users.role` change).

Terms: **channel** = production, one TestFlight beta group, or one Play track. **Store user** = a user of the
App Store Connect team or the Play Console developer account. **Tool user** = a login of this app.

---

## 1. Information architecture

### 1.1 Routes

| Function | Route | Role | Reads |
|---|---|---|---|
| 6 Dashboard | `/` | M | snapshots only (`channels`) |
| Product overview | `/products/[id]` | M | snapshots only |
| 1 Production | `/products/[id]/production/apple`, `/production/google` | M | fresh `getReleaseContext` (ADR-0015) |
| 2 Channels (list) | `/products/[id]/channels/apple`, `/channels/google` | M | snapshot (`channels`) |
| 2+3 Channel detail | `/products/[id]/channels/apple/[groupId]` | M | fresh `listBuilds(appId, { groupId })` + `listGroupTesters` |
| 2+3 Channel detail | `/products/[id]/channels/google/[track]` | M (stored link edit: A) | fresh `getReleaseContext` + `getTrackTesters` + `play_join_links` |
| 5 Builds | `/products/[id]/builds/apple`, `/builds/google` | M read, A expire | fresh `listBuilds` |
| 4 Store users | `/admin/store-users` (account index), `/admin/accounts/[accountId]/users` | A | fresh user lists |
| Function index | `/products/[id]/production`, `/channels`, `/builds` | M | redirect to the first linked store (Apple first) |

Existing routes:

| Old route | Becomes |
|---|---|
| `/products/[id]/apple` (`?group=<id>`) | `page.tsx` = `redirect()` to `/channels/apple` (with `group` → `/channels/apple/<id>`) |
| `/products/[id]/google` (`?testers=<t>`, `?promote=1`) | redirect to `/channels/google` (`testers` → `/channels/google/<t>`) |
| `/products/[id]/release/apple` | redirect to `/production/apple` |
| `/products/[id]/release/google` | redirect to `/production/google` |
| old `actions.ts` (+ tests) in those four directories, and `P/actions.test.ts` which imports two of them | stay untouched in the feature wave (flow tests import them), deleted / trimmed by W11a |
| `/products/[id]/settings`, `/products/new`, `/admin/accounts*`, `/admin/users`, `/admin/backup`, `/audit`, `/health` | unchanged |

### 1.2 Navigation

- Top nav (`navItemsFor`): Dashboard · Audit log · Health · admin: Store accounts · **Store users** (`/admin/store-users`)
  · **Tool users** (`/admin/users`, label only) · Backup.
- New `src/app/(app)/products/[productId]/layout.tsx` renders `ProductTabs` (client, `usePathname`) above every
  product page: Overview · Production · Channels · Builds · Settings (admin). Under production/channels/builds with
  both stores linked it adds an Apple | Google toggle that links to the sibling path. The layout renders no `<h1>`.
- Dashboard channel rows link with `channelHref(productId, row)`: production → `/production/<store>`, group →
  `/channels/apple/<groupId>`, track → `/channels/google/<track>`. Attention chips keep `entryHref`, retargeted to
  the same routes. As built: an Apple build entry carries `refs.groupId` (an external group that holds the build
  first, else an internal one) and links to `/channels/apple/<groupId>`; without it (a build in no group, or a
  snapshot written before the field existed) the link is the channel list, with no fragment.

### 1.3 Components

| Component | Fate |
|---|---|
| `ui/*`, `product/{action-form,confirm-action,refresh-button,sync-status}`, `release/{release-shell,action-dialog,phased}` | reused as is |
| `ui/channel-state-badge.tsx`, `ui/select-table.tsx`, `ui/copy-field.tsx`, `ui/setup-hint.tsx`, `product/product-tabs.tsx` | **new** (foundation), §1.4 |
| `dashboard/dashboard-table.tsx`, `store-cell.tsx`, `entry-link.ts`, `entry-text.ts` | changed: channel rows instead of bucket lines; `channelHref` added |
| `product/store-pane.tsx` | changed: channel table + attention chips + stats; the "Open wizard / TestFlight / tracks" buttons go |
| `release/apple-wizard.tsx` | changed into the production view: "Live" card, "Send build to review" form, pending-version panel with the existing controls |
| `release/apple-draft-form.tsx` | kept only for stage `unresolved` ("Edit version"); the one-step form is new (`components/production/apple-send-form.tsx`) |
| `release/play-wizard.tsx`, `play-release-form.tsx` | changed: production view + one form; package-name token only when the plan supersedes a release |
| `testflight/builds-table.tsx`, `build-menu.tsx`, `add-to-group.tsx` | **removed** by W7 once the old page is a redirect; replaced by `components/channels/apple/*` and `components/builds/*` |
| `testflight/groups-list.tsx`, `testers-panel.tsx` | changed: channel list rows; public-link controls; multi-email add |
| `play/tracks-table.tsx` | changed into the channel list; `promote-form`, `promote-review`, `build-picker` reused on the track page (target fixed to the page's track) |
| `accounts/account-form.tsx`, `account-actions.tsx` | changed: Developer ID (Google), "User management" status |

### 1.4 Shared primitives (foundation; native elements, ADR-0010)

```ts
// ui/channel-state-badge.tsx
// quiet = gray tone and the label "Draft" (a slot with `quiet: true`, §3.3); state 'empty' is always gray
export function ChannelStateBadge(props: { state: ChannelState; title?: string; quiet?: boolean }): JSX.Element
// ui/select-table.tsx  ('use client'): a <table> with a checkbox column inside the caller's <form>
export interface SelectRow { id: string; cells: ReactNode[]; disabledReason?: string; warn?: string }
export function SelectTable(props: { name: string; head: ReactNode[]; rows: SelectRow[]; selectable: boolean;
  onSelectionChange?: (ids: string[]) => void }): JSX.Element   // posts name=<id> per checked row; select-all skips disabled rows
// ui/copy-field.tsx ('use client'): read-only input + Copy button (navigator.clipboard)
export function CopyField(props: { value: string; label: string }): JSX.Element
// ui/setup-hint.tsx: a neutral (not red) card: title, steps, optional link
export function SetupHint(props: { title: string; steps: string[]; href?: string; hrefLabel?: string }): JSX.Element
```

---

## 2. Adapters

All new methods throw only `StoreError`. New methods are built in separate files and spread into the adapter object
like the stats methods (`AppleStatsMethods`): `AppleBuildMethods`, `AppleUserMethods`, `GoogleBuildMethods`,
`GoogleUserMethods` (types exported from the interface files).

### 2.1 `AppleStore` additions (`src/lib/stores/apple/interface.ts`)

```ts
/** on demand (ADR-0015): every build of the app, newest first, plus all beta groups.
 *  opts.groupId: only builds assigned to that group; opts.maxPages: 1..5, default 5 (200 builds per page) */
listBuilds(appId: string, opts?: { groupId?: string; maxPages?: number }): Promise<AppleBuildInventory>;
/** on demand: the beta groups of the app only (sync call C, one request) */
listBetaGroups(appId: string): Promise<AppleBetaGroup[]>;
/** irreversible; PATCH expired=true; one build per call (Apple has no batch) */
expireBuild(buildId: string): Promise<void>;
/** external groups only; returns the group as Apple now reports it */
updateGroupPublicLink(groupId: string, patch: ApplePublicLinkPatch): Promise<AppleBetaGroup>;
/** on demand; needs a team key with the Admin role (403 → StoreError permission) */
listTeamUsers(): Promise<AppleTeamUser[]>;
listTeamInvitations(): Promise<AppleTeamInvitation[]>;
/** the complete visible-apps list of one user, all pages (for users with `visibleAppsTruncated`) */
listUserVisibleApps(userId: string): Promise<AppleVisibleApp[]>;
inviteTeamUser(input: AppleTeamInviteInput): Promise<AppleTeamInvitation>;
updateTeamUser(userId: string, patch: AppleTeamUserPatch): Promise<AppleTeamUser>;
/** irreversible; never retried */
removeTeamUser(userId: string): Promise<void>;
cancelTeamInvitation(invitationId: string): Promise<void>;
```
Unchanged signatures, changed behaviour: `readAppState` (PROCESSING builds, new group fields), `getReleaseContext`
(`builds` = newest 50 iOS builds in **any** state; eligibility is decided in the domain), `findAscUser`.
**Bulk tester add needs no adapter method**: the API has no batch endpoint (one `POST /v1/betaTesters` per email),
so the service calls the existing `addTester` once per email through `runStoreBatch` (§4.2).
Names avoid `inviteUser` (taken by the tool-user service), so the grep guards of §7.4 stay exact.

### 2.2 Apple types (`src/lib/stores/apple/types.ts`)

```ts
export type AppleProcessingState = 'PROCESSING' | 'FAILED' | 'INVALID' | 'VALID';   // AppleBuild.processingState stays string
export interface AppleBetaGroup {                 // + three fields; filled with defaults by reclassify (§3.6)
  id: string; name: string; isInternal: boolean; hasAccessToAllBuilds: boolean;
  publicLinkEnabled: boolean; publicLink: string | null;
  publicLinkId: string | null; publicLinkLimitEnabled: boolean; publicLinkLimit: number | null;
}
export interface AppleInventoryBuild extends AppleBuild {
  /** include=appStoreVersion; state = appVersionState ?? mapped appStoreState */
  storeVersion: { id: string; versionString: string; state: string } | null;
}
export interface AppleBuildInventory { builds: AppleInventoryBuild[]; groups: AppleBetaGroup[]; truncated: boolean }
export interface ApplePublicLinkPatch { enabled?: boolean; limitEnabled?: boolean; limit?: number | null }  // limit 1..10000
export type AppleUserRole = 'ADMIN' | 'FINANCE' | 'ACCOUNT_HOLDER' | 'SALES' | 'MARKETING' | 'APP_MANAGER' | 'DEVELOPER'
  | 'ACCESS_TO_REPORTS' | 'CUSTOMER_SUPPORT' | 'CREATE_APPS' | 'CLOUD_MANAGED_DEVELOPER_ID'
  | 'CLOUD_MANAGED_APP_DISTRIBUTION' | 'GENERATE_INDIVIDUAL_KEYS';
export interface AppleVisibleApp { id: string; name: string | null }
export interface AppleTeamUser {
  id: string; username: string;                   // username = Apple Account email
  firstName: string | null; lastName: string | null;
  roles: string[];                                // AppleUserRole values; unknown values pass through
  allAppsVisible: boolean; provisioningAllowed: boolean;
  visibleApps: AppleVisibleApp[]; visibleAppsTruncated: boolean;   // more than limit[visibleApps]=50
}
export interface AppleTeamInvitation extends Omit<AppleTeamUser, 'username'> { email: string; expirationDate: ISO | null }
export interface AppleTeamInviteInput { email: string; firstName: string; lastName: string; roles: AppleUserRole[];
  allAppsVisible: boolean; provisioningAllowed: boolean; visibleAppIds: string[] }
export interface AppleTeamUserPatch { roles: AppleUserRole[]; allAppsVisible: boolean; provisioningAllowed: boolean;
  /** undefined = app access is not touched (no `relationships.visibleApps` in the PATCH);
   *  an array = the COMPLETE new list (full replacement); ignored when allAppsVisible */
  visibleAppIds?: string[] }
```
`AppleTeamInvitation.expirationDate` and the included `visibleApps` of invitations are parsed as optional
(missing → `null` / `[]`, §9).

### 2.3 Apple LIVE calls (`src/lib/stores/apple/live/`)

| Method | Call |
|---|---|
| `listBuilds` | `GET /v1/builds?filter[app]={id}&filter[preReleaseVersion.platform]=IOS&sort=-uploadedDate&limit=200&include=preReleaseVersion,buildBetaDetail,betaGroups,appStoreVersion,betaAppReviewSubmission&limit[betaGroups]=50` + `fields[builds]=version,uploadedDate,expirationDate,expired,processingState,buildAudienceType,usesNonExemptEncryption,preReleaseVersion,buildBetaDetail,betaGroups,appStoreVersion,betaAppReviewSubmission`, `fields[appStoreVersions]=versionString,appVersionState,appStoreState`, the existing `fields[...]` of sync call B. No `filter[expired]`, no `filter[processingState]`. Follows `links.next`, max 5 pages (1000 builds); more → `truncated: true`. `opts.groupId` adds `filter[betaGroups]={groupId}`; `opts.maxPages` lowers the page cap. In parallel: `GET /v1/apps/{id}/betaGroups?limit=200` (sync call C). |
| `listBetaGroups` | `GET /v1/apps/{id}/betaGroups?limit=200` (sync call C alone, same parser). |
| `listUserVisibleApps` | `GET /v1/users/{id}/visibleApps?limit=200&fields[apps]=name`, all pages. |
| `expireBuild` | `PATCH /v1/builds/{id}` body `{data:{type:'builds',id,attributes:{expired:true}}}`. 409 → `state_conflict`, 422 → `validation`. |
| `updateGroupPublicLink` | `PATCH /v1/betaGroups/{id}` attributes ⊆ `publicLinkEnabled`, `publicLinkLimitEnabled`, `publicLinkLimit` (only the keys present in the patch). |
| `listTeamUsers` | `GET /v1/users?limit=200&include=visibleApps&limit[visibleApps]=50&fields[users]=username,firstName,lastName,roles,allAppsVisible,provisioningAllowed,visibleApps&fields[apps]=name`, all pages. |
| `listTeamInvitations` | `GET /v1/userInvitations?limit=200&include=visibleApps&limit[visibleApps]=50&fields[apps]=name`, all pages. |
| `inviteTeamUser` | `POST /v1/userInvitations` attributes `email, firstName, lastName, roles, allAppsVisible, provisioningAllowed`; `relationships.visibleApps.data` when `!allAppsVisible`. 409 → `state_conflict`. |
| `updateTeamUser` | `PATCH /v1/users/{id}` attributes `roles, allAppsVisible, provisioningAllowed`; `relationships.visibleApps.data` (full list) only when `!allAppsVisible` **and** `patch.visibleAppIds` is defined. A role-only change sends no relationship. |
| `removeTeamUser` | `DELETE /v1/users/{id}` (no retry). |
| `cancelTeamInvitation` | `DELETE /v1/userInvitations/{id}`. |
| `readAppState` (changed) | call B: `filter[processingState]=PROCESSING,VALID` (was `VALID`); calls B and C parse `publicLinkId, publicLinkLimitEnabled, publicLinkLimit` (add them to `fields[betaGroups]` in B). Still 3 calls. |
| `getReleaseContext` (changed) | builds query: drop `filter[processingState]`, `filter[expired]`, `filter[buildAudienceType]`; keep iOS, `sort=-uploadedDate`, `limit=50`; `fields[builds]` includes `buildAudienceType,expired,processingState`. |

The API has no delete call for builds and none is written. `expired:false` is never sent. Implementation note
for W1: the guard of §7.4 scans code with comments stripped, so the method `'DELETE'` followed by a `/v1/builds`
path must not appear in any string or call (a comment may mention it).

### 2.4 `GoogleStore` additions (`src/lib/stores/google/interface.ts`, `types.ts`)

```ts
/** on demand: E{ bundles.list · apks.list · tracks.list }, no commit */
listBuilds(pkg: string): Promise<PlayBuildInventory>;
/** developer-account users; no edit, no edit lock, ADR-0013 does not apply */
listDeveloperUsers(developerId: string): Promise<PlayDeveloperUser[]>;
createDeveloperUser(developerId: string, input: PlayUserCreateInput): Promise<PlayDeveloperUser>;
updateDeveloperUser(developerId: string, email: string, developerAccountPermissions: string[]): Promise<PlayDeveloperUser>;
deleteDeveloperUser(developerId: string, email: string): Promise<void>;
createGrant(developerId: string, email: string, grant: PlayGrant): Promise<PlayGrant>;
updateGrant(developerId: string, email: string, packageName: string, appLevelPermissions: string[]): Promise<PlayGrant>;
deleteGrant(developerId: string, email: string, packageName: string): Promise<void>;

export interface PlayArtifact { versionCode: string; type: 'bundle' | 'apk'; sha256: string | null }
export interface PlayBuildInventory { artifacts: PlayArtifact[]; tracks: PlayTrack[] }
export interface PlayReleaseContext { /* existing fields */ apks: PlayBundle[] }        // + apks
/** the API string verbatim; known values: INVITED, INVITATION_EXPIRED, ACCESS_GRANTED, ACCESS_EXPIRED; others pass through */
export type PlayAccessState = string;
export interface PlayGrant { packageName: string; appLevelPermissions: string[] }
export interface PlayDeveloperUser {
  email: string; accessState: PlayAccessState;
  developerAccountPermissions: string[];          // enum names verbatim; unknown values pass through
  grants: PlayGrant[];                            // from User.grants (output only); packageName '' = draft app
  partial: boolean;                               // true = cannot be fully managed by the API (always for the owner)
  expirationTime: string | null;
}
export interface PlayUserCreateInput { email: string; developerAccountPermissions: string[] }
```
**Nothing is added for tester writes.** `getTrackTesters` stays the only tester method (read-only Google Groups);
the API exposes neither individual emails nor a join link.

| Method | Call (relative to `PLAY_BASE_URL`) |
|---|---|
| `listBuilds` | `E{ GET applications/{pkg}/edits/{editId}/bundles · GET …/apks · GET …/tracks }` |
| `getReleaseContext` (changed) | + `GET …/edits/{editId}/apks` in the same edit |
| `listDeveloperUsers` | `GET developers/{developer}/users?pageSize=-1`; `nextPageToken` followed if present |
| `createDeveloperUser` | `POST developers/{developer}/users` body `{email, developerAccountPermissions}` |
| `updateDeveloperUser` | `PATCH developers/{developer}/users/{email}?updateMask=developerAccountPermissions` |
| `deleteDeveloperUser` | `DELETE developers/{developer}/users/{email}` |
| `createGrant` | `POST developers/{developer}/users/{email}/grants` body `{packageName, appLevelPermissions}` |
| `updateGrant` | `PATCH developers/{developer}/users/{email}/grants/{packageName}?updateMask=appLevelPermissions` |
| `deleteGrant` | `DELETE developers/{developer}/users/{email}/grants/{packageName}` |

`PlayRequest.method` gains `'PATCH'`. `pathTemplate` for these calls is the literal template above, so no email
reaches a log line. Scope stays `PLAY_SCOPE`. There is no `users.get` and no `grants.list`: every read is `users.list`.

### 2.5 MOCK behaviour

World additions (`mock/fixture.ts`, written by the foundation F0a; later waves do not edit the seed):

```ts
export interface MockAppleTeam { canManageUsers: boolean; users: AppleTeamUser[]; invitations: AppleTeamInvitation[] }
export interface MockPlayDeveloper { developerId: string; canManageUsers: boolean; users: PlayDeveloperUser[] }
export interface MockSeed { /* existing */ appleTeam: MockAppleTeam; playDeveloper: MockPlayDeveloper }
export interface MockGoogleApp { /* existing */ apks: string[] }
// MockAppleApp.ascUsers is removed: an ASC user of an app = a team user with allAppsVisible or the app in visibleApps
```
One team and one developer account serve every mock account (the world is not account-scoped today).
`mock/world.ts` gains `setMockUserManagement(world, store: Store, enabled: boolean): void` (flips
`appleTeam.canManageUsers` / `playDeveloper.canManageUsers`), so the setup-hint path can be walked in mock mode
through the health-page mock controls (§4.8) and set directly in tests.

The foundation (F0a) also rewrites the three `ascUsers` readers of `mock/apple.ts` to `appleTeam.users` (a user of
an app = a team user with `allAppsVisible` or the app in `visibleApps`), so `findAscUser` and the internal-group
`addTester` rule already work on team users when the foundation ends.

| Method | MOCK rule |
|---|---|
| `listBuilds` (Apple) | every build of the app, newest first (`opts.groupId`: only builds with that group id); `storeVersion` from the version whose `build.id` matches; `truncated: false` |
| `listBetaGroups` | the groups of the app, as `readAppState` |
| `listUserVisibleApps` | the full `visibleApps` of the user; `permission` / `not_found` like the other team methods |
| `createVersion`, `updateVersion` (versionString), `setVersionBuild` | **new rule, as LIVE**: a build can be attached only to a version whose `versionString` equals the build's `marketingVersion`; renaming a version that holds a build of another train, or attaching such a build → `validation` ("The build's version does not match"). `createVersion` with a build follows the same rule |
| `readAppState` | `syncBuilds` keeps `processingState ∈ {PROCESSING, VALID}` and `!expired` |
| `getReleaseContext` (Apple) | all builds, newest first, max 50 |
| `expireBuild` | unknown id → `not_found`; already expired → `state_conflict`; else `expired=true`, `expirationDate=now`, `internalState`/`externalState='EXPIRED'`, `groupIds=[]`. The mock does not refuse live/in-review builds (Apple's rule is unverified); the service guard does |
| `updateGroupPublicLink` | internal group → `state_conflict`; limit outside 1..10000 → `validation`; enabling creates `publicLinkId` (`nextId`) and `publicLink='https://testflight.apple.com/join/<id>'`; disabling sets `publicLink=null` and keeps the limit fields |
| team user methods | `!appleTeam.canManageUsers` → `permission` (403, code `FORBIDDEN_ERROR`) on all six. Invite: email already a user or invited → `state_conflict`; creates an invitation expiring in 3 days. Update: `ACCOUNT_HOLDER` in the old or new roles → `state_conflict`; `allAppsVisible=false` with any role outside `APPLE_LIMITABLE_ROLES` (APP_MANAGER, DEVELOPER, MARKETING, SALES, CUSTOMER_SUPPORT; the mock keeps its own copy of the five names, it does not import the domain) → `validation`; `visibleAppIds` undefined leaves the user's apps unchanged. Remove: account holder → `state_conflict`. Unknown ids → `not_found` |
| `findAscUser` | any team user with that username (case-insensitive); `addTester` to an internal group uses the per-app rule above |
| `listBuilds` (Google) | bundles ∪ apks with deterministic `sha256`, tracks as `readAppState` |
| developer user methods | `developerId !== playDeveloper.developerId` → `not_found`; `!canManageUsers` → `permission`. Create: existing email → `state_conflict` (`ALREADY_EXISTS`); `accessState='INVITED'`. Update/delete of a `partial` user → `permission`. Grant create for an existing package → `state_conflict`; update/delete of a missing grant → `not_found`. Every mutation is visible in the next `listDeveloperUsers` |

Seed additions (deterministic; existing ids stay): Acme Tickets gets builds `b-t-430` (PROCESSING, newest),
`b-t-418` (VALID, `INTERNAL_ONLY`), `b-t-360` (VALID, expired), `b-t-355` (INVALID); its public group gets a link
with limit 500; an internal `hasAccessToAllBuilds` group must exist on one app. Team: `owner@acme.example`
(ACCOUNT_HOLDER + ADMIN, all apps), `alice@acme.example` (ADMIN), `finance@acme.example` (FINANCE), and the former
per-app `ascUsers` as DEVELOPER / APP_MANAGER users with exactly their former apps visible; one invitation
`erin@acme.example` (DEVELOPER, Tickets). Play: `com.acme.tickets` gets `apks: ['300']` and an empty closed track
`partners`; developer `4700000000000000001` with the owner (`partial: true`), the mock service account
(`CAN_MANAGE_PERMISSIONS_GLOBAL`, email = `MOCK_GOOGLE_CLIENT_EMAIL` imported from `mock/credentials.ts`, because the
self-lockout guard compares against the account's `keyIdentity`; asserted in `fixture.test.ts`), one user with a
Tickets grant, one `INVITED`, one `INVITATION_EXPIRED`. Both `canManageUsers` flags are seeded `true`; the mock
Google account has no Developer ID until an admin enters `4700000000000000001`, so the `no_developer_id` setup view
is visible without any control. No user with more than 50 visible apps is seeded: truncation is tested with a
builder. Every seeded build keeps `marketingVersion` equal to the `versionString` of the version it
is attached to (the new mock rule above).

---

## 3. Domain (`src/lib/domain`, pure, time is a parameter)

### 3.1 Channel model (`types.ts`, `channels.ts`)

```ts
export type ChannelState = 'available' | 'in_review' | 'waiting_for_review' | 'rejected' | 'rolling_out' | 'halted'
  | 'approved' | 'processing' | 'needs_action' | 'empty';
export type ChannelKind = 'production' | 'testflight_internal' | 'testflight_external' | 'play_internal' | 'play_closed' | 'play_open';
export interface ChannelSlot {
  version: string | null; build: string | null;      // Apple: version string + build number; Play: release name + max versionCode
  state: Exclude<ChannelState, 'empty'>; rawState: string;
  rollout?: SnapshotRollout; hint?: string; since?: string | null;
  quiet?: true;                // a plain draft: shown gray as "Draft", not counted as attention (§3.3)
  refs: SnapshotEntryRefs;
}
export interface ChannelRow {
  key: string;                 // 'apple:production' | 'apple:group:<groupId>' | 'google:track:<track>'
  store: Store; kind: ChannelKind;
  name: string;                // 'Production' | group name | 'Internal testing' | 'Closed testing · <track>' | 'Open testing'
  state: ChannelState;         // next.state when next is rolling_out or halted; else current.state; 'empty' when current is null
  current: ChannelSlot | null; // what (most) users/testers of the channel get now
  next: ChannelSlot | null;    // a newer item on its way (rolling out, halted, in review, rejected, approved, …)
  groupId?: string; track?: string;
  publicLink?: string | null;  // testflight_external with the link enabled
  allBuilds?: boolean;         // TestFlight group with hasAccessToAllBuilds
}
export function appleChannels(state: Pick<AppleAppState, 'versions' | 'builds' | 'groups'>): ChannelRow[];
export function googleChannels(state: Pick<GoogleAppState, 'tracks' | 'summaries'>, labels: Readonly<Record<string, string>>): ChannelRow[];
export const CHANNEL_STATE_META: Record<ChannelState, { label: string; tone: 'green' | 'blue' | 'amber' | 'red' | 'gray' }>;
// the per-item mappings of §3.2, exported for FRESH store data (production views, channel detail); the row builders call them
export function appleVersionSlot(v: AppleVersion): ChannelSlot;
export function testflightBuildSlot(build: AppleBuild, group: AppleBetaGroup): ChannelSlot;
export function playReleaseSlot(j: JoinedRelease, labels: Readonly<Record<string, string>>): ChannelSlot;
/** the betaReview fallback of §3.2; implemented by the foundation (used by channels.ts and build-usage.ts) */
export function effectiveExternalState(build: AppleBuild): string | null;
```
`StoreSnapshot.channels` is **optional** (`channels?: ChannelRow[]`): a row whose reclassify failed stays on
schema 1 without it (ADR-0012). Every reader of stored JSON uses `snapshot.channels ?? []`.
The foundation ships stubs with these exact signatures (`appleChannels` / `googleChannels` return `[]`; the three
slot functions return `{ version: null, build: null, state: 'needs_action', rawState: '', refs: {} }`), W4a
implements them. Wave-5 packages (W6, W7, W8a, W8b) use the slot functions and never re-implement a table of §3.2.
Labels: Available, In review, Waiting for review, Rejected, Rolling out, Halted, Approved, Processing, Needs action,
Empty. Tones: green / blue / blue / red / blue / amber / amber / gray / amber / gray.

Row selection rule (same for every channel): order the channel's items newest first (Apple `uploadedDate`,
versions by `createdDate`; Play `maxVersionCode`). Let `L` = the newest item whose state is `available`,
`rolling_out` or `halted` (a "live-ish" item).

1. `L` is `rolling_out` or `halted` **and** an older `available` item exists (a phased / staged rollout over a
   fully live version): `current` = the newest such older `available` item (what most users have), `next` = `L`.
   An item newer than `L` in another state is not shown in the row (it is still in `entries` / attention).
2. Otherwise `current = L` and `next` = the newest item that is newer than `L` and has another state.
3. No `L`: `current` = the newest item, `next = null`.
4. No items: `current = null`, `state = 'empty'`.

`ChannelRow.state` = `next.state` when `next` is `rolling_out` or `halted`, otherwise `current.state`. So Play
production with 100 `completed` and 101 halted at 5 % reads "Production · 100 Available · next 101 Halted 5 %" and
the row state is `halted`; without an older live release (first rollout) case 2 gives `current` = 101.

Rows emitted:

| Store | Rows, in order |
|---|---|
| Apple | `Production`; then every beta group: internal groups by name, then external groups by name |
| Google | `production`; the internal track (`internal` or `qa`; when the API returned **both**, two rows named `Internal testing · internal` and `Internal testing · qa`); every closed track by name; `beta` (open) **only when it has a release or a summary** (as built, the same rule guards the channel page and sending a build: `unusedOpenTrackRefusal`, "Open testing holds no release…"); names containing `:` (form factor) never |

Google track names are the union of `state.tracks` and `Object.keys(state.summaries)`, exactly as `trackNames()`
in `classify-google.ts` builds it (a release in review on a track that `tracks.list` did not return keeps its
row). Summaries are read only through `trackSummaries(state.summaries, track)` (an error object reads as null).

Channel items:
- Apple production: the live version (`liveVersion`), the pending version (`pendingVersion`), and, while the live
  version's phased release is ACTIVE or PAUSED, the **previous** version exactly as `appleVersionEntries` picks it
  (the newest older version in `READY_FOR_DISTRIBUTION`, else `REPLACED_WITH_NEW_VERSION`; which one Apple reports
  is unconfirmed), mapped to `available` with the existing `PHASED_PREVIOUS_HINT`. A `PREPARE_FOR_SUBMISSION`
  version without a build is not an item. Any other `REPLACED_WITH_NEW_VERSION` version is not an item.
- TestFlight group `g`: builds with `!expired`, `processingState ∈ {PROCESSING, VALID}` and
  (`groupIds.includes(g.id)` or `g.isInternal && g.hasAccessToAllBuilds`).
- Play track: `joinReleases(track.releases, trackSummaries(summaries, track))` (summary-only releases included).

### 3.2 State mapping (exact; anything not listed → `needs_action` with hint `Unknown state <raw>`)

Apple production (`versionState(v)`):

| Raw | ChannelState | Hint |
|---|---|---|
| `READY_FOR_DISTRIBUTION`, phased none / INACTIVE / COMPLETE | `available` | |
| `READY_FOR_DISTRIBUTION`, phased ACTIVE | `rolling_out` | rollout `phased` day N |
| `READY_FOR_DISTRIBUTION`, phased PAUSED | `halted` | Phased release paused |
| `WAITING_FOR_REVIEW` | `waiting_for_review` | |
| `IN_REVIEW`, `WAITING_FOR_EXPORT_COMPLIANCE` | `in_review` | |
| `PENDING_DEVELOPER_RELEASE` | `approved` | Approved: release when ready |
| `PENDING_APPLE_RELEASE` | `approved` | Held until the matching OS release |
| `PROCESSING_FOR_DISTRIBUTION` | `processing` | Going live (up to 24 h) |
| `REJECTED`, `METADATA_REJECTED`, `INVALID_BINARY` | `rejected` | |
| `READY_FOR_REVIEW` | `needs_action` | Assembled, not submitted |
| `PREPARE_FOR_SUBMISSION` (with build) | `needs_action`, `quiet` | Draft |
| `DEVELOPER_REJECTED` | `needs_action` | Prepared, not submitted |
| `ACCEPTED` | `needs_action` | Partially accepted: resolve or remove the rejected item |
| `REMOVED_FROM_SALE`, `DEVELOPER_REMOVED_FROM_SALE`, `PENDING_CONTRACT` | `needs_action` | Removed from sale / Pending contract |

TestFlight build in a group (`testflightBuildSlot`). External groups read `externalState`, internal groups
`internalState`. One fallback rule, stated once and the same as `appleBuildEntries` in `classify-apple.ts`: for an
**external** group, when `externalState` is null or `READY_FOR_BETA_SUBMISSION` and the build has a
`betaReview`, the effective state is taken from `betaReview.state` (`WAITING_FOR_REVIEW` →
`WAITING_FOR_BETA_REVIEW`, `IN_REVIEW` → `IN_BETA_REVIEW`, `REJECTED` → `BETA_REJECTED`; any other value keeps
`externalState`). Then, first match wins on the effective state:

| Condition | ChannelState | Hint |
|---|---|---|
| `expired`, or state `EXPIRED` (as built; row selection never sees one, the group page shows the badge "Expired") | `needs_action` | Expired |
| `processingState = PROCESSING` or state `PROCESSING` | `processing` | |
| external `IN_BETA_TESTING`, `READY_FOR_BETA_TESTING`, `BETA_APPROVED` | `available` | |
| internal `IN_BETA_TESTING`, `READY_FOR_BETA_TESTING` | `available` | |
| external `WAITING_FOR_BETA_REVIEW` | `waiting_for_review` | Beta App Review |
| external `IN_BETA_REVIEW` | `in_review` | Beta App Review |
| `IN_EXPORT_COMPLIANCE_REVIEW` | `in_review` | Export compliance review |
| external `BETA_REJECTED` | `rejected` | Beta App Review rejected |
| external `READY_FOR_BETA_SUBMISSION` | `needs_action` | Ready to submit for beta review |
| `MISSING_EXPORT_COMPLIANCE` | `needs_action` | Missing export compliance |
| `PROCESSING_EXCEPTION` | `needs_action` | Processing exception |
| state null (no fallback applied) | `needs_action` | State not reported |

Google release on any track (`playPhase(j)`):

| Phase | ChannelState | Hint |
|---|---|---|
| `completed` | `available` | |
| `inProgress` | `rolling_out` | rollout `staged`, fraction kept on every track |
| `halted` | `halted` | Rollout halted |
| `in_review` | `in_review` | |
| `approved_unpublished` | `approved` | Publish in Play Console |
| `not_approved` | `rejected` | See Play Console |
| `not_sent` | `needs_action` | Send for review in Play Console |
| `draft` | `needs_action`, `quiet` | Draft |
| `unknown` | `needs_action` | Unknown state |

Google never yields `waiting_for_review` or `processing` (the API has no such state). `placeRelease` and the
`entries` mapping stay as they are.

### 3.3 Snapshot (`SNAPSHOT_SCHEMA = 2`)

`StoreSnapshot` gains `channels?: ChannelRow[]`, written by `classifyApple` / `classifyGoogle`. `entries`, `stage`
and the `attention` column keep their meaning (attention = `needs_action` + `rejected` entries), so the "needs
attention" filter and sort, and the stored `attention` value, do not change.

Row state and attention are two views of the same items and are kept consistent by one rule: a slot whose item is
classified into the `draft` bucket of `entries` (Apple `PREPARE_FOR_SUBMISSION` with a build, Play `draft`) gets
`quiet: true`; the badge shows it gray as "Draft" and it is not attention. In the other direction
`PENDING_DEVELOPER_RELEASE` is `approved` in the row and stays a `needs_action` entry (the row is amber and the
"Needs attention" filter shows it). `dashboard.test.ts` asserts on the seed and on built cases: every channel slot
in state `rejected`, or `needs_action` without `quiet`, belongs to a cell with `attention > 0`; a cell whose only
non-available slot is `quiet` has `attention = 0`.

`DashboardCell` gains `channels: ChannelRow[]` (`snapshot.channels ?? []`). The old fields `live`,
`publicTesting`, `privateTesting`, `privateChannelCount` and `pendingReview` are replaced by the channel rows;
`needsAction`, `rejected`, `attention`, `stage`, `reviewStateKnown`, `freshness`, `stats` stay. Order of work:
W4a **adds** `channels`; W5 stops reading the old fields in the components and marks them `@deprecated` in
`dashboard.ts` (it does not remove them: flow tests 01, 02, 03, 04 and 06 still read them); W11a removes the
fields together with the flow rewrites.

### 3.4 Build usage (`build-usage.ts`)

```ts
export type BuildListState = 'processing' | 'valid' | 'invalid' | 'failed' | 'expired';   // expired wins over processingState
export type VersionRole = 'live' | 'in_review' | 'approved' | 'editable' | 'past' | 'unknown';
export function versionRole(state: string): VersionRole;
export type AppleBuildUse =
  | { kind: 'store_version'; versionId: string; versionString: string; state: string; role: VersionRole }
  | { kind: 'group'; groupId: string; name: string; internal: boolean; viaAllBuilds: boolean }
  | { kind: 'beta_review'; state: string };
export interface AppleBuildRow { build: AppleInventoryBuild; label: string; state: BuildListState; uses: AppleBuildUse[]; expire: ExpireDecision }
/** second, independent source for the expire guard: the versions of a fresh getReleaseContext (include=build) */
export type ProtectedBuilds = ReadonlyMap<string, { refusal: ExpireRefusal; reason: string }>;   // key = build id
export function protectedBuilds(versions: readonly AppleVersion[]): ProtectedBuilds;
export function appleBuildRows(inv: AppleBuildInventory, protectedIds?: ProtectedBuilds): AppleBuildRow[];   // newest upload first
export interface PlayBuildRow { versionCode: string; type: 'bundle' | 'apk'; label: string; name: string | null;
  sha256: string | null; tracks: PlayCandidatePlacement[]; where: string }
export function playBuildRows(inv: PlayBuildInventory, labels: Readonly<Record<string, string>>): PlayBuildRow[];
```
`versionRole(state)` is an exact table that **fails closed** (expiry is irreversible):

| Version state | Role |
|---|---|
| `READY_FOR_DISTRIBUTION`, `REMOVED_FROM_SALE`, `DEVELOPER_REMOVED_FROM_SALE` (the current version; it can go back on sale) | `live` |
| `WAITING_FOR_REVIEW`, `IN_REVIEW`, `WAITING_FOR_EXPORT_COMPLIANCE`, `READY_FOR_REVIEW`, `REJECTED`, `METADATA_REJECTED`, `INVALID_BINARY`, `ACCEPTED` (all can sit in an open submission; the inventory has no submissions) | `in_review` |
| `PENDING_DEVELOPER_RELEASE`, `PENDING_APPLE_RELEASE`, `PROCESSING_FOR_DISTRIBUTION` | `approved` |
| `PREPARE_FOR_SUBMISSION`, `DEVELOPER_REJECTED` (allow-list) | `editable` |
| `REPLACED_WITH_NEW_VERSION` | `past` |
| anything else (`PENDING_CONTRACT`, a new state) | `unknown` |

`protectedBuilds(versions)` (pure; `versions` from a fresh `getReleaseContext`, the same `include=build` read the
release screen uses) returns, per build id: `live_version` for the build of every version with role `live`;
`in_store_review` for role `in_review` / `approved`; `unknown_version_state` for role `unknown`; and
`live_version` ("Build of version <v>, still served during the phased release") for the build of the previous
version (the newest older `READY_FOR_DISTRIBUTION` or `REPLACED_WITH_NEW_VERSION` version) while the live
version's phased release is ACTIVE or PAUSED. Builds of `editable` and other `past` versions are not in the map.
`appleBuildRows(inv, protectedIds)` merges the map into the row: a build found there gets a `store_version` use
when the inventory relationship did not supply one, and `allowedExpire` reads both. A build is therefore protected
when **either** source says so; an empty `include=appStoreVersion` relationship cannot make the live build
expirable.

Group use: `groupIds`, plus internal `hasAccessToAllBuilds` groups for unexpired VALID builds (`viaAllBuilds`).
`beta_review` use: effective external state (the fallback rule of §3.2) ∈ {`WAITING_FOR_BETA_REVIEW`, `IN_BETA_REVIEW`}.
`playBuildRows` reuses `playCandidates` (which gains `apks` input and a `type` field).

### 3.5 Guards

```ts
// build-usage.ts — expire
export type ExpireRefusal = 'already_expired' | 'not_processed' | 'live_version' | 'in_store_review'
  | 'unknown_version_state' | 'in_beta_review';
export interface ExpireDecision { refusal: ExpireRefusal | null; reason: string | null; confirmReasons: string[] }
export function allowedExpire(row: Pick<AppleBuildRow, 'build' | 'state' | 'uses'>, protectedIds?: ProtectedBuilds): ExpireDecision;
```
| Condition (first match) | Result |
|---|---|
| `state = expired` | refusal `already_expired`, "Already expired" |
| `state ≠ valid` | refusal `not_processed`, "Only processed builds can be expired" |
| the build id is in `protectedIds` | that entry's refusal and reason |
| a `store_version` use with role `live` | refusal `live_version`, "Build of the live version <v>" |
| a `store_version` use with role `in_review` or `approved` | refusal `in_store_review`, "Build of version <v>, in App Store review" |
| a `store_version` use with role `unknown` | refusal `unknown_version_state`, "Version <v> is in state <raw>: check App Store Connect" |
| a `beta_review` use | refusal `in_beta_review`, "In Beta App Review" |
| otherwise | allowed; `confirmReasons` = one line per `group` use ("In group <name>") and per `editable` version use ("Attached to version <v>") |

"In store review" in the BRIEF is read as App Store review **and** Beta App Review: both block. A build attached
to a `past` version (other than the phased previous one) is expirable without confirmation.
A build with `confirmReasons.length > 0` is expired only when its id is in the request's `confirmInUseIds`
(the ids the dialog showed as in use, §4.7); a build that became in use after the dialog was rendered is refused
with "Now in use: review and confirm again".

```ts
// release-stage.ts — one-step send (Apple)
export type AppleReleaseAction = /* existing */ | 'sendToReview';      // offered in stages none, draft, ready_for_review
export function sendToReviewRefusal(stage: AppleStageDetail): string | null;   // null = allowed
export type AppleSendIneligible = 'expired' | 'processing' | 'invalid' | 'internal_only' | 'no_marketing_version'
  | 'used_by_version' | 'version_already_used';
export function appleSendEligibility(build: AppleBuild, versions: readonly AppleVersion[]): { reason: AppleSendIneligible; text: string } | null;
```
`sendToReviewRefusal`: `settling` → "The previous submission is still settling"; `in_review` → "A version is in
review: cancel it first"; `unresolved` → "Resolve the rejected items first"; `awaiting_release` → "Version <v> is
approved: release it first"; `releasing` → "A version is going live"; `null` stage → "Unknown state: use App Store
Connect". `appleSendEligibility`, first match: expired → "Expired"; PROCESSING → "Still processing"; FAILED/INVALID →
"Invalid binary"; `INTERNAL_ONLY` → "Internal-only build"; `marketingVersion` null → `no_marketing_version`
"The build reports no version"; attached to a version whose state is not `PREPARE_FOR_SUBMISSION`,
`DEVELOPER_REJECTED`, `READY_FOR_REVIEW` or a rejected state → "Used by version <v>"; `marketingVersion` equals the
`versionString` of any version outside those same states (live, replaced, in review, approved, removed) →
`version_already_used` "Version <v> was already used: upload a build with a new version number".
The version string of the one-step send is **always** `build.marketingVersion` (Apple attaches a build only to
the version of its own train); it is not an input. A build with a version number lower than the live one is not
detected here (no reliable ordering of version strings): Apple's error is shown verbatim (§9).
`allowedAppleActions` keeps `saveDraft` and `submitForReview` (used by the `unresolved` edit and by resume).

```ts
// play-candidates.ts — one-step send (Google production)
export type PlaySendIneligible = 'not_newer_than_live' | 'already_rolling_out';
export function playSendEligibility(c: PlayCandidate, production: readonly PlayTrackRelease[]): { reason: PlaySendIneligible; text: string } | null;
```
`not_newer_than_live`: versionCode ≤ the highest versionCode of a `completed` production release.
`already_rolling_out`: the versionCode is in an `inProgress` or `halted` production release. The stage guard stays
`allowedPlayActions(stage).includes('startRelease')`. `allowedPromote` is unchanged (production is not a promote target).

```ts
// release-stage.ts — channels
export function groupSendRefusal(build: AppleBuild, group: AppleBetaGroup, siblings?: readonly AppleBuild[]): string | null;
export function needsBetaReview(build: AppleBuild, group: AppleBetaGroup): boolean;
export function publicLinkRefusal(group: AppleBetaGroup, patch: ApplePublicLinkPatch): string | null;
```
`needsBetaReview` = `!group.isInternal && build.externalState === 'READY_FOR_BETA_SUBMISSION'` and no `betaReview`
in WAITING_FOR_REVIEW / IN_REVIEW: the same allow-list as `allowedBuildActions` (`submitBetaReview` is offered
only in that state), so the kept `submitBetaReview` service never refuses what the plan contains. A rejected build
is never resubmitted automatically. `groupSendRefusal` = the reasons of today's `refuse()` plus, for **external**
groups only: `BETA_REJECTED` → "Rejected in Beta App Review"; `MISSING_EXPORT_COMPLIANCE` → "Declare export
compliance first"; `PROCESSING_EXCEPTION` → "Processing exception"; and, when `needsBetaReview` and a build in
`siblings` (the other builds of the inventory) with the same `marketingVersion` is in `WAITING_FOR_BETA_REVIEW` /
`IN_BETA_REVIEW` → "Build <n> of version <v> is already in Beta App Review" (Apple reviews one build per version
at a time). `publicLinkRefusal`: internal group →
"Internal groups have no public link"; limit not an integer 1..10000 → "The limit must be 1 to 10,000".
`TestFlightBuildAction` loses the never-produced `addTester` / `removeTester`.

```ts
// store-users.ts
export const APPLE_ROLE_LABELS: Record<AppleUserRole, string>;
export const APPLE_ASSIGNABLE_ROLES: readonly AppleUserRole[];          // every role but ACCOUNT_HOLDER
export const APPLE_LIMITABLE_ROLES: readonly AppleUserRole[];           // APP_MANAGER, DEVELOPER, MARKETING, SALES, CUSTOMER_SUPPORT
export const PLAY_DEVELOPER_PERMISSIONS: readonly { value: string; label: string; deprecated?: true }[];
export const PLAY_APP_PERMISSIONS: readonly { value: string; label: string; deprecated?: true }[];
export function appleUserRefusal(user: AppleTeamUser): string | null;   // ACCOUNT_HOLDER → "The Account Holder is managed by Apple"
export function appleRolesRefusal(input: Pick<AppleTeamUserPatch, 'roles' | 'allAppsVisible' | 'provisioningAllowed' | 'visibleAppIds'>): string | null;
export function playUserRefusal(user: PlayDeveloperUser, serviceAccountEmail: string, op: 'update' | 'remove' | 'grant', next?: string[]): string | null;
export const STORE_USER_SETUP: Record<Store, { title: string; steps: string[] }>;   // the 403 hint, §6.3
```
`appleRolesRefusal`: empty roles; a role outside `APPLE_ASSIGNABLE_ROLES`; `allAppsVisible=false` with **any**
role outside `APPLE_LIMITABLE_ROLES` (allow-list: Apple lets app access be limited only for those five) or with
`provisioningAllowed`; `allAppsVisible=false` with `visibleAppIds` defined and empty. `playUserRefusal`:
`partial` → "This user cannot be managed through the API"; the service account itself (`user.email` equals
`serviceAccountEmail`, case-insensitive; the caller passes `account.keyIdentity`, a public column, no secret is
decrypted) on `remove`, on `update` when `next` drops `CAN_MANAGE_PERMISSIONS_GLOBAL`, and on **every** `grant`
operation (create, update or delete of its own per-app grant) → "This would lock the tool out".

Apple self-lockout, stated explicitly: the Account Holder is blocked by `appleUserRefusal` and always keeps admin
rights, so no last-Admin guard is needed. The tool cannot tell which team user owns an *individual* API key, so
it cannot guard against removing or demoting that user; instead the remove dialog (C2) and the role-change dialog
carry the line "If the API key is an individual key of this user, the tool loses access", and
`STORE_USER_SETUP.apple` and security.md require a **team** key (§6.3, §9). There is no common role
vocabulary across the stores: Apple shows roles, Google shows permission checkboxes. Deprecated permissions are
shown when present and cannot be newly ticked; values missing from the catalogue are shown raw and preserved.
Catalogue values come from the discovery document enums (`User.developerAccountPermissions`,
`Grant.appLevelPermissions`); the starting list is `CAN_VIEW_FINANCIAL_DATA_GLOBAL`,
`CAN_MANAGE_PERMISSIONS_GLOBAL` ("Admin (all permissions)"), `CAN_EDIT_GAMES_GLOBAL`, `CAN_PUBLISH_GAMES_GLOBAL`,
`CAN_REPLY_TO_REVIEWS_GLOBAL`, `CAN_MANAGE_PUBLIC_APKS_GLOBAL`, `CAN_MANAGE_TRACK_APKS_GLOBAL`,
`CAN_MANAGE_TRACK_USERS_GLOBAL`, `CAN_MANAGE_PUBLIC_LISTING_GLOBAL`, `CAN_MANAGE_DRAFT_APPS_GLOBAL`,
`CAN_CREATE_MANAGED_PLAY_APPS_GLOBAL`, `CAN_MANAGE_ORDERS_GLOBAL`, `CAN_MANAGE_APP_CONTENT_GLOBAL`,
`CAN_VIEW_NON_FINANCIAL_DATA_GLOBAL`, `CAN_VIEW_APP_QUALITY_GLOBAL`, `CAN_MANAGE_DEEPLINKS_GLOBAL`, deprecated
`CAN_SEE_ALL_APPS`, `CAN_CHANGE_MANAGED_PLAY_SETTING_GLOBAL`; app level: the same names without `_GLOBAL` where they
exist, plus deprecated `CAN_ACCESS_APP`. This starting list is **not** authoritative (the feasibility check counts
20 developer-level and 14 app-level values). W4b copies both enums verbatim from the androidpublisher v3 discovery
document (`schemas.User.properties.developerAccountPermissions.items.enum` and
`schemas.Grant.properties.appLevelPermissions.items.enum`, without the `*_UNSPECIFIED` values) into
`src/lib/domain/__fixtures__/play-permission-enums.json` and `store-users.test.ts` asserts that the two catalogues
equal the fixture exactly; app-level names are never derived by stripping a suffix. If the document cannot be
read in the session, the test is written against the list above and the item stays open in §9.

### 3.6 Reclassify compatibility (ADR-0012)

- Bump `SNAPSHOT_SCHEMA` to `2`. Boot `reclassifyAll` already rewrites every row with a lower schema version; no SQL
  migration touches `snapshots`. **The bump is done by W4a, not by the foundation**: the foundation keeps
  `SNAPSHOT_SCHEMA = 1` and only adds the optional `channels` field, so no database booted between the foundation
  and W4a is stamped schema 2 with empty channels. The single `SNAPSHOT_SCHEMA` line of `domain/types.ts` is the
  one line of that file W4a may edit, in the same change that makes the classifiers write real channels.
- A row whose reclassify failed keeps schema 1 and has no `channels` (ADR-0012): every reader uses
  `snapshot.channels ?? []` (`queries.ts`, `getAppleChannelList`, `getPlayChannelList`, `setPlayJoinLink`), and
  `queries.test.ts` covers a schema-1 error row.
- A schema-1 row holds everything `channels` needs (`apple.versions/builds/groups`, `google.tracks/summaries`).
- `isGroup` stays tolerant (the three new group fields are not required). `reclassify` maps stored groups to
  `{ ...g, publicLinkId: g.publicLinkId ?? null, publicLinkLimitEnabled: g.publicLinkLimitEnabled ?? false, publicLinkLimit: g.publicLinkLimit ?? null }`
  before classifying, so a rewritten row is fully typed. The link fields become real on the next sync.
- `isBuild` and `isTrack` do not change. A restore of an older backup runs the same reclassify (backup.md §4).
- `reclassify.test.ts` gets a stored schema-1 Apple and Google fixture and asserts `channels` and the defaults.

---

## 4. Services and actions

Rules for every item below: server action = guard (`requireUser` / `requireAdmin`) → zod → service →
`revalidatePath('/products/[productId]', 'layout')` (or the account path). Services re-read the store and re-check
the pure guard inside the audited path. **In the feature wave (wave 5) no existing service export is removed or
changes its signature** (old actions and flow tests still import them); W11a removes dead ones.
Pages resolve the store app of a product through the existing `getProductView` / `ProductAppView` of
`services/queries.ts` (W6 may use `findAppleReleaseApp`); feature packages add no helper to `queries.ts` (W5 owns
it and keeps `getProductView`, `ProductView` and the `ProductAppView` fields `id, store, storeRef, name, snapshot`
frozen: it may only add fields).

### 4.1 Role matrix

| Capability | Role | Enforced in |
|---|---|---|
| Production (send, cancel, resubmit, release, phased, rollout) | M | action `requireUser` |
| Channels: send build, remove build, beta review, export compliance, promote | M | action `requireUser` |
| Testers add/remove, public link enable/disable/limit | M | action `requireUser` |
| Builds list (both stores) | M | page `requireUser` |
| **Expire builds** | A | action `requireAdmin` + `assertAdmin(actor)` in the service |
| **Store users** (all reads and writes) | A | page/action `requireAdmin` + `runAccountAction` refuses a non-admin actor |
| **Developer ID** set/clear | A | action `requireAdmin` + `assertAdmin(actor)` as the first line of `setDeveloperId` (it uses `recordAudit`, not `runAccountAction`) |
| **Audit rows of store-user actions** (`apple.user.*`, `google.user.*`, `google.grant.*`) | A | `queryAudit` / `auditFilterOptions` hide them from non-admins (§6.2) |
| **Stored Play join link** set/clear | A | action `requireAdmin` + `assertAdmin` in the service; members see and copy it |

`assertAdmin(actor: Actor): void` (in `services/common.ts`) throws `GuardError('Administrators only')`.

### 4.2 Shared plumbing (`src/lib/services/common.ts`, foundation F0b, fully implemented)

```ts
export type BatchItemResult<I, T> =
  | { item: I; status: 'ok'; value: T }
  | { item: I; status: 'refused'; message: string }                          // guard, audited as kind 'guard'
  | { item: I; status: 'error'; kind: StoreErrorKind | 'internal'; message: string }
  | { item: I; status: 'skipped'; message: string };                         // not attempted, not audited
export interface StoreBatchSpec<S extends Store, I, P, T> {
  actor: Actor; storeAppId: string; store: S; action: AuditAction;
  items: readonly I[];                                                       // 1..50, checked by the caller's zod schema
  /** ONE fresh read for the whole batch; a throw refuses the whole batch (one audit row, no store write) */
  prepare: (ctx: StoreActionContext<S>) => Promise<P>;
  /** pure, per item: a string refuses that item */
  guard: (item: I, prepared: P) => string | null;
  target: (item: I, loaded: LoadedStoreApp, prepared: P) => string;
  params: (item: I, prepared: P) => Record<string, unknown>;
  run: (item: I, ctx: StoreActionContext<S> & { prepared: P }) => Promise<T>;
}
export function runStoreBatch<S extends Store, I, P, T>(spec: StoreBatchSpec<S, I, P, T>): Promise<BatchItemResult<I, T>[]>;
```
`runStoreBatch`: restore lock check → load app → `prepare` → for each item in order: `guard` (refusal →
`recordAudit` error kind `guard`) → `withAudit` (one pending-first row per item) → `run`. Items are sequential.
After an item fails with `auth`, `permission` or `rate_limited` the remaining items are `skipped`. One
`refreshApp(…, 'action')` and one +20 s refresh at the end if any item ran. Registered on `runtime().actions`.

```ts
export interface AccountActionContext<S extends Store> { account: StoreAccountRow; store: StoreFor<S> }
export interface AccountActionSpec<S extends Store, T> {
  actor: Actor; storeAccountId: string; store: S; action: AuditAction;
  target: string | ((account: StoreAccountRow) => string);
  params?: Record<string, unknown>;
  check: (ctx: AccountActionContext<S>) => Promise<void>;                    // fresh read + pure guard; GuardError refuses
  run: (ctx: AccountActionContext<S> & { onProgress: ProgressFn }) => Promise<T>;
}
export function runAccountAction<S extends Store, T>(spec: AccountActionSpec<S, T>): Promise<T>;
```
`runAccountAction` (the account-level counterpart of `runStoreAction`, ADR-0027): restore lock check → load the
`store_accounts` row (GuardError "Store account not found") → store must match → actor must be admin → `check`.
A failure up to here is one finished audit row (`recordAudit`, kind `guard` or the StoreError kind). As built: the
Play user services read the Developer ID inside `check`, from the loaded account, so "Enter the Developer ID on the
account page first" is such an audited refusal and comes after the store and admin checks. Then
`withAudit` pending-first (`storeAccountId` set, `storeAppId` and `productId` null, `store` set) → `run` →
finalize. Afterwards `health.usersAccess` is written: `{ status: 'ok', at }` on success, `{ status: 'forbidden', at }`
on a `permission` StoreError (also from `check`). There is no `refreshApp`: store users are never snapshotted.
Registered on `runtime().actions`. `AccountHealth` gains `usersAccess?: { status: 'ok' | 'forbidden'; at: number }`.

`health` is one JSON column written by several paths, so every write is a transactional read-modify-write. The
private `patchHealth` of `sync/run-all.ts` moves to a new shared file `src/lib/sync/account-health.ts` as
`patchAccountHealth(accountId, patch: (h: AccountHealth) => AccountHealth): void` (foundation F0a). F0a also
changes the two writes of `sync/sync-app.ts` (`{ ...account.health, lastOkAt }` and `{ ...account.health,
lastError }`, both built from the row loaded at the start of the sync) to `patchAccountHealth`, so a sync that
overlaps a store-user read cannot write an old `usersAccess` back. `runAccountAction` and `getStoreUsers` write
`usersAccess` only through `patchAccountHealth`. `replaceSecret` (W10a) clears `usersAccess` in the same
transaction that stores the new secret: a new key starts as "not checked".

### 4.3 Production — Apple (`services/apple-release.ts`, `production/apple/actions.ts`)

```ts
/** no versionString: it is always the build's marketingVersion (§3.5) */
export interface AppleSendInput { buildId: string; releaseType: 'MANUAL' | 'AFTER_APPROVAL';
  phased: boolean; whatsNew?: string | null; whatsNewPrefill?: string | null }
export interface AppleSendResult { versionId: string; submissionId: string; reused: boolean; steps: string[] }
export function sendAppleBuildToReview(actor: Actor, storeAppId: string, input: AppleSendInput): Promise<AppleSendResult>;
/** dry run for the dialog: the human-readable steps the send would execute on the given context; throws GuardError on a refusal */
export function describeAppleSend(context: AppleReleaseContext, input: AppleSendInput): string[];
export function getAppleProduction(storeAppId: string): Promise<AppleProductionView>;
```
- One `runStoreAction`, audit action `apple.release.send`, target `<product> · App Store ← <version> (<build>)`.
- `check` (fresh `getReleaseContext`), **every predictable refusal before the first write**:
  1. `sendToReviewRefusal(stage)`;
  2. the build must be in `context.builds` and `appleSendEligibility` must return null; `versionString :=
     build.marketingVersion`;
  3. `planAppleDraft(context, { ...input, versionString })` (existing planner; its `AppleDraftPlanError` becomes a
     GuardError);
  4. the submit rules that today run only inside `store.submitForReview`, on the same context:
     `submitRefusal(openSubmissions)` over **every** open version-holding submission of `context.submissions`, and,
     when `plan.versionId` is not null, `chooseDraft(readyDrafts, plan.versionId)` (a `READY_FOR_REVIEW` draft that
     also holds non-version items is refused). Both are pure and imported from `stores/apple/submit-plan.ts`
     (a domain-free helper of the adapter layer; services may import it); `readyDrafts` / `openSubmissions` are
     selected exactly as the live adapter selects them, and a refusal becomes a GuardError.
  Params get `versionString, buildId, buildNumber, releaseType, phased, steps` (= planner ops + `submit`) and
  `versionId` **only** when an existing version is reused (as `saveAppleDraft` does). Ids that exist only after a
  write (`versionId` of a created version, `submissionId`, `reused`) go to `progress`, never to params (params are
  written once with the pending row, ADR-0017).
- `run`: `executeDraftPlan` (existing, exported for reuse) then `store.submitForReview(appId, versionId, onProgress)`.
  Progress is one object that only grows: `{ planned, done, versionId, submissionId?, reused?, submit? }`. The
  adapter's `onProgress` replaces the whole audit progress (`audit.ts` sets it wholesale), so `run` wraps it:
  `(p) => onProgress({ ...draftProgress, submit: p })`. On a StoreError from the submit step, `e.progress` is merged
  the same way `executeDraftPlan` merges it, with `failedStep: 'submit'`; the draft-step record is never lost.
- **Resumable**: every step is a diff against fresh store state. After a partial failure the stage is `draft` or
  `ready_for_review`, both allow `sendToReview`; the next call plans only the missing steps and `submitForReview`
  reuses a `READY_FOR_REVIEW` draft submission (adapter, `submit-plan.ts`). The page shows "Version <v> is prepared
  but not submitted. Send to review continues from there." whenever the editable version has a build, and prefills
  the form from it.
- Form: build picker (all `context.builds`; ineligible ones disabled with the reason), version string shown
  **read-only** from the picked build's marketing version, What's New (disabled on a first version), release type
  (default MANUAL), phased checkbox. One C1 dialog listing version, build, release type, phased, "What's New:
  yes/no" **and the planned steps** from `describeAppleSend` on the page's context (the page precomputes them per
  eligible build), for example "Rename version 4.0.0 to 3.3.1", "Replace build 415 with 420", "Create version
  3.3.1", "Submit for review". A reused editable version (also an empty one, or one prepared in App Store Connect
  under another number) is therefore always announced before it is renamed. Mirrors the Play dialog, which always
  shows the dry-run. No typed token. The service re-plans on fresh state; the dialog list is information only.
- `AppleProductionView`: `live` = { versionString, build number, build uploadedDate + processingState (joined from
  `context.builds` when present), state `ChannelState` from `appleVersionSlot(v)` (§3.1), releaseType, phased { state, day } }, `pending` (existing
  wizard panels: cancel review, resolve & resubmit, remove item, release (C2), phased controls), `builds` with
  eligibility, `allowed`, `draft` defaults. `buildAppleWizardView` stays until integration.
- No pre-submit check call is added: Apple's `errors[].detail` is shown verbatim and the step record is kept.

### 4.4 Production — Google (`services/google-release.ts`, `production/google/actions.ts`)

```ts
export function sendPlayBuildToProduction(actor: Actor, storeAppId: string, input: SubmitPlayReleaseInput): Promise<PlayCommitResult>;
export function getPlayProduction(storeAppId: string): Promise<PlayProductionView>;
```
- Same audited path and audit action as today (`google.release.submit`); `submitPlayRelease` delegates to it.
- Changes: `check` adds `playSendEligibility`; the package-name token (`assertPackageConfirm`) is required **only
  when the fresh plan supersedes at least one release** (ADR-0013 keeps the typed supersede); otherwise C1.
  The dry-run (`sent`, `superseded`) is always shown in the dialog. `expectSuperseded` stays mandatory.
- Form: build picker from `playCandidates` over bundles ∪ apks (ineligible disabled with reason), release notes,
  "Staged rollout" checkbox + percent, optional release name. Commit policy unchanged (`ERROR_IF_IN_REVIEW`).
- `PlayProductionView.live`: release name, versionCode(s), state `ChannelState` from `playReleaseSlot(j, labels)`
  (§3.1), rollout fraction, lifecycle raw. During a staged rollout the view shows both the fully live release and
  the rolling one (the current/next rule of §3.1).
  Halt, resume, set %, complete (`updatePlayRollout`) stay.

### 4.5 Channels and testers — Apple (`services/testflight.ts`, `channels/apple/actions.ts`)

```ts
export function getAppleChannelList(storeAppId: string): AppleChannelListView;                       // snapshot.channels
export function getAppleChannel(storeAppId: string, groupId: string): Promise<AppleChannelView>;     // fresh listBuilds({ groupId }) + listGroupTesters
export function sendBuildToGroup(actor: Actor, input: BuildGroupInput): Promise<{ betaReview: 'submitted' | 'not_needed' }>;
export function addTesters(actor: Actor, input: { storeAppId: string; groupId: string; testers: AppleTesterInput[] }):
  Promise<BatchItemResult<AppleTesterInput, AppleTester>[]>;
export function setPublicLink(actor: Actor, input: { storeAppId: string; groupId: string; patch: ApplePublicLinkPatch }): Promise<void>;
```
- Read cost (the full inventory is up to 5 pages of 200 builds with five includes): the channel detail page reads
  `listBuilds(appId, { groupId })` (only the group's builds) and loads the "Send a build" picker from
  `listBuilds(appId, { maxPages: 1 })` (newest 200); `sendBuildToGroup` checks on `listBuilds(appId, { maxPages: 1 })`
  (a build older than the newest 200 → GuardError "Build not found among the newest 200 uploads: an older build
  has to be added in App Store Connect"; the Builds page has no send action, so the text does not point there);
  `addTesters` and `setPublicLink` read only `listBetaGroups(appId)`. The unfiltered five-page inventory is used
  only by the builds page and the expire guard (§4.7).
- `channels/apple/actions.ts` re-exposes **every** action of the old `P/apple/actions.ts`, so nothing is lost when
  W11a deletes the old module: send build to group (was `addBuildToGroupAction`), `removeBuildFromGroupAction`,
  `submitBetaReviewAction`, `declareEncryptionAction`, add testers (was `addTesterAction`), `removeTesterAction`,
  plus the public-link action. Its test file covers the zod and role cases that `P/actions.test.ts` holds today
  for tester add and export compliance.
- As built, the guard source of the re-exposed row actions is the read the page shows, never `readAppState` (the
  sync read holds only the newest unexpired PROCESSING / VALID builds, 50 to 150): `removeBuildFromGroup` checks on
  `listBuilds(appId, { groupId })` (any age, expired or not); `submitBetaReview` and `declareEncryption` take an
  optional `groupId` (posted by the group page) and look the build up in `listBuilds(appId, { groupId })` first,
  then in `listBuilds(appId, { maxPages: 1 })`; not found → GuardError "Build not found among the newest 200 builds
  or in this TestFlight group". `encryptionConfirmToken` reads the build number from the snapshot and falls back to
  the same fresh read. The audit target and `version` / `buildNumber` params are named from the fresh build
  (`runStoreAction` resolves a function target again after `check`).
- As built, `removeTester` takes no email from the caller: `check` reads `listBetaGroups` and `listGroupTesters`,
  refuses a tester that is not in the group ("This tester is not in this group") and names the audit target from
  the store's tester (the tester id when it has no email: joined by public link).
- As built, the 24 h Beta App Review count behind `betaReviewWarnings` counts successful
  `apple.tf.beta_review_submit` rows **and** `apple.tf.build_add` rows whose progress shows `submitBetaReview` done.
- `sendBuildToGroup` (replaces `addBuildToGroup` in the UI): one `runStoreAction`, audit `apple.tf.build_add`.
  `check`: locate build and group; `groupSendRefusal(build, group, inventory.builds)` (includes the external-group
  refusals for rejected / missing-compliance / processing-exception builds and the one-build-per-version rule,
  §3.5); plan = [`addBuildToGroup` unless already in the group] + [`submitBetaReview` when `needsBetaReview`];
  an empty plan → GuardError "Already in this group"; when a review is planned, `betaReviewPrecheck` blockers refuse the **whole**
  action before any write ("Beta review is blocked: …"). `run`: the planned steps with progress
  `{ planned, done, failedStep? }`. Params: `buildId, version, buildNumber, groupId, groupName, steps, betaReview`.
  Resume after a failed submit: calling it again plans only `submitBetaReview`; the separate `submitBetaReview`
  service stays for the row button. The dialog (C1) states "will be submitted for Beta App Review" and shows
  `betaReviewWarnings`.
- `addTesters`: `runStoreBatch`, audit `apple.tf.tester_add`, **one audit row per email**, email in the target.
  `prepare`: fresh `listBetaGroups` (group must exist) and, for an internal group, `listTeamUsers` once (a `permission`
  error skips the precheck as today). `guard`: internal group and not a team user with access → `NOT_AN_ASC_USER`.
  A team user with `visibleAppsTruncated` whose first 50 apps do not contain the app counts as "unknown": the item
  is not refused and Apple decides.
  Input: a textarea, one tester per line `email[, first name[, last name]]`, split on newlines / `;`, trimmed,
  deduplicated case-insensitively, each validated with `z.email()`, 1..50. The result table lists every email with
  its status. `addTester` (single) stays and delegates.
- `setPublicLink`: `runStoreAction`, audit `apple.tf.public_link_set`; `check` re-reads groups (`listBetaGroups`) and applies
  `publicLinkRefusal`. UI per external group: link in a `CopyField` (when enabled), Enable / Disable (disable is C1:
  "the current link stops working"), limit form (number 1..10000, "No limit" clears `limitEnabled`).
- Channel detail page: header (group, internal/external, all-builds badge, `ChannelStateBadge`), builds in the
  group with state (`testflightBuildSlot(build, group)`, §3.1) and Remove (an expired build that is still assigned
  stays listed, badge "Expired", and can be removed), "Send a build" picker (the newest 200 builds; ineligible disabled with reason),
  public link card, testers table + add form. Public-link testers have no email: shown as "Joined by public link",
  removable by id. All-builds groups: no send/remove controls.

### 4.6 Channels and join links — Google (`services/play-tracks.ts`, `services/play-links.ts`, `channels/google/actions.ts`)

```ts
export function getPlayChannelList(storeAppId: string): PlayChannelListView;                         // snapshot.channels
export function getPlayChannel(storeAppId: string, track: string): Promise<PlayChannelView>;         // fresh context + testers + link
export function getPlayJoinLinks(storeAppId: string): Record<string, string>;                        // track → url
export function setPlayJoinLink(actor: Actor, input: { storeAppId: string; track: string; url: string | null }): Promise<void>;
```
- Send a build to a track = the existing `previewPromote` + `promoteToTrack` (status `completed`, C1 with the
  dry-run, `expectSuperseded`), target fixed to the page's track; the picker includes APK builds.
  `channels/google/actions.ts` re-exposes every action of the old `P/google/actions.ts` (promote to track and the
  rest), and its test covers the zod and role cases `P/actions.test.ts` holds today for `promoteToTrackAction`.
  `components/play/build-picker.tsx` is owned by W8a (it is shared with the production form); W8b imports it and
  does not edit it. Release states on the track page come from `playReleaseSlot` (§3.1).
- Testers are **read-only**: the Google Groups from `getTrackTesters`, the text "Individual testers and email lists
  are managed in Play Console; the API exposes only Google Groups", and a Play Console link.
- Stored join link: `setPlayJoinLink` is DB-only: `assertAdmin`, the track must be a managed (non-production,
  non-form-factor) track of the last snapshot, `url` must parse as `https:` with host `play.google.com` (≤ 500
  chars) or be null (delete the row); `recordAudit('google.link.set')`. Not `runStoreAction` (no store call).
  Shown in a `CopyField` to everyone; the edit form is rendered for admins only. No link is derived from the
  package name.

### 4.7 Builds (`services/builds.ts`, `builds/apple/actions.ts`)

```ts
export function getAppleBuilds(storeAppId: string): Promise<{ rows: AppleBuildRow[]; truncated: boolean }>;
export function expireAppleBuilds(actor: Actor, input: { storeAppId: string; buildIds: string[]; confirmInUseIds: string[]; confirm: string }):
  Promise<BatchItemResult<string, void>[]>;
export function getPlayBuilds(storeAppId: string): Promise<PlayBuildRow[]>;
```
- `getAppleBuilds` and the expire guard read **two** sources in parallel: `listBuilds(appId)` (full inventory) and
  `getReleaseContext(appId)` (versions with `include=build`), and build rows with
  `appleBuildRows(inventory, protectedBuilds(context.versions))` (§3.4). The page and the guard therefore show and
  enforce the same protection, and it does not rest on the unexecuted `include=appStoreVersion` query alone (§9).
- `expireAppleBuilds`: `assertAdmin`; `confirm` must equal `expire <N>` (N = number of posted ids, 1..50);
  `confirmInUseIds ⊆ buildIds`; `runStoreBatch`, audit `apple.build.expire`, **one row per build**. `prepare`: the
  two fresh reads above → rows. If the inventory is `truncated` and a posted id is not in it → that item is refused
  "Build not found". `guard(id)`: unknown id → "Build not found"; `allowedExpire` refusal → its reason;
  `confirmReasons` non-empty and the id not in `confirmInUseIds` → "Now in use: review and confirm again". `run`:
  `store.expireBuild(id)`. Params: `buildId, version, buildNumber, groups` (count), `confirmedInUse` (boolean, per build).
- Page (Apple): `SelectTable` with Build, Version, Uploaded, State, Used by, checkbox. Rows with an `allowedExpire`
  refusal are not selectable and show the reason; rows with `confirmReasons` show an amber "in use" mark.
  The bulk bar "Expire N builds" opens a C2 dialog: the list, the sentence "Expiry cannot be undone. Testers lose
  access to these builds.", a required checkbox "Expire the N builds that are still in use" when any selected row
  is in use (ticking it posts one `confirmInUseIds=<id>` per in-use build listed in the dialog), and the token
  `expire <N>`. Members see the table without checkboxes.
  After the action the page shows the per-build result table (status + message) from the `ActionResult`
  (`ActionResult` ok branch gains optional `items?: { label: string; status: string; message?: string }[]`).
  The word "delete" does not appear.
- Page (Google): read-only table versionCode, type (AAB/APK), label, tracks; note "The Play API has no upload date
  and cannot delete or deactivate an artifact".

### 4.8 Store users (`services/store-users.ts`, `admin/accounts/[accountId]/users/actions.ts`)

```ts
export type StoreUsersView =
  | { store: 'apple'; state: 'ready'; users: AppleTeamUser[]; invitations: AppleTeamInvitation[]; apps: AppleAppSummary[] }
  | { store: 'google'; state: 'ready'; developerId: string; users: PlayDeveloperUser[]; packages: { packageName: string; name: string }[] }
  | { store: Store; state: 'setup'; reason: 'forbidden' | 'no_developer_id'; hint: { title: string; steps: string[] } };
export function getStoreUsers(accountId: string): Promise<StoreUsersView>;      // other StoreErrors are thrown
export function inviteAppleUser(actor: Actor, accountId: string, input: AppleTeamInviteInput): Promise<void>;
export function updateAppleUser(actor: Actor, accountId: string, userId: string, patch: AppleTeamUserPatch): Promise<void>;
export function removeAppleUser(actor: Actor, accountId: string, userId: string, confirm: string): Promise<void>;
export function cancelAppleInvitation(actor: Actor, accountId: string, invitationId: string): Promise<void>;
export function invitePlayUser(actor: Actor, accountId: string, input: { email: string; permissions: string[]; grants: PlayGrant[] }): Promise<void>;
export function updatePlayUser(actor: Actor, accountId: string, email: string, permissions: string[]): Promise<void>;
export function removePlayUser(actor: Actor, accountId: string, email: string, confirm: string): Promise<void>;
export function setPlayGrant(actor: Actor, accountId: string, email: string, grant: PlayGrant | { packageName: string; appLevelPermissions: null }): Promise<void>;
export function setDeveloperId(actor: Actor, accountId: string, raw: string): Promise<void>;   // services/accounts.ts
```
- Every mutation is one `runAccountAction`. `check` re-reads the user list, finds the user by id / email (missing →
  GuardError "reload") and applies `appleUserRefusal` / `appleRolesRefusal` / `playUserRefusal`. The Play
  service-account email passed to `playUserRefusal` is `account.keyIdentity` (the stored client_email; no secret
  is decrypted). `setPlayGrant` calls `playUserRefusal(user, keyIdentity, 'grant')`, so the tool's own per-app
  grants cannot be created, changed or deleted here.
- `updateAppleUser` and app access: the form posts `visibleAppIds` only when the admin changed the app list
  (a hidden "apps changed" flag); a role-only change sends `visibleAppIds: undefined` and the PATCH carries no
  relationship. When the list did change and the fresh user has `visibleAppsTruncated`, `check` loads the complete
  list with `listUserVisibleApps(userId)` and builds the patch as (complete list − unticked shown apps + ticked
  apps), so no app past the first 50 is dropped silently. The page marks such a user "more than 50 apps: the list
  below is partial". If `listUserVisibleApps` fails, the action is refused ("Edit app access in App Store Connect").
- The Apple remove dialog (C2) and role-change dialog carry the line "If the API key is an individual key of this
  user, the tool loses access" (§3.5).
- Remove is C2: the typed token is the user's email, compared in `check` against the fresh list. Role / permission
  changes and cancel invitation are C1 with the before/after diff.
- `invitePlayUser` is multi-step in one audit row: `createDeveloperUser`, then one `createGrant` per grant, with
  progress `{ planned, done, failedStep? }`. `setPlayGrant` picks create / update / delete from the fresh list
  (`appLevelPermissions: null` = delete).
- Apple visible apps: a checkbox list of the account's apps (`listApps`), enabled only when "All apps" is off.
  Google grants: per package of the developer account that is linked in this tool (`store_apps` of the account)
  a permission checkbox group; grants for other packages are listed read-only.
- Reads are on demand and never cached (ADR-0015). `getStoreUsers` maps a `permission` StoreError and a missing
  Developer ID to `state: 'setup'` (rendered with `SetupHint`, not as an error) and records `health.usersAccess`.
- `setDeveloperId` (W10a): first line `assertAdmin(actor)` (a member actor gets GuardError "Administrators only"
  and no row changes; tested); `^\d{5,25}$` or empty (clear), stored as text, audit `account.developer_id_set` via
  `recordAudit`. The Google account form gets an optional "Developer ID" field; the account page shows it with a
  change form (like the bucket id).
- Mock walk-through of the setup hint (W10b): the health-page mock controls (`components/health/mock-controls.tsx`,
  `(app)/health/actions.ts`, mock mode only, admin only, like `mockAdvanceReviewAction`) get
  `mockSetUserManagementAction(store, enabled)`, which calls `setMockUserManagement` (§2.5). With it both paths
  can be walked in the UI: Apple ready ↔ needs setup, Google no Developer ID → ready → needs setup.

---

## 5. Database

One migration, generated with `pnpm db:generate --name v2_rework` (drizzle-kit, as the four before it; without
`--name` drizzle-kit invents a random tag), never hand-edited: `drizzle/0004_v2_rework.sql`,
`drizzle/meta/0004_snapshot.json`, a new entry `idx 4, tag 0004_v2_rework` in `drizzle/meta/_journal.json`
(asserted by `v2-schema.test.ts`). Fallout in existing tests, fixed by the foundation: `src/db/stats-schema.test.ts`
(the exact migration file list and journal entries) and `src/lib/db/migrate.test.ts` (the full table list).

```ts
// src/db/schema.ts
storeAccounts: developerId: text('developer_id'),   // Google only; the number in the Play Console URL; not a secret
export const playJoinLinks = sqliteTable('play_join_links', {
  storeAppId: text('store_app_id').notNull().references(() => storeApps.id, { onDelete: 'cascade' }),
  track: text('track').notNull(),
  url: text('url').notNull(),
  updatedById: text('updated_by_id').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: ts('updated_at').notNull().$defaultFn(() => new Date()),
}, (t) => [primaryKey({ columns: [t.storeAppId, t.track] })]);
export type PlayJoinLinkRow = typeof playJoinLinks.$inferSelect;
```
Expected SQL: `ALTER TABLE store_accounts ADD developer_id text;` and `CREATE TABLE play_join_links (…)`.
`accountPublicColumns` gains `developerId`. No change to `users`, `snapshots` or `audit_log` (`action` is free
text typed by `AuditAction`). Backups carry the new table automatically; `REQUIRED_TABLES` is unchanged.
New `src/db/v2-schema.test.ts`: the migration applies on a schema-3 database with rows, and the PK rejects a
second link for the same track.

---

## 6. Security and audit

### 6.1 New `AuditAction` values and param allow-lists (`domain/types.ts`, `audit/params.ts`)

| Action | Path | Target | Params |
|---|---|---|---|
| `apple.release.send` | runStoreAction | `<product> · App Store ← 3.3.1 (420)` | `versionId` (reuse case only), `versionString, buildId, buildNumber, releaseType, phased, steps`; `submissionId`, `reused` and the id of a created version are in `progress` |
| `apple.tf.build_add` (extended) | runStoreAction | unchanged | + `steps, betaReview` |
| `apple.tf.public_link_set` | runStoreAction | `<product> · TestFlight '<group>' public link` | `groupId, groupName, enabled, limitEnabled, limit` |
| `apple.build.expire` | runStoreBatch | `<product> · expire build 3.2.0 (360)` | `buildId, version, buildNumber, groups, confirmedInUse` |
| `apple.user.invite` | runAccountAction | `<account> · invite <email>` | `roles, allAppsVisible, provisioningAllowed, visibleAppIds` |
| `apple.user.update` | runAccountAction | `<account> · <email>` | `userId, rolesFrom, rolesTo, allAppsVisible, provisioningAllowed, visibleAppIds` (absent when app access is not touched) |
| `apple.user.remove` | runAccountAction | `<account> · remove <email>` | `userId, roles` |
| `apple.user.invitation_cancel` | runAccountAction | `<account> · cancel invitation <email>` | `invitationId, roles` |
| `google.user.invite` | runAccountAction | `<account> · invite <email>` | `developerId, permissions, grantPackages, steps` |
| `google.user.update` | runAccountAction | `<account> · <email>` | `developerId, permissionsFrom, permissionsTo` |
| `google.user.remove` | runAccountAction | `<account> · remove <email>` | `developerId` |
| `google.grant.set` | runAccountAction | `<account> · <email> · <package>` | `developerId, packageName, op, permissions` |
| `google.link.set` | recordAudit | `<product> · Play '<track>' join link` | `track, cleared` |
| `account.developer_id_set` | recordAudit | `<account> · Developer ID` | `from, to` |

`AUDIT_ACTION_PREFIXES` gains `apple.build.`, `apple.user.`, `google.user.`, `google.grant.`, `google.link.`.

### 6.2 Personal data

- Emails (testers, store users, invitations) are written **only into `target`**, never into `params`, `progress`
  or logs. Apple users are addressed by `userId` in params. A unit test asserts that no `AUDIT_PARAM_KEYS` entry
  matches `/email|username|firstName|lastName/i`.
- Google user emails are path parameters; HTTP logs use `pathTemplate`, so the email never reaches a log line.
- Release notes and What's New stay out of params. The stored join link URL is not a param (an internal-test link
  carries a join token).
- Store-user pages are `force-dynamic`, admin-only, and never cached or snapshotted.
- **The audit log does not leak store users to members.** The audit page is `requireUser`, and store-user rows
  hold emails in `target` and roles in params. `services/audit-queries.ts` (foundation) therefore takes the viewer:
  `queryAudit(filter, viewer: { role: Role }, pageSize?)` and `auditFilterOptions(viewer)`. For a non-admin viewer
  every row whose action starts with one of `ADMIN_ONLY_AUDIT_PREFIXES = ['apple.user.', 'google.user.',
  'google.grant.']` is excluded in SQL from the list, the counts, the pagination and the filter options (those
  prefixes are not offered, and a hand-typed `action` filter for them returns nothing). The audit page has no
  separate detail route today; if one is added it uses the same predicate. `src/app/(app)/audit/page.tsx` passes
  the user from `requireUser()` (foundation edit). Tested in `audit-queries.test.ts` and by a flow-09 case.
  Tester emails (`apple.tf.tester_*`) stay visible to members, as today: testers are a member capability.

### 6.3 Key-role escalation and the 403 hint

Until now the docs asked for an Apple **App Manager** key and per-app Play permissions. Store-user management needs
more, and is the only feature that does:

| Store | Needed for store users only | Everything else keeps working with |
|---|---|---|
| Apple | a **team** key with the **Admin** role | App Manager (expire: Account Holder, Admin or App Manager) |
| Google | the service account has the account permission "Admin (all permissions)" (`CAN_MANAGE_PERMISSIONS_GLOBAL`), plus the Developer ID stored on the account | per-app release and tester permissions |

The escalation is opt-in: an account with a weaker key works for functions 1, 2, 3, 5 and 6 unchanged. A `permission`
StoreError on a store-user read is not an error state:

- `getStoreUsers` returns `state: 'setup'`; the page renders `SetupHint` with `STORE_USER_SETUP[store]`:
  Apple: "Store-account users need a team key with the Admin role" / steps: create a **team** key (not an
  individual key: an individual key stops working when its user is removed or loses the role) with the Admin role
  in App Store Connect → Users and Access → Integrations; replace the key on the account page; reload.
  Google: "The service account cannot manage users" / steps: Play Console → Users and permissions → the service
  account (`<client_email>`) → Account permissions → Admin (all permissions); changes can take up to 48 hours.
  Missing Developer ID: "Enter the Developer ID" / the number after `/developers/` in any Play Console URL.
- A `permission` error on a mutation returns `ActionResult` kind `permission` with the same hint text; the audit
  row is `error / permission`.
- `health.usersAccess` drives a neutral "User management: ready | needs setup | not checked" line on the account
  page and the `/admin/store-users` index. It never affects sync health or `health.lastError`. It is written
  through `patchAccountHealth` and cleared when the secret is replaced (§4.2).
- The secret stays write-only (ADR-0003). `decryptSecret` callers do not change.

---

## 7. Tests

### 7.1 Unit (co-located, owner = package of the file)

| Area | Cases |
|---|---|
| `domain/channels.test.ts` | every row of the three mapping tables through the three slot functions; the betaReview fallback (READY_FOR_BETA_SUBMISSION + betaReview WAITING → `waiting_for_review`; null state → "State not reported"); the four cases of the current/next rule incl. Play 100 completed + 101 inProgress / halted and the Apple phased previous version; `quiet` drafts; empty group and empty track rows; summary-only track gets a row; error-object summary; both `internal` and `qa`; open track hidden when empty; form-factor tracks hidden; all-builds internal group; processing build; two external groups with different builds |
| `domain/build-usage.test.ts` | one row per state of the `versionRole` table incl. REJECTED, METADATA_REJECTED, INVALID_BINARY, ACCEPTED → `in_review`, REMOVED_FROM_SALE → `live`, PENDING_CONTRACT and a made-up state → `unknown`; `protectedBuilds` (live, pending, phased previous with RFD and with REPLACED, nothing for editable); a build protected only by `protectedBuilds` with an empty `storeVersion`; every `allowedExpire` row incl. `in_beta_review`; `confirmReasons`; `playBuildRows` (bundle, apk, not on a track) |
| `domain/release-stage.test.ts` | `sendToReviewRefusal` per stage; `appleSendEligibility` order incl. `no_marketing_version` and `version_already_used`; `needsBetaReview` true only for READY_FOR_BETA_SUBMISSION on an external group; `groupSendRefusal` external refusals and the one-build-per-version rule; `publicLinkRefusal` |
| `domain/play-candidates.test.ts` | `playSendEligibility`; apks in candidates |
| `domain/store-users.test.ts` | Apple role rules (`APPLE_LIMITABLE_ROLES` allow-list, e.g. ACCESS_TO_REPORTS + limited apps refused); Play self-lockout for remove, update and grant; `partial`; catalogues equal the enum fixture |
| `domain/reclassify.test.ts`, `golden.test.ts` | schema-1 rows → schema 2 with `channels`; golden channels of the seed |
| `domain/dashboard.test.ts` | `DashboardCell.channels`; attention unchanged; the row-state / attention invariant of §3.3 |
| `services/audit-queries.test.ts` | a member viewer gets no `apple.user.*` / `google.user.*` / `google.grant.*` row, count, page or filter option; an admin gets them |
| `sync/account-health` (in `run-all.test.ts` / `sync-app.test.ts`) | a `usersAccess` written during a sync survives the sync's health write |
| `services/common.test.ts` | `runStoreBatch` (per-item rows, refusal row, stop on permission, one refresh); `runAccountAction` (non-admin refused + audited, pending-first, `usersAccess`, no refresh, restore lock) |
| services | one test file per service of §4 (guards on fresh state, audit rows, resume after an injected fault) |
| actions | role redirects (`requireAdmin`), zod (C2 tokens, email list parsing, limit range) |
| components | `renderToStaticMarkup`: disabled-with-reason pickers, `SelectTable`, setup hint, channel rows, no "delete" on the builds page |

### 7.2 Contract (`src/lib/stores/contract/*`)

New cases, run by the MOCK runner always and by the LIVE runner per the flags:

| Case | LIVE condition |
|---|---|
| Apple `listBuilds`: schema, newest first, groups present, expired builds included; `{ groupId }` returns only that group's builds; `listBetaGroups` equals the inventory groups | always (read-only) |
| Apple `listBuilds` × `getReleaseContext`: the build of the live version carries `storeVersion` in the inventory (closes the §9 item; a failure is reported, the cross-check of §3.4 keeps the guard safe) | always (read-only) |
| Apple version train: attaching a build to a version with another version string is refused (`validation`) | MOCK always; LIVE `LIVE_MUTATIONS=1` |
| Apple `listUserVisibleApps`: schema, or `permission` | always (read-only), needs a user id from `listTeamUsers` |
| Apple `listTeamUsers` / `listTeamInvitations`: schema, or `permission` | always (read-only) |
| Apple `updateGroupPublicLink` round trip (set limit, clear) | `LIVE_MUTATIONS=1` + `publicLinkGroupId` |
| Apple `expireBuild` | `LIVE_MUTATIONS=1` + `expireBuildId` (a throwaway build) |
| Apple invite → listed → cancel invitation | `LIVE_USERS=1` + `inviteEmail` |
| Google `listBuilds`: schema, every track versionCode is an artifact or flagged | always |
| Google `listDeveloperUsers`: schema, or `permission` / `not_found` | `developerId` present |
| Google create user → grant create/update/delete → delete user | `LIVE_USERS=1` + `inviteEmail` |

`removeTeamUser` and `updateTeamUser` are never run live by the suite. Contract ctx gains optional fields
(`publicLinkGroupId`, `expireBuildId`, `inviteEmail`, `developerId`, `users: boolean`); cases skip when absent.
LIVE adapter unit tests (`apple/live/*.test.ts`, `google/live/*.test.ts`) use fake-fetch with new fixtures under
`__fixtures__/` (builds inventory incl. expired/processing/invalid + included version, `users.json` extended with
`visibleApps`, user invitations list/created, beta group patched, error 403 for users; Google `apks.json`,
`users-list.json`, `user-created.json`, `grant.json`, `error-forbidden-users.json`) and assert the exact method,
path, query and body of §2.3 / §2.4, the pagination caps, and the 403/409/422 mapping.

### 7.3 Flow tests (`tests/flows`, W11a)

| File | Flow |
|---|---|
| `01-onboarding`, `03-play-promote` (updated) | assertions on the removed `DashboardCell` fields move to `cell.channels` (same facts: what is live, what is in testing) |
| `02-testflight` (updated) | send a build to an external group → beta review submitted in the same audit row → approve → channel `available`; injected submit fault → row `error` with `failedStep`, second call submits only |
| `04`, `05` (updated) | one-step send: version created, build attached, submitted, one `ok` row; fault after `createVersion` → resume completes with the remaining steps; old two-step path still passes through services |
| `06`, `07` (updated) | Play production send without token when nothing is superseded; token required for the hotfix supersede; `CHANGES_ALREADY_IN_REVIEW` unchanged |
| `09` (updated) | member is redirected from expire, every store-user action, `setPlayJoinLinkAction`, `setDeveloperIdAction`; member may add testers and set the public link; **after an admin's store-user action a member's audit list and filter options contain no store-user row** |
| `11-builds-expire` | list shows processing/invalid/expired; bulk expire of three builds: one ok, one refused (live version), one in a group refused when its id is not in `confirmInUseIds` then ok with it; one audit row each; expired build leaves the channel row; a build in Beta App Review is refused |
| `12-store-users` | Apple: list → invite → update roles → cancel → remove (token); weak key → setup view, no error row on read, `permission` row on a write. Google: no Developer ID → setup; set id → list → invite with a grant → patch → delete; self-lockout refused |
| `13-testers-links` | bulk add of five emails (one invalid for an internal group) → five rows, emails only in targets; public link enable / limit / disable; admin stores a Play join link, member sees it and cannot change it |
| `14-dashboard-channels` | after `runAll`: one row per channel for the seed (production, each group, internal, each closed track, open only when used), states from the vocabulary, links resolve to existing routes |

### 7.4 Grep guards (`tests/guards.test.ts`)

All existing guards stay unchanged. Added (W11a). Unless a row says otherwise a guard scans non-test files and
reads `code(f)` (comments stripped, the helper the stats guards already use), so a comment may name a forbidden call:

| Guard | Rule |
|---|---|
| expire only through the batch path | `expireBuild(` outside `src/lib/stores/` appears only in `src/lib/services/builds.ts`, and that file contains `runStoreBatch(` |
| never un-expire, never delete a build | no non-test file under `src/lib/stores/apple/live/` contains `expired: false`; no non-test file under `src/` has code matching the call form the live adapter really uses, ``/['"`]DELETE['"`]\s*,\s*['"`]\/v1\/builds\b/``, or the plain form `/DELETE\s+\/v1\/builds\b/`. The guard test first proves the regex against a sample line `client.send(op, 'DELETE', `/v1/builds/${id}`)` so it cannot pass vacuously |
| store-user mutations only through the account path | `inviteTeamUser(`, `updateTeamUser(`, `removeTeamUser(`, `cancelTeamInvitation(`, `createDeveloperUser(`, `updateDeveloperUser(`, `deleteDeveloperUser(`, `createGrant(`, `updateGrant(`, `deleteGrant(` outside `src/lib/stores/` appear only in `src/lib/services/store-users.ts`; `runAccountAction(` appears only in `src/lib/services/store-users.ts`, with `src/lib/services/common.ts` (its definition) and test files excluded |
| Play testers stay read-only | no non-test file under `src/lib/stores/google/` and no `src/lib/stores/mock/google*.ts` matches `/(set|update|patch|add|remove)\w*Testers?\s*\(/` and `GoogleStore` has no such member |
| store-user audit rows are admin-only | `src/lib/services/audit-queries.ts` exports `ADMIN_ONLY_AUDIT_PREFIXES` containing `apple.user.`, `google.user.`, `google.grant.`, and every `AuditAction` of the store-user table of §6.1 starts with one of them |
| no personal data in audit params | no key of `AUDIT_PARAM_KEYS` matches `/email|username|firstName|lastName/i` |
| doc guard | `README.md` and `docs/design/security.md` contain the title of `STORE_USER_SETUP.apple` ("Store-account users need a team key with the Admin role"). W11b writes the sentence, W11a writes the guard; both run in the same wave, so the guard is only required green at the W12 gate |

The existing "never deletes a TestFlight tester from the whole team" guard is kept as is; `DELETE /v1/users/{id}`
is a different resource and does not match it.

---

## 8. Docs and ADRs

ADR-0023 already exists in the working tree
(`docs/adr/0023-v2-rework-six-primary-functions-apple-builds-are-expired-not-deleted-google.md`, status proposed,
the scope decision of the amendment). It keeps its number: W11b sets it to Accepted (2026-12-06, decider Ladislav
Soukup) and lists it in `docs/adr/README.md`. The four new ADRs take **0024–0027** (status Accepted, date
2026-12-06, decider Ladislav Soukup; written by W11b, added to `docs/adr/README.md`). Code comments written from
the foundation on use these numbers.

| # | File | Decision |
|---|---|---|
| 0024 | `0024-expire-builds-not-delete.md` | Apple builds are expired (irreversible `PATCH expired=true`), never deleted; admin-only bulk action with per-build audit and guards that fail closed (two sources, App Store review and Beta App Review both block, per-build in-use confirmation); Play artifacts are list-only. Refines ADR-0023 |
| 0025 | `0025-store-account-user-management.md` | The tool manages App Store Connect team users and Play developer-account users; on-demand reads; opt-in key escalation (Apple Admin **team** key, Play manage-users + stored Developer ID); a 403 is a setup hint; store-user audit rows are admin-only; self-lockout rules; Play testers stay read-only with an admin-stored join link |
| 0026 | `0026-per-channel-dashboard-model.md` | The dashboard contract is one row per channel with a fixed ten-state vocabulary, derived and stored in the snapshot (`SNAPSHOT_SCHEMA` 2); buckets remain only for attention |
| 0027 | `0027-account-level-action-path.md` | `runAccountAction` (keyed on store account, admin-only, pending-first, no refresh) and `runStoreBatch` (one read, per-item audit rows) are the only paths for account-level and bulk store mutations |

Amended in place with a dated note: ADR-0014 (`sendToReview`, one-step send, auto beta review), ADR-0015 (new
on-demand reads: `listBuilds` both stores, team users, developer users), ADR-0016 (admin-only additions), ADR-0013
(typed token only when a release is superseded).

Docs updated by W11b: `ARCHITECTURE.md` (§2 domains, §4 layering incl. the two new paths, §6
flows, §9, new "As built v2"), `README.md` (six functions, key roles, API limits), `docs/design/domain-model.md`
(channel model, mapping tables, guards), `store-adapter.md` (methods, endpoints, mock rules), `screens.md` (route
tree, screens), `sync.md` (call B filter, schema 2), `db-schema.md` (migration 0004), `security.md` (§8 audit
params, §10 least privilege and escalation), `testing.md` (contract flags, flows 11–14, guards),
`docs/research/google-play-developer-api.md` (users/grants no longer "impractical"). The limits to state verbatim:
no build delete on either store; Play testers and join links are not in the API; Play has no upload date.

---

## 9. Unconfirmed store behaviour (designed for both outcomes, closed by the live run)

| Item | Handling |
|---|---|
| `GET /v1/builds` without `filter[expired]` returns expired and unexpired builds | contract case asserts an expired build is listed; fallback = two requests with `filter[expired]=true` / `false`, merged |
| Which builds Apple refuses to expire | per-build 409/422 is reported in the result table; our guard is stricter than Apple |
| `PATCH /v1/users/{id}` accepts `relationships.visibleApps` in the same call | fallback = `PATCH /v1/users/{id}/relationships/visibleApps` as a second step with progress |
| An Admin key may edit other Admins; API answer for the Account Holder | Account Holder is blocked by our guard; other refusals surface as `state_conflict` / `permission` |
| Play: `users.create` sends an invitation; error shape for a non-admin caller; the service account appears in `users.list` | 403 → `permission` → setup hint; the self-lockout guard is skipped when the service account is not in the list |
| The exact Play permission enum lists | catalogue checked against the discovery document; unknown values pass through |
| Adding a build of an already approved version to an external group needs no new review | `needsBetaReview` reads the build's own `externalState`; a `state_conflict` from the submit leaves the build in the group with the row button |
| `bundles.list` / `apks.list` return every committed artifact | the Google builds page says "as listed by the Play API" |
| The combined `GET /v1/builds` query of `listBuilds` (five includes, `include=appStoreVersion`) was never executed live; the relationship may come back empty | the expire guard does not rest on it: `protectedBuilds` from `getReleaseContext` (`include=build`, already validated live) is a second source (§3.4); the contract case of §7.2 reports a mismatch |
| The state Apple reports for the previous version during a phased release (RFD or REPLACED) | both are accepted, in the channel row (§3.1) and in `protectedBuilds` |
| A build is attachable only to the version of its own train; a lower or reused version number is refused by Apple | the send uses `build.marketingVersion`; `version_already_used` is prechecked; "lower than live" is not (no reliable ordering) and surfaces as Apple's error before the build attach, at `createVersion` |
| One build per version in Beta App Review at a time | prechecked in `groupSendRefusal`; otherwise the submit's `state_conflict` is shown and the build stays in the group |
| `include=visibleApps` on `/v1/userInvitations`, and the invitation attribute `expirationDate` | parsed as optional (`[]` / `null`); the invitation row then shows roles only |
| `PATCH /v1/users/{id}` without `relationships.visibleApps` leaves app access unchanged | assumed (JSON:API); the live suite never runs `updateTeamUser`, so the first real role change is checked by hand and recorded in the live-validation log |
| Which team user owns an *individual* API key cannot be read | no guard is possible; the dialogs warn, the setup hint and security.md require a team key |
| Builds assigned to **individual** testers (not through a group) | not read by `listBuilds`; such a build is not marked "in use". The dialog sentence "Testers lose access to these builds" covers it; stated in ADR-0024 |
| The Play permission enums (20 developer-level, 14 app-level per the feasibility check) | copied from the discovery document into a fixture and asserted (§3.5); until then the starting list |
| Marketing version of a build missing (`preReleaseVersion` not included) | the build is ineligible (`no_marketing_version`) with a visible reason |

---

## 10. Work packages

Waves run one after another in one working tree. Inside a wave the owned files are disjoint. Only the foundation
(F0a, F0b, F0c), the gates (G1, G2, G3) and the final packages (W11a, W12) may touch shared files. Shared and
frozen for every other package: `domain/types.ts` (except the one line named for W4a), adapter interfaces and
types, `audit/params.ts`, `services/common.ts`, `services/audit-queries.ts`, `db/schema.ts`, `drizzle/**`,
`runtime.ts`, `mock/fixture.ts`, `mock/world.ts`, `sync/{account-health,sync-app,run-all}.ts`,
`components/ui/**`, `components/shell/**`, `components/product/product-tabs.tsx`, `src/test/**`. A missing shared
piece is reported in the package result, not patched.

| Id | Wave | Package | Depends on |
|---|---|---|---|
| F0a | 0 | Foundation A: shared types, interfaces, stubs, audit, DB migration, mock seed, health write path | – |
| F0b | 1 | Foundation B: `runStoreBatch`, `runAccountAction`, `assertAdmin` | F0a |
| F0c | 1 | Foundation C: UI primitives, navigation, product layout, index pages, test split | F0a |
| G1 | 2 | Gate: whole tree green after the foundation | F0b, F0c |
| W1 | 3 | Apple LIVE adapter | G1 |
| W2 | 3 | Apple MOCK adapter + Apple contract suite | G1 |
| W3 | 3 | Google LIVE + MOCK adapters + Google contract suite | G1 |
| W4a | 3 | Domain: channel model, classifiers, reclassify, schema bump | G1 |
| W4b | 3 | Domain: build usage, release guards, Play candidates, store-user rules | G1 |
| G2 | 4 | Gate: whole tree green after adapters and domain | W1, W2, W3, W4a, W4b |
| W5 | 5 | Dashboard and product overview | G2 (W4a) |
| W6 | 5 | Production, Apple (one-step send) | G2 (W2, W4a, W4b) |
| W7 | 5 | Channels, testers and public link, Apple | G2 (W2, W4a, W4b) |
| W8a | 5 | Production, Google | G2 (W3, W4a, W4b) |
| W8b | 5 | Channels and stored join links, Google | G2 (W3, W4a, W4b) |
| W9 | 5 | Builds (both stores) and bulk expire | G2 (W2, W3, W4b) |
| W10a | 5 | Developer ID and account pages | G2 |
| W10b | 5 | Store-account users (both stores) | G2 (W2, W3, W4b) |
| G3 | 6 | Gate: tree green except the allowed-red list | W5 … W10b |
| W11a | 7 | Tests and cleanup: flows, guards, old actions, deprecated fields | G3 |
| W11b | 7 | Docs and ADRs | G3 |
| W12 | 8 | Final gate: full checks, build, mock walk-through | W11a, W11b |

Rules for parallel waves (1, 3, 5, 7):

- An agent runs **only** its scoped vitest command and a typecheck filtered to its own files
  (`pnpm exec tsc --noEmit -p . 2>&1 | grep -E '<its path prefixes>'`). A whole-tree typecheck inside a parallel
  wave sees other agents' half-written files: errors in foreign files are never "fixed" and never block; a foreign
  failure the agent believes it caused is reported in its result for the gate.
- Gates run alone, with the right to touch any file **minimally**:
  - **G1** and **G2**: `pnpm typecheck && pnpm lint && pnpm test` fully green. Wave 3 is additive
    (`releasableBuilds()` already filters VALID / unexpired builds; `apks` is a new field), with two known
    behaviour changes G2 must reconcile in foreign tests: `getReleaseContext` returns builds in every state, and
    the MOCK refuses a build whose marketing version differs from the version string (test data that used a free
    version string is corrected to the build's train, the rule is not weakened).
  - **G3**: `pnpm typecheck && pnpm lint` fully green; `pnpm test` green **except** the allowed-red list, which
    W11a owns: `tests/flows/**`, `tests/guards.test.ts`, `P/actions.test.ts`, `P/release/apple/actions.test.ts`,
    `P/release/google/actions.test.ts`. G3 does not edit those files; it writes the list of failing tests into
    its result for W11a.
  - **W12**: `pnpm typecheck && pnpm lint && pnpm test && pnpm build`, then the six functions walked in mock mode.

Foundation stubs (F0a): every new adapter method exists in LIVE and MOCK and throws `StoreError({ kind: 'unknown',
message: 'not implemented' })` (`PlayReleaseContext.apks` is `[]`); `appleChannels` / `googleChannels` return `[]`
and the three slot functions return a fixed `needs_action` slot (§3.1); `effectiveExternalState(build)` (the
betaReview fallback of §3.2, six lines) is **implemented** in `domain/channels.ts` by F0a because both W4a and
W4b need it; `SNAPSHOT_SCHEMA` stays 1. The other domain functions of §3.4 / §3.5 are created by W4b (wave 5 is
their first caller). The migration, the seed, `patchAccountHealth`, the audit visibility filter and the
`ascUsers` → team-users rewrite are complete in F0a; the plumbing in F0b; the primitives and navigation in F0c.

### 10.1 Owned files and test commands

`(app)` = `src/app/(app)`, `P` = `src/app/(app)/products/[productId]`. A `.ts` entry includes its co-located
`.test.ts`. New files are marked `+`.

| Id | Owns | Test command |
|---|---|---|
| F0a | `src/lib/domain/types.ts`; `src/lib/stores/{apple,google}/{interface,types}.ts`; stub methods in `src/lib/stores/apple/live/adapter.ts`, `google/live/adapter.ts`; `mock/apple.ts` (stubs + the three `ascUsers` readers rewritten to team users), `mock/google.ts` (stubs + `apks`); `src/lib/stores/mock/{fixture,world}.ts`, `fixture.test.ts`; optional ctx fields in `src/lib/stores/contract/{apple,google}.contract.ts`; `contract/apple.mock.test.ts` (`ascUsers` fallout only); `src/lib/audit/params.ts`, `audit.test.ts`; `src/lib/services/audit-queries.ts` (viewer filter) and `(app)/audit/page.tsx` (passes the viewer); `accountPublicColumns` in `src/lib/services/accounts.ts`; `src/lib/actions/result.ts`; `src/db/schema.ts`, `+src/db/v2-schema.test.ts`, `src/db/stats-schema.test.ts`, `src/lib/db/migrate.test.ts` (migration fallout), `+drizzle/0004_v2_rework.sql`, `+drizzle/meta/0004_snapshot.json`, `drizzle/meta/_journal.json`; `+src/lib/sync/account-health.ts`, health writes in `src/lib/sync/{run-all,sync-app}.ts`; `+src/lib/domain/channels.ts` (stubs + `effectiveExternalState`), `+channels.test.ts` (that function only), call sites in `classify-{apple,google}.ts`; union fallout in `src/lib/domain/release-stage.ts`; `src/lib/domain/golden.test.ts` (seed fallout); `src/test/builders.ts`; any file, minimally, for type fallout | `pnpm typecheck && pnpm lint && pnpm test` |
| F0b | `src/lib/services/common.ts` | `pnpm vitest run src/lib/services/common` |
| F0c | `+src/components/ui/{channel-state-badge,select-table,copy-field,setup-hint}.tsx`, `src/components/ui/ui.test.ts`; `src/components/shell/app-shell.tsx`; `+src/components/product/product-tabs.tsx`, `+product-tabs.test.ts`; `+P/layout.tsx`, `+P/{production,channels,builds}/page.tsx`; split of `src/components/release/release.test.ts` into `+apple-wizard.test.ts` and `+play-wizard.test.ts` | `pnpm vitest run src/components/ui src/components/shell src/components/product/product-tabs src/components/release` |
| G1 | any file, minimally | `pnpm typecheck && pnpm lint && pnpm test` |
| W1 | `src/lib/stores/apple/live/**` (`+builds.ts`, `+users.ts`); `+src/lib/stores/__fixtures__/apple/{builds-inventory,builds-inventory-page2,builds-inventory-group,build-expired,beta-group-patched,users-visible-apps,user-visible-apps-page,user-invitations,user-invitation-created,user-patched,error-forbidden-users}.json`, `__fixtures__/apple/{users,beta-groups,builds-sync,builds-release}.json`; `src/lib/stores/contract/apple.live.test.ts` | `pnpm vitest run src/lib/stores/apple/live` |
| W2 | `src/lib/stores/mock/apple.ts`, `+mock/apple-builds.ts`, `+mock/apple-users.ts`; `src/lib/stores/contract/apple.contract.ts`, `apple.mock.test.ts` | `pnpm vitest run src/lib/stores/mock/apple src/lib/stores/contract/apple.mock` |
| W3 | `src/lib/stores/google/live/**` (`+builds.ts`, `+users.ts`, `client.ts` PATCH); `src/lib/stores/mock/google.ts`, `+mock/google-users.ts`; `+src/lib/stores/__fixtures__/google/{apks,users-list,user-created,user-patched,grant,error-forbidden-users}.json`; `src/lib/stores/contract/google.contract.ts`, `google.mock.test.ts`, `google.live.test.ts` | `pnpm vitest run src/lib/stores/google/live src/lib/stores/mock/google src/lib/stores/contract/google.mock` |
| W4a | `src/lib/domain/{channels,classify-apple,classify-google,reclassify,dashboard}.ts`, `golden.test.ts`; `src/lib/sync/reclassify-all.ts`; the single `SNAPSHOT_SCHEMA` line of `src/lib/domain/types.ts` | `pnpm vitest run src/lib/domain/channels src/lib/domain/classify src/lib/domain/reclassify src/lib/domain/dashboard src/lib/domain/golden src/lib/sync/reclassify-all` |
| W4b | `src/lib/domain/{release-stage,play-candidates}.ts`, `+build-usage.ts`, `+store-users.ts`, `+src/lib/domain/__fixtures__/play-permission-enums.json` | `pnpm vitest run src/lib/domain/build-usage src/lib/domain/release-stage src/lib/domain/play-candidates src/lib/domain/store-users` |
| G2 | any file, minimally | `pnpm typecheck && pnpm lint && pnpm test` |
| W5 | `src/lib/domain/dashboard.ts` (`@deprecated` marks only, no removal); `src/lib/services/queries.ts` (frozen exports, additions only); `(app)/page.tsx`, `(app)/page.test.ts`; `src/components/dashboard/**`; `src/components/product/store-pane.tsx`; `P/page.tsx` | `pnpm vitest run src/lib/domain/dashboard src/lib/services/queries src/components/dashboard "src/app/(app)/page.test"` |
| W6 | `src/lib/services/apple-release.ts`; `src/lib/domain/plan-apple-draft.ts`; `+P/production/apple/**`; `P/release/apple/page.tsx` (redirect); `src/components/release/{apple-wizard,apple-draft-form}.tsx`, `apple-wizard.test.ts`; `+src/components/production/apple-*.tsx`, `+apple.test.ts` | `pnpm vitest run src/lib/services/apple-release src/lib/domain/plan-apple-draft src/components/release/apple src/components/production/apple production/apple` |
| W7 | `src/lib/services/testflight.ts`; `+P/channels/apple/**`; `P/apple/page.tsx` (redirect); `src/components/testflight/**`; `+src/components/channels/apple/**` | `pnpm vitest run src/lib/services/testflight src/components/testflight src/components/channels/apple channels/apple` |
| W8a | `src/lib/services/google-release.ts`; `+P/production/google/**`; `P/release/google/page.tsx` (redirect); `src/components/release/{play-wizard,play-release-form}.tsx`, `play-wizard.test.ts`; `src/components/play/build-picker.tsx`; `+src/components/production/play-*.tsx`, `+play.test.ts` | `pnpm vitest run src/lib/services/google-release src/components/release/play src/components/production/play production/google` |
| W8b | `src/lib/services/play-tracks.ts`, `+play-links.ts`; `+P/channels/google/**`; `P/google/page.tsx` (redirect); `src/components/play/**` except `build-picker.tsx`; `+src/components/channels/google/**` | `pnpm vitest run src/lib/services/play- src/components/play src/components/channels/google channels/google` |
| W9 | `+src/lib/services/builds.ts`; `+P/builds/apple/**`, `+P/builds/google/**`; `+src/components/builds/**` | `pnpm vitest run src/lib/services/builds src/components/builds builds/apple builds/google` |
| W10a | `src/lib/services/accounts.ts`; `(app)/admin/accounts/{page.tsx,actions.ts,actions.test.ts}`, `(app)/admin/accounts/new/**`, `(app)/admin/accounts/[accountId]/page.tsx`; `src/components/accounts/**` | `pnpm vitest run src/lib/services/accounts src/components/accounts "admin/accounts/actions"` |
| W10b | `+src/lib/services/store-users.ts`; `+(app)/admin/accounts/[accountId]/users/**`; `+(app)/admin/store-users/**`; `+src/components/store-users/**`; `src/components/health/mock-controls.tsx`, `(app)/health/actions.ts`, `(app)/health/actions.test.ts`, mock-controls cases in `src/components/health/health.test.ts` | `pnpm vitest run src/lib/services/store-users src/components/store-users src/components/health "accounts/\[accountId\]/users" admin/store-users "health/actions"` |
| G3 | any file except the allowed-red list, minimally | `pnpm typecheck && pnpm lint && pnpm test` (allowed-red list above) |
| W11a | `tests/**`; the four old `actions.ts` (+ tests) under `P/{apple,google,release/apple,release/google}` (delete); `P/actions.test.ts`; removal of the deprecated `DashboardCell` fields in `src/lib/domain/dashboard.ts`; dead exports and components left by wave 5 (any `src/` file, deletions only) | `pnpm vitest run tests/ "src/app/(app)/products" src/lib/domain/dashboard` |
| W11b | `README.md`, `ARCHITECTURE.md`, `docs/**` (incl. `docs/adr/0023…0027`, the README index, the dated amendments) | none (docs); the doc guard runs in W12 |
| W12 | any file, for fixes found by the full run | `pnpm typecheck && pnpm lint && pnpm test && pnpm build` |

Package notes that are not in the sections above:

- **F0a** seeds per §2.5 (incl. `MOCK_GOOGLE_CLIENT_EMAIL`, version trains), adds `listBetaGroups`,
  `listUserVisibleApps` and the `listBuilds` options to the interface with stubs, makes `StoreSnapshot.channels`
  optional, and writes `ADR-0027` (not 0026) in comments.
- **W5** keeps `getProductView`, `ProductView` and the `ProductAppView` fields `id, store, storeRef, name,
  snapshot` unchanged; reads `snapshot.channels ?? []`.
- **W6–W9** use `getProductView` (W6 may use `findAppleReleaseApp`) and the slot functions of §3.1; they add
  nothing to `queries.ts` or `channels.ts`.
- **W7 / W8b** re-expose every action of the old `P/apple/actions.ts` / `P/google/actions.ts` and cover their zod
  and role cases (§4.5, §4.6), so W11a can delete the three imported-action cases of `P/actions.test.ts` and keep
  its `refreshAppAction` / `refreshStatsAction` cases.
- **W8a** owns `components/play/build-picker.tsx` and tests it from `components/production/play.test.ts`; W8b
  only imports it.
- **W10b** reads `developerId` from the F0a column and `account.keyIdentity`; it does not depend on W10a. W10a
  links to `/admin/accounts/[accountId]/users` (the route is fixed here) and clears `usersAccess` in
  `replaceSecret`.
- **W11a** updates flows 01, 02, 03, 04, 05, 06, 07, 09, adds flows 11–14 and the guards of §7.4. The doc guard
  depends on W11b's text and is required green only in W12.

Not owned by any wave 3–5 package (frozen after the foundation): `src/components/release/{release-shell,action-dialog,phased}.tsx`,
`src/components/product/{action-form,confirm-action,refresh-button,sync-status}.tsx`, `src/components/ui/**`,
`src/lib/stores/{registry,errors,http}.ts`, `src/lib/stores/apple/submit-plan.ts`, `src/lib/sync/sync-app.ts`,
`src/lib/audit/audit.ts`.
