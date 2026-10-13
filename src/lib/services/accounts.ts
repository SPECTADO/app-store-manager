import { count, eq } from 'drizzle-orm';
import { importPKCS8 } from 'jose';
import { z } from 'zod';
import { products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAccountPublic, StoreAccountRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { withAudit } from '@/lib/audit/audit';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import { db } from '@/lib/db';
import type { AccountHealth, Actor, Store } from '@/lib/domain/types';
import { env } from '@/lib/env';
import { runtime } from '@/lib/runtime';
import type { AppleCredentials, AppleAppSummary } from '@/lib/stores/apple/types';
import { isStoreError } from '@/lib/stores/errors';
import type { GoogleCredentials } from '@/lib/stores/google/types';
import { registry } from '@/lib/stores/registry';

/**
 * Store accounts (screens.md "Store accounts", security.md §2). Secrets are validated, connection-tested on the
 * unsaved credentials, then encrypted with AAD `accountSecretAad(id)`. Read models select explicit columns
 * (`accountPublicColumns`): `secretEnc` never leaves this module except into the registry.
 */

// ── Secret validation (security.md §2) ─────────────────────────────────────────────────────────────────────

const label = z.string().trim().min(1, 'Enter a label').max(100, 'At most 100 characters');

export const appleSecretSchema = z.object({
  issuerId: z.string().trim().pipe(z.uuid('Issuer ID must be a UUID')),
  keyId: z
    .string()
    .trim()
    .regex(/^[A-Z0-9]{10}$/, 'Key ID is 10 uppercase letters or digits'),
  p8: z
    .string()
    .trim()
    .max(4096, 'The .p8 file is at most 4 KB')
    .refine((s) => /^-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----$/.test(s), 'Not a PEM PRIVATE KEY (.p8)')
    .refine(async (s) => {
      try {
        await importPKCS8(s, 'ES256');
        return true;
      } catch {
        return false;
      }
    }, 'The .p8 is not a valid ES256 (P-256) PKCS#8 key'),
});

export const googleSecretSchema = z
  .string()
  .max(16_384, 'The JSON is at most 16 KB')
  .transform((raw, ctx): { clientEmail: string; serviceAccountJson: string } => {
    const fail = (message: string) => {
      ctx.issues.push({ code: 'custom', message, input: raw });
      return z.NEVER;
    };
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return fail('Not valid JSON');
    }
    const parsed = z
      .object({ type: z.literal('service_account'), client_email: z.string().min(1), private_key: z.string().min(1) })
      .safeParse(json);
    if (!parsed.success) return fail('Expected a service-account JSON with type, client_email and private_key');
    return { clientEmail: parsed.data.client_email, serviceAccountJson: raw.trim() };
  });

export const createAppleAccountSchema = appleSecretSchema.extend({ label });
export const createGoogleAccountSchema = z.object({ label, secret: googleSecretSchema });
export const accountLabelSchema = label;

export type AppleAccountInput = z.infer<typeof createAppleAccountSchema>;
export interface GoogleAccountInput {
  label: string;
  secret: GoogleCredentials;
}

// ── Read models ────────────────────────────────────────────────────────────────────────────────────────────

export const accountPublicColumns = {
  id: storeAccounts.id,
  store: storeAccounts.store,
  label: storeAccounts.label,
  keyIdentity: storeAccounts.keyIdentity,
  issuerId: storeAccounts.issuerId,
  secretUpdatedAt: storeAccounts.secretUpdatedAt,
  health: storeAccounts.health,
  createdById: storeAccounts.createdById,
  createdAt: storeAccounts.createdAt,
  updatedAt: storeAccounts.updatedAt,
} as const;

export interface LinkedApp {
  id: string;
  store: Store;
  name: string;
  storeRef: string;
  productId: string;
  productName: string;
}

export interface AccountView extends StoreAccountPublic {
  linkedApps: LinkedApp[];
  /** Apple only: calls per hour of the scheduled sync (3 per app per cycle) and the share of the key's limit */
  projectedHourly: { calls: number; percent: number } | null;
  /** when the view was read (ms), so components stay pure */
  asOf: number;
}

function linkedAppsOf(accountId: string): LinkedApp[] {
  return db()
    .select({
      id: storeApps.id,
      store: storeApps.store,
      name: storeApps.name,
      storeRef: storeApps.storeRef,
      productId: storeApps.productId,
      productName: products.name,
    })
    .from(storeApps)
    .innerJoin(products, eq(storeApps.productId, products.id))
    .where(eq(storeApps.storeAccountId, accountId))
    .orderBy(products.name)
    .all();
}

const APPLE_DEFAULT_HOURLY_LIMIT = 3500;

function view(account: StoreAccountPublic): AccountView {
  const linkedApps = linkedAppsOf(account.id);
  let projectedHourly: AccountView['projectedHourly'] = null;
  if (account.store === 'apple') {
    const cyclesPerHour = 60 / env().SYNC_INTERVAL_MINUTES;
    const calls = Math.round(3 * linkedApps.length * cyclesPerHour);
    const limit = account.health.rateLimit?.limit ?? APPLE_DEFAULT_HOURLY_LIMIT;
    projectedHourly = { calls, percent: Math.round((calls / limit) * 100) };
  }
  return { ...account, linkedApps, projectedHourly, asOf: Date.now() };
}

export function listAccounts(): AccountView[] {
  return db().select(accountPublicColumns).from(storeAccounts).orderBy(storeAccounts.label).all().map(view);
}

export function getAccount(accountId: string): AccountView | null {
  const row = db().select(accountPublicColumns).from(storeAccounts).where(eq(storeAccounts.id, accountId)).get();
  return row ? view(row) : null;
}

/** Id + label + store only, for the product settings selects. */
export function listAccountOptions(store: Store): { id: string; label: string; keyIdentity: string }[] {
  return db()
    .select({ id: storeAccounts.id, label: storeAccounts.label, keyIdentity: storeAccounts.keyIdentity })
    .from(storeAccounts)
    .where(eq(storeAccounts.store, store))
    .orderBy(storeAccounts.label)
    .all();
}

/** Full row for service internals (registry input). Never pass it to a page. */
export function loadAccountRow(accountId: string): StoreAccountRow {
  const row = db().select().from(storeAccounts).where(eq(storeAccounts.id, accountId)).get();
  if (!row) throw new GuardError('Store account not found');
  return row;
}

/** Live app list of an Apple account (detail page, product linking). Throws StoreError. */
export async function listAppleAccountApps(accountId: string): Promise<AppleAppSummary[]> {
  const account = loadAccountRow(accountId);
  if (account.store !== 'apple') throw new GuardError('Not an Apple account');
  const apps = await registry.apple(account).listApps();
  return [...apps].sort((a, b) => a.name.localeCompare(b.name));
}

// ── Health ─────────────────────────────────────────────────────────────────────────────────────────────────

const HEALTH_ERROR_KINDS = new Set(['auth', 'permission', 'rate_limited']);

function writeHealth(accountId: string, update: (h: AccountHealth) => AccountHealth): void {
  const row = db().select({ health: storeAccounts.health }).from(storeAccounts).where(eq(storeAccounts.id, accountId)).get();
  if (!row) return;
  db().update(storeAccounts).set({ health: update(row.health), updatedAt: new Date() }).where(eq(storeAccounts.id, accountId)).run();
}

// ── Mutations ──────────────────────────────────────────────────────────────────────────────────────────────

const start = (actor: Actor, action: 'account.create' | 'account.secret_replace' | 'account.rename' | 'account.delete', target: string, extra: {
  store?: Store;
  storeAccountId?: string;
  params?: Record<string, unknown>;
}) => ({ actor, action, target, ...extra });

function assertUnique(store: Store, labelText: string, keyIdentity: string, exceptId?: string): void {
  const rows = db().select({ id: storeAccounts.id, label: storeAccounts.label, store: storeAccounts.store, keyIdentity: storeAccounts.keyIdentity }).from(storeAccounts).all();
  for (const r of rows) {
    if (r.id === exceptId) continue;
    if (r.label === labelText) throw new GuardError(`An account labelled "${labelText}" already exists`);
    if (r.store === store && r.keyIdentity === keyIdentity) {
      throw new GuardError(`This ${store === 'apple' ? 'Key ID' : 'service account'} is already connected as "${r.label}"`);
    }
  }
}

async function insertAccount(
  actor: Actor,
  store: Store,
  labelText: string,
  keyIdentity: string,
  issuerId: string | null,
  payload: string,
  test: () => Promise<void>,
): Promise<{ id: string }> {
  const id = crypto.randomUUID();
  await withAudit(
    start(actor, 'account.create', `${store === 'apple' ? 'Apple' : 'Google'} account "${labelText}"`, {
      store,
      params: { store, label: labelText, keyIdentity, issuerId },
    }),
    async () => {
      assertUnique(store, labelText, keyIdentity);
      await test();
      const now = new Date();
      db()
        .insert(storeAccounts)
        .values({
          id,
          store,
          label: labelText,
          keyIdentity,
          issuerId,
          secretEnc: encryptSecret(payload, accountSecretAad(id)),
          secretUpdatedAt: now,
          health: { lastOkAt: now.getTime() },
          createdById: actor.id,
        })
        .run();
    },
  );
  return { id };
}

export function createAppleAccount(actor: Actor, input: AppleAccountInput): Promise<{ id: string }> {
  const credentials: AppleCredentials = { issuerId: input.issuerId, keyId: input.keyId, p8: input.p8 };
  return insertAccount(
    actor,
    'apple',
    input.label,
    input.keyId,
    input.issuerId,
    JSON.stringify({ p8: input.p8 }),
    () => registry.appleFromCredentials(credentials).testConnection(),
  );
}

export function createGoogleAccount(actor: Actor, input: GoogleAccountInput): Promise<{ id: string }> {
  return insertAccount(
    actor,
    'google',
    input.label,
    input.secret.clientEmail,
    null,
    input.secret.serviceAccountJson,
    () => registry.googleFromCredentials(input.secret).testConnection(),
  );
}

export type ReplaceSecretInput =
  | { store: 'apple'; issuerId: string; keyId: string; p8: string }
  | { store: 'google'; secret: GoogleCredentials };

/** Same checks and test as create; the key identity must not change ("a different key is a different account"). */
export async function replaceSecret(actor: Actor, accountId: string, input: ReplaceSecretInput): Promise<void> {
  const account = loadAccountRow(accountId);
  await withAudit(
    start(actor, 'account.secret_replace', `Account "${account.label}"`, {
      store: account.store,
      storeAccountId: account.id,
      params: { store: account.store, keyIdentity: account.keyIdentity },
    }),
    async () => {
      if (account.store !== input.store) throw new GuardError(`This is a ${account.store} account`);
      let payload: string;
      let issuerId: string | null = null;
      if (input.store === 'apple') {
        if (input.keyId !== account.keyIdentity) {
          throw new GuardError(
            `The new key (${input.keyId}) is not the stored key (${account.keyIdentity}): a different key is a different account. Add it as a new account instead`,
          );
        }
        await registry.appleFromCredentials({ issuerId: input.issuerId, keyId: input.keyId, p8: input.p8 }).testConnection();
        payload = JSON.stringify({ p8: input.p8 });
        issuerId = input.issuerId;
      } else {
        if (input.secret.clientEmail !== account.keyIdentity) {
          throw new GuardError(
            `The new service account (${input.secret.clientEmail}) is not the stored one (${account.keyIdentity}): a different key is a different account. Add it as a new account instead`,
          );
        }
        await registry.googleFromCredentials(input.secret).testConnection();
        payload = input.secret.serviceAccountJson;
      }
      // secretUpdatedAt keys the adapter cache, so it must strictly increase.
      const updatedAt = new Date(Math.max(Date.now(), account.secretUpdatedAt.getTime() + 1));
      const { lastError, ...rest } = account.health;
      const health: AccountHealth = lastError && HEALTH_ERROR_KINDS.has(lastError.kind) ? rest : account.health;
      db()
        .update(storeAccounts)
        .set({
          secretEnc: encryptSecret(payload, accountSecretAad(account.id)),
          secretUpdatedAt: updatedAt,
          updatedAt,
          health,
          ...(issuerId ? { issuerId } : {}),
        })
        .where(eq(storeAccounts.id, account.id))
        .run();
    },
  );
}

export async function renameAccount(actor: Actor, accountId: string, newLabel: string): Promise<void> {
  const account = loadAccountRow(accountId);
  await withAudit(
    start(actor, 'account.rename', `Account "${account.label}"`, {
      store: account.store,
      storeAccountId: account.id,
      params: { from: account.label, to: newLabel },
    }),
    async () => {
      assertUnique(account.store, newLabel, account.keyIdentity, account.id);
      db().update(storeAccounts).set({ label: newLabel, updatedAt: new Date() }).where(eq(storeAccounts.id, account.id)).run();
    },
  );
}

/** Tests the stored credentials and records the outcome in the account health. Not audited (screens.md). */
export async function testConnection(accountId: string, now: () => number = Date.now): Promise<void> {
  const account = loadAccountRow(accountId);
  try {
    if (account.store === 'apple') await registry.apple(account).testConnection();
    else await registry.google(account).testConnection();
  } catch (e) {
    if (isStoreError(e)) {
      const json = e.toJSON();
      if (HEALTH_ERROR_KINDS.has(json.kind)) writeHealth(accountId, (h) => ({ ...h, lastError: { ...json, at: now() } }));
    }
    throw e;
  }
  writeHealth(accountId, (h) => {
    const { lastError, ...rest } = h;
    const keep = lastError && !['auth', 'permission'].includes(lastError.kind) ? { lastError } : {};
    return { ...rest, ...keep, lastOkAt: now() };
  });
}

/** Refused while apps are linked. The label confirmation (C2) is checked by the action in zod. */
export async function deleteAccount(actor: Actor, accountId: string): Promise<void> {
  const account = loadAccountRow(accountId);
  await withAudit(
    start(actor, 'account.delete', `Account "${account.label}"`, {
      store: account.store,
      storeAccountId: account.id,
      params: { store: account.store, label: account.label, keyIdentity: account.keyIdentity },
    }),
    async () => {
      const linked = db().select({ n: count() }).from(storeApps).where(eq(storeApps.storeAccountId, account.id)).get()?.n ?? 0;
      if (linked > 0) {
        throw new GuardError(`${linked} app${linked === 1 ? ' is' : 's are'} still linked to this account: unlink them in the product settings first`);
      }
      db().delete(storeAccounts).where(eq(storeAccounts.id, account.id)).run();
      const cache = runtime().adapterCache;
      for (const key of cache.keys()) if (key.startsWith(`${account.id}:`)) cache.delete(key);
    },
  );
}
