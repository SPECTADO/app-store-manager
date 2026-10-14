# Security

Status: built 2026-10-13 (design of 2026-10-12; see "As built" at the end for deviations). Threat model in one line: a small trusted team behind a TLS reverse proxy;
the assets are store credentials that can ship to production, so the DB file (and its backups), logs and the
browser must never expose them (ADR-0002, ADR-0003, ADR-0004, ADR-0008).

## 1. Secret envelope (`src/lib/crypto/secretbox.ts`)
- Master key: `STORE_MANAGER_MASTER_KEY` = 32 bytes as 64 hex chars (the `.env.example` format) or
  base64/base64url. Parsed once by `src/lib/env.ts` (zod); boot fails with a clear message if it is missing or
  not 32 bytes. Never logged.
- Key fingerprint: `keyFp = hex(sha256("store-manager/key-fp/v1" ‖ key))[0..8]` (identifies the key without
  revealing it).
- Format (one TEXT column), all parts base64url:
  ```
  v1:<keyFp>:<iv 12 bytes>:<ciphertext>:<tag 16 bytes>
  ```
- AES-256-GCM (`node:crypto`), a fresh random 96-bit IV per encryption (also on replace), AAD =
  `store_accounts:<accountId>:secret` (binds the ciphertext to its row; a secret copied to another row fails
  authentication). The account id is generated before encryption.
- Plaintext: Apple `{"p8":"-----BEGIN PRIVATE KEY-----…"}`; Google = the service-account JSON verbatim. Issuer
  ID, Key ID and client_email are stored in clear columns (they are identifiers shown in the UI).
- Decrypt only in `src/lib/stores/registry.ts` when building an adapter. The plaintext lives in memory inside the
  adapter closure / token cache (Apple: imported `CryptoKey`; Google: the `JWT` client), is never returned to
  callers and never serialized.
- Mismatch: if `keyFp` differs from the current key, decryption is refused with `SecretKeyMismatch`; the health
  page counts such accounts. Remedy: restore the right key or replace the secret (ADR-0003: no rotation tooling
  in v1; `keyFp` makes a future re-encrypt script straightforward).
- `totpSecretEnc` (reserved) will use the same format with AAD `users:<id>:totp`.

## 2. Input validation of secrets (before encrypting)
- Apple: Issuer ID = UUID; Key ID = `^[A-Z0-9]{10}$`; `.p8` ≤ 4 KB, PEM `PRIVATE KEY`, importable by
  `jose.importPKCS8(p8, 'ES256')`; then `testConnection()` must succeed (otherwise the admin sees the mapped error
  and nothing is stored).
- Google: JSON ≤ 16 KB, `type === 'service_account'`, `client_email` and `private_key` present; then
  `testConnection()` (token fetch). Package access is checked per app by `verifyPackage`.
- Mock mode: the add-account form can fill a throwaway set from `mockCredentials()` (fresh P-256 `.p8`, random
  Issuer ID UUID, Key ID `MOCK000001`; store-adapter.md §5) that passes these same checks, so the mock walk never
  needs a real key. The button and the generator are unreachable in live mode.
- Replace secret: the same checks, and the new key's identity (Key ID / client_email) must equal the stored one.
  A different key is a different account: add it as a new account instead.
- Read models select explicit columns (`accountPublicColumns`); `secretEnc` is never selected outside the
  registry. A test renders the account pages' data loaders and asserts that no `secretEnc`, PEM or
  `private_key` reaches page props.

## 3. Passwords, sessions, invites
- Passwords: `@node-rs/argon2` `hash()` with the library defaults (Argon2id, m=19456 KiB, t=2, p=1); 12–256
  chars, not equal to the email. `verify()` on login; for an unknown email, verify against a fixed dummy hash
  (timing parity). If the stored PHC params differ from the current defaults, re-hash on successful login.
- Tokens (`src/lib/crypto/tokens.ts`): `randomToken()` = 32 bytes from `crypto.randomBytes` → base64url (43
  chars); `tokenId(t)` = hex sha256(t). The DB stores only `tokenId`. Lookups use the hash, so there is no
  timing-sensitive compare.
- Session cookie: name `__Host-sm_session` when `BASE_URL` is https (production), else `sm_session` (plain
  http localhost dev); `HttpOnly; Secure (https only); SameSite=Lax; Path=/`; `Max-Age` = until
  `absoluteExpiresAt` (30 d).
- Session validation (`validateSession`, on every request via the DAL, memoized per request with React `cache`):
  hash → `sessions` ⨝ `users` row → reject if `expiresAt` or `absoluteExpiresAt` has passed or the user's
  `status ≠ active`. The returned `Actor {id, email, role}` takes the role **from the users row on every
  request**, so a demotion applies immediately even before revocation. Sliding renewal: if `lastSeenAt` is older
  than 1 h, set `lastSeenAt=now` and `expiresAt=min(now+7 d, absoluteExpiresAt)`.
- Login creates a new session (no fixation); logout deletes the row and clears the cookie (server action, POST).
- All sessions of a user are revoked on: password set via invite, invite reissue, role change, disable.
- Invites: `/invite/<token>`; 72 h; single use (`usedAt`); issuing a new invite deletes the user's unused ones; a
  reissue for an existing user also clears `passwordHash` and sets `status=invited` (password reset);
  accepting (one transaction) sets the password, marks the invite used, activates the user, revokes sessions and
  logs in. Admins see the URL once (it is not stored). `Referrer-Policy: no-referrer` keeps the token out of
  Referer headers.
- TOTP later: use `users.totpSecretEnc` + a `sessions.mfaVerifiedAt` check in `validateSession`; no schema change.

## 4. Authorization layers
1. `src/proxy.ts` (Next 16 proxy, nodejs runtime): matcher `['/((?!_next/static|_next/image|favicon.ico|api/health).*)']`.
   Public paths `/login`, `/invite/*`. Otherwise, without a session cookie: GET → redirect
   `/login?next=<path>` (relative paths only); any other method → `401` with no body. It does **not** query the
   DB (optimistic gate only) and does not set headers (§9).
2. DAL guards (`src/lib/auth/guards.ts`): `requireUser()` → `Actor` or `redirect('/login')`; `requireAdmin()` →
   also `redirect('/?denied=admin')` for members (no dependency on the experimental `forbidden()` /
   `authInterrupts`). Called at the top of **every** page, layout and server action (layouts alone are not
   enough: actions are separate POST endpoints).
3. Services re-check domain guards (`allowedActions`) against fresh store state before mutating, and C2 actions
   re-check the typed confirmation in zod (screens.md §2).

## 5. CSRF posture
- Mutations happen only through server actions (POST); there is no state-changing GET and no mutating route
  handler (`/api/health` is GET, read-only).
- Next.js server actions reject requests whose `Origin` does not match `Host` (or `X-Forwarded-Host`). The
  reverse proxy must forward `Host` / `X-Forwarded-Host` unchanged; README states this as a deployment
  requirement. If a proxy cannot, set the server-action allowed origins to the host of `BASE_URL`. The config key
  for 16.3 (`serverActions.allowedOrigins`, top-level or under `experimental`) is UNCONFIRMED: F0 checks the
  installed `next` types, wires it from `BASE_URL`, and records the result. Fallback if neither key exists: keep
  the README requirement and add a manual check to the WP8 done-when walk (a POST with a foreign `Origin` to a
  server action behind the proxy must fail).
- `SameSite=Lax` session cookie: cross-site POSTs carry no session. Together these are the CSRF defence; no token.
- Server-action IDs are not secrets; every action authenticates and authorizes itself.

## 6. Login rate limiting (`src/lib/auth/rate-limit.ts`)
- In memory (single process, ADR-0001), counters on the runtime object (`runtime().rateLimits`), fixed 15-min
  windows:
  - per email: 5 failed attempts → further attempts rejected until the window ends. Each attempt is counted
    when it begins (`beginLoginAttempt`, synchronously before the async password verify), not when it fails, so
    a parallel burst of requests cannot all pass the check before any failure is recorded: at most 5 attempts per
    email per window reach the password check unless one succeeds;
  - per client IP: 30 attempts (success or failure); invite accept: 10 per IP.
- Client IP = the first `X-Forwarded-For` hop **only** when `TRUST_PROXY=true`. Next server actions have no
  access to the socket address, so without `TRUST_PROXY` the IP limits are skipped and only the per-email limit
  applies. Boot logs a warning and the health page shows it when `TRUST_PROXY` is off in production.
- The same generic error is used for lockout, bad password and unknown email. A successful login clears the
  email counter (including attempts still in flight). A restart resets the counters (acceptable).

## 7. Bootstrap admin (`src/lib/auth/bootstrap.ts`, in `boot()` after migrations)
- If `users` is empty and `BOOTSTRAP_ADMIN_EMAIL` + `BOOTSTRAP_ADMIN_PASSWORD` (≥ 12 chars) are set: create an
  active admin with that password and log `bootstrap admin created <email>`.
- If users exist, the env is ignored (an info log suggests removing the password from the environment).
- If empty and the env is missing: warning log; the login page shows the setup banner. No default credentials.

## 8. Secrets in logs, errors and audit
- Logger `src/lib/log.ts`: a small hand-written JSON-lines logger to stdout (no dependency), levels via
  `LOG_LEVEL`. Every logged object passes `redact()`:
  - keys matching `/secret|private_?key|p8|password|passwd|token|authorization|cookie|credential|session/i` →
    `"[redacted]"` (deep walk, arrays included);
  - string values matching a PEM block (`-----BEGIN`), a JWT shape (`eyJ[\w-]+\.[\w-]+\.[\w-]*`) or a Google
    access token (`ya29\.`) → `"[redacted]"`.
- The HTTP layer logs `method`, the path *template* (`/v1/betaGroups/{id}/relationships/betaTesters`), status and
  ms; never query strings (they contain tester emails), bodies, JWTs or access tokens.
- `StoreError.toJSON()` contains only the status, store codes and the `detail` strings returned by the store,
  redacted and truncated to 4 KB. Google token errors are reduced to `invalid_grant`-style codes (the library
  error object can embed request details).
- Audit: the row is inserted with `outcome='pending'` (and its params) **before** the store call and finalized
  after it, with `progress` updated between the steps of multi-step methods. A crash during an irreversible call
  (`appStoreVersionReleaseRequests`, a Play commit) therefore always leaves a trace, which the boot sweep marks
  `interrupted` (db-schema.md §5). `params` are per-action allow-lists (`AuditAction` union), then `redact()`.
  Tester email is the audit `target` (BRIEF decision), never logged to stdout (logs use the tester id).
- Env dump protection: `env.ts` exports a parsed object; nothing prints it. `NEXT_PUBLIC_*` is not used for any
  secret. Next production errors hide stack traces from clients; actions return only `{kind, message}`.

## 9. HTTP headers (`next.config.ts` `headers()`, all routes)
`Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline';
img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none';
form-action 'self'; base-uri 'self'` (`'unsafe-inline'` scripts are needed for the Next bootstrap without nonces;
acceptable for an internal tool; revisit with nonce support), `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`,
`Permissions-Policy: camera=(), microphone=(), geolocation=()`. HSTS is the reverse proxy's job (ADR-0002).
Fonts are self-hosted (`next/font/local` or system stack); no third-party origins are loaded.

## 10. Store-side least privilege (README content)
Apple: team key with role **App Manager** (submit, TestFlight, metadata); whether the release request and phased
PATCH work under that role is UNCONFIRMED and checked by the live run. Google: service account invited per app
with "View app information", "Release apps to testing tracks", "Release to production…" (only for accounts that
should ship production) and "Manage testing tracks and edit tester lists" (tester groups); the minimum for a
read-only sync is UNCONFIRMED (research §D). Never hand the tool an Account Holder key.

## 11. Other
- Docker runs as `node` (uid 1000); the `/data` volume holds only the DB and backups; `.local-credentials/` is
  gitignored and excluded via `.dockerignore`.
- `bodySizeLimit` for server actions stays at the default 1 MB (secret uploads are ≤ 16 KB).
- Dependency hygiene: exact pins, lockfile, pnpm `minimum-release-age=10080` (ADR-0007).
- Out of scope in v1 (documented): 2FA, SSO, per-user app scoping, email sending, CSP with script nonces.

## 12. As built (WP8 reconciliation, 2026-10-13)
- §5: the Next 16.3.8 key is `experimental.serverActions.allowedOrigins` (verified in the installed types). It is
  computed from `BASE_URL` when `next build` runs and serialized into the standalone server, so the Docker build
  takes `BASE_URL` as a build argument (compose passes it from `.env`). Without it, Next's Origin == Host check is
  the only gate and the README's Host-forwarding requirement applies. Checked with curl against the built app
  (`next start`, no proxy, 2026-10-13): a login server-action POST with `Origin: https://evil.example.com` was
  rejected (HTTP 500 "Invalid Server Actions request", no cookie set) while the same POST with the app's own
  origin signed in. The same check passed against the Docker image built with `BASE_URL` (allowed origins baked
in). Not yet checked behind a real reverse proxy.
- §4: `proxy.ts` inlines the cookie-name rule (`BASE_URL` https → `__Host-sm_session`) from `process.env`
  instead of importing `session.ts`, so the proxy loads neither the DB nor `env()`.
- §3: `password.ts` uses a hard-coded valid Argon2id dummy hash (no lazily computed module state). A disabled
  user's invite is invalid; `acceptInvite` uses a conditional UPDATE (`usedAt IS NULL`) so a race accepts once.
- §8: `account.create` audit rows carry `keyIdentity` in params and no `storeAccountId` (see db-schema.md §6).
  Tester emails are the audit target only; release notes and tester emails are never params.

## 13. Usage stats (v1.1, 2026-10-13)
- Least privilege: the Play client keeps the `androidpublisher` scope alone; GCS reads use a second token with the
  read-only storage scope only (asserted on the JWT `scope` claim in `gcs.test.ts`; named only in `gcs.ts`, a grep
  guard). Apple needs an Admin key only once per app to create the report request; reads need the Admin,
  Sales and Reports, or Finance role (Apple's documented list; App Manager is not in it and gets
  `reporting_role_required`). Apple secret replacement accepts any key of the same Issuer ID (ADR-0018
  amendment); Google keeps the same `client_email`.
- Pre-signed Apple segment URLs and GCS object URLs are fetched with no Authorization header (Apple) and never
  logged: `fetchBytes` errors name the host only, so URLs never reach logs, audit or `app_stats.error`.
- The bucket id is not a secret (plain column, validated `^pubsite_prod_rev_\d+$`, admin-only, audited
  `account.bucket_set { from, to }`).
- The only store mutation without a user (ADR-0019) is audited pending-first as `SYSTEM_ACTOR`; a 403 blocks
  scheduled retries until the secret changes. Members may refresh stats (read-only, 1 h throttle per app) but not
  set a bucket.

## 14. App icons (2026-10-13; ADR-0020)
`GET /icons/[storeAppId]` (route handler): 401 without a valid session (`getActor`), and 404 without stored bytes.
Otherwise it returns the bytes with the stored content type, which is sniffed at download and only ever PNG, JPEG
or WebP (never SVG), plus `Content-Security-Policy: default-src 'none'` and
`Cache-Control: private, max-age=604800, immutable` (the URL carries `?v=<fetchedAt>`). The CSP `img-src` is
unchanged: the browser never loads Apple or Google origins. The server fetches icons without credentials, and
each download is capped at 2 MiB.

## 15. Backup and restore (2026-10-14; ADR-0022, [backup](backup.md))
- A `.smbak` holds the whole DB, including the Argon2 hashes, session hashes and the audit log. It is AES-256-GCM
  encrypted with `HKDF-SHA256(master key, info "store-manager/backup/v1")`. The clear-text manifest (no secrets:
  versions, `keyFp`, sizes, sha256) is the AAD. A different key is refused by fingerprint before decrypting.
- The S3 secret access key is a secret envelope (§1) with AAD `backup_target:default:secret`. It is write-only
  in the UI (an empty field keeps it) and read only by `src/lib/backup/target.ts`. A test renders the page and
  asserts that neither the secret nor its envelope reaches the tree. Audit params of `backup.target_save` carry
  `keyChanged`, never the key.
- `GET /admin/backup/download` and `POST /admin/backup/restore` are route handlers: admin role checked on every
  call (401 / 403). The POST also requires an `Origin` equal to `BASE_URL`'s host or the forwarded / direct
  `Host` (route handlers get no server-action Origin check, §5); a missing Origin is refused. Typed `RESTORE` is
  checked on the server. Uploads are capped at 512 MB; `experimental.proxyClientMaxBodySize` is 520 MB for that
  route's sake (it applies to every request the proxy sees; server actions keep their own 1 MB limit).
- S3 errors shown to admins carry the S3 code and message only. URLs, signatures and headers are never logged.
