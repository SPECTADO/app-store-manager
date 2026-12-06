import { unstable_rethrow } from 'next/navigation';
import { z } from 'zod';
import { log } from '@/lib/log';
import { runtime } from '@/lib/runtime';
import { type StoreErrorDetail, type StoreErrorKind, isStoreError, storeErrorMessage } from '@/lib/stores/errors';

/** Server-action result (screens.md §2). Only `{kind, message}` and store details ever reach the client. */
export type ActionErrorKind = StoreErrorKind | 'guard' | 'internal';

export interface ActionError {
  kind: ActionErrorKind;
  message: string;
  code?: string;
  details?: string[];
  fieldErrors?: Record<string, string[]>;
}

/** One item of a batch action (design v2-rework §4.7): shown as a per-item result table. */
export interface ActionResultItem {
  label: string;
  /** 'ok' | 'refused' | 'error' | 'skipped' (BatchItemResult status) */
  status: string;
  message?: string;
}

export type ActionResult = { ok: true; message: string; items?: ActionResultItem[] } | { ok: false; error: ActionError };

/** Initial `useActionState` value. */
export const idleResult: ActionResult = { ok: true, message: '' };

/** An ok result; `items` (batch actions) is set only when given. */
export function okResult(message: string, items?: ActionResultItem[]): ActionResult {
  return items ? { ok: true, message, items } : { ok: true, message };
}

export function errorResult(kind: ActionErrorKind, message: string, extra: Omit<ActionError, 'kind' | 'message'> = {}): ActionResult {
  return { ok: false, error: { kind, message, ...extra } };
}

/**
 * A refused domain action (allowedActions / role / integrity rule). Thrown by services and guards, audited as
 * error kind `guard`, shown to the user verbatim.
 */
export class GuardError extends Error {
  readonly kind = 'guard' as const;
  constructor(message: string) {
    super(message);
    this.name = 'GuardError';
  }
}

export function isGuardError(e: unknown): e is GuardError {
  return e instanceof GuardError;
}

export function fromZod(error: z.ZodError): ActionResult {
  const flat = z.flattenError(error);
  const fieldErrors: Record<string, string[]> = {};
  for (const [key, messages] of Object.entries(flat.fieldErrors as Record<string, string[] | undefined>)) {
    if (messages?.length) fieldErrors[key] = messages;
  }
  const first = flat.formErrors[0] ?? Object.values(fieldErrors)[0]?.[0] ?? 'Invalid input';
  return errorResult('validation', first, { fieldErrors });
}

function detailStrings(details: StoreErrorDetail[]): string[] | undefined {
  const list = details.map((d) => d.detail).filter((d) => d.length > 0);
  return list.length ? list : undefined;
}

/**
 * Maps anything a service threw to an ActionResult. Next.js control-flow errors (redirect, notFound) are rethrown.
 * Unknown errors are logged and reduced to a generic message (no stack traces to the client).
 */
export function fromStoreError(e: unknown): ActionResult {
  unstable_rethrow(e);
  if (isStoreError(e)) {
    const json = e.toJSON();
    return errorResult(json.kind, storeErrorMessage(json), {
      ...(json.code ? { code: json.code } : {}),
      ...(detailStrings(json.details) ? { details: detailStrings(json.details) } : {}),
    });
  }
  if (isGuardError(e)) return errorResult('guard', e.message);
  if (e instanceof z.ZodError) return fromZod(e);
  // During a restore the old DB is read-only (docs/design/backup.md §4): the write was refused, not lost.
  if (runtime().backup.restoring) return errorResult('guard', 'A database restore is running. Try again in a minute.');
  log.error('action failed', { error: e });
  return errorResult('internal', 'Something went wrong. Check the server log.');
}
