import { count } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { products, storeAccounts, users } from '@/db/schema';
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
const { addTesterAction, addBuildToGroupAction } = await import('@/app/(app)/products/[productId]/apple/actions');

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
    const ok = await addBuildToGroupAction(idleResult, formOf({ storeAppId, buildId: 'b-t-420', groupId: FIXTURE_IDS.appleGroups.ticketsQa }));
    expect(ok).toMatchObject({ ok: true });
    const refused = await addTesterAction(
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
