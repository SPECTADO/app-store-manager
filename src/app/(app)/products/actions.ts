'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { type ActionResult, errorResult, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireAdmin } from '@/lib/auth/guards';
import {
  createProduct,
  deleteProduct,
  getProduct,
  linkAppleApp,
  linkGoogleApp,
  renameProduct,
  setManagedPublishing,
  unlinkStoreApp,
} from '@/lib/services/products';

const text = (form: FormData, name: string): string => {
  const v = form.get(name);
  return typeof v === 'string' ? v : '';
};
const id = z.string().min(1).max(100);
const productName = z.string().trim().min(1, 'Enter a name').max(100, 'At most 100 characters');
// Play package names: dot-separated Java identifiers, at least two segments.
const packageName = z
  .string()
  .trim()
  .max(255)
  .regex(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/, 'Enter a package name such as com.acme.tickets');

function changed(productId?: string): void {
  revalidatePath('/', 'layout');
  if (productId) revalidatePath(`/products/${productId}`, 'layout');
}

export async function createProductAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z.object({ name: productName }).safeParse({ name: text(form, 'name') });
  if (!parsed.success) return fromZod(parsed.error);
  let productId: string;
  try {
    ({ id: productId } = await createProduct(actor, parsed.data.name));
  } catch (e) {
    return fromStoreError(e);
  }
  changed();
  redirect(`/products/${productId}/settings`);
}

export async function renameProductAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z.object({ productId: id, name: productName }).safeParse({
    productId: text(form, 'productId'),
    name: text(form, 'name'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await renameProduct(actor, parsed.data.productId, parsed.data.name);
  } catch (e) {
    return fromStoreError(e);
  }
  changed(parsed.data.productId);
  return okResult('Product renamed');
}

export async function linkAppleAppAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z.object({ productId: id, accountId: id, appId: id }).safeParse({
    productId: text(form, 'productId'),
    accountId: text(form, 'accountId'),
    appId: text(form, 'appId'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await linkAppleApp(actor, parsed.data);
  } catch (e) {
    return fromStoreError(e);
  }
  changed(parsed.data.productId);
  return okResult('Apple app linked. The first sync is running');
}

export async function linkGoogleAppAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z
    .object({ productId: id, accountId: id, packageName, label: z.string().trim().max(100) })
    .safeParse({
      productId: text(form, 'productId'),
      accountId: text(form, 'accountId'),
      packageName: text(form, 'packageName'),
      label: text(form, 'label'),
    });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await linkGoogleApp(actor, parsed.data);
  } catch (e) {
    return fromStoreError(e);
  }
  changed(parsed.data.productId);
  return okResult('Google Play app linked. The first sync is running');
}

export async function setManagedPublishingAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z.object({ storeAppId: id, value: z.enum(['unknown', 'on', 'off']) }).safeParse({
    storeAppId: text(form, 'storeAppId'),
    value: text(form, 'value'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await setManagedPublishing(actor, parsed.data.storeAppId, parsed.data.value);
  } catch (e) {
    return fromStoreError(e);
  }
  changed();
  return okResult('Managed publishing updated');
}

export async function unlinkStoreAppAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z.object({ storeAppId: id }).safeParse({ storeAppId: text(form, 'storeAppId') });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await unlinkStoreApp(actor, parsed.data.storeAppId);
  } catch (e) {
    return fromStoreError(e);
  }
  changed();
  return okResult('App unlinked; its snapshot was dropped');
}

/** C2: the typed name is compared with the name the server loads. */
export async function deleteProductAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z.object({ productId: id }).safeParse({ productId: text(form, 'productId') });
  if (!parsed.success) return fromZod(parsed.error);
  const product = getProduct(parsed.data.productId);
  if (!product) return errorResult('guard', 'Product not found');
  const confirmed = z.object({ confirm: z.literal(product.name, 'Type the product name to confirm') }).safeParse({
    confirm: text(form, 'confirm'),
  });
  if (!confirmed.success) return fromZod(confirmed.error);
  try {
    await deleteProduct(actor, product.id);
  } catch (e) {
    return fromStoreError(e);
  }
  changed();
  redirect('/');
}
