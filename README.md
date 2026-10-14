# Store Manager

A small self-hosted web app to operate Apple App Store Connect and Google Play across several accounts and
apps: see which version is where, move builds between TestFlight groups and Play tracks, and walk releases
through review to the public. Every store mutation is recorded in an audit log.

- One Next.js 16 process (App Router, server actions) with SQLite on a volume, in one Docker image.
- Store secrets are AES-256-GCM encrypted with a master key from the environment and are write-only.
- A background sync refreshes every linked app every 10 minutes; pages read the cached snapshots.
- Once a day it also collects 30-day usage stats per app (downloads/installs and active devices); see
  [Usage stats](#usage-stats).
- `STORE_MODE=mock` runs everything against deterministic in-memory stores, with no credentials at all.

Design and decisions: [ARCHITECTURE.md](ARCHITECTURE.md), [docs/design](docs/design), [docs/adr](docs/adr).
Scope: [BRIEF.md](BRIEF.md).

## Quick start (Docker, mock mode)

```sh
cp .env.example .env
# fill in a master key:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
# set STORE_MANAGER_MASTER_KEY=<that value>, STORE_MODE=mock, BASE_URL=http://localhost:3000,
# BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD (at least 12 characters)
docker compose up -d --build
```

Open <http://localhost:3000>, sign in as the bootstrap admin, then:

1. **Store accounts → Add Apple account**: in mock mode the form has a "Fill with throwaway mock credentials"
   button. It generates a fresh P-256 `.p8`, a random Issuer ID and Key ID `MOCK000001`, which pass the same
   validation as real keys. Do the same for a Google account (a generated service-account JSON).
2. **New product**, then link an Apple app (picked from the account's app list) and a Google package
   (`com.acme.tickets`, `com.acme.scanner`, `com.acme.wallet` or `com.acme.kiosk` in mock mode).
3. The dashboard fills from the first sync. App icons follow at the end of that sync cycle (Apple's icon if the
   product has an iOS app, else Play's), and are refreshed daily (ADR-0020). TestFlight, Play tracks and both release wizards are on the product
   page. In mock mode a review takes `MOCK_REVIEW_SECONDS` per step (default 20 s); admins can also decide a
   review at once from **Health → Mock controls**.

The mock world is seeded with five Apple apps and four Play packages that cover every dashboard bucket and
release stage (an app in review, a rejected submission, a halted rollout, managed publishing, a first version).
It lives in memory: a restart resets the stores, while products, accounts and the audit log stay in SQLite.

## Configuration

All variables are validated at boot (`src/lib/env.ts`); the process refuses to start and names the bad variable.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `STORE_MANAGER_MASTER_KEY` | yes | — | 32 bytes as 64 hex chars (or base64). Encrypts store secrets. |
| `STORE_MODE` | yes in production | `mock` outside production | `mock` or `live`. Unset in production = boot fails, so a forgotten variable never shows fake data. |
| `BASE_URL` | yes in production | `http://localhost:3000` | Invite links, cookie name (`__Host-sm_session` on https) and Secure flag, server-action allowed origin. |
| `DATABASE_PATH` | no | `./data/store-manager.db` (`/data/store-manager.db` in Docker) | SQLite file. Backups go next to it. |
| `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` | first start | — | Creates the first admin when no user exists. Remove the password afterwards. |
| `TRUST_PROXY` | no | `false` | Take the client IP from `X-Forwarded-For` for login throttling. Only behind a proxy you control. |
| `SYNC_ENABLED` / `SYNC_INTERVAL_MINUTES` | no | `true` / `10` | Background sync. |
| `MOCK_REVIEW_SECONDS` | no | `20` | Mock mode: duration of each simulated review step. |
| `STATS_ENABLED` | no | `true` | Daily usage-stats job and all stats UI. `false` hides the stats and stops the job. |
| `STATS_CRON` | no | `30 4 * * *` | When the stats job runs: a 5-field cron expression, in UTC. |
| `LOG_LEVEL` | no | `info` | `debug`, `info`, `warn`, `error` or `silent`. JSON lines on stdout; secrets are redacted. |

No session secret exists: sessions are random tokens stored hashed in the database (ADR-0008).

## Usage stats

Per linked app the dashboard and the product page show two numbers, each with an "as of" date and a tooltip
that states exactly what is counted. Apple and Google figures are never added together.

| Store | Label | What it is | Lag |
|---|---|---|---|
| Apple | Downloads (30d) | First-time downloads over the last 30 complete days (UTC), from the Analytics Reports "App Downloads Standard" daily report. Redownloads are shown separately on the product page. | ~2 days |
| Apple | Avg. daily active devices (30d) | Average per day of the "Unique Devices" in "App Sessions Standard". Only users who share analytics are counted, so this undercounts. n/a below Apple's 5-device threshold. | ~5 days |
| Google | Installs (30d) | Sum of "Daily User Installs" over the last 30 dates of the Play statistics export (Pacific Time). | 3 to 7 days |
| Google | Active devices (30d) | "Installs on active devices" on the newest date of the export (overview file only). | up to 7 days |

The job runs once a day (`STATS_CRON`, default 04:30 UTC), plus a catch-up 2 minutes after boot for apps not
refreshed in the last 24 hours. Pages only read the stored values. "Refresh stats" on the product page (admins
and members) runs one app at once, at most once per hour per app. A missing number shows "n/a" with the reason
(pending, setup needed, error, below threshold, not in export); values older than 7 days are marked stale.

Setup:
- **Apple: an Admin-role key once per app.** The tool creates one ONGOING analytics report request per app
  (`POST /v1/analyticsReportRequests`), which only an **Admin** key may do. With the usual App Manager key the
  app shows "setup needed: the API key needs the Admin role" and the job does not retry until the secret
  changes. To set it up, **Replace secret** on the Apple account with an Admin key of the **same Issuer ID**
  (the Key ID may change) and click "Refresh stats" on each app. Reading the reports afterwards needs the
  **Admin, Sales and Reports, or Finance** role (Apple's documented list; App Manager is not in it). If you
  switch back to an App Manager key, the daily job shows "setup needed: the API key cannot read analytics
  reports" and Apple stats stay n/a, so keep a key with one of those roles for stats. Data arrives 1 to 2 days
  after the request is created; until then the app shows "pending". The scheduler's setup calls are in the audit log
  with the actor "System".
- **Google: the bucket id per Play account.** In Play Console › Download reports › Statistics, use "Copy Cloud
  Storage URI" and paste it into the account page (admin) or the add-account form: `gs://pubsite_prod_rev_…/…`
  or the bare `pubsite_prod_rev_<digits>` id. The service account needs the Play Console permission **"View app
  information" set to Global** (account level, not per app), or the bucket listing fails with "setup needed".
  The tool reads the bucket with a second token limited to the read-only Cloud Storage scope
  (`devstorage.read_only`); the Play API token keeps only the `androidpublisher` scope.
- **Mock mode** produces deterministic stats for every seed, including each n/a case (e.g. `pubsite_prod_rev_403`
  and `pubsite_prod_rev_404` act as a forbidden and a missing bucket).

Details: [docs/design/stats.md](docs/design/stats.md), ADR-0018 and ADR-0019.

## Deployment notes

- **One replica only.** The scheduler, the Google edit lock and the login counters live in the process
  (ADR-0002, ADR-0011). Never scale the service beyond one container.
- **Reverse proxy and Host forwarding.** Run it behind a TLS proxy (HSTS is the proxy's job). Next.js rejects
  a server action whose `Origin` does not match `Host` / `X-Forwarded-Host`, which is the CSRF defence together
  with the `SameSite=Lax` cookie. The proxy must forward `Host` (or set `X-Forwarded-Host`) unchanged. If it
  cannot, build the image with `BASE_URL` set: its host is then baked into the allowed origins
  (`experimental.serverActions.allowedOrigins`, read when `next build` runs). `docker compose` passes `BASE_URL`
  from `.env` as a build argument; with plain Docker use `docker build --build-arg BASE_URL=https://… .`.
  The runtime `BASE_URL` is still required for invite links and cookies.
- **Prebuilt image (CI).** `.github/workflows/docker.yml` builds the image on every PR and pushes
  `ghcr.io/piletilevi/app-store-manager` on pushes to main (`latest`, `sha-<short>`) and on `vX.Y.Z` tags
  (`X.Y.Z`, `X.Y`), linux/amd64 (ADR-0021). The baked `BASE_URL` comes from the repository variable `BASE_URL`.
  To use it, `docker login ghcr.io` (the package is private) and replace `build:` in `docker-compose.yml` with
  `image: ghcr.io/piletilevi/app-store-manager:latest`.
- **`TRUST_PROXY`.** Off by default: login throttling is then per email only (5 failures per 15 min). Turn it on
  only when the proxy overwrites `X-Forwarded-For`; the per-IP limits then apply too.
- **Health.** `GET /api/health` checks the database only and is public; the image's `HEALTHCHECK` calls it.
  The scheduler, accounts and per-app sync state are on the signed-in `/health` page.
- **Running without Docker.** `pnpm build`, copy `.next/static` to `.next/standalone/.next/static` and
  `public` and `drizzle` into `.next/standalone/` (as the Dockerfile does: `server.js` changes into its own
  directory and applies migrations from `./drizzle`), then `node .next/standalone/server.js` with the variables
  above. `pnpm start` (`next start`) from the repo root also works for a quick local check, with a warning that
  it is not meant for `output: 'standalone'`.

## Backups and restore

**In the app (admins, Backup page `/admin/backup`; [docs/design/backup.md](docs/design/backup.md), ADR-0022):**
- **Download backup** saves a `store-manager-<UTC ts>.smbak` file: the whole database (users, store accounts,
  products, snapshots, stats, icons, audit log), gzipped and encrypted (AES-256-GCM) with a key derived from
  `STORE_MANAGER_MASTER_KEY`. Only an instance with the **same master key** can restore it. Store the key apart
  from the backups.
- **Scheduled S3 backups:** set the S3 target on the same page: endpoint (empty = AWS), region, bucket, prefix,
  path-style for MinIO and most self-hosted services, access key id and secret, a 5-field cron in UTC (default
  `0 3 * * 0`, Sundays 03:00) and how many to keep (default 8). Tick "Scheduled backups on". After each upload the
  app deletes its own older `store-manager-*.smbak` objects under the prefix beyond that number. The key needs
  `s3:PutObject`, `s3:GetObject`, `s3:ListBucket` and `s3:DeleteObject` on the prefix. **Test connection** writes,
  lists and deletes a probe object; **Back up to S3 now** runs one backup. The last run shows on the page and the
  health page.
- **Restore** from an uploaded file or from the S3 list. You type `RESTORE` to confirm. It replaces the whole
  database (all or nothing): the file is checked first (key, integrity, not from a newer app version), sync pauses,
  `pre-restore-<UTC ts>.db` (newest three kept) is written next to the database, and the restored database is
  migrated. Users, sessions and the S3 settings come from the backup, so you may have to sign in again. On a fresh
  instance, enter the S3 settings first, then restore from the list.
- Without the app (e.g. it cannot boot): the `.smbak` layout is in docs/design/backup.md §2. Decrypting it needs
  the master key; the result is a plain SQLite file to put in place as below.

**On the host:**
- The database is one SQLite file (WAL mode) on the `/data` volume. Back it up with the container stopped, or
  online with `sqlite3 /data/store-manager.db ".backup /data/manual-backup.db"`. Back up the master key
  separately: the database alone cannot decrypt the store secrets.
- Before applying pending migrations at boot, the app writes `backup-<UTC timestamp>.db` next to the database
  (`VACUUM INTO`) and keeps the newest three.
- **Restore:** stop the container, replace `store-manager.db` with the backup file (and delete any
  `store-manager.db-wal` / `-shm` next to it), start again. Restore with the same master key that was in use
  when the backup was taken.

## Losing the master key

There is no recovery: the store secrets cannot be decrypted without it. Everything else keeps working
(users, products, audit log, the last snapshots). The health page counts the accounts whose secret does not
match the current key, and those accounts fail to sync with an `auth` error. Set a new key, then open each
store account and **Replace secret** with the original `.p8` / service-account JSON (Apple: any key of the same team, so the Key ID may change; Google: the same
`client_email`). Each secret records a fingerprint of the key that encrypted it, so a
mismatch is detected instead of producing garbage.

## Store roles (least privilege)

- **Apple:** create a team API key (Users and Access → Integrations) with the **App Manager** role. It covers
  TestFlight, submission and release. Usage stats need more: an **Admin** key once per app to create the
  analytics report request, and the Admin, Sales and Reports, or Finance role to read the reports every day
  (App Manager alone cannot; see [Usage stats](#usage-stats)). Whether release requests and phased-release changes work under App Manager
  is checked by the live contract run. Adding a tester to an internal group needs the email to be an App Store
  Connect user; the app checks this first when the key may read users and skips the check otherwise. Never use an
  Account Holder key.
- **Google Play:** a service account invited in Play Console with, per app: "View app information",
  "Release apps to testing tracks", "Manage testing tracks and edit tester lists", and "Release to production,
  exclude devices, and use Play App Signing" only for accounts that should ship production.

## Live credentials for validation (never committed)

Real keys never go into chat, the repo or the image. For the live contract tests, put them in
`./.local-credentials/` (gitignored and excluded from the Docker context):

`./.local-credentials/apple.json`
```json
{ "issuerId": "…", "keyId": "ABC123DEFG", "p8Path": "AuthKey_ABC123DEFG.p8", "testAppId": "1234567890",
  "manualGroupId": "optional: a TestFlight group for the mutation round-trips",
  "testerEmail": "optional: tester for the add/remove round-trip" }
```
`p8Path` is relative to `./.local-credentials/`.

`./.local-credentials/google.json`
```json
{ "serviceAccountPath": ".local-credentials/play-service-account.json", "testPackage": "com.example.app",
  "scratchTrack": "optional: a closed testing track the mutation test may write to",
  "gcsBucketId": "optional: pubsite_prod_rev_…, enables the usage-stats cases" }
```
`serviceAccountPath` is relative to the repo root. The live suites never touch production tracks or App Store
versions; mutations run only with `LIVE_MUTATIONS=1` and the optional ids above. The Apple usage-stats cases
read only; `LIVE_STATS_SETUP=1` lets them POST a report request for a test app that has none (never a DELETE).

## Development

```sh
pnpm install          # respects .npmrc (exact pins, 7-day release-age delay; ADR-0007)
pnpm dev              # http://localhost:3000, mock mode by default (set STORE_MANAGER_MASTER_KEY in .env)
pnpm test             # unit, mock contract and flow tests; offline, live suites skipped
pnpm test:live        # live contract suites (needs ./.local-credentials/)
LIVE_MUTATIONS=1 pnpm test:live
LIVE_RECORD=1 pnpm test:live   # also writes redacted response bodies as fixtures
pnpm typecheck && pnpm lint
pnpm build
pnpm db:generate      # drizzle-kit: new SQL migration after a schema change in src/db/schema.ts
```

- Tests: unit tests are co-located (`foo.ts` → `foo.test.ts`); contract suites are in
  `src/lib/stores/contract`; the end-to-end flows of the BRIEF are in `tests/flows/*.flow.test.ts`
  (services + mock stores + in-memory DB, some through the server actions). See
  [docs/design/testing.md](docs/design/testing.md).
- `next build` type-checks test files too, so every `*.test.ts` must compile.
- Layering rules (pure domain, one runtime object, every mutation through `runStoreAction`) are in
  [ARCHITECTURE.md](ARCHITECTURE.md) §4 and partly enforced by `tests/guards.test.ts`.
