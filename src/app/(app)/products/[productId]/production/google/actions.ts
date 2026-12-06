'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { type ActionResult, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import { sendPlayBuildToProduction, updatePlayRollout } from '@/lib/services/google-release';

/**
 * Play production actions (design v2-rework §4.4). Each: requireUser → zod → service. The service re-reads the
 * release context, re-checks the stage and the build's eligibility, re-runs the planner (supersede list must match
 * `expectSuperseded`) and commits through runStoreAction (audited). The typed package name is required by the
 * service only when the fresh plan supersedes a release; it is optional here.
 */

const id = z.string().trim().min(1, 'Missing id').max(200);
const versionCode = z.string().trim().regex(/^\d{1,10}$/, 'Choose a build or enter a numeric versionCode');
const percent = z.coerce.number('Enter a percentage').min(0.1, 'At least 0.1 %').max(99.9, 'At most 99.9 %');
/** releaseKeys (sorted versionCodes, comma-joined), posted ';'-separated */
const releaseKeys = z
  .string()
  .max(2000)
  .transform((s) => (s ? s.split(';') : []))
  .pipe(z.array(z.string().regex(/^\d+(,\d+)*$/, 'Invalid release key')));

function read(form: FormData, key: string): string | undefined {
  const v = form.get(key);
  return typeof v === 'string' ? v : undefined;
}

function done(message: string): ActionResult {
  revalidatePath('/products/[productId]', 'layout');
  return okResult(message);
}

const submitSchema = z
  .object({
    storeAppId: id,
    versionCode,
    releaseName: z.string().trim().max(100, 'The release name is limited to 100 characters').optional(),
    notes: z.string().max(500, 'Release notes are limited to 500 characters').optional(),
    mode: z.enum(['full', 'staged'], 'Choose full or staged rollout'),
    percent: percent.optional(),
    expectSuperseded: releaseKeys,
    confirm: z.string().max(300).optional(),
  })
  .refine((d) => d.mode === 'full' || d.percent !== undefined, {
    path: ['percent'],
    message: 'Enter the rollout percentage (0.1–99.9)',
  });

export async function sendPlayBuildToProductionAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireUser();
  const mode = read(form, 'mode');
  const parsed = submitSchema.safeParse({
    storeAppId: read(form, 'storeAppId'),
    versionCode: read(form, 'versionCode') || read(form, 'manualVersionCode') || '',
    releaseName: read(form, 'releaseName'),
    notes: read(form, 'notes'),
    mode,
    percent: mode === 'staged' ? read(form, 'percent') || undefined : undefined,
    expectSuperseded: read(form, 'expectSuperseded') ?? '',
    confirm: read(form, 'confirm'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  const { storeAppId, ...input } = parsed.data;
  try {
    const r = await sendPlayBuildToProduction(actor, storeAppId, input);
    const rollout = input.mode === 'full' ? 'full rollout' : `staged rollout at ${input.percent} %`;
    const replaced = r.superseded.length ? `; replaced ${r.superseded.length} pending release(s)` : '';
    return done(`Release ${input.versionCode} sent for review (${rollout})${replaced}`);
  } catch (e) {
    return fromStoreError(e);
  }
}

const rolloutSchema = z
  .object({
    storeAppId: id,
    versionCodes: z.string().regex(/^\d+(,\d+)*$/, 'Invalid release').transform((s) => s.split(',')),
    op: z.enum(['set_fraction', 'halt', 'resume', 'complete']),
    percent: percent.optional(),
    confirm: z.string().max(300).optional(),
  })
  .refine((d) => d.op !== 'set_fraction' || d.percent !== undefined, {
    path: ['percent'],
    message: 'Enter the new rollout percentage',
  });

const ROLLOUT_DONE = {
  set_fraction: 'Rollout percentage updated',
  halt: 'Rollout halted',
  resume: 'Rollout resumed',
  complete: 'Rolled out to 100 %',
} as const;

export async function updatePlayRolloutAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireUser();
  const parsed = rolloutSchema.safeParse({
    storeAppId: read(form, 'storeAppId'),
    versionCodes: read(form, 'versionCodes') ?? '',
    op: read(form, 'op'),
    percent: read(form, 'percent') || undefined,
    confirm: read(form, 'confirm'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  const { storeAppId, ...input } = parsed.data;
  try {
    await updatePlayRollout(actor, storeAppId, input);
    return done(ROLLOUT_DONE[input.op]);
  } catch (e) {
    return fromStoreError(e);
  }
}
