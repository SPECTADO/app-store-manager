import { count } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { products, storeAccounts, users } from '@/db/schema';
import { ADMIN_ONLY_AUDIT_PREFIXES, auditFilterOptions, queryAudit } from '@/lib/services/audit-queries';
import { idleResult } from '@/lib/actions/result';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import type { Actor } from '@/lib/domain/types';
import { mockAppleCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { insertAdmin, insertMember } from '@/test/actors';
import { type Accounts, type Flow, type LinkedProduct, auditSince, connectAccounts, formOf, linkProduct, redirectOf, startFlow } from './support';

// Flow 9 (testing.md §5): members cannot reach admin actions; audit rows carry user, target, outcome and error.
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined), set: vi.fn() }),
  headers: async () => new Headers(),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const accountActions = await import('@/app/(app)/admin/accounts/actions');
const productActions = await import('@/app/(app)/products/actions');
const userActions = await import('@/app/(app)/admin/users/actions');
const { mockAdvanceReviewAction } = await import('@/app/(app)/health/actions');
const { refreshAppAction } = await import('@/app/(app)/products/[productId]/actions');
const { addTestersAction, sendBuildToGroupAction, setPublicLinkAction } = await import('@/app/(app)/products/[productId]/channels/apple/actions');
const { setPlayJoinLinkAction } = await import('@/app/(app)/products/[productId]/channels/google/actions');
const { expireBuildsAction } = await import('@/app/(app)/products/[productId]/builds/apple/actions');
const storeUserActions = await import('@/app/(app)/admin/accounts/[accountId]/users/actions');

let flow: Flow;
let admin: Actor;
let member: Actor;
let accounts: Accounts;
let tickets: LinkedProduct;

beforeEach(async () => {
  jar.clear();
  flow = startFlow();
  admin = insertAdmin(flow.database, { email: 'admin@acme.example' });
  member = insertMember(flow.database, { email: 'member@acme.example' });
  accounts = await connectAccounts(admin);
  tickets = await linkProduct(admin, accounts, 'Tickets', { apple: FIXTURE_IDS.apple.tickets });
});

const signInAs = (actor: Actor) => {
  const { token } = createSession(actor.id);
  jar.set(sessionCookieName(), token);
  return token;
};
const tableCounts = () => ({
  accounts: flow.database.select({ n: count() }).from(storeAccounts).get()?.n,
  products: flow.database.select({ n: count() }).from(products).get()?.n,
  users: flow.database.select({ n: count() }).from(users).get()?.n,
});

describe('flow 9: roles and audit', () => {
  it('a member is redirected from every admin action, before any write or audit row', async () => {
    signInAs(member);
    const before = { counts: tableCounts(), audit: auditSince(flow.database, 0).length };
    const apple = mockAppleCredentials();
    const attempts: Promise<unknown>[] = [
      accountActions.createAppleAccountAction(idleResult, formOf({ label: 'x', issuerId: apple.issuerId, keyId: 'MOCK000002', p8: apple.p8 })),
      accountActions.renameAccountAction(idleResult, formOf({ accountId: accounts.apple, label: 'renamed' })),
      accountActions.deleteAccountAction(idleResult, formOf({ accountId: accounts.apple, confirm: 'Acme Apple team' })),
      accountActions.mockCredentialsAction(),
      productActions.createProductAction(idleResult, formOf({ name: 'Sneaky' })),
      productActions.linkAppleAppAction(idleResult, formOf({ productId: tickets.productId, accountId: accounts.apple, appId: FIXTURE_IDS.apple.kiosk })),
      productActions.deleteProductAction(idleResult, formOf({ productId: tickets.productId, confirm: 'Tickets' })),
      userActions.inviteUserAction(idleResult, formOf({ email: 'new@acme.example', role: 'admin' })),
      userActions.changeRoleAction(idleResult, formOf({ userId: member.id, role: 'admin' })),
      mockAdvanceReviewAction(idleResult, formOf({ storeAppId: tickets.apple?.id ?? '' })),
      // v2 rework: expire builds, every store-user action, the stored Play join link and the Developer ID are admin only
      expireBuildsAction(idleResult, formOf({ storeAppId: tickets.apple?.id ?? '', buildIds: 'b-t-415', confirm: 'expire 1' })),
      storeUserActions.inviteAppleUserAction(idleResult, formOf({ accountId: accounts.apple, email: 'x@acme.example', firstName: 'X', lastName: 'Y', roles: 'DEVELOPER' })),
      storeUserActions.updateAppleUserAction(idleResult, formOf({ accountId: accounts.apple, userId: 'u1', roles: 'ADMIN' })),
      storeUserActions.removeAppleUserAction(idleResult, formOf({ accountId: accounts.apple, userId: 'u1', confirm: 'x' })),
      storeUserActions.cancelAppleInvitationAction(idleResult, formOf({ accountId: accounts.apple, invitationId: 'i1' })),
      storeUserActions.invitePlayUserAction(idleResult, formOf({ accountId: accounts.google, email: 'x@acme.example' })),
      storeUserActions.updatePlayUserAction(idleResult, formOf({ accountId: accounts.google, email: 'x@acme.example', permissions: 'CAN_VIEW_FINANCIAL_DATA_GLOBAL' })),
      storeUserActions.removePlayUserAction(idleResult, formOf({ accountId: accounts.google, email: 'x@acme.example', confirm: 'x@acme.example' })),
      storeUserActions.setPlayGrantAction(idleResult, formOf({ accountId: accounts.google, email: 'x@acme.example', packageName: 'com.acme.x', remove: '1' })),
      setPlayJoinLinkAction(idleResult, formOf({ storeAppId: tickets.apple?.id ?? '', track: 'beta', url: 'https://play.google.com/apps/testing/com.acme' })),
      accountActions.setDeveloperIdAction(idleResult, formOf({ accountId: accounts.google, developerId: '1234567890123456789' })),
    ];
    for (const attempt of attempts) expect(await redirectOf(attempt)).toBe('/?denied=admin');
    expect(tableCounts()).toEqual(before.counts);
    expect(auditSince(flow.database, 0)).toHaveLength(before.audit);
  });

  it('anonymous callers are sent to /login; a member operates apps and every outcome is audited with user and target', async () => {
    expect(await redirectOf(refreshAppAction(idleResult, formOf({ storeAppId: tickets.apple?.id ?? '' })))).toBe('/login');

    signInAs(member);
    const since = auditSince(flow.database, 0).length;
    expect(await refreshAppAction(idleResult, formOf({ storeAppId: tickets.apple?.id ?? '' }))).toMatchObject({ ok: true });

    const storeAppId = tickets.apple?.id ?? '';
    const ok = await sendBuildToGroupAction(idleResult, formOf({ storeAppId, buildId: 'b-t-420', groupId: FIXTURE_IDS.appleGroups.ticketsQa }));
    expect(ok).toMatchObject({ ok: true });
    const refused = await addTestersAction(
      idleResult,
      formOf({ storeAppId, groupId: FIXTURE_IDS.appleGroups.ticketsQa, email: 'stranger@example.com' }),
    );
    expect(refused).toMatchObject({ ok: false, error: { kind: 'guard' } });

    const rows = auditSince(flow.database, since); // refresh is read-only and not audited
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      userId: member.id,
      userEmail: 'member@acme.example',
      action: 'apple.tf.build_add',
      store: 'apple',
      productId: tickets.productId,
      storeAppId,
      target: "Tickets · TestFlight 'QA' ← 3.3.1 (420)",
      outcome: 'ok',
      errorKind: null,
    });
    expect(rows[0]?.finishedAt).toBeInstanceOf(Date);
    expect(rows[1]).toMatchObject({
      userId: member.id,
      action: 'apple.tf.tester_add',
      target: expect.stringContaining('stranger@example.com'),
      outcome: 'error',
      errorKind: 'guard',
      errorMessage: expect.stringContaining('Not an App Store Connect user'),
    });
  });

  it('a member may add testers and set the public link (members operate channels)', async () => {
    signInAs(member);
    const storeAppId = tickets.apple?.id ?? '';
    const group = FIXTURE_IDS.appleGroups.ticketsPublic;
    const added = await addTestersAction(idleResult, formOf({ storeAppId, groupId: group, testers: 'new.tester@example.com, New, Tester' }));
    expect(added).toMatchObject({ ok: true });
    const link = await setPublicLinkAction(idleResult, formOf({ storeAppId, groupId: group, op: 'limit', limit: '50' }));
    expect(link).toMatchObject({ ok: true });
    const rows = auditSince(flow.database, 0).filter((r) => r.action === 'apple.tf.tester_add' || r.action === 'apple.tf.public_link_set');
    expect(rows.map((r) => [r.action, r.outcome, r.userId])).toEqual([
      ['apple.tf.tester_add', 'ok', member.id],
      ['apple.tf.public_link_set', 'ok', member.id],
    ]);
  });

  it('after an admin store-user action a member’s audit list and filter options contain no store-user row', async () => {
    signInAs(admin);
    const invited = await storeUserActions.inviteAppleUserAction(
      idleResult,
      formOf({ accountId: accounts.apple, email: 'new.dev@acme.example', firstName: 'New', lastName: 'Dev', roles: 'DEVELOPER', allAppsVisible: 'on' }),
    );
    expect(invited).toMatchObject({ ok: true });

    const userRows = (viewer: Actor) =>
      queryAudit({}, viewer).rows.filter((r) => ADMIN_ONLY_AUDIT_PREFIXES.some((p) => r.action.startsWith(p)));
    expect(userRows(admin).map((r) => r.action)).toEqual(['apple.user.invite']);
    expect(userRows(member)).toEqual([]);
    // the member still sees the other rows, but is not offered the admin-only prefixes, and a forced prefix finds nothing
    expect(queryAudit({}, member).rows.length).toBeGreaterThan(0);
    expect(queryAudit({ prefix: 'apple.user.' }, member).rows).toEqual([]);
    const options = auditFilterOptions(member);
    expect(options.prefixes.filter((p) => ADMIN_ONLY_AUDIT_PREFIXES.some((a) => a === p))).toEqual([]);
    expect(auditFilterOptions(admin).prefixes).toEqual(expect.arrayContaining([...ADMIN_ONLY_AUDIT_PREFIXES]));
    // no personal data leaks through the params either
    expect(JSON.stringify(userRows(admin).map((r) => r.params))).not.toContain('@');
  });

  it('a role change revokes the user’s sessions and applies on the next request', async () => {
    const memberToken = signInAs(member);
    signInAs(admin);
    expect(await userActions.changeRoleAction(idleResult, formOf({ userId: member.id, role: 'admin' }))).toMatchObject({ ok: true });

    // the old member session is gone: back to the login page
    jar.set(sessionCookieName(), memberToken);
    expect(await redirectOf(productActions.createProductAction(idleResult, formOf({ name: 'Mine' })))).toBe('/login');
    // a fresh session carries the new role
    signInAs(member);
    expect(await redirectOf(productActions.createProductAction(idleResult, formOf({ name: 'Mine' })))).toMatch(/^\/products\/.+\/settings$/);
    expect(auditSince(flow.database, 0).filter((r) => r.action === 'user.role_change')).toMatchObject([
      { userId: admin.id, target: 'member@acme.example', outcome: 'ok', params: { from: 'member', to: 'admin' } },
    ]);
  });
});
