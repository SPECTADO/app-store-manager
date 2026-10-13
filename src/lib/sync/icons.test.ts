import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { appIcons, products, storeAccounts, storeApps } from '@/db/schema';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import { sniffImageType } from '@/lib/stores/icon';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { createMockWorld, injectFault } from '@/lib/stores/mock/world';
import type { MockWorld } from '@/lib/stores/mock/fixture';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';
import type { FakeClock } from '@/test/fake-clock';
import { ICON_REFRESH_MS, ICON_RETRY_MS, refreshIcons } from './icons';

let database: AppDb;
let clock: FakeClock;
let world: MockWorld;

function addAccount(store: 'apple' | 'google', label: string) {
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  return database
    .insert(storeAccounts)
    .values({
      id,
      store,
      label,
      keyIdentity: `${store === 'apple' ? creds.apple.keyId : creds.google.clientEmail}-${id.slice(0, 6)}`,
      issuerId: store === 'apple' ? creds.apple.issuerId : null,
      secretEnc: encryptSecret(
        store === 'apple' ? JSON.stringify({ p8: creds.apple.p8 }) : creds.google.serviceAccountJson,
        accountSecretAad(id),
      ),
      secretUpdatedAt: new Date(clock.now()),
    })
    .returning()
    .get();
}

function addApp(account: { id: string; store: 'apple' | 'google' }, ref: string, name: string) {
  const product = database.insert(products).values({ name }).returning().get();
  return database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store: account.store, storeRef: ref, name })
    .returning()
    .get();
}

const icon = (id: string) => database.select().from(appIcons).where(eq(appIcons.storeAppId, id)).get();
const iconCalls = () => world.calls.filter((c) => c.op === 'readIcon').length;
const run = () => refreshIcons({ now: clock.now });

beforeEach(() => {
  database = createTestDb();
  clock = createFakeClock();
  world = createMockWorld(undefined, { clock: clock.now });
});

describe('refreshIcons (ADR-0020)', () => {
  it('downloads every linked app icon once, then waits 24 h; an unchanged key keeps the bytes', async () => {
    const a = addApp(addAccount('apple', 'Apple'), FIXTURE_IDS.apple.tickets, 'Tickets');
    const g = addApp(addAccount('google', 'Google'), FIXTURE_IDS.google.kiosk, 'Kiosk');
    expect(await run()).toEqual({ downloaded: 2, unchanged: 0, none: 0, error: 0 });
    const first = icon(a.id);
    expect(first).toMatchObject({ status: 'ok', contentType: 'image/png', sourceKey: `mock-apple:${FIXTURE_IDS.apple.tickets}` });
    expect(sniffImageType(new Uint8Array(first?.bytes ?? []))).toBe('image/png');
    expect(icon(g.id)?.status).toBe('ok');

    clock.advance(ICON_REFRESH_MS - 1);
    expect(await run()).toEqual({ downloaded: 0, unchanged: 0, none: 0, error: 0 });
    expect(iconCalls()).toBe(2);

    clock.advance(1);
    expect(await run()).toEqual({ downloaded: 0, unchanged: 2, none: 0, error: 0 });
    expect(icon(a.id)?.fetchedAt).toEqual(first?.fetchedAt);
    expect(icon(a.id)?.attemptedAt.getTime()).toBe(clock.now());
  });

  it('an error keeps the earlier bytes and is retried after 1 h', async () => {
    const a = addApp(addAccount('apple', 'Apple'), FIXTURE_IDS.apple.tickets, 'Tickets');
    await run();
    const bytes = icon(a.id)?.bytes;
    clock.advance(ICON_REFRESH_MS);
    injectFault(world, { op: 'readIcon', kind: 'transient' });
    expect(await run()).toMatchObject({ error: 1 });
    expect(icon(a.id)).toMatchObject({ status: 'error', bytes });
    clock.advance(ICON_RETRY_MS - 1);
    await run();
    expect(iconCalls()).toBe(2);
    clock.advance(1);
    expect(await run()).toMatchObject({ unchanged: 1 });
    expect(icon(a.id)?.status).toBe('ok');
  });

  it('auth stops the account for this run; a deferred Apple account is skipped', async () => {
    const acc = addAccount('apple', 'Apple');
    addApp(acc, FIXTURE_IDS.apple.tickets, 'Tickets');
    addApp(acc, FIXTURE_IDS.apple.scanner, 'Scanner');
    injectFault(world, { op: 'readIcon', kind: 'auth' });
    expect(await run()).toEqual({ downloaded: 0, unchanged: 0, none: 0, error: 1 });
    expect(iconCalls()).toBe(1);

    const other = addAccount('apple', 'Deferred');
    addApp(other, FIXTURE_IDS.apple.wallet, 'Wallet');
    clock.advance(ICON_RETRY_MS);
    database.update(storeAccounts).set({ health: { deferredUntil: clock.now() + 60_000 } }).where(eq(storeAccounts.id, other.id)).run();
    await run();
    expect(world.calls.filter((c) => c.op === 'readIcon').map((c) => c.args[0])).not.toContain(FIXTURE_IDS.apple.wallet);
  });
});
