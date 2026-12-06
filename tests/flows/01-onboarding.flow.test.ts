import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { idleResult } from '@/lib/actions/result';
import { sessionCookieName } from '@/lib/auth/session';
import { bootstrapAdmin } from '@/lib/auth/bootstrap';
import type { DashboardCell } from '@/lib/domain/dashboard';
import type { ChannelState } from '@/lib/domain/types';
import { getDashboard } from '@/lib/services/queries';
import { mockAppleCredentials, mockGoogleCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { runAll } from '@/lib/sync/run-all';
import { type Flow, auditRows, formOf, redirectOf, startFlow } from './support';

// Flow 1 (testing.md §5): bootstrap admin → sign in → accounts → products → link apps → runAll → dashboard.
// Driven through the real server actions, with the request cookies and headers of next/headers faked.
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    set: (name: string, value: string) => void (value ? jar.set(name, value) : jar.delete(name)),
  }),
  headers: async () => new Headers({ 'user-agent': 'flow-test' }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const { loginAction } = await import('@/app/(public)/login/actions');
const { createAppleAccountAction, createGoogleAccountAction } = await import('@/app/(app)/admin/accounts/actions');
const { createProductAction, linkAppleAppAction, linkGoogleAppAction } = await import('@/app/(app)/products/actions');

const ADMIN_EMAIL = 'owner@acme.example';
const ADMIN_PASSWORD = 'correct horse battery';

let flow: Flow;

beforeEach(() => {
  jar.clear();
  process.env.BOOTSTRAP_ADMIN_EMAIL = ADMIN_EMAIL;
  process.env.BOOTSTRAP_ADMIN_PASSWORD = ADMIN_PASSWORD;
  flow = startFlow(); // resets the runtime, so env() re-reads the bootstrap variables
});

afterEach(() => {
  delete process.env.BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.BOOTSTRAP_ADMIN_PASSWORD;
});

const idFrom = (path: string, prefix: string) => path.slice(prefix.length).split('/')[0] ?? '';

describe('flow 1: onboarding to a populated dashboard', () => {
  it('bootstrap admin signs in, connects both stores, links five products and sees every bucket', async () => {
    expect(await bootstrapAdmin()).toBe('created');
    expect(await bootstrapAdmin()).toBe('users_exist');

    // wrong password: one generic error, no cookie
    const bad = await loginAction(idleResult, formOf({ email: ADMIN_EMAIL, password: 'wrong password!!' }));
    expect(bad).toEqual({ ok: false, error: { kind: 'guard', message: 'Invalid email or password' } });
    expect(jar.size).toBe(0);

    // sign in → session cookie + redirect to the safe `next`
    expect(await redirectOf(loginAction(idleResult, formOf({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD, next: '/audit' })))).toBe(
      '/audit',
    );
    expect(jar.get(sessionCookieName())).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // store accounts from throwaway mock credentials (the "Fill with mock credentials" button)
    const apple = mockAppleCredentials();
    const applePath = await redirectOf(
      createAppleAccountAction(idleResult, formOf({ label: 'Acme Apple', issuerId: apple.issuerId, keyId: apple.keyId, p8: apple.p8 })),
    );
    expect(applePath).toMatch(/^\/admin\/accounts\/[\w-]+$/);
    const google = mockGoogleCredentials();
    const googlePath = await redirectOf(
      createGoogleAccountAction(idleResult, formOf({ label: 'Acme Play', secret: google.serviceAccountJson })),
    );
    const appleAccountId = idFrom(applePath, '/admin/accounts/');
    const googleAccountId = idFrom(googlePath, '/admin/accounts/');

    // products, each with zero or one app per store
    const plan: { name: string; apple?: string; google?: string }[] = [
      { name: 'Tickets', apple: FIXTURE_IDS.apple.tickets, google: FIXTURE_IDS.google.tickets },
      { name: 'Scanner', apple: FIXTURE_IDS.apple.scanner, google: FIXTURE_IDS.google.scanner },
      { name: 'Wallet', apple: FIXTURE_IDS.apple.wallet, google: FIXTURE_IDS.google.wallet },
      { name: 'Promo', apple: FIXTURE_IDS.apple.promo },
      { name: 'Kiosk', apple: FIXTURE_IDS.apple.kiosk, google: FIXTURE_IDS.google.kiosk },
    ];
    for (const p of plan) {
      const productPath = await redirectOf(createProductAction(idleResult, formOf({ name: p.name })));
      expect(productPath).toMatch(/^\/products\/[\w-]+\/settings$/);
      const productId = idFrom(productPath, '/products/');
      if (p.apple) {
        const r = await linkAppleAppAction(idleResult, formOf({ productId, accountId: appleAccountId, appId: p.apple }));
        expect(r).toMatchObject({ ok: true });
      }
      if (p.google) {
        const r = await linkGoogleAppAction(
          idleResult,
          formOf({ productId, accountId: googleAccountId, packageName: p.google, label: p.name }),
        );
        expect(r).toMatchObject({ ok: true });
      }
    }
    // a second Google app on the same product is refused
    const tickets = getDashboard(flow.clock.now()).find((r) => r.name === 'Tickets');
    const dup = await linkGoogleAppAction(
      idleResult,
      formOf({ productId: tickets?.productId ?? '', accountId: googleAccountId, packageName: FIXTURE_IDS.google.wallet, label: 'x' }),
    );
    expect(dup).toMatchObject({ ok: false, error: { kind: 'guard' } });

    // the scheduled cycle syncs every linked app
    expect(await runAll({ jitterMs: 0 })).toEqual({ ok: 9, error: 0, deferred: 0 });

    const rows = getDashboard(Date.now());
    expect(rows.map((r) => r.name)).toHaveLength(5);
    // attention first, then by name
    for (let i = 1; i < rows.length; i++) {
      const [a, b] = [rows[i - 1], rows[i]];
      if (!a || !b) continue;
      expect(a.attention > b.attention || (a.attention === b.attention && a.name.localeCompare(b.name) <= 0)).toBe(true);
    }
    const cells = rows.flatMap((r) => [r.apple, r.google]).filter((c) => c !== null);
    expect(cells).toHaveLength(9);
    expect(cells.every((c) => c.freshness.kind === 'fresh')).toBe(true);

    // the channel rows carry every state of the vocabulary the seed produces (design v2-rework §3.3)
    const seen = new Set<ChannelState>();
    for (const c of cells) for (const ch of c.channels) seen.add(ch.state);
    expect([...seen].sort()).toEqual(['available', 'empty', 'halted', 'in_review', 'rejected', 'rolling_out'].sort());
    // attention buckets still come from the entries
    expect(cells.some((c) => c.needsAction.length > 0)).toBe(true);
    expect(cells.some((c) => c.rejected.length > 0)).toBe(true);

    const ticketsRow = rows.find((r) => r.name === 'Tickets');
    const channel = (cell: DashboardCell | null | undefined, key: string) => cell?.channels.find((c) => c.key === key);
    // Play: production rolls 330 out over the live 320; the open track and the internal track are live
    expect(channel(ticketsRow?.google, 'google:track:production')).toMatchObject({
      state: 'rolling_out',
      current: { build: '320', state: 'available' },
      next: { build: '330', state: 'rolling_out' },
    });
    expect(channel(ticketsRow?.google, 'google:track:beta')).toMatchObject({ kind: 'play_open', state: 'available', current: { build: '331' } });
    expect(channel(ticketsRow?.google, 'google:track:internal')?.current?.build).toBe('335');
    // Apple: the public TestFlight group has build 415
    expect(channel(ticketsRow?.apple, 'apple:group:bg-t-public')).toMatchObject({ kind: 'testflight_external', current: { build: '415' } });
    expect(channel(ticketsRow?.apple, 'apple:production')).toMatchObject({ state: 'rolling_out', current: { build: '380' } });

    // every admin step is in the audit log, attributed to the bootstrap admin
    const rowsAudit = auditRows(flow.database);
    expect(rowsAudit.map((r) => r.action)).toEqual([
      'account.create',
      'account.create',
      ...plan.flatMap((p) => ['product.create', ...(p.apple ? ['product.link_app'] : []), ...(p.google ? ['product.link_app'] : [])]),
      'product.link_app',
    ]);
    expect(rowsAudit.every((r) => r.userEmail === ADMIN_EMAIL)).toBe(true);
    expect(rowsAudit.at(-1)).toMatchObject({ outcome: 'error', errorKind: 'guard' });
    expect(rowsAudit.slice(0, -1).every((r) => r.outcome === 'ok')).toBe(true);
  });
});
