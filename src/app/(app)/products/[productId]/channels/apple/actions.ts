'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { type ActionResult, GuardError, errorResult, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import {
  BUILD_NOT_FOUND,
  addTesters,
  declareEncryption,
  encryptionConfirmToken,
  removeBuildFromGroup,
  removeTester,
  sendBuildToGroup,
  setPublicLink,
  submitBetaReview,
} from '@/lib/services/testflight';
import { parseTesterLines } from './parse-testers';

/**
 * Apple channel actions (design v2-rework §4.5): every action of the old `apple/actions.ts` plus the public link.
 * Each: requireUser → zod → service (which re-reads the store and re-checks the guard) → revalidate.
 */

const id = z.string().min(1).max(200);
const buildGroup = z.object({ storeAppId: id, groupId: id, buildId: id });
/** `groupId`: the group page the form is on, so the service finds a build older than the newest 200 */
const buildOnly = z.object({ storeAppId: id, buildId: id, groupId: id.optional() });

function done(message: string): ActionResult {
  revalidatePath('/products/[productId]', 'layout');
  revalidatePath('/');
  return okResult(message);
}

export async function sendBuildToGroupAction(prev: ActionResult, form: FormData): Promise<ActionResult> {
  void prev;
  const actor = await requireUser();
  const parsed = buildGroup.safeParse(Object.fromEntries(form));
  if (!parsed.success) return fromZod(parsed.error);
  try {
    const out = await sendBuildToGroup(actor, parsed.data);
    return done(out.betaReview === 'submitted' ? 'Build sent to the group and submitted for Beta App Review' : 'Build added to the group');
  } catch (e) {
    revalidatePath('/products/[productId]', 'layout'); // a failed second step may have changed the group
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
  const base = z
    .object({ storeAppId: id, buildId: id, groupId: id.optional(), uses: z.enum(['true', 'false']) })
    .safeParse(Object.fromEntries(form));
  if (!base.success) return fromZod(base.error);
  try {
    const expected = await encryptionConfirmToken(base.data.storeAppId, base.data.buildId, base.data.groupId);
    if (expected === null) throw new GuardError(BUILD_NOT_FOUND);
    const confirmed = z.object({ confirm: z.literal(expected, { error: `Type the build number ${expected} to confirm` }) }).safeParse({
      confirm: form.get('confirm'),
    });
    if (!confirmed.success) return fromZod(confirmed.error);
    await declareEncryption(actor, {
      storeAppId: base.data.storeAppId,
      buildId: base.data.buildId,
      groupId: base.data.groupId,
      usesNonExemptEncryption: base.data.uses === 'true',
    });
    return done('Export compliance answer saved');
  } catch (e) {
    return fromStoreError(e);
  }
}

/** `s` without any run of trailing `ch` (a linear scan instead of a backtracking `/ch+$/` regex). */
function trimTrailing(s: string, ch: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === ch) end -= 1;
  return s.slice(0, end);
}

/**
 * Adds testers: the `testers` textarea (one per line, `email[, first[, last]]`); a bare `email` / `firstName` /
 * `lastName` form (the old single-tester form) is read as one line. One result row per email.
 */
export async function addTestersAction(prev: ActionResult, form: FormData): Promise<ActionResult> {
  void prev;
  const actor = await requireUser();
  const base = z.object({ storeAppId: id, groupId: id }).safeParse(Object.fromEntries(form));
  if (!base.success) return fromZod(base.error);
  const text = form.get('testers');
  const single = [form.get('email'), form.get('firstName'), form.get('lastName')].map((v) => (typeof v === 'string' ? v : ''));
  const parsed = parseTesterLines(typeof text === 'string' ? text : trimTrailing(single.join(','), ','));
  if (!parsed.ok) return errorResult('validation', parsed.message, { fieldErrors: { testers: [parsed.message] } });
  try {
    const results = await addTesters(actor, { ...base.data, testers: parsed.testers });
    revalidatePath('/products/[productId]', 'layout');
    const first = results[0];
    if (results.length === 1 && first && first.status !== 'ok') {
      if (first.status === 'error' && first.kind !== 'internal') return errorResult(first.kind, first.message);
      return errorResult(first.status === 'error' ? 'internal' : 'guard', first.message);
    }
    const items = results.map((r) => ({
      label: r.item.email,
      status: r.status,
      ...(r.status === 'ok' ? {} : { message: r.message }),
    }));
    const ok = results.filter((r) => r.status === 'ok').length;
    return okResult(
      ok === results.length
        ? `${ok === 1 ? parsed.testers[0]?.email : `${ok} testers`} added to the group`
        : `${ok} of ${results.length} testers added`,
      items,
    );
  } catch (e) {
    return fromStoreError(e);
  }
}

/** The audit row names the tester from the store's own list: no email is taken from the form. */
const removeTesterSchema = z.object({ storeAppId: id, groupId: id, testerId: id });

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

const linkBase = z.object({ storeAppId: id, groupId: id });
const linkOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('enable') }),
  z.object({ op: z.literal('disable') }),
  z.object({ op: z.literal('nolimit') }),
  z.object({
    op: z.literal('limit'),
    limit: z.coerce.number('Enter a number').int('The limit must be a whole number').min(1, 'The limit must be 1 to 10,000').max(10000, 'The limit must be 1 to 10,000'),
  }),
]);

/** Public link: `op` = enable | disable | limit (with `limit` 1..10000) | nolimit. */
export async function setPublicLinkAction(prev: ActionResult, form: FormData): Promise<ActionResult> {
  void prev;
  const actor = await requireUser();
  const raw = Object.fromEntries(form);
  const base = linkBase.safeParse(raw);
  if (!base.success) return fromZod(base.error);
  const parsed = linkOp.safeParse(raw);
  if (!parsed.success) return fromZod(parsed.error);
  const op = parsed.data;
  const patch =
    op.op === 'enable'
      ? { enabled: true }
      : op.op === 'disable'
        ? { enabled: false }
        : op.op === 'nolimit'
          ? { limitEnabled: false }
          : { limitEnabled: true, limit: op.limit };
  try {
    await setPublicLink(actor, { ...base.data, patch });
    return done(
      op.op === 'enable' ? 'Public link enabled' : op.op === 'disable' ? 'Public link disabled' : op.op === 'nolimit' ? 'Tester limit removed' : 'Tester limit saved',
    );
  } catch (e) {
    return fromStoreError(e);
  }
}
