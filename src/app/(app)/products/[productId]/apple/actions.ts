'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { type ActionResult, GuardError, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import {
  addBuildToGroup,
  addTester,
  declareEncryption,
  encryptionConfirmToken,
  removeBuildFromGroup,
  removeTester,
  submitBetaReview,
} from '@/lib/services/testflight';

const id = z.string().min(1).max(200);
const buildGroup = z.object({ storeAppId: id, groupId: id, buildId: id });

function done(message: string): ActionResult {
  revalidatePath('/products/[productId]', 'layout');
  revalidatePath('/');
  return okResult(message);
}

export async function addBuildToGroupAction(prev: ActionResult, form: FormData): Promise<ActionResult> {
  void prev;
  const actor = await requireUser();
  const parsed = buildGroup.safeParse(Object.fromEntries(form));
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await addBuildToGroup(actor, parsed.data);
    return done('Build added to the group');
  } catch (e) {
    return fromStoreError(e);
  }
}

export async function removeBuildFromGroupAction(prev: ActionResult, form: FormData): Promise<ActionResult> {
  void prev;
  const actor = await requireUser();
  const parsed = buildGroup.safeParse(Object.fromEntries(form));
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await removeBuildFromGroup(actor, parsed.data);
    return done('Build removed from the group');
  } catch (e) {
    return fromStoreError(e);
  }
}

const buildOnly = z.object({ storeAppId: id, buildId: id });

export async function submitBetaReviewAction(prev: ActionResult, form: FormData): Promise<ActionResult> {
  void prev;
  const actor = await requireUser();
  const parsed = buildOnly.safeParse(Object.fromEntries(form));
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await submitBetaReview(actor, parsed.data);
    return done('Submitted for Beta App Review');
  } catch (e) {
    return fromStoreError(e);
  }
}

/** C2: `confirm` must equal the build number, which the server reads itself (never trusted from the form). */
export async function declareEncryptionAction(prev: ActionResult, form: FormData): Promise<ActionResult> {
  void prev;
  const actor = await requireUser();
  const base = z.object({ storeAppId: id, buildId: id, uses: z.enum(['true', 'false']) }).safeParse(Object.fromEntries(form));
  if (!base.success) return fromZod(base.error);
  try {
    const expected = encryptionConfirmToken(base.data.storeAppId, base.data.buildId);
    if (expected === null) throw new GuardError('This build is not in the last snapshot: refresh and try again');
    const confirmed = z.object({ confirm: z.literal(expected, { error: `Type the build number ${expected} to confirm` }) }).safeParse({
      confirm: form.get('confirm'),
    });
    if (!confirmed.success) return fromZod(confirmed.error);
    await declareEncryption(actor, {
      storeAppId: base.data.storeAppId,
      buildId: base.data.buildId,
      usesNonExemptEncryption: base.data.uses === 'true',
    });
    return done('Export compliance answer saved');
  } catch (e) {
    return fromStoreError(e);
  }
}

const addTesterSchema = z.object({
  storeAppId: id,
  groupId: id,
  email: z.string().trim().max(320).pipe(z.email('Enter a valid email address')),
  firstName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().max(100).optional(),
});

export async function addTesterAction(prev: ActionResult, form: FormData): Promise<ActionResult> {
  void prev;
  const actor = await requireUser();
  const parsed = addTesterSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await addTester(actor, parsed.data);
    return done(`${parsed.data.email} added to the group`);
  } catch (e) {
    return fromStoreError(e);
  }
}

const removeTesterSchema = z.object({ storeAppId: id, groupId: id, testerId: id, email: z.string().max(320).optional() });

export async function removeTesterAction(prev: ActionResult, form: FormData): Promise<ActionResult> {
  void prev;
  const actor = await requireUser();
  const parsed = removeTesterSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await removeTester(actor, parsed.data);
    return done('Tester removed from this group');
  } catch (e) {
    return fromStoreError(e);
  }
}
