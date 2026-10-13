'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { type ActionResult, errorResult, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import { REASON_TEXT } from '@/lib/domain/stats/labels';
import { loadStoreApp } from '@/lib/services/common';
import { refreshStatsManual } from '@/lib/services/stats';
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

/**
 * "Refresh stats" on the product page (admin and member; stats.md §5): at most once per hour per app (the guard
 * message says when to retry). Not audited, except the Apple setup POST it may trigger (audited as this user).
 */
export async function refreshStatsAction(prev: ActionResult, form: FormData): Promise<ActionResult> {
  void prev;
  const actor = await requireUser();
  const parsed = schema.safeParse({ storeAppId: form.get('storeAppId') });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    const { row, deferred } = await refreshStatsManual(actor, parsed.data.storeAppId);
    revalidatePath('/products/[productId]', 'layout');
    revalidatePath('/');
    if (deferred) return okResult('The store rate limit is reached. Try again in a few minutes; the next scheduled run also refreshes these stats');
    if (!row) return errorResult('guard', 'Store app not found');
    if (row.status === 'error' && row.error) {
      return errorResult(row.error.kind, row.error.message, { ...(row.error.code ? { code: row.error.code } : {}) });
    }
    if (row.status === 'needs_setup' && row.reason) return okResult(`Stats refreshed. Setup needed: ${REASON_TEXT[row.reason].hint}`);
    if (row.status === 'pending') return okResult('Stats refreshed. No data yet');
    return okResult('Stats refreshed');
  } catch (e) {
    return fromStoreError(e);
  }
}
