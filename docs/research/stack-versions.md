# Stack versions and platform decisions (research)

Researched 2026-10-12. Release-age cutoff: versions published on or before **2026-09-28** (14 days before 2026-10-12).
Version data: `npm view <pkg> version time --json` (npm registry). Doc data: nextjs.org (v16.4.0 docs), nodejs.org, orm.drizzle.team, ui.shadcn.com, GitHub READMEs.
"Pin" column = recommended pin (newest stable on the right major line that passes the cutoff). Stable only (no rc/beta/canary).

## 1. Package versions

| Package | Latest (date) | Newest <= cutoff (date) | Peer / engine notes |
|---|---|---|---|
| next | 16.4.0 (2026-10-06) | **16.3.6** (2026-09-22). 15.x backport line: 15.5.26 (2026-09-22), 15.5.27 (2026-09-30) | engines node >=20.9.0. peers: react `^18.2.0 \|\| ^19.0.0`, react-dom same; optional sass, @playwright/test ^1.51.1, @opentelemetry/api, babel-plugin-react-compiler. dist-tags: latest 16.4.0, backport 15.5.27, canary 16.5.0-canary.8. Bundles sharp ^0.35.4 as dependency |
| react | 19.3.0 (2026-09-09) | 19.3.0 | engines node >=0.10 |
| react-dom | 19.3.0 (2026-09-09) | 19.3.0 | match react exactly |
| typescript | 7.0.2 (2026-07-08) | 7.0.2. Line 6: 6.0.3 (2026-04-16). Line 5: 5.9.3 (2025-09-30) | Next 16 requires TS >=5.1.0 (upgrade guide). Compatibility of Next 16.3.x / drizzle-kit / vitest / eslint-config-next with TS 7 is **UNCONFIRMED**; safe pin = 5.9.3 or 6.0.3 until verified |
| tailwindcss | 4.3.3 (2026-07-16) | 4.3.3 | engines node >=20 |
| @tailwindcss/postcss | 4.3.3 (2026-07-16) | 4.3.3 | keep same version as tailwindcss |
| drizzle-orm | 0.45.4 (2026-10-08) | **0.45.3** (2026-09-21) | `latest` dist-tag = 0.45.4. 1.0.0-rc.5 exists under tag `rc` (not stable). Optional peers: better-sqlite3 >=7, @libsql/client >=0.10.0, @types/better-sqlite3 |
| drizzle-kit | 0.31.11 (2026-09-21) | 0.31.11 | no declared peers |
| better-sqlite3 | 13.0.3 (2026-08-05) | 13.0.3. Line 12: 12.11.1 (2026-06-15) | **13.x engines node >=22**; no install script, no prebuild-install; ships `prebuilds/` in the tarball for darwin-arm64/x64, linux-arm64/x64, **linuxmusl-arm64/x64**, win32-arm64/x64 (verified by listing the 13.0.3 tarball). 12.x used `prebuild-install \|\| node-gyp rebuild` (downloads from GitHub, falls back to compile), engines 20-26 |
| @types/better-sqlite3 | 9.6.0 (2026-08-01) | 9.6.0 | **UNCONFIRMED** whether 9.6.0 types match better-sqlite3 13 API |
| @libsql/client | 0.18.0 (2026-09-02) | 0.18.0 | depends on native `libsql` ^0.5.28; Next auto-externalizes `@libsql/client` and `libsql` |
| zod | 4.6.7 (2026-10-12) | **4.6.5** (2026-09-13) | engines none |
| jose | 6.2.12 (2026-09-05) | 6.2.12 | no deps; Web Crypto, works in Node 22 and edge |
| argon2 | 0.45.1 (2026-07-21) | 0.45.1 | native addon: node-addon-api, node-gyp-build (prebuilds via node-gyp-build; compile fallback) |
| bcryptjs | 3.0.3 (2025-11-02) | 3.0.3 | pure JS |
| @node-rs/argon2 | 2.2.2 (2026-10-06) | **2.2.1** (2026-09-10) | prebuilt via optionalDependencies per platform incl. `linux-x64-gnu`, `linux-x64-musl`, `linux-arm64-gnu`, `linux-arm64-musl`, darwin-x64/arm64, win32-*; engines node >=10; README: "No node-gyp and postinstall" |
| iron-session | 9.0.1 (2026-08-30) | 9.0.1 | engines node >=22.13.0, ESM-only (v8 for older Node) |
| google-auth-library | 11.2.0 (2026-10-07) | **11.1.0** (2026-09-16) | |
| googleapis | 185.0.0 (2026-10-08) | **182.0.0** (2026-09-24) | engines node >=22. Package is ~215 MB unpacked: prefer `@googleapis/androidpublisher` (**UNCONFIRMED** name/version, not queried) or raw REST + google-auth-library |
| vitest | 5.0.4 (2026-10-12) | **5.0.2** (2026-09-25). Line 4: 4.1.11 (2026-08-18) | 5.0.2 engines node `^22.12 \|\| ^24 \|\| >=26`; peers vite `^6.4 \|\| ^7 \|\| ^8`, @types/node `^22 \|\| >=24` |
| @vitejs/plugin-react | 6.1.2 (2026-10-05) | **6.1.1** (2026-08-28) | peers vite **^8.0.0** (6.x); engines node `^20.19 \|\| >=22.12`. With vitest 5 use vite 8 |
| playwright | 1.64.0 (2026-10-07) | **1.63.0** (2026-09-04) | engines node >=20 |
| @playwright/test | 1.64.0 (2026-10-07) | **1.63.0** (2026-09-04) | keep equal to playwright |
| eslint | 10.12.0 (2026-10-02) | 10.11.0 (2026-09-18). Line 9: 9.39.5 (2026-07-10) | Next docs: "`eslint-config-next@16` requires ESLint 9". Package peer says `eslint >=9.0.0`; ESLint 10 support in Next plugins **UNCONFIRMED** -> pin 9.39.5 |
| eslint-config-next | 16.4.0 (2026-10-06) | **16.3.6** (2026-09-22) | peers eslint >=9.0.0, typescript >=3.3.1. Keep equal to `next` |
| @types/node | 26.6.5 (2026-10-09) | 24.19.0 (2026-09-25). **Line 22: 22.20.4 (2026-09-19)** | Use 22.x to match runtime Node 22 (latest 22.x is 22.20.5, 2026-10-01, too new) |
| @types/react | 19.3.0 (2026-09-09) | 19.3.0 | also need `@types/react-dom` (not queried, UNCONFIRMED version) |
| lucide-react | 1.55.0 (2026-10-10) | **1.48.0** (2026-09-24). Line 0: 0.577.0 (2026-03-04) | peer react 16.5-19. Package ~35 MB unpacked (tree-shaken at build) |
| clsx | 2.1.1 (2024-04-23) | 2.1.1 | |
| tailwind-merge | 3.7.0 (2026-09-12) | 3.7.0 | |
| class-variance-authority | 0.7.1 (2024-11-26) | 0.7.1 | stale but stable |
| date-fns | 4.4.0 (2026-05-29) | 4.4.0 | |
| pino | 10.4.0 (2026-10-02) | **10.3.1** (2026-02-09). Line 9: 9.14.0 | Next auto-externalizes pino, pino-pretty, thread-stream |
| croner | 10.0.1 (2026-02-01) | 10.0.1 | engines node >=18, zero deps |
| node-cron | 4.6.0 (2026-07-05) | 4.6.0 | listed in Next's auto-external list |

### Suggested pin set (all pass the 14-day rule)
```
next 16.3.6, eslint-config-next 16.3.6, react/react-dom 19.3.0, @types/react 19.3.0,
typescript 5.9.3 (or 6.0.3), tailwindcss + @tailwindcss/postcss 4.3.3,
drizzle-orm 0.45.3, drizzle-kit 0.31.11, better-sqlite3 13.0.3, @types/better-sqlite3 9.6.0,
zod 4.6.5, jose 6.2.12, @node-rs/argon2 2.2.1, iron-session 9.0.1 (if chosen),
vitest 5.0.2 (+ vite 8) or 4.1.11, @playwright/test 1.63.0, eslint 9.39.5,
@types/node 22.20.4, lucide-react 1.48.0, clsx 2.1.1, tailwind-merge 3.7.0, cva 0.7.1,
date-fns 4.4.0, pino 10.3.1, croner 10.0.1
```
Use exact versions (no `^`) plus a lockfile; re-check `next` again after 2026-10-20 for 16.4.0.

## 2. Answers

### a) Next.js 16 (docs v16.4.0)
Source: https://nextjs.org/docs/app/guides/upgrading/version-16
- Node >=20.9.0 (Node 18 dropped), TS >=5.1.0. Node 22 satisfies this (peer/engine `>=20.9.0`). Browsers Chrome/Edge/Firefox 111+, Safari 16.4+.
- **Turbopack is default** for `next dev` and `next build`. Custom `webpack` config makes `next build` fail; use `--webpack` or `--turbopack`. Turbopack config is top-level `turbopack` (not `experimental.turbopack`). Filesystem cache on by default for dev and build.
- **Async Request APIs**: sync access to `cookies()`, `headers()`, `draftMode()`, `params`, `searchParams` is fully removed (always `await`). `npx next typegen` generates global `PageProps<'/route'>`, `LayoutProps`, `RouteContext` helpers.
- **`middleware` -> `proxy`**: file `proxy.ts`, export `function proxy(request)`. Runs on **nodejs runtime only**, not configurable; edge not supported (keep `middleware` for edge). Config flag `skipMiddlewareUrlNormalize` -> `skipProxyUrlNormalize`. Codemod: `npx @next/codemod@canary upgrade latest`.
- **Caching**: no implicit caching change flagged as breaking beyond: `revalidateTag(tag, profile)` now needs 2nd arg (`'max'`), new `updateTag()` (Server Actions only, read-your-writes), `refresh()`; `cacheLife`/`cacheTag` stable (no `unstable_`); PPR flag removed, replaced by opt-in `cacheComponents: true` (not default; "not a rename-only change"). Do not enable for this app.
- Removed: `next lint` (run ESLint CLI directly; `next build` no longer lints; `eslint` key in next config removed), `serverRuntimeConfig`/`publicRuntimeConfig` (use env vars; call `connection()` from `next/server` to read env at runtime not build time), AMP, `experimental.dynamicIO/useCache`. ESLint flat config default.
- Parallel route slots need explicit `default.js`. `next dev` outputs to `.next/dev` (dev and build can run concurrently). `next/image` defaults tightened (minimumCacheTTL 4h, qualities [75], no local IP, max 3 redirects).
- **Server actions / route handlers**: unchanged conventions (`'use server'`, `app/**/route.ts`); route handler `params` is a Promise (`RouteContext`).
- **instrumentation.ts**: see e).
- **output standalone**: see f).
- React 19.2 (View Transitions, `useEffectEvent`, Activity). React Compiler stable but off by default.

### b) SQLite driver (Node 22.19)
- **node:sqlite** (https://nodejs.org/docs/latest-v22.x/api/sqlite.html): added v22.5.0 behind `--experimental-sqlite`; **no flag needed since v22.13.0** (so unflagged in 22.19). Stability: **1.1 Active development** (not stable); `node:` prefix required. API: `DatabaseSync`, `StatementSync` (sync only). Drizzle support: `drizzle-orm/node-sqlite` exists only in the **1.0 rc** line (docs say install `drizzle-orm@rc`, `drizzle-kit@rc`); not in stable 0.45.x -> UNCONFIRMED for 0.45.3, treat as unavailable. Bundler: a `node:` builtin needs no externalization.
- **better-sqlite3**: drizzle `drizzle-orm/better-sqlite3` (docs: "native support for libsql, node:sqlite and better-sqlite3"; the connect-better-sqlite3 page returned 404 so exact snippet UNCONFIRMED from docs; standard form `drizzle(new Database(path))`, migrator at `drizzle-orm/better-sqlite3/migrator` UNCONFIRMED from docs). Sync API, fastest, fits a single-process self-hosted app. Version 13 needs Node >=22 and **ships musl and glibc prebuilds in the tarball**, so no compiler needed on alpine or bookworm-slim. In `serverExternalPackages` default list already (https://nextjs.org/docs/app/api-reference/config/next-config-js/serverExternalPackages) but listing it explicitly is harmless.
- **@libsql/client** 0.18.0: drizzle `drizzle-orm/libsql` (`drizzle({ client })` or `drizzle(path)`; this is what drizzle's own SQLite quickstart uses https://orm.drizzle.team/docs/get-started/sqlite-new). Async, depends on native `libsql`. Also in Next's default external list (`@libsql/client`, `libsql`). Adds weight with no benefit for local file DB.
- **Recommendation: better-sqlite3 13.0.3 + drizzle-orm/better-sqlite3**, WAL mode, `drizzle-kit` for migrations (`dialect: 'sqlite'`, `dbCredentials.url`; commands `drizzle-kit generate`, `migrate`, `push`). Fallback if Node 22 glibc/musl prebuild fails: 12.11.1 (compile fallback needs python3, make, g++).
- drizzle.config shape (from docs): `defineConfig({ out:'./drizzle', schema:'./src/db/schema.ts', dialect:'sqlite', dbCredentials:{ url: process.env.DB_FILE_NAME! } })`.

### c) Password hashing
- `argon2` 0.45.1: native, node-addon-api + node-gyp-build; works with prebuilds but compile fallback on missing platform.
- `@node-rs/argon2` 2.2.1: prebuilt per-platform optionalDependencies incl. linux gnu/musl x64/arm64; no node-gyp/postinstall; API `hash(pw, opts?)`, `verify(hash, pw, opts?)` both async; defaults Argon2id, v19, memory 19456 KiB, time 2, parallelism 1, output 32 B (https://github.com/napi-rs/node-rs/tree/main/packages/argon2). Auto-externalized by Next.
- `bcryptjs` 3.0.3: pure JS, slower, 72-byte input limit (general bcrypt property), fine for 1-5 users.
- **Recommend `@node-rs/argon2`** (Argon2id, OWASP-style defaults, no build step, musl prebuilds). Make sure `optionalDependencies` are installed in Docker (`npm ci` without `--omit=optional`). Fallback: bcryptjs.

### d) Session cookies
- **iron-session 9.0.1**: encrypted (sealed) cookie, `getIronSession(await cookies(), { password (>=32 chars, rotatable object), cookieName, ttl (default 14d), cookieOptions })`; `session.save()` async, `session.destroy()`; Node >=22.13, ESM-only; `nextProxyCookies(...)` for proxy.ts. Source https://github.com/vvo/iron-session. Cookie contents are encrypted; no server-side revocation (stateless).
- **jose HS256 signed cookie**: signed JWT (readable payload, integrity only). Minimal pattern (jose docs https://github.com/panva/jose):
```ts
import { SignJWT, jwtVerify } from 'jose'
const key = new TextEncoder().encode(process.env.SESSION_SECRET) // >=32 bytes
export const sign = (sub: string) =>
  new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(sub)
    .setIssuedAt().setExpirationTime('7d').sign(key)
export const verify = (t: string) =>
  jwtVerify(t, key, { algorithms: ['HS256'] }).then(r => r.payload).catch(() => null)
// set: (await cookies()).set('sm_session', jwt, { httpOnly:true, secure:true, sameSite:'lax', path:'/', maxAge:604800 })
```
(`jwtVerify` with `algorithms` option: standard jose API, not re-confirmed on the fetched page -> minor UNCONFIRMED.)
- **Recommendation: DB-backed sessions** (random 256-bit session id in cookie, hash stored in SQLite `sessions` table) is best for revocation, but between the two asked options choose **iron-session 9** if you want fewer lines of security-sensitive code, or **jose** if you want zero extra deps and to store a session id inside the JWT. For this app (stored API keys, admin actions) pick: **jose-signed cookie carrying a session id + SQLite sessions table** (allows logout/revoke), cookie flags `httpOnly; secure; sameSite=lax`, verify in a data-access layer (not only in proxy.ts). If server-side state is not wanted, iron-session.

### e) Scheduler in Next server process
Sources: https://nextjs.org/docs/app/guides/instrumentation, https://nextjs.org/docs/app/api-reference/file-conventions/instrumentation, croner https://github.com/Hexagon/croner
- `instrumentation.ts` (root or `src/`) exports `register()`, "called **once** when a new Next.js server instance is initiated, and must complete before the server is ready" (can be async). Called in **all runtimes**: guard with `process.env.NEXT_RUNTIME === 'nodejs'` and dynamic-import the scheduler.
```ts
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startScheduler } = await import('./server/scheduler')
    startScheduler()
  }
}
```
- Scheduler: `croner` 10 (`new Cron('*/15 * * * *', { protect: true, catch: (e)=>log(e), timezone }, fn)`, `protect` = overrun protection, `stop()`, `unref`) or plain `setInterval`. croner: Node >=18, zero deps.
- Guard against double start with `globalThis.__sm_scheduler` flag (HMR / dev re-evaluation: UNCONFIRMED in official docs whether dev calls register more than once; the guard is cheap insurance).
- **Does it run at build?** Docs only state "when a new server instance is initiated". Whether `next build` page-data collection invokes `register()` is UNCONFIRMED; guard with `process.env.NEXT_PHASE !== 'phase-production-build'` (constant `PHASE_PRODUCTION_BUILD` from `next/constants`, standard but not re-fetched).
- **Multiple workers/instances**: `next start`/`server.js` is a single Node process (no cluster) -> one scheduler. Running 2 containers would double-run; use a SQLite lock row (`sync_locks` with expiry) or run exactly 1 replica.
- Keep `register()` fast (it blocks readiness); the scheduler should start jobs async. Do the first sync via `setTimeout` after boot, not inside register's await.
- Graceful shutdown: handle SIGTERM, `job.stop()`, close DB (UNCONFIRMED whether Next runs handlers; add own).
- Next has no built-in cron. `node-cron` works too (auto-external) but croner has overrun protection and timezones built in.

### f) Docker
Sources: https://nextjs.org/docs/app/api-reference/config/next-config-js/output, official example https://github.com/vercel/next.js/tree/canary/examples/with-docker (summary: 3 stages deps/builder/runner on `node:<ver>-slim`, BuildKit cache mounts, runner copies `public`, `.next/standalone`, `.next/static`, creates writable `.next`, runs as non-root `node` user, `EXPOSE 3000`, `CMD node server.js`; example currently uses `24.13.0-slim`).
- `output: 'standalone'` -> `.next/standalone/server.js`; `public/` and `.next/static` are NOT copied automatically (copy manually). `PORT` and `HOSTNAME=0.0.0.0` env control bind. Monorepo: `outputFileTracingRoot`. Use `outputFileTracingIncludes` if a native file is missed.
- **Base image: `node:22-bookworm-slim`** recommended. Rationale: better-sqlite3 13 and @node-rs/argon2 both ship glibc and musl prebuilds, so alpine would also work, but glibc has fewer surprises (and Next's `@next/swc-linux-x64-musl` / sharp also exist for musl). Choose alpine only for size. Node 22 schedule: maintenance LTS, EOL **2027-04-30** (https://github.com/nodejs/Release schedule.json; the nodejs.org previous-releases page summarised as "Sept 2026" which conflicts and looks like a mis-read column -> trust schedule.json). Node 24 maintenance starts 2026-10-20 (active LTS until then); Node 24 (EOL 2028-04-30) is a valid alternative; better-sqlite3 13, vitest 5, iron-session 9 all support it.
- Shape:
```dockerfile
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build
FROM node:22-bookworm-slim AS run
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1 DATA_DIR=/data
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
COPY --from=build /app/drizzle ./drizzle
RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME /data
EXPOSE 3000
CMD ["node", "server.js"]
```
- SQLite file at `/data/app.db` on a named volume; `/data` must be writable by uid 1000 (`node`). Run drizzle migrations programmatically at boot (drizzle-orm migrator; UNCONFIRMED exact import path from docs) since drizzle-kit is a dev dep and not in standalone output. Prerender cache dir `.next` must be writable (official example creates it).
- Healthcheck: add `/api/health` route; node-based `HEALTHCHECK` (no curl in slim). Secrets (encryption key for stored API keys, SESSION_SECRET) via env, never baked in.

### g) shadcn/ui
Sources: https://ui.shadcn.com/docs/installation/next, /docs/tailwind-v4, /docs/components-json. shadcn CLI current: 4.21.4 (npm, modified 2026-10-07).
- Init: `npx shadcn@latest init -t next` (prompts for base, preset, monorepo) or on an existing project: create next app with `@/*` alias, ensure Tailwind installed, then `npx shadcn@latest init`; add components with `npx shadcn@latest add button card ...`; imports from `@/components/ui/<name>`.
- Tailwind v4: new projects use Tailwind v4 + React 19; `@theme inline`, OKLCH colors, `data-slot` attributes, no `forwardRef`, `tw-animate-css` replaces `tailwindcss-animate`, `toast` deprecated for `sonner`, style `new-york` (default deprecated). `components.json` `tailwind.config` blank for v4; `tailwind.css` points to global CSS; fields `style`, `baseColor` (neutral/stone/zinc/mauve/olive/mist/taupe), `cssVariables`, `rsc`, `tsx`, `aliases`, `registries`.
- The installation page does not say which primitive library (Radix vs Base UI) is used; docs URLs contain a `/base/` segment -> **UNCONFIRMED**.
- Worth it? Code is copied into the repo (no runtime dep except radix/base primitives, cva, clsx, tailwind-merge, lucide-react). For this tool we need dialogs, dropdowns, tabs, tables, toasts, selects, command/combobox, forms: accessibility-heavy parts that hand-rolling gets wrong. **Recommend shadcn** (add only needed components), with `clsx` + `tailwind-merge` + `class-variance-authority` 0.7.1 + `lucide-react`. Hand-roll only trivial atoms (badge, card, buttons). Risk: CLI churn; pin and commit generated files.

## 3. How we will use this (mapped to brief)
- Accounts + API keys: argon2id for login; encrypt stored Apple .p8 / Google service-account JSON at rest (AES-256-GCM via node:crypto, key from env) in SQLite via drizzle/better-sqlite3.
- Sync scheduler (dashboard live/testing versions, TestFlight groups/testers, Play tracks): croner job started from `instrumentation.ts` (nodejs only, guarded), overrun protection, SQLite lock row.
- Apple JWT (ES256) signing: `jose` `SignJWT` with `importPKCS8`; Google OAuth: `google-auth-library` (or raw JWT bearer via jose). Version choice above avoids `googleapis` bloat.
- Release actions (submit, release, phased/staged rollout, halt/resume) run as server actions with audit rows; forms validated with zod 4.
- UI: App Router + Tailwind 4 + shadcn. Tests: vitest (unit) + Playwright (e2e). Logging: pino (server external).
- Deploy: single container, `node:22-bookworm-slim`, standalone, volume `/data`, one replica.

## 4. UNCONFIRMED / open items
- TypeScript 7.x compatibility with Next 16.3.x, drizzle-kit, vitest, eslint tooling.
- ESLint 10 with eslint-config-next 16 (docs state ESLint 9).
- Whether `register()` runs during `next build` and whether dev calls it multiple times.
- `@types/better-sqlite3` 9.6.0 vs better-sqlite3 13 API; `@types/react-dom` version.
- drizzle better-sqlite3 snippet/migrator path (connect page 404 on fetch); `drizzle-orm/node-sqlite` availability in stable 0.45.x (only documented with `@rc`).
- Which primitive library current shadcn registry uses (Radix vs Base UI).
- Exact glibc floor for better-sqlite3 13 linux prebuilds.
