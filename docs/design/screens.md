# Screens and server actions

Status: built 2026-10-13 (design of 2026-10-12; see "As built" at the end for deviations). **v2 rework (2026-12-06): §7 is the current route tree and the screens of the six functions; where §1 and §3 describe `/apple`, `/google`, `/release/*` or the bucket dashboard, §7 wins.** Every button maps to one `allowedActions` entry (domain-model.md §5) and one
service call. UI = hand-rolled Tailwind components on native elements (`<dialog>`, `<details>`, `<select>`,
`<form>`), lucide-react icons only (ADR-0010). Forms post to server actions via `useActionState`; there is no
client-side data fetching.

## 1. Route tree (`src/app`)
```
layout.tsx  globals.css                              root <html>, fonts, Tailwind
(public)/login/page.tsx  actions.ts                  login form
(public)/invite/[token]/page.tsx  actions.ts         set password from an invite
(app)/layout.tsx                                     requireUser(); AppShell (nav, user menu, logout, STORE_MODE=mock badge)
(app)/actions.ts                                     logoutAction
(app)/page.tsx                                       dashboard
(app)/products/new/page.tsx                          create product (admin)
(app)/products/actions.ts                            product admin actions (incl. managed publishing)
(app)/products/[productId]/page.tsx  actions.ts      product overview (both store panes) + refreshAppAction
(app)/products/[productId]/settings/page.tsx         link/unlink apps, rename, managed publishing, delete (admin)
(app)/products/[productId]/apple/page.tsx  actions.ts                 TestFlight: builds, groups, testers (?group=<id>)
(app)/products/[productId]/google/page.tsx  actions.ts                Play tracks, tester groups (?testers=<track>), promote (?promote=1)
(app)/products/[productId]/release/apple/page.tsx  actions.ts         Apple release wizard
(app)/products/[productId]/release/google/page.tsx  actions.ts        Play release wizard
(app)/admin/accounts/page.tsx  new/page.tsx  [accountId]/page.tsx  actions.ts   (admin)
(app)/admin/users/page.tsx  actions.ts               (admin)
(app)/audit/page.tsx                                 audit log
(app)/health/page.tsx  actions.ts                    health (+ mock controls)
api/health/route.ts                                  GET, unauthenticated liveness JSON
icons/[storeAppId]/route.ts                          GET, cached app icon (session required; §6, ADR-0020)
```
The release wizards live under `release/` (not under `apple/` and `google/`), so each work package owns one
directory glob (work-breakdown.md). Every page and action calls `requireUser()` / `requireAdmin()` itself
(security.md §4); `proxy.ts` is only a coarse cookie gate. All `params`, `searchParams` and `cookies()` are
awaited (Next 16).

## 2. Action conventions
- Signature: `async function xAction(prev: ActionResult, form: FormData): Promise<ActionResult>`.
- Body: guard → zod parse (incl. the typed confirmation, below) → service call. The service re-derives the
  stage from a fresh read and re-checks `allowedActions`, then runs `runStoreAction` = `withAudit` (pending row)
  → adapter → finalize the audit row → `refreshApp(…, 'action')`. The action then calls
  `revalidatePath('/products/[productId]', 'layout')` and returns the result.
- `ActionResult = { ok: true; message: string } | { ok: false; error: { kind; message; code?; details?; fieldErrors? } }`.
- Confirmation levels: **C1** = `<dialog>` "Are you sure" showing exactly what will be sent (for Play: the planner
  dry-run, incl. superseded releases). **C2** = C1 + type a shown token (version string, package name, label) to
  enable the button. The token is posted as `confirm` and the zod schema rejects the call unless it equals the
  expected value computed on the server (`z.literal(expected)`), so a C2 action cannot be fired by a crafted POST
  without the token. The server also re-validates the store state, not the click.
- Role: **M** = member or admin, **A** = admin only. A member who reaches an admin page or action is redirected
  to `/?denied=admin` (banner), no experimental `forbidden()` API needed. Audit = the `audit_log.action` written
  (db-schema.md §2).
- Store errors are shown verbatim (Apple `errors[].detail`, Google `error.message`) plus our hint (store-adapter.md §3).

## 3. Screens

### Login `/login` (public)
Email, password, `next` hidden field (relative paths only: starts with `/`, not `//`). Generic error "Invalid
email or password" (also for lockout). Banner if no users exist and no bootstrap env ("Set
BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD and restart"). Already signed in → redirect `/`.
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `loginAction` | public, rate-limited (security.md §6) | — | no (log line + `users.lastLoginAt`) |

### Invite accept `/invite/[token]` (public)
Shows email and role if the token is valid, unexpired and unused, else "Link invalid or expired: ask an admin".
Password + confirm (12–256 chars). On success: user active, all sessions revoked, new session, redirect `/`.
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `acceptInviteAction` | public (token), rate-limited | — | no (invite `usedAt`) |

### Dashboard `/` (M)
One row per product; columns Apple | Google. Each cell: **Live** (version, phased day / staged %, halted chip),
**Public testing**, **Private testing** (+N channels), **Pending review** count, **Attention** chips (needs
action / rejected, hint tooltip, each linking to the screen that resolves it via `entry.refs`), sync-age chip
(sync.md §6). Filter `?attention=1`; sort by attention desc, then name. Empty: "No products yet" (+ "Add store
account" → "Create product" checklist for admins). Data: `products` ⨝ `store_apps` ⨝ `snapshots`, aggregated by
`src/lib/domain/dashboard.ts`. No actions except links.

### Product overview `/products/[productId]` (M)
Per linked store a pane: every `SnapshotEntry` grouped by bucket (incl. `draft`), raw state on hover, hints, the
release stage + "Open release wizard", "Open TestFlight" / "Open tracks", console deep link (ASC
`https://appstoreconnect.apple.com/apps/{appId}`; Play Console generic link), sync age, error banner.
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `refreshAppAction(storeAppId)` | M | — | no (read-only; throttled 30 s) |

### TestFlight `/products/[id]/apple` (M)
Data: snapshot `apple.builds/groups` + on-demand `listGroupTesters(group)` when `?group=` is set (not cached).
Builds table: number, marketing version, uploaded/expires, internal/external state, beta review state, group
chips (× = remove), "Add to group" `<select>` (only allowed groups), row menu (`<details>`).
Groups list: name, internal/external, "auto-distributes all builds" badge (add/remove disabled), public link.
Group detail: testers (email, name, state), add-tester form, remove.
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `addBuildToGroupAction(storeAppId, groupId, buildId)` | M | C1 (external group: "may trigger Beta App Review") | `apple.tf.build_add` |
| `removeBuildFromGroupAction(…)` | M | C1 | `apple.tf.build_remove` |
| `submitBetaReviewAction(storeAppId, buildId)` | M | C1 showing precheck blockers (adapter) and warnings (`testflight.ts`: snapshot + audit log); disabled while there are blockers | `apple.tf.beta_review_submit` |
| `declareEncryptionAction(storeAppId, buildId, uses: boolean)` | M | C2 (type the build number) with the legal text "This build uses / does not use non-exempt encryption" | `apple.tf.encryption_declare` |
| `addTesterAction(storeAppId, groupId, email, first?, last?)` (internal group: `findAscUser` precheck first; not found → inline "Not an App Store Connect user: invite them in Users and Access first", no write) | M | — | `apple.tf.tester_add` (target = email) |
| `removeTesterAction(storeAppId, groupId, testerId)` | M | C1 "removes from this group only" | `apple.tf.tester_remove` |

### Play tracks `/products/[id]/google` (M)
Data: snapshot `google.tracks/summaries`; `?testers=<track>` → `getTrackTesters` (read-only Google Groups);
`?promote=1` → `getReleaseContext` (one edit) for the promote form. Tracks table: kind, name, releases (label,
versionCodes, status, fraction, lifecycle state); form-factor tracks greyed "not managed".
Promote form: build `<select>` (union of track releases + bundles; label, or "versionCode N (sha256…), not on
any track"; manual versionCode input validated against bundles), target testing track `<select>` (internal,
closed, open only), optional notes (≤500, limit UNCONFIRMED). Production is only reachable through the wizard.
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `promoteToTrackAction(storeAppId, versionCode, track, notes?, expectSuperseded)` | M | C1 listing the releases to be sent and replaced (planner dry-run); "commits with ERROR_IF_IN_REVIEW" | `google.track.promote` |
On `CHANGES_ALREADY_IN_REVIEW` (any change of the app is in review): "Changes already in review: wait, or cancel
the review in Play Console". No in-app cancel (ADR-0013).

### Apple release wizard `/products/[id]/release/apple` (M)
Data: `getReleaseContext(appId)` (fresh, 3–4 calls) → `pending` stage + `rollout` (domain-model.md §5.1). Two
panels, both always derived, never stored:
- **Next version** panel by `pending` stage:
  - none / draft / ready_for_review: form with 1 Version (versionString, prefilled from the editable version,
    else the newest eligible build's marketing version, else next patch of live) and release type radio "I
    release after approval" (MANUAL, default) / "Release automatically" (AFTER_APPROVAL); 2 Build `<select>` of
    APP_STORE_ELIGIBLE VALID builds (marketing version mismatch warning); 3 What's New textarea ≤4000
    (UNCONFIRMED), "copied to N locales: …", disabled with a note on an app's first version; 4 Phased release
    checkbox (7-day 1→100 % schedule shown); then Save and Submit. ready_for_review shows "A submission draft
    exists: Submit will reuse it".
  - settling: "Previous submission is cancelling / completing: wait, then Refresh"; no buttons.
  - in_review: state, submitted date, Cancel.
  - unresolved: rejected and partially accepted items (state per item), "See Resolution Center" link, Edit
    version (same form, saveDraft), Resolve & resubmit, Remove item (per rejected item), Cancel submission.
  - awaiting_release: Release now; phased toggle (enable / disable while INACTIVE).
  - releasing: "Going live (up to 24 h)", Refresh.
- **Live rollout** panel when the live version has a phased release ACTIVE / PAUSED: day N of 7, pause budget,
  Pause / Resume / Release to all.
Always visible: "Open in App Store Connect" (fallback for UNCONFIRMED 409 paths).
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `saveAppleDraftAction(storeAppId, versionString, releaseType, buildId?, whatsNew?, phased)`: executes the `planAppleDraft` steps (create/reuse version, set build, PATCH whatsNew per locale, POST/DELETE phased) | M | — | `apple.release.draft_save` (params: steps done; progress per step) |
| `submitAppleReviewAction(storeAppId, versionId)` | M | C1 (version, build, notes, release type, phased) | `apple.release.submit` (progress: submissionId, itemCreated) |
| `cancelAppleReviewAction(storeAppId, submissionId)` | M | C1 | `apple.release.cancel_review` |
| `resubmitAppleReviewAction(storeAppId, submissionId)` (resolves all REJECTED items, then submits) | M | C1 | `apple.release.resubmit` |
| `removeSubmissionItemAction(storeAppId, submissionId, itemId)` | M | C1 "cannot be re-added to this submission" | `apple.release.item_remove` |
| `releaseAppleVersionAction(storeAppId, versionId)` | M | **C2** type the version string ("cannot be cancelled") | `apple.release.release` |
| `setApplePhasedStateAction(storeAppId, phasedId, PAUSED/ACTIVE/COMPLETE)` | M | C1; COMPLETE = **C2** | `apple.release.phased_set` |

### Play release wizard `/products/[id]/release/google` (M)
Data: `getReleaseContext(pkg)` + snapshot stage (domain-model.md §5.2). Form: 1 Build (as in the promote form;
default = newest on a testing track). 2 Release name (prefilled from the label) and notes textarea ≤500, "copied
to N languages: …", prefilled from the build's existing notes. 3 Rollout: "Full rollout" (completed) or "Staged"
% (0.1–99.9 → userFraction). 4 Submit (= commit = sent for review). Status panel per stage: in review ("wait, or
cancel in Play Console"); approved → "Awaiting manual publish in Play Console" (no button, Console link);
not sent → Console link; rejected → new release form; rolling out (increase %, halt, complete, or "Replace with a
new release"); halted (resume with % only when the halt kept a fraction, else "Resume to 100 %" = complete; or "Replace with a
hotfix release"). The managed-publishing
value is shown read-only with a link to product settings (admin edits it there).
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `submitPlayReleaseAction(storeAppId, versionCode, releaseName?, notes, mode, percent?, expectSuperseded, confirm)` | M | **C2** type the package name; the dialog shows the planner dry-run incl. superseded releases ("Replaces 3.3.0 (330), halted at 20 %") and "sends for review with ERROR_IF_IN_REVIEW" | `google.release.submit` (params: versionCode, status, fraction, superseded) |
| `updatePlayRolloutAction(storeAppId, versionCodes, op, percent?)` | M | C1 (set %, halt, resume); complete = **C2** (type the package name) | `google.release.rollout` (params: op, from→to fraction) |

### Product settings `/products/[id]/settings` and `/products/new` (A)
Rename. Apple pane: account `<select>` → app `<select>` from live `listApps()` (bundle id shown; already-linked
apps disabled; suggests the Google package with the same id). Google pane: account `<select>` + package name input
(+ label) → verified with `verifyPackage`. Managed publishing `<select>` (unknown / on / off) with the hint "Play
does not expose this setting; it is set to 'on' automatically when an approved-but-unpublished release is seen".
Unlink; delete product.
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `createProductAction(name)` | A | — | `product.create` |
| `renameProductAction` | A | — | `product.rename` |
| `linkAppleAppAction(productId, accountId, appId)` (then `refreshApp(…,'link')`) | A | — | `product.link_app` |
| `linkGoogleAppAction(productId, accountId, packageName, label)` (verify first; error shown inline; then refresh) | A | — | `product.link_app` |
| `setManagedPublishingAction(storeAppId, on/off/unknown)` | A | — | `app.managed_publishing_set` |
| `unlinkStoreAppAction(storeAppId)` | A | C1 (snapshot dropped; audit kept) | `product.unlink_app` |
| `deleteProductAction(productId)` | A | C2 type the name | `product.delete` |

### Store accounts `/admin/accounts`, `/new`, `/[accountId]` (A)
List: label, store, Key ID / client_email, Issuer ID, linked apps, health (last ok, last error, Apple rate
remaining, deferred, projected hourly use). New: Apple form (label, Issuer ID, Key ID, .p8 file or paste); Google
form (label, service-account JSON file or paste). Mock mode only: "Fill with throwaway mock credentials"
(`mockCredentials()`, security.md §2). The secret is never re-displayed: "Secret set <date>, Replace".
Detail: health, linked apps, Apple app list (live `listApps`).
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `createAppleAccountAction` / `createGoogleAccountAction` (validate format → `testConnection` → encrypt → insert) | A | — | `account.create` |
| `replaceSecretAction(accountId, secret)` (same validation + test; the new Key ID / client_email must equal the stored one, otherwise refused: "a different key is a different account") | A | C1 | `account.secret_replace` |
| `renameAccountAction` | A | — | `account.rename` |
| `testConnectionAction(accountId)` | A | — | no (updates health) |
| `deleteAccountAction(accountId)` (refused while apps are linked) | A | C2 type the label | `account.delete` |

### Users `/admin/users` (A)
Table: email, name, role, status, last login, active sessions. Invite form (email, name, role) → shows the invite
URL once in a copyable field (no email sending in v1).
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `inviteUserAction(email, name, role)` | A | — | `user.invite` |
| `reissueInviteAction(userId)` (clears the password and sets `invited`, revokes old invites + sessions; = password reset) | A | C1 | `user.reinvite` |
| `changeRoleAction(userId, role)` (not the last admin; revokes the user's sessions) | A | C1 | `user.role_change` |
| `disableUserAction` / `enableUserAction` (not self, not the last admin; disable revokes sessions) | A | C1 | `user.disable` / `user.enable` |
| `revokeSessionsAction(userId)` | A | C1 | `user.sessions_revoke` |

### Audit log `/audit` (M)
Newest first, 50 per page (`?before=<id>`), filters: product, user, action prefix, outcome. Row: time, user,
action, target, outcome chip, duration; `<details>` expands params, error kind/code/message and progress.
`pending` rows older than 10 min are shown as "possibly interrupted"; rows swept at boot show "interrupted"
(db-schema.md §5). Read-only.

### Health `/health` (M; mock controls A)
System: app version, `STORE_MODE`, DB file size + WAL size, migrations applied, master-key fingerprint check ("N
accounts encrypted with a different key"), `TRUST_PROXY` warning when off in production, scheduler status from
`runtime().scheduler` (enabled, running, last/next run, duration, counts). Accounts: health. Apps: snapshot
status, age, error, duration. Mock mode only: per app "Advance review now" and "Reject review" buttons (the
timed transitions of store-adapter.md §5 also run on their own every `MOCK_REVIEW_SECONDS`).
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `mockAdvanceReviewAction(storeAppId, outcome?)` (404 unless `STORE_MODE=mock`) | A | — | `mock.advance_review` |
`GET /api/health` → `{ ok: true }` with 200 when the DB answers `select 1`, else 503. No auth, no details, no
dependency on the scheduler. Used by the Docker `HEALTHCHECK`.

## 4. As built (WP8 reconciliation, 2026-10-13)
- The `?denied=admin` banner is rendered by the dashboard page (layouts cannot read `searchParams`).
- Play promote: the promote form is a GET form on `/google?promote=1&versionCode=&manualVersionCode=&track=&notes=`;
  the server runs the planner dry-run and a C1 dialog posts `expectSuperseded` as a JSON array of releaseKeys.
  Release notes therefore travel in the URL (not secret, ≤ 500 chars).
- C2 tokens of the release wizards are checked in the services (`z.literal` against fresh store data: the Apple
  version string, the Play package name), so a wrong token is audited as a `guard` refusal. TestFlight's
  encryption declaration (C2 = build number from the last snapshot) and the account / product deletes (C2 =
  server-loaded label / name) are checked in the actions.
- Added `setApplePhasedArmedAction` (enable/disable the phased release while awaiting release), audited as
  `apple.release.phased_set` with op `enable` / `disable`.
- Play wizard: notes are optional (empty = reuse the build's existing notes), the release name is capped at 100
  characters, the form defaults to a staged rollout at 10 %, and `expectSuperseded` is posted `;`-joined because
  each releaseKey already contains commas. The Apple version suggestion skips a marketing version that an
  existing version already uses.
- Users: an admin cannot reissue an invite for, change the role of, disable, or revoke sessions of their own
  account (beyond the required self-disable and last-admin rules). Disabling also deletes pending invites;
  enabling returns the user to `active` (or `invited` if they never set a password). Reissue is refused for a
  disabled user; it clears the password and returns the user to `invited`, so the old password stops working
  immediately and login is impossible until the new invite is accepted. The invite page shows the role via `services/users.ts` `inviteSummary`.
- Store accounts: "Fill with throwaway mock credentials" is a server action (`mockCredentialsAction`, admin and
  mock mode only). Create redirects to `/admin/accounts/<id>`; replace-secret fields live inside the C2 dialog.
  The Apple app picker on product settings is a GET form (`?appleAccount=<id>`).
- Beta-review prechecks on the TestFlight page run only for builds in an external group that are
  READY_FOR_BETA_SUBMISSION; a failed precheck shows a note and the service re-runs it on confirm.
- Client components carry some interactive state (the TestFlight "add to group" select fills the hidden
  `groupId`); the app expects JavaScript, while forms still post as plain server-action forms.
- Dark mode was not built (optional).

## 5. Usage stats UI (v1.1, 2026-10-13; [stats.md](stats.md) §7)
Pages read `app_stats` only (via `queries.ts`); `STATS_ENABLED=false` hides every element below.
- **Dashboard cell** (`components/stats/stats-lines.tsx` in `store-cell.tsx`): below the versions, two lines
  with the exact labels and the number and "as of <date>", or "n/a" plus a short reason chip whose title is the
  hint; no row yet → "n/a · pending".
- **Product page**: a "Usage (last 30 days)" card per store (`StatsCard` in `store-pane.tsx`): both numbers with
  info tooltips, as-of date, "(n of 30 days)" when partial, Apple "Redownloads (30d)", "computed … ago", the
  status alert (needs_setup hint; admins get a link to the account page) and "Refresh stats" (admin and member,
  `refreshStatsAction`; the throttle message comes from the guard).
- **Account detail** (admin): a "Usage stats" card: Google bucket id form (`setBucketIdAction`, help text names
  "View app information" set to Global), Apple the Admin-role note. The Google add-account form has an optional
  bucket id field. The Apple replace-secret form says "Same Issuer ID required; the Key ID may change".
- **Health**: a "Usage stats" system card (schedule, last and next run, last counts, stale apps).
- **Audit log**: rows of the scheduler's setup calls show the actor "System".

## 6. App icons (2026-10-13; ADR-0020)
Dashboard Product column: a 32 px rounded icon left of the product name. It shows the Apple app's icon if one is
cached, else the Google app's, else a blank tile. `<img src="/icons/<storeAppId>?v=<fetchedAt>">` is a plain
`<img>`, not `next/image`, because the optimizer would fetch the cookie-protected route without the session. Data:
`app_icons.fetched_at` via `queries.appViews` → `DashboardAppInput.iconUrl` → `DashboardRow.iconUrl`.

## 7. v2 rework screens (2026-12-06; [v2-rework.md](v2-rework.md) §1, §4; ADR-0023 to ADR-0027)

### 7.1 Route tree (current)
Role: M = member or admin, A = admin only. `P` = `(app)/products/[productId]`.
| Route | Role | Reads | Notes |
|---|---|---|---|
| `/` | M | snapshots | dashboard: one row per channel (§7.3) |
| `P` | M | snapshots | overview: channel table, attention chips, stats per store |
| `P/production/{apple,google}` | M | fresh `getReleaseContext` | function 1 |
| `P/channels/{apple,google}` | M | snapshot `channels` | channel list |
| `P/channels/apple/[groupId]`, `P/channels/google/[track]` | M | fresh `listBuilds({ groupId })` + testers; fresh context + Google Groups + stored link | functions 2 and 3 |
| `P/builds/{apple,google}` | M read, A expire | fresh `listBuilds` (+ `getReleaseContext` for Apple) | function 5 |
| `P/production`, `P/channels`, `P/builds` | M | none | redirect to the first linked store (Apple first) |
| `P/apple`, `P/google`, `P/release/apple`, `P/release/google` | M | none | redirects (`group` becomes `/channels/apple/<id>`, `testers` becomes `/channels/google/<track>`, release becomes production) |
| `P/settings`, `/products/new`, `/admin/accounts*`, `/admin/users`, `/admin/backup`, `/audit`, `/health` | as before | | unchanged |
| `/admin/store-users` | A | account list and `health.usersAccess` | function 4 index |
| `/admin/accounts/[accountId]/users` | A | fresh user lists | function 4 (force-dynamic, never cached) |
Server actions live in `actions.ts` next to each page group (`production/{apple,google}`, `channels/{apple,google}`,
`builds/apple`, `admin/accounts/[accountId]/users`); `/admin/accounts/actions.ts` gains `setDeveloperIdAction`. The
old action modules of the four redirected directories are gone.

### 7.2 Navigation and product layout
Top nav: Dashboard, Audit log, Health; for admins Store accounts, **Store users**, **Tool users** (`/admin/users`,
label only) and Backup. `P/layout.tsx` renders the client component `ProductTabs` above every product page:
Overview, Production, Channels, Builds, Settings (admin). Under production, channels and builds with both stores
linked an Apple | Google toggle links to the sibling path. The layout renders no `<h1>`.
Shared primitives (`src/components/ui`): `ChannelStateBadge` (state label and tone; quiet drafts gray "Draft"),
`SelectTable` (checkbox column inside the caller's form; disabled rows carry the reason; select-all skips them),
`CopyField` (read-only input with a Copy button), `SetupHint` (a neutral card, not red).

### 7.3 Dashboard and overview
One table row per product with a block of channel rows per store: channel name, `ChannelStateBadge`, `current`
(version, build), and `next` ("next 101 Halted 5 %"). Rows link with `channelHref`: production to
`/production/<store>`, a TestFlight group to `/channels/apple/<groupId>`, a Play track to
`/channels/google/<track>`. Attention chips keep `entryHref`, retargeted to the same routes (an Apple build chip
links to the page of the group that holds the build, `refs.groupId`; to the channel list when no group is known). The overview
shows the same channel table plus stats; the old "Open wizard / TestFlight / tracks" buttons are gone.

**Cards (2026-12-07).** The dashboard is a grid of product cards (`dashboard-cards.tsx`; 1 / 2 / 3 columns), not a
table. A card: icon, name, attention badge, then an Apple and a Google section (`store-cell.tsx`): "In store" /
"Not in store" (the production channel has a `current` slot), **Production** (`cell.production` = production
`current`), **Testing** (`cell.latestTest`: the newest `current` or `next` of any testing channel by version, then
build, with its channel name), the two stats lines, attention chips, sync age; the full channel rows fold away
under "Channels (n)". Filter and sort (`dashboard-controls.tsx`, a GET form, state in the URL, parsed by
`parseDashboardQuery`; unknown values fall back to defaults):
- `?store=all|apple|google|both|none`: the stores the product must be in (`none` = in no store).
- `?sort=attention|name|production|testing|downloads|active`: attention (default) and the rest descending, name
  ascending; versions compare across both stores (the newer wins), downloads / active users are the sum of the
  stores with stats enabled; missing values sort last; ties go by name.
- `?attention=1`: only products with something to resolve (as before).

### 7.4 Production (function 1)
- **Apple** (`/production/apple`): a "Live" card (version, build, state, release type, phased day), the form
  "Send build to review" (build picker over every build with ineligible ones disabled and the reason; the version
  string is read-only and always the build's marketing version; What's New, disabled on a first version; release
  type default MANUAL; phased checkbox) and one confirm dialog that lists the planned steps (`describeAppleSend`),
  for example "Rename version 4.0.0 to 3.3.1", "Replace build 415 with 420", "Submit for review". No typed token.
  A prepared but unsubmitted version is announced ("Send to review continues from there"). Cancel review, resolve
  and resubmit, remove item, release (C2: type the version) and the phased controls remain.
- **Google** (`/production/google`): live release(s) with state and rollout, one form (build picker over bundles
  and APKs, release notes, staged rollout and percent, release name) and the dry-run dialog. The package-name
  token is required only when the plan supersedes a release; otherwise a plain confirm. Halt, resume, set percent
  and complete stay.
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `sendAppleBuildAction` | M | C1 with the steps | `apple.release.send` |
| `saveAppleDraftAction`, `submitAppleReviewAction`, `cancelAppleReviewAction`, `resubmitAppleReviewAction`, `removeSubmissionItemAction`, `releaseAppleVersionAction`, `setApplePhasedStateAction`, `setApplePhasedArmedAction` | M | as in §3 | as in §3 |
| `sendPlayBuildToProductionAction` | M | C1, C2 only when releases are superseded | `google.release.submit` |
| `updatePlayRolloutAction` | M | as in §3 | `google.release.rollout` |

### 7.5 Channels and testers (functions 2 and 3)
- **List** (`/channels/apple`, `/channels/google`): the channel rows of the snapshot with state and links to the detail.
- **Apple group detail**: header (name, internal or external, all-builds badge, state), the builds in the group
  with their state and Remove (an expired build still in the group is listed as "Expired" and can be removed), a
  "Send a build" picker (newest 200 builds; ineligible disabled with the reason; an older build is added in App
  Store Connect),
  the **public link** card (external groups: `CopyField`, Enable, Disable with a confirm "the current link stops
  working", limit form 1 to 10,000 or "No limit"), and the testers table with an add form. The add form is a
  textarea, one tester per line `email[, first name[, last name]]`, 1 to 50, validated; the result is a table with
  one status per email. Public-link testers show as "Joined by public link". All-builds groups have no send or
  remove controls. Sending a build to an external group states "will be submitted for Beta App Review" when a
  review is needed, and shows the review warnings.
- **Google track detail**: releases on the track with state, the "Send a build" form (promote; target fixed to the
  track; dry-run dialog; APK builds included), the Google Groups of the track **read-only** with the text
  "Individual testers and email lists are managed in Play Console; the API exposes only Google Groups" and a Play
  Console link, and the stored join link in a `CopyField` for everyone; the edit form is admin-only.
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `sendBuildToGroupAction` | M | C1 | `apple.tf.build_add` (steps, betaReview) |
| `removeBuildFromGroupAction`, `submitBetaReviewAction`, `declareEncryptionAction`, `removeTesterAction` | M | as in §3 | as in §3 |
| `addTestersAction` | M | none | `apple.tf.tester_add`, one row per email (email in the target only) |
| `setPublicLinkAction` | M | C1 to disable | `apple.tf.public_link_set` |
| `promoteToTrackAction` | M | C1 dry-run | `google.track.promote` |
| `setPlayJoinLinkAction` | A | none | `google.link.set` (DB only, no store call) |

### 7.6 Builds (function 5)
- **Apple** (`/builds/apple`): `SelectTable` with Build, Version, Uploaded, State (processing, valid, invalid,
  failed, expired), Used by, and a checkbox. Rows the guard refuses are not selectable and show the reason; rows
  that are in use show an amber mark. Members see the table without checkboxes. The bulk bar "Expire N builds"
  opens a C2 dialog: the list, "Expiry cannot be undone. Testers lose access to these builds.", a required
  checkbox "Expire the N builds that are still in use" when any selected row is in use, and the token `expire <N>`
  (1 to 50). The result is a per-build table. The word "delete" does not appear. A truncated inventory (more than
  1000 builds) says so.
- **Google** (`/builds/google`): read-only table of version code, type (AAB or APK), label and tracks, with the
  note "The Play API has no upload date and cannot delete or deactivate an artifact".
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `expireBuildsAction` | A | C2 `expire <N>` | `apple.build.expire`, one row per build |

### 7.7 Store users (function 4)
`/admin/store-users` lists the store accounts with a neutral "User management: ready, needs setup, not checked"
line (from `health.usersAccess`; it never affects sync health). `/admin/accounts/[accountId]/users`:
- **Apple**: users (roles, apps) and invitations; invite form (email, names, roles, all apps or a checkbox list of
  the account's apps, provisioning); edit roles and app access (a hidden "apps changed" flag decides whether app
  access is sent; users with more than 50 apps are marked "the list below is partial"); remove (C2: type the
  email); cancel invitation. Dialogs carry "If the API key is an individual key of this user, the tool loses access".
  The Account Holder is read-only.
- **Google**: users with access state and permission checkboxes; invite with permissions and per-package grants
  (packages linked in this tool; other grants are listed read-only); change permissions; set or remove a grant;
  remove (C2: type the email). The owner (partial) and the tool's own service account are guarded.
- **Setup view**: a 403, or a Google account without a Developer ID, renders `SetupHint` with the text of
  `STORE_USER_SETUP` instead of an error. The account page shows the Developer ID with a change form (Google) and
  the same status line.
| Action | Role | Confirm | Audit |
|---|---|---|---|
| `inviteAppleUserAction`, `updateAppleUserAction`, `cancelAppleInvitationAction` | A | C1 with the before/after | `apple.user.invite`, `.update`, `.invitation_cancel` |
| `removeAppleUserAction` | A | C2 email | `apple.user.remove` |
| `invitePlayUserAction`, `updatePlayUserAction`, `setPlayGrantAction` | A | C1 | `google.user.invite`, `.update`, `google.grant.set` |
| `removePlayUserAction` | A | C2 email | `google.user.remove` |
| `setDeveloperIdAction` | A | none | `account.developer_id_set` |
| `mockSetUserManagementAction` (health mock controls, mock mode) | A | none | none |
A member who reaches any of these is redirected to `/?denied=admin`; the services refuse a non-admin actor again.
`ActionResult` (ok branch) gains optional `items` (`label`, `status`, `message`) for per-item result tables.
