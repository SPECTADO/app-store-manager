import { beforeEach, describe, expect, it } from 'vitest';
import { auditLog, products } from '@/db/schema';
import type { NewAuditRow } from '@/db/schema';
import type { AppDb } from '@/lib/db';
import type { AuditAction } from '@/lib/domain/types';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import {
  ADMIN_ONLY_AUDIT_PREFIXES,
  AUDIT_ACTION_PREFIXES,
  AUDIT_PAGE_SIZE,
  POSSIBLY_INTERRUPTED_MS,
  auditDisplayState,
  auditFilterOptions,
  parseAuditFilter,
  queryAudit,
} from './audit-queries';

let database: AppDb;
const ADMIN = { role: 'admin' } as const;
const MEMBER = { role: 'member' } as const;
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
    const first = queryAudit({}, ADMIN);
    expect(first.rows).toHaveLength(AUDIT_PAGE_SIZE);
    expect(first.rows[0]?.target).toBe(`row ${AUDIT_PAGE_SIZE + 4}`);
    expect(first.nextBefore).toBe(first.rows.at(-1)?.id);
    const second = queryAudit({ before: first.nextBefore ?? 0 }, ADMIN);
    expect(second.rows).toHaveLength(5);
    expect(second.rows[0]?.target).toBe('row 4');
    expect(second.nextBefore).toBeNull();
    const ids = [...first.rows, ...second.rows].map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('has no next page at exactly one full page', () => {
    for (let i = 0; i < AUDIT_PAGE_SIZE; i += 1) row();
    expect(queryAudit({}, ADMIN).nextBefore).toBeNull();
  });

  it('filters by product, user, action prefix and outcome', () => {
    const admin = insertAdmin(database);
    const member = insertMember(database);
    const p = database.insert(products).values({ name: 'Tickets' }).returning().get();
    row({ userId: admin.id, action: 'apple.tf.build_add', productId: p.id, outcome: 'ok' });
    row({ userId: member.id, action: 'apple.release.submit', productId: p.id, outcome: 'error', errorKind: 'state_conflict' });
    row({ userId: member.id, action: 'google.release.submit', outcome: 'error', errorKind: 'interrupted' });
    row({ userId: member.id, action: 'google.track.promote', outcome: 'pending' });

    expect(queryAudit({ product: p.id }, ADMIN).rows).toHaveLength(2);
    expect(queryAudit({ user: member.id }, ADMIN).rows).toHaveLength(3);
    expect(queryAudit({ prefix: 'apple.tf.' }, ADMIN).rows.map((r) => r.action)).toEqual(['apple.tf.build_add']);
    expect(queryAudit({ prefix: 'google.release.' }, ADMIN).rows).toHaveLength(1);
    expect(queryAudit({ outcome: 'pending' }, ADMIN).rows).toHaveLength(1);
    expect(queryAudit({ outcome: 'error' }, ADMIN).rows.map((r) => r.errorKind)).toEqual(['state_conflict']);
    expect(queryAudit({ outcome: 'interrupted' }, ADMIN).rows.map((r) => r.action)).toEqual(['google.release.submit']);
    expect(queryAudit({ user: member.id, outcome: 'error', prefix: 'apple.release.' }, ADMIN).rows).toHaveLength(1);
  });

  it('lists filter options', () => {
    insertAdmin(database, { email: 'b@acme.example' });
    insertMember(database, { email: 'a@acme.example' });
    database.insert(products).values({ name: 'Zed' }).run();
    database.insert(products).values({ name: 'Alpha' }).run();
    const o = auditFilterOptions(ADMIN);
    expect(o.products.map((p) => p.name)).toEqual(['Alpha', 'Zed']);
    expect(o.users.map((u) => u.email)).toEqual(['a@acme.example', 'b@acme.example']);
  });
});

describe('store-user rows are admin-only (design v2-rework §6.2)', () => {
  const STORE_USER_ACTIONS = ['apple.user.invite', 'apple.user.remove', 'google.user.update', 'google.grant.set'] as const satisfies readonly AuditAction[];

  function seedMixed() {
    row({ action: 'apple.tf.tester_add', target: 'Tickets · tester bob@acme.example' });
    for (const action of STORE_USER_ACTIONS) row({ action, target: `Acme · ${action} erin@acme.example` });
    row({ action: 'google.link.set', target: "Tickets · Play 'alpha' join link" });
  }

  it('a member gets no apple.user.* / google.user.* / google.grant.* row; an admin gets them', () => {
    seedMixed();
    expect(queryAudit({}, MEMBER).rows.map((r) => r.action)).toEqual(['google.link.set', 'apple.tf.tester_add']);
    expect(queryAudit({}, ADMIN).rows).toHaveLength(STORE_USER_ACTIONS.length + 2);
  });

  it('a hand-typed admin-only prefix filter returns nothing for a member', () => {
    seedMixed();
    for (const prefix of ADMIN_ONLY_AUDIT_PREFIXES) {
      expect(queryAudit(parseAuditFilter({ prefix }), MEMBER).rows).toEqual([]);
      expect(queryAudit(parseAuditFilter({ prefix }), ADMIN).rows.length).toBeGreaterThan(0);
    }
  });

  it('pagination counts only visible rows for a member', () => {
    for (let i = 0; i < AUDIT_PAGE_SIZE; i += 1) row({ action: 'apple.tf.tester_add', target: `visible ${i}` });
    for (let i = 0; i < 5; i += 1) row({ action: 'apple.user.update', target: `hidden ${i}` });
    const member = queryAudit({}, MEMBER);
    expect(member.rows).toHaveLength(AUDIT_PAGE_SIZE);
    expect(member.nextBefore).toBeNull();
    expect(member.rows.every((r) => r.action === 'apple.tf.tester_add')).toBe(true);
    const admin = queryAudit({}, ADMIN);
    expect(admin.nextBefore).not.toBeNull();
    expect(admin.rows[0]?.action).toBe('apple.user.update');
  });

  it('filter options offer the admin-only prefixes to admins only', () => {
    expect(auditFilterOptions(ADMIN).prefixes).toEqual(AUDIT_ACTION_PREFIXES);
    const memberPrefixes = auditFilterOptions(MEMBER).prefixes;
    for (const p of ADMIN_ONLY_AUDIT_PREFIXES) expect(memberPrefixes).not.toContain(p);
    expect(memberPrefixes).toEqual(expect.arrayContaining(['apple.tf.', 'apple.build.', 'google.link.']));
    expect(memberPrefixes).toHaveLength(AUDIT_ACTION_PREFIXES.length - ADMIN_ONLY_AUDIT_PREFIXES.length);
  });

  it('every store-user AuditAction starts with an admin-only prefix', () => {
    const storeUserActions = [
      'apple.user.invite',
      'apple.user.update',
      'apple.user.remove',
      'apple.user.invitation_cancel',
      'google.user.invite',
      'google.user.update',
      'google.user.remove',
      'google.grant.set',
    ] as const satisfies readonly AuditAction[];
    for (const a of storeUserActions) expect(ADMIN_ONLY_AUDIT_PREFIXES.some((p) => a.startsWith(p))).toBe(true);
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
