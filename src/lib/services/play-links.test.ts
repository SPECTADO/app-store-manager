import { beforeEach, describe, expect, it } from 'vitest';
import { auditLog, playJoinLinks, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAppRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { createMockWorld } from '@/lib/stores/mock/world';
import { refreshApp } from '@/lib/sync/sync-app';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';
import { getPlayJoinLinks, setPlayJoinLink, validatePlayJoinLink } from './play-links';

let database: AppDb;
let app: StoreAppRow;
const URL1 = 'https://play.google.com/apps/testing/com.acme.tickets';

beforeEach(async () => {
  database = createTestDb();
  createMockWorld(undefined, { clock: createFakeClock().now });
  const id = crypto.randomUUID();
  const creds = mockCredentials();
  const account = database
    .insert(storeAccounts)
    .values({
      id,
      store: 'google',
      label: 'Play',
      keyIdentity: creds.google.clientEmail,
      secretEnc: encryptSecret(creds.google.serviceAccountJson, accountSecretAad(id)),
      secretUpdatedAt: new Date(),
    })
    .returning()
    .get();
  const product = database.insert(products).values({ name: 'Tickets' }).returning().get();
  app = database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store: 'google', storeRef: FIXTURE_IDS.google.tickets, name: 'Tickets' })
    .returning()
    .get();
  await refreshApp(app.id, 'schedule');
});

describe('validatePlayJoinLink', () => {
  it('accepts https play.google.com and rejects everything else', () => {
    expect(validatePlayJoinLink(` ${URL1} `)).toEqual({ ok: true, url: URL1 });
    for (const bad of ['', 'nope', 'http://play.google.com/x', 'https://evil.example/x', 'https://play.google.com.evil.example/x', 'javascript:alert(1)']) {
      expect(validatePlayJoinLink(bad).ok).toBe(false);
    }
    expect(validatePlayJoinLink(`https://play.google.com/${'a'.repeat(500)}`).ok).toBe(false);
  });
});

describe('setPlayJoinLink', () => {
  it('lets an admin store, replace and delete a link, one audit row each', async () => {
    const admin = insertAdmin(database);
    await setPlayJoinLink(admin, { storeAppId: app.id, track: 'alpha', url: URL1 });
    expect(getPlayJoinLinks(app.id)).toEqual({ alpha: URL1 });
    const url2 = 'https://play.google.com/apps/testing/other';
    await setPlayJoinLink(admin, { storeAppId: app.id, track: 'alpha', url: url2 });
    expect(getPlayJoinLinks(app.id)).toEqual({ alpha: url2 });
    await setPlayJoinLink(admin, { storeAppId: app.id, track: 'alpha', url: null });
    expect(getPlayJoinLinks(app.id)).toEqual({});
    const rows = database.select().from(auditLog).all();
    expect(rows.map((r) => r.action)).toEqual(['google.link.set', 'google.link.set', 'google.link.set']);
    expect(rows.every((r) => r.outcome === 'ok')).toBe(true);
    expect(rows[2]?.params).toEqual({ track: 'alpha', cleared: true });
  });

  it('refuses a member and writes nothing', async () => {
    const member = insertMember(database);
    await expect(setPlayJoinLink(member, { storeAppId: app.id, track: 'alpha', url: URL1 })).rejects.toBeInstanceOf(GuardError);
    expect(database.select().from(playJoinLinks).all()).toHaveLength(0);
  });

  it('applies the managed-track rule and the URL rule', async () => {
    const admin = insertAdmin(database);
    const set = (track: string, url: string | null) => setPlayJoinLink(admin, { storeAppId: app.id, track, url });
    await expect(set('production', URL1)).rejects.toBeInstanceOf(GuardError);
    await expect(set('wear:internal', URL1)).rejects.toBeInstanceOf(GuardError);
    await expect(set('unknown-track', URL1)).rejects.toBeInstanceOf(GuardError);
    await expect(set('alpha', 'https://evil.example/x')).rejects.toBeInstanceOf(GuardError);
    await expect(setPlayJoinLink(admin, { storeAppId: 'nope', track: 'alpha', url: URL1 })).rejects.toBeInstanceOf(GuardError);
    expect(database.select().from(playJoinLinks).all()).toHaveLength(0);
  });
});
