import { z } from 'zod';
import {
  CHANGES_ALREADY_IN_REVIEW,
  IN_REVIEW_MESSAGE,
  StoreError,
  type StoreErrorDetail,
  type StoreErrorKind,
} from '@/lib/stores/errors';
import type { HttpResponse } from '@/lib/stores/http';

/**
 * Google error → StoreError (store-adapter.md §3; research "Gap fill: Play error reasons", section F).
 * Order: HTTP status + `error.status`, then `details[].reason` / `errors[].reason`, message text last.
 */

const envelopeSchema = z.object({
  error: z.object({
    code: z.number().optional(),
    message: z.string().optional(),
    status: z.string().optional(),
    errors: z
      .array(
        z.object({
          message: z.string().optional(),
          domain: z.string().optional(),
          reason: z.string().optional(),
          location: z.string().optional(),
        }),
      )
      .optional(),
    details: z.array(z.object({ reason: z.string().optional() })).optional(),
  }),
});

type GoogleErrorBody = z.infer<typeof envelopeSchema>['error'];

export interface GoogleErrorScope {
  /** the call addresses an existing edit (`…/edits/{editId}…`): 409 and stale-edit texts mean edit_invalid */
  editScoped?: boolean;
}

interface Classified {
  kind: StoreErrorKind;
  code?: string;
  message?: string;
}

const RATE_LIMIT_REASON = /rate_?limit|quota/i;
const RATE_LIMIT_TEXT = /rate.?limit|quota/i;
const STALE_EDIT_TEXT = /\bedit\b.*\b(not found|expired|deleted|no longer valid)\b/i;
const IN_REVIEW_TEXT = /already have changes in review/i;

function reasonsOf(body: GoogleErrorBody | null): string[] {
  if (!body) return [];
  const out = [...(body.details ?? []).map((d) => d.reason), ...(body.errors ?? []).map((e) => e.reason)];
  return out.filter((r): r is string => typeof r === 'string' && r !== '');
}

export function classifyGoogleError(status: number, body: GoogleErrorBody | null, scope: GoogleErrorScope = {}): Classified {
  const rpc = body?.status;
  const reasons = reasonsOf(body);
  const message = body?.message ?? '';
  const has = (r: string) => reasons.includes(r);
  const first = reasons[0] ?? rpc;

  if (status === 401 || rpc === 'UNAUTHENTICATED') return { kind: 'auth', code: first };
  if (
    status === 429 ||
    rpc === 'RESOURCE_EXHAUSTED' ||
    (status === 403 && (reasons.some((r) => RATE_LIMIT_REASON.test(r)) || RATE_LIMIT_TEXT.test(message)))
  ) {
    return { kind: 'rate_limited', code: first };
  }
  if (status === 403 || rpc === 'PERMISSION_DENIED') return { kind: 'permission', code: first };
  if (has('editNotFound')) return { kind: 'edit_invalid', code: 'editNotFound' };
  if (status === 404 || rpc === 'NOT_FOUND') return { kind: 'not_found', code: first };
  if (status === 409 || rpc === 'ABORTED' || rpc === 'ALREADY_EXISTS') {
    if (rpc === 'ALREADY_EXISTS') return { kind: 'state_conflict', code: first };
    return { kind: scope.editScoped ? 'edit_invalid' : 'state_conflict', code: first };
  }
  if (has(CHANGES_ALREADY_IN_REVIEW) || (rpc === 'FAILED_PRECONDITION' && IN_REVIEW_TEXT.test(message))) {
    return { kind: 'state_conflict', code: CHANGES_ALREADY_IN_REVIEW, message: IN_REVIEW_MESSAGE };
  }
  if (scope.editScoped && status === 400 && STALE_EDIT_TEXT.test(message)) return { kind: 'edit_invalid', code: first };
  if (rpc === 'FAILED_PRECONDITION') return { kind: 'state_conflict', code: first };
  if (status === 400 || rpc === 'INVALID_ARGUMENT') return { kind: 'validation', code: first };
  if (status >= 500 || rpc === 'UNAVAILABLE' || rpc === 'DEADLINE_EXCEEDED' || rpc === 'INTERNAL') {
    return { kind: 'transient', code: first };
  }
  return { kind: 'unknown', code: first };
}

function detailsOf(body: GoogleErrorBody | null, fallback: string): StoreErrorDetail[] {
  const errors = body?.errors ?? [];
  if (errors.length) {
    return errors.map((e) => {
      const d: StoreErrorDetail = { detail: e.message ?? body?.message ?? fallback };
      if (e.reason) d.code = e.reason;
      if (e.location) d.pointer = e.location;
      return d;
    });
  }
  const d: StoreErrorDetail = { detail: body?.message ?? fallback };
  const code = reasonsOf(body)[0] ?? body?.status;
  if (code) d.code = code;
  return [d];
}

export function parseGoogleErrorBody(json: unknown): GoogleErrorBody | null {
  const parsed = envelopeSchema.safeParse(json);
  return parsed.success ? parsed.data.error : null;
}

/** `mapError` for httpRequest: one per adapter method (op) and call scope. */
export function googleErrorMapper(op: string, scope: GoogleErrorScope = {}): (res: HttpResponse) => StoreError {
  return (res) => {
    const body = parseGoogleErrorBody(res.json);
    const c = classifyGoogleError(res.status, body, scope);
    const fallback = `Google Play returned HTTP ${res.status}`;
    return new StoreError({
      kind: c.kind,
      store: 'google',
      op,
      message: c.message ?? (body?.message || fallback),
      httpStatus: res.status,
      code: c.code,
      details: detailsOf(body, fallback),
    });
  };
}

// ── OAuth token errors (google-auth-library / gaxios) ─────────────────────────────────────────────────────────

const tokenErrorSchema = z.object({
  status: z.number().optional(),
  code: z.union([z.string(), z.number()]).optional(),
  message: z.string().optional(),
  response: z
    .object({
      status: z.number().optional(),
      data: z.unknown().optional(),
    })
    .optional(),
});

const oauthBodySchema = z.object({ error: z.string(), error_description: z.string().optional() });

const KEY_PROBLEM = /private key|pem|decoder|asn1|unsupported|bad base64|no start line/i;

/**
 * Library errors embed request details (the signed assertion), so only the OAuth `error` code, its description and
 * the HTTP status survive (security.md §8). The original error is never attached as `cause`.
 */
export function mapTokenError(op: string, e: unknown): StoreError {
  if (e instanceof StoreError) return e;
  const parsed = tokenErrorSchema.safeParse(e);
  const info = parsed.success ? parsed.data : {};
  const status = info.response?.status ?? info.status;
  const oauth = oauthBodySchema.safeParse(info.response?.data);
  const make = (kind: StoreErrorKind, code: string | undefined, detail: string) =>
    new StoreError({
      kind,
      store: 'google',
      op,
      message: detail,
      httpStatus: status,
      code,
      details: [code ? { code, detail } : { detail }],
    });

  if (oauth.success) {
    const detail = oauth.data.error_description ? `${oauth.data.error}: ${oauth.data.error_description}` : oauth.data.error;
    if (status === 429) return make('rate_limited', oauth.data.error, detail);
    if (status !== undefined && status >= 500) return make('transient', oauth.data.error, detail);
    return make('auth', oauth.data.error, detail);
  }
  if (status !== undefined) {
    if (status === 400 || status === 401) return make('auth', 'invalid_grant', `Token request rejected (HTTP ${status})`);
    if (status === 403) return make('permission', 'forbidden', 'Token request forbidden');
    if (status === 429) return make('rate_limited', undefined, 'Token endpoint rate limit');
    if (status >= 500) return make('transient', undefined, `Token endpoint unavailable (HTTP ${status})`);
    return make('unknown', undefined, `Token request failed (HTTP ${status})`);
  }
  const code = typeof info.code === 'string' ? info.code : undefined;
  if (code?.startsWith('ERR_OSSL') || KEY_PROBLEM.test(info.message ?? '')) {
    return make('auth', 'invalid_key', 'The service account private key cannot be used: replace the JSON key');
  }
  return make('transient', code, 'Could not reach the Google token endpoint');
}
