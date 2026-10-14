'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { type ActionResult, errorResult, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireAdmin } from '@/lib/auth/guards';
import { RESTORE_TOKEN } from '@/lib/backup/constants';
import { S3Error } from '@/lib/backup/s3';
import { restoreFromS3, startBackupJob, testTarget, uploadBackupNow } from '@/lib/backup/service';
import { TargetError, saveTarget, targetSchema } from '@/lib/backup/target';
import { runtime } from '@/lib/runtime';

/** /admin/backup (docs/design/backup.md §3). Download and file restore are route handlers next to this file. */

const text = (form: FormData, name: string): string => {
  const v = form.get(name);
  return typeof v === 'string' ? v : '';
};

/** S3 and target errors carry a safe message; the rest goes through the shared mapping. */
function fromBackupError(e: unknown): ActionResult {
  if (e instanceof S3Error) return errorResult('transient', e.message, e.code ? { code: e.code } : {});
  if (e instanceof TargetError) return errorResult('guard', e.message);
  return fromStoreError(e);
}

export async function saveTargetAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = targetSchema.safeParse({
    enabled: form.get('enabled') === 'on',
    endpoint: text(form, 'endpoint'),
    region: text(form, 'region'),
    bucket: text(form, 'bucket'),
    prefix: text(form, 'prefix'),
    forcePathStyle: form.get('forcePathStyle') === 'on',
    accessKeyId: text(form, 'accessKeyId'),
    secretAccessKey: text(form, 'secretAccessKey'),
    cron: text(form, 'cron'),
    keep: text(form, 'keep'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    saveTarget(actor, parsed.data);
  } catch (e) {
    return fromBackupError(e);
  }
  startBackupJob();
  revalidatePath('/admin/backup');
  if (!parsed.data.enabled) return okResult('Saved. Scheduled backups are off');
  return runtime().backup.job
    ? okResult('Saved. Scheduled backups are on')
    : errorResult('guard', 'Saved, but nothing is scheduled: the stored secret cannot be read with this master key. Enter it again.');
}

export async function testTargetAction(): Promise<ActionResult> {
  const actor = await requireAdmin();
  try {
    await testTarget(actor);
  } catch (e) {
    return fromBackupError(e);
  }
  return okResult('Connection OK: a test object was written, listed and deleted');
}

export async function backupNowAction(): Promise<ActionResult> {
  const actor = await requireAdmin();
  let key: string;
  let deleted: number;
  try {
    ({ key, deleted } = await uploadBackupNow(actor));
  } catch (e) {
    revalidatePath('/admin/backup');
    return fromBackupError(e);
  }
  revalidatePath('/admin/backup');
  return okResult(`Uploaded ${key}${deleted ? `; ${deleted} older backup${deleted === 1 ? '' : 's'} removed` : ''}`);
}

/** C2: the admin types RESTORE. After the swap the sessions come from the backup, so the guard may send to /login. */
export async function restoreFromS3Action(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z
    .object({ key: z.string().min(1).max(1024), confirm: z.literal(RESTORE_TOKEN, `Type ${RESTORE_TOKEN} to confirm`) })
    .safeParse({ key: text(form, 'key'), confirm: text(form, 'confirm') });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await restoreFromS3(actor, parsed.data.key);
  } catch (e) {
    return fromBackupError(e);
  }
  revalidatePath('/', 'layout');
  redirect('/admin/backup?restored=1');
}
