import { and, desc, eq, like, lt, not, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { z } from 'zod';
import { auditLog, products, users } from '@/db/schema';
import type { AuditRow } from '@/db/schema';
import { db } from '@/lib/db';
import type { Role } from '@/lib/domain/types';

/** Read model of /audit (screens.md §3): newest first, keyset pagination on the id, four filters. */

export const AUDIT_PAGE_SIZE = 50;
export const POSSIBLY_INTERRUPTED_MS = 10 * 60_000;

/** Fixed list, so the prefix filter can never carry user text into the LIKE pattern. */
export const AUDIT_ACTION_PREFIXES = [
  'user.',
  'account.',
  'product.',
  'app.',
  'apple.tf.',
  'apple.release.',
  'google.track.',
  'google.release.',
  'apple.build.',
  'apple.user.',
  'google.user.',
  'google.grant.',
  'google.link.',
  'mock.',
] as const;
export type AuditActionPrefix = (typeof AUDIT_ACTION_PREFIXES)[number];

/**
 * Store-user rows (emails in `target`, roles in params) are visible to admins only (design v2-rework §6.2,
 * ADR-0025): for any other viewer they are excluded in SQL from the list, the pagination and the filter options.
 */
export const ADMIN_ONLY_AUDIT_PREFIXES = ['apple.user.', 'google.user.', 'google.grant.'] as const satisfies readonly AuditActionPrefix[];

/** Who reads the audit log; the role is read from the users row on every request (requireUser). */
export interface AuditViewer {
  role: Role;
}

const isAdminOnlyPrefix = (p: AuditActionPrefix): boolean => (ADMIN_ONLY_AUDIT_PREFIXES as readonly string[]).includes(p);

export const AUDIT_OUTCOME_FILTERS = ['pending', 'ok', 'error', 'interrupted'] as const;
export type AuditOutcomeFilter = (typeof AUDIT_OUTCOME_FILTERS)[number];

/** Parses `searchParams`: unknown or malformed values are dropped, never an error. */
export const auditFilterSchema = z.object({
  product: z.string().min(1).max(100).optional().catch(undefined),
  user: z.string().min(1).max(100).optional().catch(undefined),
  prefix: z.enum(AUDIT_ACTION_PREFIXES).optional().catch(undefined),
  outcome: z.enum(AUDIT_OUTCOME_FILTERS).optional().catch(undefined),
  before: z.coerce.number().int().positive().optional().catch(undefined),
});
export type AuditFilter = z.infer<typeof auditFilterSchema>;

export function parseAuditFilter(searchParams: Record<string, string | string[] | undefined>): AuditFilter {
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const pick = (k: string) => {
    const v = first(searchParams[k]);
    return v === '' ? undefined : v;
  };
  return auditFilterSchema.parse({
    product: pick('product'),
    user: pick('user'),
    prefix: pick('prefix'),
    outcome: pick('outcome'),
    before: pick('before'),
  });
}

export type AuditDisplayState = 'pending' | 'ok' | 'error' | 'interrupted' | 'possibly_interrupted';

/** `pending` rows older than 10 min read "possibly interrupted"; rows swept at boot read "interrupted". */
export function auditDisplayState(row: Pick<AuditRow, 'outcome' | 'errorKind' | 'at'>, now: number): AuditDisplayState {
  if (row.outcome === 'error' && row.errorKind === 'interrupted') return 'interrupted';
  if (row.outcome === 'pending' && now - row.at.getTime() > POSSIBLY_INTERRUPTED_MS) return 'possibly_interrupted';
  return row.outcome;
}

export interface AuditPage {
  rows: AuditRow[];
  /** id to pass as `before` for the next (older) page, or null on the last page */
  nextBefore: number | null;
}

function conditions(filter: AuditFilter, viewer: AuditViewer): SQL[] {
  const c: SQL[] = [];
  if (viewer.role !== 'admin') {
    const hidden = or(...ADMIN_ONLY_AUDIT_PREFIXES.map((p) => like(auditLog.action, `${p}%`)));
    if (hidden) c.push(not(hidden));
  }
  if (filter.product) c.push(eq(auditLog.productId, filter.product));
  if (filter.user) c.push(eq(auditLog.userId, filter.user));
  if (filter.prefix) c.push(like(auditLog.action, `${filter.prefix}%`));
  if (filter.outcome === 'interrupted') {
    c.push(eq(auditLog.outcome, 'error'), eq(auditLog.errorKind, 'interrupted'));
  } else if (filter.outcome === 'error') {
    c.push(eq(auditLog.outcome, 'error'), sql`coalesce(${auditLog.errorKind}, '') <> 'interrupted'`);
  } else if (filter.outcome) {
    c.push(eq(auditLog.outcome, filter.outcome));
  }
  if (filter.before) c.push(lt(auditLog.id, filter.before));
  return c;
}

export function queryAudit(filter: AuditFilter, viewer: AuditViewer, pageSize: number = AUDIT_PAGE_SIZE): AuditPage {
  const rows = db()
    .select()
    .from(auditLog)
    .where(and(...conditions(filter, viewer)))
    .orderBy(desc(auditLog.id))
    .limit(pageSize + 1)
    .all();
  const page = rows.slice(0, pageSize);
  const last = page.at(-1);
  return { rows: page, nextBefore: rows.length > pageSize && last ? last.id : null };
}

export interface AuditFilterOptions {
  products: { id: string; name: string }[];
  users: { id: string; email: string }[];
  /** the action prefixes the viewer may filter by (admin-only prefixes are not offered to members) */
  prefixes: readonly AuditActionPrefix[];
}

export function auditFilterOptions(viewer: AuditViewer): AuditFilterOptions {
  return {
    products: db().select({ id: products.id, name: products.name }).from(products).orderBy(products.name).all(),
    users: db().select({ id: users.id, email: users.email }).from(users).orderBy(users.email).all(),
    prefixes: viewer.role === 'admin' ? AUDIT_ACTION_PREFIXES : AUDIT_ACTION_PREFIXES.filter((p) => !isAdminOnlyPrefix(p)),
  };
}
