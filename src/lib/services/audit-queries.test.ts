import { beforeEach, describe, expect, it } from 'vitest';
import { auditLog, products } from '@/db/schema';
import type { NewAuditRow } from '@/db/schema';
import type { AppDb } from '@/lib/db';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { AUDIT_PAGE_SIZE, POSSIBLY_INTERRUPTED_MS, auditDisplayState, auditFilterOptions, parseAuditFilter, queryAudit } from './audit-queries';

let database: AppDb;
const T0 = Date.parse('2026-10-12T10:00:00Z');

function row(over: Partial<NewAuditRow> = {}) {
  return database
    .insert(auditLog)
    .values({
      at: new Date(T0),
      userEmail: 'a@acme.example',
      action: 'user.invite',
      target: 't',
      outcome: 'ok',
      ...over,
    })
    .returning()
    .get();
}

beforeEach(() => {
  database = createTestDb();
});

describe('queryAudit', () => {
  it('returns newest first and paginates by id with ?before', () => {
    for (let i = 0; i < AUDIT_PAGE_SIZE + 5; i += 1) row({ target: `row ${i}` });
    const first = queryAudit({});
    expect(first.rows).toHaveLength(AUDIT_PAGE_SIZE);
    expect(first.rows[0]?.target).toBe(`row ${AUDIT_PAGE_SIZE + 4}`);
    expect(first.nextBefore).toBe(first.rows.at(-1)?.id);
    const second = queryAudit({ before: first.nextBefore ?? 0 });
    expect(second.rows).toHaveLength(5);
    expect(second.rows[0]?.target).toBe('row 4');
    expect(second.nextBefore).toBeNull();
    const ids = [...first.rows, ...second.rows].map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('has no next page at exactly one full page', () => {
    for (let i = 0; i < AUDIT_PAGE_SIZE; i += 1) row();
    expect(queryAudit({}).nextBefore).toBeNull();
  });

  it('filters by product, user, action prefix and outcome', () => {
    const admin = insertAdmin(database);
    const member = insertMember(database);
    const p = database.insert(products).values({ name: 'Tickets' }).returning().get();
    row({ userId: admin.id, action: 'apple.tf.build_add', productId: p.id, outcome: 'ok' });
    row({ userId: member.id, action: 'apple.release.submit', productId: p.id, outcome: 'error', errorKind: 'state_conflict' });
    row({ userId: member.id, action: 'google.release.submit', outcome: 'error', errorKind: 'interrupted' });
    row({ userId: member.id, action: 'google.track.promote', outcome: 'pending' });

    expect(queryAudit({ product: p.id }).rows).toHaveLength(2);
    expect(queryAudit({ user: member.id }).rows).toHaveLength(3);
    expect(queryAudit({ prefix: 'apple.tf.' }).rows.map((r) => r.action)).toEqual(['apple.tf.build_add']);
    expect(queryAudit({ prefix: 'google.release.' }).rows).toHaveLength(1);
    expect(queryAudit({ outcome: 'pending' }).rows).toHaveLength(1);
    expect(queryAudit({ outcome: 'error' }).rows.map((r) => r.errorKind)).toEqual(['state_conflict']);
    expect(queryAudit({ outcome: 'interrupted' }).rows.map((r) => r.action)).toEqual(['google.release.submit']);
    expect(queryAudit({ user: member.id, outcome: 'error', prefix: 'apple.release.' }).rows).toHaveLength(1);
  });

  it('lists filter options', () => {
    insertAdmin(database, { email: 'b@acme.example' });
    insertMember(database, { email: 'a@acme.example' });
    database.insert(products).values({ name: 'Zed' }).run();
    database.insert(products).values({ name: 'Alpha' }).run();
    const o = auditFilterOptions();
    expect(o.products.map((p) => p.name)).toEqual(['Alpha', 'Zed']);
    expect(o.users.map((u) => u.email)).toEqual(['a@acme.example', 'b@acme.example']);
  });
});

describe('parseAuditFilter', () => {
  it('keeps valid values and silently drops invalid ones', () => {
    expect(parseAuditFilter({ product: 'p1', prefix: 'apple.tf.', outcome: 'ok', before: '42' })).toEqual({
      product: 'p1',
      prefix: 'apple.tf.',
      outcome: 'ok',
      before: 42,
    });
    expect(parseAuditFilter({ prefix: "x%' OR 1=1", outcome: 'nope', before: '-3', user: '' })).toEqual({});
    expect(parseAuditFilter({ before: ['7', '8'], product: ['a', 'b'] })).toEqual({ before: 7, product: 'a' });
  });
});

describe('auditDisplayState', () => {
  const at = new Date(T0);
  it('marks swept rows interrupted and old pending rows possibly interrupted', () => {
    expect(auditDisplayState({ outcome: 'ok', errorKind: null, at }, T0)).toBe('ok');
    expect(auditDisplayState({ outcome: 'error', errorKind: 'auth', at }, T0)).toBe('error');
    expect(auditDisplayState({ outcome: 'error', errorKind: 'interrupted', at }, T0)).toBe('interrupted');
    expect(auditDisplayState({ outcome: 'pending', errorKind: null, at }, T0 + POSSIBLY_INTERRUPTED_MS)).toBe('pending');
    expect(auditDisplayState({ outcome: 'pending', errorKind: null, at }, T0 + POSSIBLY_INTERRUPTED_MS + 1)).toBe('possibly_interrupted');
  });
});
