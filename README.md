# Store Manager

A small self-hosted web app to operate Apple App Store Connect and Google Play across several accounts and
apps: see which version is where, move builds between TestFlight groups and Play tracks, and walk releases
through review to the public. Every store mutation is recorded in an audit log.

- One Next.js 16 process (App Router, server actions) with SQLite on a volume, in one Docker image.
- Store secrets are AES-256-GCM encrypted with a master key from the environment and are write-only.
- A background sync refreshes every linked app every 10 minutes; pages read the cached snapshots.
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
3. The dashboard fills from the first sync. TestFlight, Play tracks and both release wizards are on the product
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
| `LOG_LEVEL` | no | `info` | `debug`, `info`, `warn`, `error` or `silent`. JSON lines on stdout; secrets are redacted. |

No session secret exists: sessions are random tokens stored hashed in the database (ADR-0008).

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
store account and **Replace secret** with the original `.p8` / service-account JSON (the Key ID or
`client_email` must stay the same). Each secret records a fingerprint of the key that encrypted it, so a
mismatch is detected instead of producing garbage.

## Store roles (least privilege)

- **Apple:** create a team API key (Users and Access → Integrations) with the **App Manager** role. It covers
  TestFlight, submission and release. Whether release requests and phased-release changes work under App Manager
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
  "scratchTrack": "optional: a closed testing track the mutation test may write to" }
```
`serviceAccountPath` is relative to the repo root. The live suites never touch production tracks or App Store
versions; mutations run only with `LIVE_MUTATIONS=1` and the optional ids above.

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
