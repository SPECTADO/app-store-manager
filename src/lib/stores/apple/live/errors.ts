import { z } from 'zod';
import { StoreError, type StoreErrorDetail, type StoreErrorKind } from '@/lib/stores/errors';
import type { HttpResponse } from '@/lib/stores/http';

/**
 * App Store Connect error mapping (store-adapter.md §3). Apple returns a JSON:API `ErrorResponse`:
 * `{ errors: [{ status, code, title, detail, source?: { pointer | parameter }, meta?: { associatedErrors } }] }`.
 * Classification order: code prefix first (STATE_ERROR → state_conflict, ENTITY_* → validation), then HTTP status.
 * Every error (incl. `meta.associatedErrors`) is kept verbatim in `details`; the UI adds hints by `pointer`.
 */

export const BETA_CONTRACT_HINT = 'Check agreements in App Store Connect or contact Apple Support';

const sourceSchema = z.object({ pointer: z.string().optional(), parameter: z.string().optional() });

const baseErrorSchema = z.object({
  status: z.string().optional(),
  code: z.string().optional(),
  title: z.string().optional(),
  detail: z.string().optional(),
  source: sourceSchema.nullish(),
});

const errorSchema = baseErrorSchema.extend({
  meta: z
    .object({ associatedErrors: z.record(z.string(), z.array(baseErrorSchema)).optional() })
    .nullish(),
});

const envelopeSchema = z.object({ errors: z.array(errorSchema).min(1) });

type AppleErrorEntry = z.infer<typeof baseErrorSchema>;

function toDetail(e: AppleErrorEntry): StoreErrorDetail {
  const d: StoreErrorDetail = { detail: e.detail ?? e.title ?? e.code ?? 'Unknown error' };
  if (e.code) d.code = e.code;
  if (e.title) d.title = e.title;
  const pointer = e.source?.pointer ?? e.source?.parameter;
  if (pointer) d.pointer = pointer;
  return d;
}

/** Parses the error envelope; every error first, then each associated error. Null for a non-JSON:API body. */
export function parseAppleErrors(json: unknown): StoreErrorDetail[] | null {
  const parsed = envelopeSchema.safeParse(json);
  if (!parsed.success) return null;
  const out: StoreErrorDetail[] = [];
  for (const e of parsed.data.errors) {
    out.push(toDetail(e));
    for (const list of Object.values(e.meta?.associatedErrors ?? {})) out.push(...list.map(toDetail));
  }
  return out;
}

/** store-adapter.md §3: Apple column. `code` is the first error's code. */
export function classifyAppleError(status: number, code: string | undefined): StoreErrorKind {
  if (code?.startsWith('STATE_ERROR')) return 'state_conflict';
  if (code?.startsWith('ENTITY_')) return 'validation';
  if (status === 401) return 'auth';
  if (status === 403) return 'permission';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status === 409) return 'state_conflict';
  if (status === 400 || status === 422) return 'validation';
  if (status >= 500) return 'transient';
  return 'unknown';
}

function bodyText(text: string): string {
  const t = text.trim().replace(/\s+/g, ' ');
  return t.length > 300 ? `${t.slice(0, 300)}…` : t;
}

/** Builds the `mapError` for httpRequest (stores/http.ts). */
export function mapAppleError(op: string): (res: HttpResponse) => StoreError {
  return (res) => {
    const parsed = parseAppleErrors(res.json);
    const details = parsed ?? [{ detail: bodyText(res.text) || `HTTP ${res.status}` }];
    const code = parsed?.[0]?.code;
    const kind = classifyAppleError(res.status, code);
    let message = details[0]?.detail ?? `HTTP ${res.status}`;
    if (details.some((d) => d.code?.includes('BETA_CONTRACT_MISSING'))) {
      message = `${message} ${BETA_CONTRACT_HINT}`;
      details.push({ title: 'Hint', detail: BETA_CONTRACT_HINT });
    }
    return new StoreError({ kind, store: 'apple', op, message, httpStatus: res.status, code, details });
  };
}

/** A 2xx body that does not have the documented shape. */
export function unexpectedResponse(op: string, issue: string): StoreError {
  const message = 'Unexpected response from App Store Connect';
  return new StoreError({ kind: 'unknown', store: 'apple', op, message, details: [{ detail: `${message}: ${issue}` }] });
}
