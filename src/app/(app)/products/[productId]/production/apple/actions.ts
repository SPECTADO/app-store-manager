'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { type ActionResult, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import {
  cancelAppleReview,
  releaseAppleVersion,
  removeAppleSubmissionItem,
  resubmitAppleReview,
  saveAppleDraft,
  sendAppleBuildToReview,
  setApplePhasedArmed,
  setApplePhasedState,
  submitAppleReview,
} from '@/lib/services/apple-release';

/**
 * Apple production actions (design v2-rework §4.3): the one-step send plus every action of the old release wizard
 * (the old `release/apple/actions.ts` is removed; `release/apple` only redirects here).
 * Each: requireUser → zod → service. The service re-reads the release
 * context, re-checks the stage and runs the store call through runStoreAction (audited). C2 tokens are checked in the
 * service against the fresh version string (z.literal), so a crafted POST without the token is refused.
 */

const id = z.string().trim().min(1, 'Missing id').max(200);

function read(form: FormData, key: string): string | undefined {
  const v = form.get(key);
  return typeof v === 'string' ? v : undefined;
}

function done(message: string): ActionResult {
  revalidatePath('/products/[productId]', 'layout');
  return okResult(message);
}

const sendSchema = z.object({
  storeAppId: id,
  buildId: id,
  releaseType: z.enum(['MANUAL', 'AFTER_APPROVAL'], 'Choose how the version is released'),
  phased: z.boolean(),
  whatsNew: z.string().max(4000, "What's New is limited to 4000 characters").optional(),
  whatsNewPrefill: z.string().max(4000).optional(),
});

/** The one-step send: no version string (it is the build's marketing version), no token (C1 dialog). */
export async function sendAppleBuildAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireUser();
  const parsed = sendSchema.safeParse({
    storeAppId: read(form, 'storeAppId'),
    buildId: read(form, 'buildId'),
    releaseType: read(form, 'releaseType'),
    phased: form.get('phased') === 'on' || form.get('phased') === 'true',
    whatsNew: read(form, 'whatsNew'),
    whatsNewPrefill: read(form, 'whatsNewPrefill'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  const { storeAppId, whatsNew, whatsNewPrefill, ...rest } = parsed.data;
  try {
    const r = await sendAppleBuildToReview(actor, storeAppId, { ...rest, whatsNew: whatsNew ?? null, whatsNewPrefill: whatsNewPrefill ?? null });
    return done(r.reused ? 'Sent to review (the existing draft submission was reused)' : 'Sent to review');
  } catch (e) {
    return fromStoreError(e);
  }
}

const draftSchema = z.object({
  storeAppId: id,
  versionString: z
    .string()
    .trim()
    .max(32)
    .regex(/^\d+(\.\d+){0,2}$/, 'Use a version number like 1.2.3'),
  releaseType: z.enum(['MANUAL', 'AFTER_APPROVAL'], 'Choose how the version is released'),
  buildId: z.string().trim().max(200).optional(),
  whatsNew: z.string().max(4000, "What's New is limited to 4000 characters").optional(),
  whatsNewPrefill: z.string().max(4000).optional(),
  phased: z.boolean(),
});

export async function saveAppleDraftAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireUser();
  const parsed = draftSchema.safeParse({
    storeAppId: read(form, 'storeAppId'),
    versionString: read(form, 'versionString'),
    releaseType: read(form, 'releaseType'),
    buildId: read(form, 'buildId') || undefined,
    whatsNew: read(form, 'whatsNew'),
    whatsNewPrefill: read(form, 'whatsNewPrefill'),
    phased: form.get('phased') === 'on',
  });
  if (!parsed.success) return fromZod(parsed.error);
  const { storeAppId, buildId, whatsNew, whatsNewPrefill, ...rest } = parsed.data;
  try {
    const r = await saveAppleDraft(actor, storeAppId, { ...rest, buildId: buildId ?? null, whatsNew: whatsNew ?? null, whatsNewPrefill: whatsNewPrefill ?? null });
    const parts = [r.steps.length ? `Draft saved (${r.steps.join(', ')})` : 'Nothing to change: the draft already matches'];
    if (r.locales.length) parts.push(`What's New copied to ${r.locales.length} locales: ${r.locales.join(', ')}`);
    if (r.whatsNewSkipped) parts.push("What's New was not set: it is not available on an app's first version");
    return done(parts.join('. '));
  } catch (e) {
    return fromStoreError(e);
  }
}

const versionSchema = z.object({ storeAppId: id, versionId: id });
const submissionSchema = z.object({ storeAppId: id, submissionId: id });

export async function submitAppleReviewAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireUser();
  const parsed = versionSchema.safeParse({ storeAppId: read(form, 'storeAppId'), versionId: read(form, 'versionId') });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    const r = await submitAppleReview(actor, parsed.data.storeAppId, parsed.data.versionId);
    return done(r.reused ? 'Submitted for review (the existing draft submission was reused)' : 'Submitted for review');
  } catch (e) {
    return fromStoreError(e);
  }
}

export async function cancelAppleReviewAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireUser();
  const parsed = submissionSchema.safeParse({ storeAppId: read(form, 'storeAppId'), submissionId: read(form, 'submissionId') });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await cancelAppleReview(actor, parsed.data.storeAppId, parsed.data.submissionId);
    return done('Cancellation requested: the submission is settling. Wait, then refresh');
  } catch (e) {
    return fromStoreError(e);
  }
}

export async function resubmitAppleReviewAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireUser();
  const parsed = submissionSchema.safeParse({ storeAppId: read(form, 'storeAppId'), submissionId: read(form, 'submissionId') });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    const r = await resubmitAppleReview(actor, parsed.data.storeAppId, parsed.data.submissionId);
    return done(`Resolved ${r.resolvedItemIds.length} rejected item(s) and resubmitted for review`);
  } catch (e) {
    return fromStoreError(e);
  }
}

export async function removeSubmissionItemAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireUser();
  const parsed = submissionSchema
    .extend({ itemId: id })
    .safeParse({ storeAppId: read(form, 'storeAppId'), submissionId: read(form, 'submissionId'), itemId: read(form, 'itemId') });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await removeAppleSubmissionItem(actor, parsed.data.storeAppId, parsed.data.submissionId, parsed.data.itemId);
    return done('Item removed from the submission');
  } catch (e) {
    return fromStoreError(e);
  }
}

export async function releaseAppleVersionAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireUser();
  const parsed = versionSchema
    .extend({ confirm: z.string().max(100) })
    .safeParse({ storeAppId: read(form, 'storeAppId'), versionId: read(form, 'versionId'), confirm: read(form, 'confirm') ?? '' });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await releaseAppleVersion(actor, parsed.data.storeAppId, parsed.data.versionId, parsed.data.confirm);
    return done('Release requested: the version is going live (up to 24 h)');
  } catch (e) {
    return fromStoreError(e);
  }
}

const phasedStateSchema = z.object({
  storeAppId: id,
  phasedId: id,
  state: z.enum(['PAUSED', 'ACTIVE', 'COMPLETE']),
  confirm: z.string().max(100).optional(),
});

const PHASED_DONE = {
  PAUSED: 'Phased release paused',
  ACTIVE: 'Phased release resumed',
  COMPLETE: 'Released to all users',
} as const;

export async function setApplePhasedStateAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireUser();
  const parsed = phasedStateSchema.safeParse({
    storeAppId: read(form, 'storeAppId'),
    phasedId: read(form, 'phasedId'),
    state: read(form, 'state'),
    confirm: read(form, 'confirm'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  const { storeAppId, phasedId, state, confirm } = parsed.data;
  try {
    await setApplePhasedState(actor, storeAppId, phasedId, state, confirm);
    return done(PHASED_DONE[state]);
  } catch (e) {
    return fromStoreError(e);
  }
}

export async function setApplePhasedArmedAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireUser();
  const parsed = versionSchema
    .extend({ enabled: z.enum(['true', 'false']) })
    .safeParse({ storeAppId: read(form, 'storeAppId'), versionId: read(form, 'versionId'), enabled: read(form, 'enabled') });
  if (!parsed.success) return fromZod(parsed.error);
  const enabled = parsed.data.enabled === 'true';
  try {
    await setApplePhasedArmed(actor, parsed.data.storeAppId, parsed.data.versionId, enabled);
    return done(enabled ? 'Phased release enabled: it starts when the version goes live' : 'Phased release disabled');
  } catch (e) {
    return fromStoreError(e);
  }
}
