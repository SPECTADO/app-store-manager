'use server';

import { revalidatePath } from 'next/cache';
import { notFound } from 'next/navigation';
import { z } from 'zod';
import { type ActionResult, errorResult, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireAdmin } from '@/lib/auth/guards';
import { advanceMockReview, mockControlsEnabled } from '@/lib/services/health';

const schema = z.object({
  storeAppId: z.string().min(1).max(100),
  outcome: z.enum(['approve', 'reject']).optional(),
});

export async function mockAdvanceReviewAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  if (!mockControlsEnabled()) notFound(); // 404 in live mode: the controls do not exist there
  const rawOutcome = form.get('outcome');
  const parsed = schema.safeParse({
    storeAppId: form.get('storeAppId'),
    outcome: rawOutcome === null || rawOutcome === '' ? undefined : rawOutcome,
  });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    const { applied } = await advanceMockReview(actor, parsed.data.storeAppId, parsed.data.outcome);
    revalidatePath('/health');
    revalidatePath('/products/[productId]', 'layout');
    if (applied.length === 0) return errorResult('guard', 'Nothing is waiting for review in this app');
    return okResult(`Applied ${applied.length} mock review step${applied.length === 1 ? '' : 's'}`);
  } catch (e) {
    return fromStoreError(e);
  }
}
