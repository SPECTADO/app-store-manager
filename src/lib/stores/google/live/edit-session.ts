import { z } from 'zod';
import { log } from '@/lib/log';
import { StoreError, isStoreError } from '@/lib/stores/errors';
import { withEditLock } from '@/lib/stores/google/edit-lock';
import { type PlayClient, type PlayRequest, seg } from './client';

/**
 * E{…} of store-adapter.md §2.1: takes the per-store-account edit lock, inserts an edit, runs `fn`, and in
 * `finally` deletes the edit unless it was committed (a 404 on delete is ignored). The lock is released after the
 * delete, also when `fn` throws. Every commit is sent with changesInReviewBehavior=ERROR_IF_IN_REVIEW (ADR-0013).
 */

export const COMMIT_QUERY = { changesInReviewBehavior: 'ERROR_IF_IN_REVIEW' } as const;

export interface EditSessionOptions {
  client: PlayClient;
  /** edit-lock key: the store account id */
  accountId: string;
  pkg: string;
  /** adapter method name (StoreError.op) */
  op: string;
  /** edit-lock acquire timeout (default 60 s) */
  lockTimeoutMs?: number;
}

export interface EditHandle {
  readonly id: string;
  /** GET `applications/{pkg}/edits/{editId}/{suffix}` */
  get(suffix: string, suffixTemplate: string): Promise<unknown>;
  /** PUT `applications/{pkg}/edits/{editId}/{suffix}` */
  put(suffix: string, suffixTemplate: string, body: unknown): Promise<unknown>;
  /** POST `…/edits/{editId}:validate` */
  validate(): Promise<void>;
  /** POST `…/edits/{editId}:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW`; the edit is then not deleted */
  commit(): Promise<void>;
}

const appEditSchema = z.object({ id: z.string().min(1), expiryTimeSeconds: z.string().optional() });

function unexpected(op: string, what: string): StoreError {
  const detail = `Unexpected response from Google Play (${what})`;
  return new StoreError({ kind: 'unknown', store: 'google', op, message: detail, details: [{ detail }] });
}

export async function editSession<T>(o: EditSessionOptions, fn: (edit: EditHandle) => Promise<T>): Promise<T> {
  return withEditLock(o.accountId, () => runEdit(o, fn), { op: o.op, timeoutMs: o.lockTimeoutMs });
}

async function runEdit<T>(o: EditSessionOptions, fn: (edit: EditHandle) => Promise<T>): Promise<T> {
  const { client, op } = o;
  const appPath = `applications/${seg(o.pkg)}/edits`;
  const appTemplate = 'applications/{pkg}/edits';

  const inserted = appEditSchema.safeParse(
    await client.request(op, { method: 'POST', path: appPath, pathTemplate: appTemplate }),
  );
  if (!inserted.success) throw unexpected(op, 'edits.insert');
  const id = inserted.data.id;
  const editPath = `${appPath}/${seg(id)}`;
  const editTemplate = `${appTemplate}/{editId}`;
  let committed = false;

  const call = (req: Omit<PlayRequest, 'editScoped'>) => client.request(op, { ...req, editScoped: true });
  const edit: EditHandle = {
    id,
    get: (suffix, suffixTemplate) =>
      call({ method: 'GET', path: `${editPath}/${suffix}`, pathTemplate: `${editTemplate}/${suffixTemplate}` }),
    put: (suffix, suffixTemplate, body) =>
      call({ method: 'PUT', path: `${editPath}/${suffix}`, pathTemplate: `${editTemplate}/${suffixTemplate}`, body }),
    async validate() {
      await call({ method: 'POST', path: `${editPath}:validate`, pathTemplate: `${editTemplate}:validate` });
    },
    async commit() {
      await call({ method: 'POST', path: `${editPath}:commit`, pathTemplate: `${editTemplate}:commit`, query: { ...COMMIT_QUERY } });
      committed = true;
    },
  };

  try {
    return await fn(edit);
  } finally {
    if (!committed) await deleteEdit(client, op, editPath, editTemplate);
  }
}

/** Best effort: a stale or already-gone edit (404) is fine; other failures are logged and never mask fn's outcome. */
async function deleteEdit(client: PlayClient, op: string, path: string, pathTemplate: string): Promise<void> {
  try {
    await client.request(op, { method: 'DELETE', path, pathTemplate, editScoped: true });
  } catch (e) {
    if (isStoreError(e) && (e.httpStatus === 404 || e.kind === 'edit_invalid' || e.kind === 'not_found')) return;
    log.warn('play edit delete failed', {
      op,
      kind: isStoreError(e) ? e.kind : 'unknown',
      status: isStoreError(e) ? e.httpStatus : undefined,
    });
  }
}
