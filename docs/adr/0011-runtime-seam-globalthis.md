---
spoor_id: 633829f9-8dcc-44fc-b7aa-717ea048db20
---
# ADR-0011: All process-wide mutable state lives on one runtime object

- **Status:** Proposed
- **Date:** 2026-10-12
- **Deciders:** Ladislav Soukup (owner, to confirm); proposed by Claude
- **Tags:** architecture, runtime, concurrency

## Context

Next.js bundles `instrumentation.ts` (boot and the sync scheduler) separately from the route code that runs
pages and server actions. A module-level variable such as `const locks = new Map()` therefore exists once per
bundle, not once per process. The Google edit lock is only correct if sync and server actions share it: two
edits for one package invalidate each other in Play. The same applies to the in-flight sync map, the mock
world, the adapter and token cache, the login counters and the DB handle.

## Decision

We will keep every piece of process-wide mutable state on one object, `runtime()` in `src/lib/runtime.ts`,
stored at `globalThis.__sm`. It holds the DB handle, cached env, per-account edit locks, in-flight syncs, the
scheduler status and jobs, the mock world, the adapter cache, the login rate-limit counters and the delayed
timers. `resetRuntime()` gives every test a fresh object. Nothing else in `src/lib/{stores,sync,auth}` keeps
mutable module state; `tests/guards.test.ts` greps for top-level `let`/`var` and `new Map`/`new Set`.

## Consequences

- One edit lock per Play account in the whole process: sync and actions serialize correctly (flow test 8).
- `src/lib/runtime.test.ts` and `sync-app.test.ts` load modules twice with `vi.resetModules()` and prove both
  instances see the same maps.
- The state is per process, so the app must run as exactly one replica (ADR-0002); the README says so.
- Code must reach state through `runtime()`, a small amount of indirection.

## Alternatives considered

- **Module-level singletons** — silently duplicated across Next bundles; the lock would not be one lock.
- **A DB-backed lock table** — works across processes, but adds expiry handling for a single-process app.
