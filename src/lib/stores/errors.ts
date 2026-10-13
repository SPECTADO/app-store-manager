import { redact } from '@/lib/log';

/** store-adapter.md §3. Adapters throw only StoreError. */
export type StoreErrorKind =
  | 'auth'
  | 'permission'
  | 'not_found'
  | 'rate_limited'
  | 'state_conflict'
  | 'edit_invalid'
  | 'validation'
  | 'transient'
  | 'unknown';

export type StoreName = 'apple' | 'google';

export interface StoreErrorDetail {
  code?: string;
  title?: string;
  detail: string;
  pointer?: string;
}

/** Safe for the DB (snapshots.error, audit) and the UI: no request bodies, no tokens. */
export interface StoreErrorJson {
  kind: StoreErrorKind;
  store: StoreName;
  op: string;
  message: string;
  httpStatus?: number;
  code?: string;
  details: StoreErrorDetail[];
  retryAfterMs?: number;
  progress?: Record<string, unknown>;
}

/** Progress callback of multi-step adapter methods; `withAudit` persists each report before the next call. */
export type ProgressFn = (progress: Record<string, unknown>) => void | Promise<void>;

export interface StoreErrorInit {
  kind: StoreErrorKind;
  store: StoreName;
  op: string;
  message?: string;
  httpStatus?: number;
  code?: string;
  details?: StoreErrorDetail[];
  retryAfterMs?: number;
  progress?: Record<string, unknown>;
  cause?: unknown;
}

const MAX_JSON_BYTES = 4096;

export class StoreError extends Error {
  readonly kind: StoreErrorKind;
  readonly store: StoreName;
  readonly op: string;
  readonly httpStatus?: number;
  readonly code?: string;
  readonly details: StoreErrorDetail[];
  readonly retryAfterMs?: number;
  progress?: Record<string, unknown>;

  constructor(init: StoreErrorInit) {
    super(init.message ?? init.details?.[0]?.detail ?? `${init.store} ${init.op}: ${init.kind}`, {
      cause: init.cause,
    });
    this.name = 'StoreError';
    this.kind = init.kind;
    this.store = init.store;
    this.op = init.op;
    this.httpStatus = init.httpStatus;
    this.code = init.code;
    this.details = init.details ?? [];
    this.retryAfterMs = init.retryAfterMs;
    this.progress = init.progress;
  }

  get retryable(): boolean {
    return this.kind === 'rate_limited' || this.kind === 'transient';
  }

  toJSON(): StoreErrorJson {
    const json: StoreErrorJson = {
      kind: this.kind,
      store: this.store,
      op: this.op,
      message: this.message,
      details: this.details,
    };
    if (this.httpStatus !== undefined) json.httpStatus = this.httpStatus;
    if (this.code !== undefined) json.code = this.code;
    if (this.retryAfterMs !== undefined) json.retryAfterMs = this.retryAfterMs;
    if (this.progress !== undefined) json.progress = this.progress;
    return truncateJson(redact(json) as StoreErrorJson);
  }

  static fromJSON(json: StoreErrorJson): StoreError {
    return new StoreError(json);
  }
}

export function isStoreError(e: unknown): e is StoreError {
  return e instanceof StoreError;
}

/** Shrinks detail strings until the serialized error fits in 4 KB (security.md §8). */
function truncateJson(json: StoreErrorJson): StoreErrorJson {
  const size = () => Buffer.byteLength(JSON.stringify(json), 'utf8');
  if (size() <= MAX_JSON_BYTES) return json;
  json.message = clip(json.message, 500);
  json.details = json.details.slice(0, 10).map((d) => ({ ...d, detail: clip(d.detail, 300) }));
  if (size() > MAX_JSON_BYTES) json.details = json.details.slice(0, 2);
  if (size() > MAX_JSON_BYTES) delete json.progress;
  return json;
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

export const CHANGES_ALREADY_IN_REVIEW = 'CHANGES_ALREADY_IN_REVIEW';
export const IN_REVIEW_MESSAGE = 'Changes already in review: wait, or cancel the review in Play Console';

/** User-facing message per kind (store-adapter.md §3 table). Store details are shown verbatim next to it. */
export function storeErrorMessage(e: Pick<StoreErrorJson, 'kind' | 'store' | 'code' | 'details' | 'message'>): string {
  switch (e.kind) {
    case 'auth':
      return 'Credentials rejected: replace the key';
    case 'permission':
      return e.store === 'apple'
        ? 'Key revoked or role too low (needs App Manager)'
        : 'No permission, app not shared, API disabled, or invite still propagating';
    case 'not_found':
      return 'Not found in store';
    case 'rate_limited':
      return 'Store rate limit: try later';
    case 'state_conflict':
      if (e.code === CHANGES_ALREADY_IN_REVIEW) return IN_REVIEW_MESSAGE;
      return firstDetail(e) ?? 'The store refused the change in its current state';
    case 'edit_invalid':
      return 'The Play edit was invalidated by another change: retry';
    case 'validation':
      return firstDetail(e) ?? 'The store rejected the input';
    case 'transient':
      return 'Store unavailable: retry';
    case 'unknown':
      return e.message;
  }
}

function firstDetail(e: Pick<StoreErrorJson, 'details' | 'message'>): string | undefined {
  return e.details[0]?.detail ?? (e.message || undefined);
}
