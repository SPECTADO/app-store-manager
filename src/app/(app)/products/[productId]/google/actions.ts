'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { type ActionResult, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import { promoteToTrack } from '@/lib/services/play-tracks';

const expectSuperseded = z
  .string()
  .default('[]')
  .transform((raw, ctx) => {
    try {
      const value: unknown = JSON.parse(raw);
      const list = z.array(z.string().max(500)).max(50).safeParse(value);
      if (list.success) return list.data;
    } catch {
      // falls through to the issue below
    }
    ctx.addIssue({ code: 'custom', message: 'Invalid list of releases to replace' });
    return z.NEVER;
  });

const promoteSchema = z.object({
  storeAppId: z.string().min(1).max(100),
  versionCode: z.string().regex(/^[0-9]{1,12}$/, 'Enter a numeric versionCode'),
  track: z.string().min(1).max(100),
  notes: z
    .string()
    .max(500, 'Release notes can be at most 500 characters')
    .optional()
    .transform((v) => (v && v.trim() !== '' ? v : undefined)),
  expectSuperseded,
});

/** C1: the dialog shows the planner dry-run; `expectSuperseded` carries exactly those releases back (state_conflict if the track moved). */
export async function promoteToTrackAction(prev: ActionResult, form: FormData): Promise<ActionResult> {
  void prev;
  const actor = await requireUser();
  const parsed = promoteSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await promoteToTrack(actor, parsed.data);
    revalidatePath('/products/[productId]', 'layout');
    revalidatePath('/');
    return okResult(`Build ${parsed.data.versionCode} promoted to ${parsed.data.track}`);
  } catch (e) {
    return fromStoreError(e);
  }
}
