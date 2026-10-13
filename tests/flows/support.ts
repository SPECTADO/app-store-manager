import { asc, eq } from 'drizzle-orm';
import { auditLog, snapshots, storeApps } from '@/db/schema';
import type { AuditRow, SnapshotRow, StoreAppRow } from '@/db/schema';
import { type AppDb, db } from '@/lib/db';
import type { Actor, Bucket, SnapshotEntry } from '@/lib/domain/types';
import { createAppleAccount, createGoogleAccount } from '@/lib/services/accounts';
import { createProduct, linkAppleApp, linkGoogleApp } from '@/lib/services/products';
import type { StoreName } from '@/lib/stores/errors';
import { mockCredentials, mockGoogleCredentials } from '@/lib/stores/mock/credentials';
import { type MockWorld, seedFixture } from '@/lib/stores/mock/fixture';
import { createMockWorld } from '@/lib/stores/mock/world';
import { createTestDb } from '@/test/db';
import { type FakeClock, createFakeClock } from '@/test/fake-clock';

/**
 * Shared set-up for the flow tests (testing.md §5): service layer + mock stores + in-memory DB. Accounts are
 * created and apps linked through the real admin services (encrypted secrets, test connection, audit, first sync),
 * so every flow starts from what an admin would have built in the UI.
 */

export interface Flow {
  database: AppDb;
  clock: FakeClock;
  world: MockWorld;
}

/** Fresh DB + runtime, then a mock world on a fake clock (the world must be installed after the runtime reset). */
export function startFlow(): Flow {
  const database = createTestDb();
  const clock = createFakeClock();
  const world = createMockWorld(seedFixture(), { clock: clock.now });
  return { database, clock, world };
}

/** Moves the mock clock by n simulated review steps (MOCK_REVIEW_SECONDS=1 in tests). */
export function advanceReviews(flow: Flow, steps: number): void {
  flow.clock.advance(steps * flow.world.reviewDelayMs);
}

export function auditRows(database: AppDb): AuditRow[] {
  return database.select().from(auditLog).orderBy(asc(auditLog.id)).all();
}

/** Audit rows written after `since` rows already existed (ignores the set-up rows). */
export function auditSince(database: AppDb, since: number): AuditRow[] {
  return auditRows(database).slice(since);
}

export function storeCalls(world: MockWorld, store: StoreName, op: string): number {
  return world.calls.filter((c) => c.store === store && c.op === op).length;
}

export function snapshotOf(database: AppDb, storeAppId: string): SnapshotRow | undefined {
  return database.select().from(snapshots).where(eq(snapshots.storeAppId, storeAppId)).get();
}

export function entriesOf(database: AppDb, storeAppId: string, bucket?: Bucket | 'draft'): SnapshotEntry[] {
  const entries = snapshotOf(database, storeAppId)?.data?.entries ?? [];
  return bucket ? entries.filter((e) => e.bucket === bucket) : entries;
}

export interface Accounts {
  apple: string;
  google: string;
}

/** One Apple and one Google account from throwaway mock credentials, created like the admin form does. */
export async function connectAccounts(admin: Actor): Promise<Accounts> {
  const creds = mockCredentials();
  const apple = await createAppleAccount(admin, {
    label: 'Acme Apple team',
    issuerId: creds.apple.issuerId,
    keyId: creds.apple.keyId,
    p8: creds.apple.p8,
  });
  const google = await createGoogleAccount(admin, { label: 'Acme Play console', secret: creds.google });
  return { apple: apple.id, google: google.id };
}

/** Client email of the second mock Play account (distinct from MOCK_GOOGLE_CLIENT_EMAIL, so it is a new account). */
export const SECOND_GOOGLE_CLIENT_EMAIL = 'mock-sa-2@mock.iam.gserviceaccount.com';

/**
 * A second Google account (usage stats flow: a per-account bucket id). Same throwaway key shape as
 * `connectAccounts`, but with a distinct `client_email`, which is what makes it another account.
 */
export async function connectSecondGoogle(
  admin: Actor,
  label = 'Acme Play console 2',
  gcsBucketId: string | null = null,
): Promise<string> {
  const base = mockGoogleCredentials();
  const json = { ...(JSON.parse(base.serviceAccountJson) as Record<string, unknown>), client_email: SECOND_GOOGLE_CLIENT_EMAIL };
  const secret = { clientEmail: SECOND_GOOGLE_CLIENT_EMAIL, serviceAccountJson: JSON.stringify(json, null, 2) };
  return (await createGoogleAccount(admin, { label, secret, gcsBucketId })).id;
}

export interface LinkedProduct {
  productId: string;
  apple: StoreAppRow | null;
  google: StoreAppRow | null;
}

/** Creates a product and links the given store apps (each link runs the first sync). */
export async function linkProduct(
  admin: Actor,
  accounts: Accounts,
  name: string,
  refs: { apple?: string; google?: string },
): Promise<LinkedProduct> {
  const { id: productId } = await createProduct(admin, name);
  const appRow = (id: string) => {
    const row = createdApp(id);
    if (!row) throw new Error(`store app ${id} was not created`);
    return row;
  };
  let apple: StoreAppRow | null = null;
  let google: StoreAppRow | null = null;
  if (refs.apple) {
    apple = appRow((await linkAppleApp(admin, { productId, accountId: accounts.apple, appId: refs.apple })).storeAppId);
  }
  if (refs.google) {
    const linked = await linkGoogleApp(admin, { productId, accountId: accounts.google, packageName: refs.google, label: name });
    google = appRow(linked.storeAppId);
  }
  return { productId, apple, google };
}

function createdApp(id: string): StoreAppRow | undefined {
  return db().select().from(storeApps).where(eq(storeApps.id, id)).get();
}

/** The path of a Next redirect() thrown by a server action, or '' when nothing was thrown. */
export async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const digest = (e as { digest?: unknown }).digest;
    if (typeof digest === 'string' && digest.startsWith('NEXT_REDIRECT')) return digest.split(';')[2] ?? '';
    throw e;
  }
  return '';
}

export function formOf(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

export interface EditEvent {
  pkg: string;
  /** the edit id when inserted, null when committed or deleted */
  editId: string | null;
}

/**
 * Records every change of a mock package's open edit into `log` (shared across packages to check one account).
 * Without the lock, a second edit would replace an open one (Play invalidates the first). `onChange` runs
 * synchronously at the moment the edit opens or closes, so a test can act while a given edit is open.
 */
export function trackEdits(
  world: MockWorld,
  pkg: string,
  log: EditEvent[] = [],
  onChange?: (event: EditEvent) => void,
): EditEvent[] {
  const app = world.google[pkg];
  if (!app) throw new Error(`no mock package ${pkg}`);
  let current = app.openEdit;
  Object.defineProperty(app, 'openEdit', {
    configurable: true,
    enumerable: true,
    get: () => current,
    set: (value: typeof current) => {
      current = value;
      const event = { pkg, editId: value?.id ?? null };
      log.push(event);
      onChange?.(event);
    },
  });
  return log;
}

/** True when at most one edit was open at any time in the log (one account lock serializes all its packages). */
export function editsNeverOverlapped(log: readonly EditEvent[]): boolean {
  const open = new Set<string>();
  for (const e of log) {
    if (e.editId === null) open.delete(e.pkg);
    else {
      if (open.size > 0) return false;
      open.add(e.pkg);
    }
  }
  return true;
}
