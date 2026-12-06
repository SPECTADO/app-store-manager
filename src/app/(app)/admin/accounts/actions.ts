'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { type ActionResult, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireAdmin } from '@/lib/auth/guards';
import { env } from '@/lib/env';
import {
  accountLabelSchema,
  appleSecretSchema,
  bucketIdSchema,
  createAppleAccountSchema,
  createGoogleAccountSchema,
  createAppleAccount,
  createGoogleAccount,
  deleteAccount,
  developerIdSchema,
  getAccount,
  googleSecretSchema,
  renameAccount,
  replaceSecret,
  setBucketId,
  setDeveloperId,
  testConnection,
} from '@/lib/services/accounts';
import { mockAppleCredentials, mockGoogleCredentials } from '@/lib/stores/mock/credentials';

const text = (form: FormData, name: string): string => {
  const v = form.get(name);
  return typeof v === 'string' ? v : '';
};
const accountId = z.string().min(1).max(100);

export async function createAppleAccountAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = await createAppleAccountSchema.safeParseAsync({
    label: text(form, 'label'),
    issuerId: text(form, 'issuerId'),
    keyId: text(form, 'keyId'),
    p8: text(form, 'p8'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  let id: string;
  try {
    ({ id } = await createAppleAccount(actor, parsed.data));
  } catch (e) {
    return fromStoreError(e);
  }
  revalidatePath('/admin/accounts');
  redirect(`/admin/accounts/${id}`);
}

export async function createGoogleAccountAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = await createGoogleAccountSchema.safeParseAsync({
    label: text(form, 'label'),
    secret: text(form, 'secret'),
    gcsBucketId: text(form, 'gcsBucketId'),
    developerId: text(form, 'developerId'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  let id: string;
  try {
    ({ id } = await createGoogleAccount(actor, parsed.data));
  } catch (e) {
    return fromStoreError(e);
  }
  revalidatePath('/admin/accounts');
  redirect(`/admin/accounts/${id}`);
}

/** The new key's identity must equal the stored one; the service refuses otherwise. */
export async function replaceSecretAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const id = accountId.safeParse(text(form, 'accountId'));
  if (!id.success) return fromZod(id.error);
  const account = getAccount(id.data);
  if (!account) return notFound();
  try {
    if (account.store === 'apple') {
      const parsed = await appleSecretSchema.safeParseAsync({
        issuerId: text(form, 'issuerId'),
        keyId: text(form, 'keyId'),
        p8: text(form, 'p8'),
      });
      if (!parsed.success) return fromZod(parsed.error);
      await replaceSecret(actor, id.data, { store: 'apple', ...parsed.data });
    } else {
      const parsed = await googleSecretSchema.safeParseAsync(text(form, 'secret'));
      if (!parsed.success) return fromZod(parsed.error);
      await replaceSecret(actor, id.data, { store: 'google', secret: parsed.data });
    }
  } catch (e) {
    return fromStoreError(e);
  }
  revalidatePath(`/admin/accounts/${id.data}`);
  return okResult('Secret replaced. The connection test passed');
}

/**
 * Sets or clears the Play statistics bucket of a Google account (stats.md §6). Accepts the bucket id or the
 * `gs://…` URI Play Console copies; empty clears. Audited `account.bucket_set`.
 */
export async function setBucketIdAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z.object({ accountId, gcsBucketId: bucketIdSchema }).safeParse({
    accountId: text(form, 'accountId'),
    gcsBucketId: text(form, 'gcsBucketId'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  let bucketId: string | null;
  try {
    ({ bucketId } = await setBucketId(actor, parsed.data.accountId, parsed.data.gcsBucketId ?? ''));
  } catch (e) {
    return fromStoreError(e);
  }
  revalidatePath('/admin/accounts', 'layout');
  return okResult(bucketId ? `Bucket saved: ${bucketId}` : 'Bucket cleared');
}

/** Sets or clears the Play Developer ID of a Google account (design v2-rework §4.8). Audited `account.developer_id_set`. */
export async function setDeveloperIdAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z.object({ accountId, developerId: developerIdSchema }).safeParse({
    accountId: text(form, 'accountId'),
    developerId: text(form, 'developerId'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await setDeveloperId(actor, parsed.data.accountId, parsed.data.developerId ?? '');
  } catch (e) {
    return fromStoreError(e);
  }
  revalidatePath('/admin/accounts', 'layout');
  return okResult(parsed.data.developerId ? `Developer ID saved: ${parsed.data.developerId}` : 'Developer ID cleared');
}

function notFound(): ActionResult {
  return { ok: false, error: { kind: 'guard', message: 'Store account not found' } };
}

export async function renameAccountAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z.object({ accountId, label: accountLabelSchema }).safeParse({
    accountId: text(form, 'accountId'),
    label: text(form, 'label'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await renameAccount(actor, parsed.data.accountId, parsed.data.label);
  } catch (e) {
    return fromStoreError(e);
  }
  revalidatePath('/admin/accounts', 'layout');
  return okResult('Account renamed');
}

export async function testConnectionAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  await requireAdmin();
  const id = accountId.safeParse(text(form, 'accountId'));
  if (!id.success) return fromZod(id.error);
  try {
    await testConnection(id.data);
  } catch (e) {
    revalidatePath('/admin/accounts', 'layout');
    return fromStoreError(e);
  }
  revalidatePath('/admin/accounts', 'layout');
  return okResult('Connection OK');
}

/** C2: the typed label is compared with the label the server loads, never with a client value. */
export async function deleteAccountAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const id = accountId.safeParse(text(form, 'accountId'));
  if (!id.success) return fromZod(id.error);
  const account = getAccount(id.data);
  if (!account) return notFound();
  const confirmed = z.object({ confirm: z.literal(account.label, 'Type the account label to confirm') }).safeParse({
    confirm: text(form, 'confirm'),
  });
  if (!confirmed.success) return fromZod(confirmed.error);
  try {
    await deleteAccount(actor, id.data);
  } catch (e) {
    return fromStoreError(e);
  }
  revalidatePath('/admin/accounts');
  redirect('/admin/accounts');
}

export type MockFill =
  | { ok: true; apple: { issuerId: string; keyId: string; p8: string }; google: { secret: string } }
  | { ok: false; message: string };

/** Mock mode only: throwaway credentials that pass the real validation. Refused in live mode. */
export async function mockCredentialsAction(): Promise<MockFill> {
  await requireAdmin();
  if (env().STORE_MODE !== 'mock') return { ok: false, message: 'Only available when STORE_MODE=mock' };
  const apple = mockAppleCredentials();
  const google = mockGoogleCredentials();
  return { ok: true, apple, google: { secret: google.serviceAccountJson } };
}
