import { beforeEach, describe, expect, it, vi } from 'vitest';
import { idleResult } from '@/lib/actions/result';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { insertAdmin, insertMember } from '@/test/actors';
import { connectAccounts, formOf, linkProduct, startFlow } from './flows/support';

// The zod and stage-refusal cases of the removed release/apple/actions.test.ts that production/apple/actions.test.ts
// does not repeat (saveAppleDraftAction and submitAppleReviewAction keep their form schema in the new module).
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined), set: vi.fn() }),
  headers: async () => new Headers(),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const { saveAppleDraftAction, submitAppleReviewAction, setApplePhasedStateAction } = await import(
  '@/app/(app)/products/[productId]/production/apple/actions'
);

let tickets = '';
let wallet = '';

beforeEach(async () => {
  jar.clear();
  const flow = startFlow();
  const admin = insertAdmin(flow.database);
  const member = insertMember(flow.database);
  const accounts = await connectAccounts(admin);
  tickets = (await linkProduct(admin, accounts, 'Tickets', { apple: FIXTURE_IDS.apple.tickets })).apple?.id ?? '';
  wallet = (await linkProduct(admin, accounts, 'Wallet', { apple: FIXTURE_IDS.apple.wallet })).apple?.id ?? '';
  jar.set(sessionCookieName(), createSession(member.id).token);
});

describe('Apple production actions (draft and review)', () => {
  it('saveDraft validates the version string and the What’s New length, then saves', async () => {
    const bad = await saveAppleDraftAction(
      idleResult,
      formOf({ storeAppId: tickets, versionString: 'v3', releaseType: 'MANUAL', whatsNew: 'x'.repeat(4001) }),
    );
    expect(bad).toMatchObject({ ok: false, error: { kind: 'validation', fieldErrors: { versionString: expect.any(Array), whatsNew: expect.any(Array) } } });
    const ok = await saveAppleDraftAction(
      idleResult,
      formOf({ storeAppId: tickets, versionString: '3.3.1', releaseType: 'MANUAL', buildId: 'b-t-420', whatsNew: 'Fixes', phased: 'on' }),
    );
    expect(ok).toMatchObject({ ok: true, message: expect.stringContaining('Draft saved') });
  });

  it('stage refusals and a bad phased state come back as ActionResult errors', async () => {
    const refused = await submitAppleReviewAction(idleResult, formOf({ storeAppId: wallet, versionId: 'asv-w-200' }));
    expect(refused).toMatchObject({ ok: false, error: { kind: 'guard', message: expect.stringContaining('Resolve the rejected items') } });
    const bad = await setApplePhasedStateAction(idleResult, formOf({ storeAppId: wallet, phasedId: 'x', state: 'STOPPED' }));
    expect(bad).toMatchObject({ ok: false, error: { kind: 'validation' } });
  });
});
