'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { type ActionResult, errorResult, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import { loadStoreApp } from '@/lib/services/common';
import { refreshApp } from '@/lib/sync/sync-app';

const schema = z.object({ storeAppId: z.string().min(1).max(100) });

/** "Refresh now" on the product page (read-only, not audited; refreshApp throttles manual reads to 30 s). */
export async function refreshAppAction(prev: ActionResult, form: FormData): Promise<ActionResult> {
  void prev;
  await requireUser();
  const parsed = schema.safeParse({ storeAppId: form.get('storeAppId') });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await loadStoreApp(parsed.data.storeAppId);
    const snapshot = await refreshApp(parsed.data.storeAppId, 'manual');
    revalidatePath('/products/[productId]', 'layout');
    revalidatePath('/');
    if (!snapshot) return errorResult('guard', 'Store app not found');
    if (snapshot.status === 'error' && snapshot.error) {
      return errorResult(snapshot.error.kind, snapshot.error.message, {
        ...(snapshot.error.code ? { code: snapshot.error.code } : {}),
      });
    }
    return okResult('Synced with the store');
  } catch (e) {
    return fromStoreError(e);
  }
}
