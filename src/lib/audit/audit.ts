import { eq, and } from 'drizzle-orm';
import { auditLog } from '@/db/schema';
import { filterParams } from '@/lib/audit/params';
import { db } from '@/lib/db';
import type { Actor, AuditAction, AuditErrorKind, Store, SystemActor } from '@/lib/domain/types';
import { log, redact } from '@/lib/log';
import { isGuardError } from '@/lib/actions/result';
import { isStoreError, storeErrorMessage, type ProgressFn } from '@/lib/stores/errors';

/**
 * Audit log (security.md §8, db-schema.md §3): the row is inserted `pending` BEFORE the store call, `progress` is
 * persisted between steps, and the row is finalized exactly once (ok / error). Nothing else updates or deletes rows.
 */

/** The scheduler as an audit actor (stats.md §6): `userId null`, `userEmail 'system (scheduler)'`. */
export const SYSTEM_ACTOR: SystemActor = Object.freeze({ kind: 'system', id: null, email: 'system (scheduler)' });

export function isSystemActor(actor: Actor | SystemActor): actor is SystemActor {
  return 'kind' in actor && actor.kind === 'system';
}

export interface AuditStart {
  /** a signed-in user, or SYSTEM_ACTOR for a mutation the scheduler starts (ADR-0019) */
  actor: Actor | SystemActor;
  action: AuditAction;
  /** human-readable, e.g. "Acme Tickets · TestFlight 'Beta' ← 3.3.0 (415)"; tester emails go here */
  target: string;
  store?: Store | null;
  productId?: string | null;
  storeAppId?: string | null;
  storeAccountId?: string | null;
  /** filtered through the per-action allow-list (audit/params.ts), then redacted */
  params?: Record<string, unknown>;
}

export type AuditFinal =
  | { outcome: 'ok' }
  | { outcome: 'error'; errorKind: AuditErrorKind; errorCode?: string | null; errorMessage: string };

export const INTERRUPTED_MESSAGE = 'Process stopped during the store call: verify the state in the store';
const MAX_MESSAGE_BYTES = 4096;

function insertValues(start: AuditStart, at: number) {
  return {
    at: new Date(at),
    userId: start.actor.id,
    userEmail: start.actor.email,
    action: start.action,
    store: start.store ?? null,
    productId: start.productId ?? null,
    storeAppId: start.storeAppId ?? null,
    storeAccountId: start.storeAccountId ?? null,
    target: start.target,
    params: filterParams(start.action, start.params),
  };
}

/** Redacted and clipped to 4 KB. */
function safeMessage(message: string): string {
  const redacted = String(redact(message));
  return Buffer.byteLength(redacted, 'utf8') <= MAX_MESSAGE_BYTES ? redacted : `${redacted.slice(0, 1000)}…`;
}

/** Maps a thrown value to the final audit state; StoreError progress (partial multi-step work) is returned too. */
function describeError(e: unknown): { final: AuditFinal & { outcome: 'error' }; progress?: Record<string, unknown> } {
  if (isStoreError(e)) {
    const json = e.toJSON();
    const parts = [storeErrorMessage(json), ...json.details.map((d) => d.detail)];
    const message = [...new Set(parts.filter((p) => p.length > 0))].join(' | ');
    return {
      final: { outcome: 'error', errorKind: json.kind, errorCode: json.code ?? null, errorMessage: safeMessage(message) },
      ...(json.progress ? { progress: json.progress } : {}),
    };
  }
  if (isGuardError(e)) return { final: { outcome: 'error', errorKind: 'guard', errorMessage: safeMessage(e.message) } };
  const message = e instanceof Error ? e.message : 'Unexpected error';
  return { final: { outcome: 'error', errorKind: 'internal', errorMessage: safeMessage(message) } };
}

/**
 * Inserts a `pending` row, runs `fn(onProgress)`, finalizes the row as ok or error (StoreError → its kind,
 * GuardError → 'guard', anything else → 'internal') and rethrows the error. Returns fn's result.
 * If the pending row cannot be written, fn is NOT called: no irreversible call without a trace.
 */
export async function withAudit<T>(
  start: AuditStart,
  fn: (onProgress: ProgressFn) => Promise<T>,
  now: () => number = Date.now,
): Promise<T> {
  const startedAt = now();
  const id = db()
    .insert(auditLog)
    .values({ ...insertValues(start, startedAt), outcome: 'pending' })
    .returning({ id: auditLog.id })
    .get().id;

  const finalize = (patch: Partial<typeof auditLog.$inferInsert>) => {
    try {
      const finishedAt = now();
      db()
        .update(auditLog)
        .set({ ...patch, finishedAt: new Date(finishedAt), durationMs: Math.max(0, finishedAt - startedAt) })
        .where(and(eq(auditLog.id, id), eq(auditLog.outcome, 'pending')))
        .run();
    } catch (err) {
      log.error('audit finalize failed', { auditId: id, error: err });
    }
  };

  const onProgress: ProgressFn = (progress) => {
    try {
      db()
        .update(auditLog)
        .set({ progress: redact(progress) as Record<string, unknown> })
        .where(and(eq(auditLog.id, id), eq(auditLog.outcome, 'pending')))
        .run();
    } catch (err) {
      log.error('audit progress failed', { auditId: id, error: err });
    }
  };

  try {
    const result = await fn(onProgress);
    finalize({ outcome: 'ok' });
    return result;
  } catch (e) {
    // A malformed error (e.g. a StoreError with a kind outside the union) must not leave the row pending.
    let described: ReturnType<typeof describeError>;
    try {
      described = describeError(e);
    } catch {
      described = { final: { outcome: 'error', errorKind: 'internal', errorMessage: 'Unexpected error' } };
    }
    const { final, progress } = described;
    finalize({
      outcome: 'error',
      errorKind: final.errorKind,
      errorCode: final.errorCode ?? null,
      errorMessage: final.errorMessage,
      ...(progress ? { progress: redact(progress) as Record<string, unknown> } : {}),
    });
    throw e;
  }
}

/** Writes a single already-finished row (admin actions without a store call, guard refusals). Returns the row id. */
export function recordAudit(start: AuditStart, final: AuditFinal, now: () => number = Date.now): number {
  const at = now();
  const base = { ...insertValues(start, at), finishedAt: new Date(at), durationMs: 0 };
  const values =
    final.outcome === 'ok'
      ? { ...base, outcome: 'ok' as const }
      : {
          ...base,
          outcome: 'error' as const,
          errorKind: final.errorKind,
          errorCode: final.errorCode ?? null,
          errorMessage: safeMessage(final.errorMessage),
        };
  return db().insert(auditLog).values(values).returning({ id: auditLog.id }).get().id;
}

/** Boot: every row still `pending` becomes error kind `interrupted`; progress is kept. Returns the count. */
export function sweepInterrupted(now: () => number = Date.now): number {
  const at = now();
  return db()
    .update(auditLog)
    .set({
      outcome: 'error',
      errorKind: 'interrupted',
      errorMessage: INTERRUPTED_MESSAGE,
      finishedAt: new Date(at),
    })
    .where(eq(auditLog.outcome, 'pending'))
    .run().changes;
}
