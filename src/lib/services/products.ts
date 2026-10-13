import { and, eq } from 'drizzle-orm';
import { products, storeAccounts, storeApps } from '@/db/schema';
import type { ProductRow, StoreAppRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { withAudit } from '@/lib/audit/audit';
import { db } from '@/lib/db';
import type { Actor, AuditAction, Store } from '@/lib/domain/types';
import { loadAccountRow } from '@/lib/services/accounts';
import { registry } from '@/lib/stores/registry';
import { refreshApp } from '@/lib/sync/sync-app';

/**
 * Product catalog (screens.md "Product settings"): a product holds at most one Apple and one Google app. Linking
 * verifies the app against the store first, then refreshApp(…, 'link') fills the first snapshot.
 */

export type ManagedPublishing = StoreAppRow['managedPublishing'];

export interface ProductSettings {
  product: ProductRow;
  apple: StoreAppRow | null;
  google: StoreAppRow | null;
}

const start = (
  actor: Actor,
  action: AuditAction,
  target: string,
  extra: { store?: Store; productId?: string; storeAppId?: string; storeAccountId?: string; params?: Record<string, unknown> } = {},
) => ({ actor, action, target, ...extra });

export function listProducts(): ProductRow[] {
  return db().select().from(products).orderBy(products.name).all();
}

export function getProduct(productId: string): ProductRow | null {
  return db().select().from(products).where(eq(products.id, productId)).get() ?? null;
}

export function getProductSettings(productId: string): ProductSettings | null {
  const product = getProduct(productId);
  if (!product) return null;
  const apps = db().select().from(storeApps).where(eq(storeApps.productId, productId)).all();
  return {
    product,
    apple: apps.find((a) => a.store === 'apple') ?? null,
    google: apps.find((a) => a.store === 'google') ?? null,
  };
}

function requireProduct(productId: string): ProductRow {
  const product = getProduct(productId);
  if (!product) throw new GuardError('Product not found');
  return product;
}

function assertNameFree(name: string, exceptId?: string): void {
  const clash = db().select({ id: products.id }).from(products).where(eq(products.name, name)).get();
  if (clash && clash.id !== exceptId) throw new GuardError(`A product named "${name}" already exists`);
}

export async function createProduct(actor: Actor, name: string): Promise<{ id: string }> {
  let id = '';
  await withAudit(start(actor, 'product.create', `Product "${name}"`, { params: { name } }), async () => {
    assertNameFree(name);
    id = db().insert(products).values({ name }).returning({ id: products.id }).get().id;
  });
  return { id };
}

export async function renameProduct(actor: Actor, productId: string, name: string): Promise<void> {
  const product = requireProduct(productId);
  await withAudit(
    start(actor, 'product.rename', `Product "${product.name}"`, { productId, params: { from: product.name, to: name } }),
    async () => {
      assertNameFree(name, productId);
      db().update(products).set({ name, updatedAt: new Date() }).where(eq(products.id, productId)).run();
    },
  );
}

/** Deleting cascades to the linked apps and their snapshots; the audit rows stay (FK set null). */
export async function deleteProduct(actor: Actor, productId: string): Promise<void> {
  const product = requireProduct(productId);
  await withAudit(start(actor, 'product.delete', `Product "${product.name}"`, { productId, params: { name: product.name } }), async () => {
    db().delete(products).where(eq(products.id, productId)).run();
  });
}

interface LinkSpec {
  productId: string;
  accountId: string;
  store: Store;
  storeRef: string;
  bundleId: string | null;
  name: string;
}

function assertLinkable(spec: LinkSpec): void {
  const account = loadAccountRow(spec.accountId);
  if (account.store !== spec.store) {
    throw new GuardError(`"${account.label}" is a ${account.store} account and cannot hold a ${spec.store} app`);
  }
  const existing = db()
    .select({ id: storeApps.id })
    .from(storeApps)
    .where(and(eq(storeApps.productId, spec.productId), eq(storeApps.store, spec.store)))
    .get();
  if (existing) throw new GuardError(`This product already has ${spec.store === 'apple' ? 'an Apple' : 'a Google'} app: unlink it first`);
  const dup = db()
    .select({ productName: products.name })
    .from(storeApps)
    .innerJoin(products, eq(storeApps.productId, products.id))
    .where(and(eq(storeApps.storeAccountId, spec.accountId), eq(storeApps.storeRef, spec.storeRef)))
    .get();
  if (dup) throw new GuardError(`This app is already linked to the product "${dup.productName}"`);
}

async function link(
  actor: Actor,
  spec: LinkSpec,
  verify: () => Promise<{ name?: string; bundleId?: string } | void>,
): Promise<{ storeAppId: string }> {
  const product = requireProduct(spec.productId);
  let storeAppId = '';
  await withAudit(
    start(actor, 'product.link_app', `${product.name} · ${spec.store === 'apple' ? 'Apple' : 'Google'} ${spec.storeRef}`, {
      store: spec.store,
      productId: spec.productId,
      storeAccountId: spec.accountId,
      params: { store: spec.store, storeRef: spec.storeRef, bundleId: spec.bundleId, name: spec.name, storeAccountId: spec.accountId },
    }),
    async () => {
      assertLinkable(spec);
      const verified = await verify();
      // Re-check after the network call: another admin may have linked in the meantime.
      assertLinkable(spec);
      storeAppId = db()
        .insert(storeApps)
        .values({
          productId: spec.productId,
          storeAccountId: spec.accountId,
          store: spec.store,
          storeRef: spec.storeRef,
          bundleId: verified?.bundleId ?? null,
          name: verified?.name ?? spec.name,
        })
        .returning({ id: storeApps.id })
        .get().id;
    },
  );
  await refreshApp(storeAppId, 'link');
  return { storeAppId };
}

/** The app must be in the account's live `listApps()`; its name and bundle id come from the store. */
export async function linkAppleApp(
  actor: Actor,
  input: { productId: string; accountId: string; appId: string },
): Promise<{ storeAppId: string }> {
  const spec: LinkSpec = {
    productId: input.productId,
    accountId: input.accountId,
    store: 'apple',
    storeRef: input.appId,
    bundleId: null,
    name: input.appId,
  };
  return link(actor, spec, async () => {
    const account = loadAccountRow(input.accountId);
    if (account.store !== 'apple') throw new GuardError(`"${account.label}" is not an Apple account`);
    const app = (await registry.apple(account).listApps()).find((a) => a.id === input.appId);
    if (!app) throw new GuardError('This app is not visible to the selected account');
    return { name: app.name, bundleId: app.bundleId };
  });
}

export async function linkGoogleApp(
  actor: Actor,
  input: { productId: string; accountId: string; packageName: string; label: string },
): Promise<{ storeAppId: string }> {
  const spec: LinkSpec = {
    productId: input.productId,
    accountId: input.accountId,
    store: 'google',
    storeRef: input.packageName,
    bundleId: null,
    name: input.label || input.packageName,
  };
  return link(actor, spec, async () => {
    const account = loadAccountRow(input.accountId);
    if (account.store !== 'google') throw new GuardError(`"${account.label}" is not a Google account`);
    await registry.google(account).verifyPackage(input.packageName);
  });
}

export async function unlinkStoreApp(actor: Actor, storeAppId: string): Promise<void> {
  const row = db()
    .select({ app: storeApps, productName: products.name })
    .from(storeApps)
    .innerJoin(products, eq(storeApps.productId, products.id))
    .where(eq(storeApps.id, storeAppId))
    .get();
  if (!row) throw new GuardError('Store app not found');
  const { app } = row;
  await withAudit(
    start(actor, 'product.unlink_app', `${row.productName} · ${app.name}`, {
      store: app.store,
      productId: app.productId,
      storeAppId: app.id,
      storeAccountId: app.storeAccountId,
      params: { store: app.store, storeRef: app.storeRef, name: app.name },
    }),
    async () => {
      // The snapshot goes with the row (FK cascade); audit rows survive (FK set null).
      db().delete(storeApps).where(eq(storeApps.id, app.id)).run();
    },
  );
}

/** Play does not expose managed publishing, so an admin states it here (screens.md). Google apps only. */
export async function setManagedPublishing(actor: Actor, storeAppId: string, value: ManagedPublishing): Promise<void> {
  const row = db()
    .select({ app: storeApps, productName: products.name })
    .from(storeApps)
    .innerJoin(products, eq(storeApps.productId, products.id))
    .where(eq(storeApps.id, storeAppId))
    .get();
  if (!row) throw new GuardError('Store app not found');
  const { app } = row;
  await withAudit(
    start(actor, 'app.managed_publishing_set', `${row.productName} · ${app.name}`, {
      store: app.store,
      productId: app.productId,
      storeAppId: app.id,
      storeAccountId: app.storeAccountId,
      params: { value },
    }),
    async () => {
      if (app.store !== 'google') throw new GuardError('Managed publishing applies to Google Play apps only');
      db().update(storeApps).set({ managedPublishing: value }).where(eq(storeApps.id, app.id)).run();
    },
  );
}

/** Account label lookup for the settings page (no secret columns). */
export function accountLabel(accountId: string): string | null {
  return db().select({ label: storeAccounts.label }).from(storeAccounts).where(eq(storeAccounts.id, accountId)).get()?.label ?? null;
}
