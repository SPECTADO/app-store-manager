'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { type ActionResult, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireAdmin } from '@/lib/auth/guards';
import { EXPIRE_MAX_BUILDS, expireAppleBuilds, expireConfirmToken } from '@/lib/services/builds';

const id = z.string().min(1).max(200);

const expireSchema = z
  .object({
    storeAppId: id,
    buildIds: z.array(id).min(1, 'Select at least one build').max(EXPIRE_MAX_BUILDS, `Select at most ${EXPIRE_MAX_BUILDS} builds`),
    confirmInUseIds: z.array(id).max(EXPIRE_MAX_BUILDS),
    confirm: z.string().max(40),
  })
  .superRefine((v, ctx) => {
    if (v.confirm !== expireConfirmToken(v.buildIds.length)) {
      ctx.addIssue({ code: 'custom', path: ['confirm'], message: `Type ${expireConfirmToken(v.buildIds.length)} to confirm` });
    }
    if (!v.confirmInUseIds.every((x) => v.buildIds.includes(x))) {
      ctx.addIssue({ code: 'custom', path: ['confirmInUseIds'], message: 'Confirmed builds must be among the selected builds' });
    }
  });

/**
 * Admin only (the service checks again). C2: `confirm` is `expire <N>`. One `buildIds` per selected build, one
 * `confirmInUseIds` per in-use build the admin ticked. The per-build outcome goes back through `items`.
 */
export async function expireBuildsAction(prev: ActionResult, form: FormData): Promise<ActionResult> {
  void prev;
  const actor = await requireAdmin();
  const parsed = expireSchema.safeParse({
    storeAppId: form.get('storeAppId'),
    buildIds: form.getAll('buildIds'),
    confirmInUseIds: form.getAll('confirmInUseIds'),
    confirm: form.get('confirm') ?? '',
  });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    const results = await expireAppleBuilds(actor, parsed.data);
    revalidatePath('/products/[productId]', 'layout');
    const ok = results.filter((r) => r.status === 'ok').length;
    const items = results.map((r) => ({
      label: r.item,
      status: r.status,
      ...(r.status === 'ok' ? {} : { message: r.message }),
    }));
    return okResult(`${ok} of ${results.length} builds expired`, items);
  } catch (e) {
    return fromStoreError(e);
  }
}
