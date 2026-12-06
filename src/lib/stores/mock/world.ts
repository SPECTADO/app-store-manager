import { env } from '@/lib/env';
import { runtime } from '@/lib/runtime';
import { StoreError, type StoreErrorKind, type StoreName } from '@/lib/stores/errors';
import { type MockFault, type MockSeed, type MockWorld, seedFixture } from './fixture';

/**
 * The MOCK store world (store-adapter.md §5): deterministic, stateful, in memory. It lives on the runtime object
 * (`runtime().mockWorld`, ADR-0011) so the scheduler bundle and the server-action bundle see the same world.
 */

export interface MockWorldOptions {
  /** Date.now by default; tests pass a fake clock (`clock.now`) */
  clock?: () => number;
  /** default MOCK_REVIEW_SECONDS × 1000 */
  reviewDelayMs?: number;
}

/** Builds a world from a seed (deep-copied) and installs it on runtime().mockWorld. */
export function createMockWorld(seed: MockSeed = seedFixture(), opts: MockWorldOptions = {}): MockWorld {
  const world: MockWorld = {
    ...structuredClone(seed),
    clock: opts.clock ?? Date.now,
    seq: 0,
    reviewDelayMs: opts.reviewDelayMs ?? env().MOCK_REVIEW_SECONDS * 1000,
    scheduled: [],
    calls: [],
    faults: [],
  };
  runtime().mockWorld = world;
  return world;
}

/** The process-wide world, built from the seed on first use. */
export function mockWorld(): MockWorld {
  return runtime().mockWorld ?? createMockWorld();
}

/** Accepts an explicit world (tests) or resolves the runtime world on every call (registry adapters). */
export type WorldSource = MockWorld | (() => MockWorld) | undefined;

export function resolveWorld(source: WorldSource): MockWorld {
  if (source === undefined) return mockWorld();
  return typeof source === 'function' ? source() : source;
}

/** Deterministic id: 'm-1', 'm-2', … */
export function nextId(world: MockWorld): string {
  world.seq += 1;
  return `m-${world.seq}`;
}

export function nowIso(world: MockWorld): string {
  return new Date(world.clock()).toISOString();
}

/** Logs a call for assertions; callbacks (onProgress) are not recorded. */
export function recordCall(world: MockWorld, store: StoreName, op: string, args: unknown[]): void {
  world.calls.push({ store, op, args: structuredClone(args.filter((a) => typeof a !== 'function')) });
}

/** Injects a failure: the next `times` calls of `op` (method name, a step like 'submitForReview.submit', optionally
 * prefixed 'apple:' / 'google:') throw a StoreError of `kind`. */
export function injectFault(world: MockWorld, fault: Omit<MockFault, 'times'> & { times?: number }): void {
  world.faults.push({ ...fault, times: fault.times ?? 1 });
}

/** Throws the injected fault for `op`, if any, attaching `progress`. */
export function throwFault(
  world: MockWorld,
  store: StoreName,
  op: string,
  progress?: Record<string, unknown>,
): void {
  const fault = world.faults.find((f) => f.times > 0 && (f.op === op || f.op === `${store}:${op}`));
  if (!fault) return;
  fault.times -= 1;
  throw new StoreError({
    kind: fault.kind,
    store,
    op,
    code: fault.code,
    message: `Injected ${fault.kind} fault in ${op}`,
    details: [{ detail: `Injected ${fault.kind} fault in ${op}`, ...(fault.code ? { code: fault.code } : {}) }],
    progress: progress ? { ...progress } : undefined,
  });
}

/**
 * Grants or withdraws store-user management in the mock world (design v2-rework §2.5): Apple flips
 * `appleTeam.canManageUsers` (a key with or without the Admin role), Google `playDeveloper.canManageUsers` (the
 * service account with or without "Admin (all permissions)"). Used by the health-page mock controls and tests.
 */
export function setMockUserManagement(world: MockWorld, store: StoreName, enabled: boolean): void {
  if (store === 'apple') world.appleTeam.canManageUsers = enabled;
  else world.playDeveloper.canManageUsers = enabled;
}

export interface MockErrorInit {
  code?: string;
  httpStatus?: number;
  progress?: Record<string, unknown>;
}

/** A StoreError as the LIVE adapter would map it; the message is also the single detail (shown verbatim). */
export function mockError(
  store: StoreName,
  op: string,
  kind: StoreErrorKind,
  message: string,
  init: MockErrorInit = {},
): StoreError {
  return new StoreError({
    kind,
    store,
    op,
    message,
    code: init.code,
    httpStatus: init.httpStatus ?? DEFAULT_STATUS[kind],
    details: [{ detail: message, ...(init.code ? { code: init.code } : {}) }],
    progress: init.progress,
  });
}

const DEFAULT_STATUS: Record<StoreErrorKind, number | undefined> = {
  auth: 401,
  permission: 403,
  not_found: 404,
  rate_limited: 429,
  state_conflict: 409,
  edit_invalid: 404,
  validation: 422,
  transient: 503,
  unknown: undefined,
};

/** Lets other async work interleave (e.g. a second Play edit), like a network round trip would. */
export function yieldTurn(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(resolve));
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}
