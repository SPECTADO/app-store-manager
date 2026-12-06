import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, playJoinLinks, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAccountRow, StoreAppRow } from '@/db/schema';
import { GuardError, fromStoreError } from '@/lib/actions/result';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';
import { IN_REVIEW_MESSAGE } from '@/lib/stores/errors';
import { registry } from '@/lib/stores/registry';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { createMockWorld, mockWorld } from '@/lib/stores/mock/world';
import { refreshApp } from '@/lib/sync/sync-app';
import { insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';
import { describeRelease, getPlayChannel, getPlayChannelList, getPromoteContext, getTrackTesters, previewPromote, promoteToTrack } from './play-tracks';

let database: AppDb;
let actor: Actor;
let account: StoreAccountRow;

async function addApp(pkg: string, name: string): Promise<StoreAppRow> {
  const product = database.insert(products).values({ name }).returning().get();
  const app = database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store: 'google', storeRef: pkg, name })
    .returning()
    .get();
  await refreshApp(app.id, 'schedule');
  return app;
}

const rows = () => database.select().from(auditLog).all();
const last = () => rows().at(-1);
const track = (pkg: string, name: string) => mockWorld().google[pkg]?.tracks.find((t) => t.track === name);

beforeEach(() => {
  database = createTestDb();
  createMockWorld(undefined, { clock: createFakeClock().now });
  actor = insertMember(database);
  const id = crypto.randomUUID();
  const creds = mockCredentials();
  account = database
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
});

describe('promote context and dry-run', () => {
  it('offers track releases and bundles as candidates and testing tracks as targets', async () => {
    const app = await addApp(FIXTURE_IDS.google.tickets, 'Tickets');
    const ctx = await getPromoteContext(app.id);
    expect(ctx.targets).toEqual(['beta', 'alpha', 'partners', 'internal']);
    expect(ctx.candidates.map((c) => c.versionCode)).toContain('336');
    expect(ctx.candidates.find((c) => c.versionCode === '336')?.where).toBe('not on any track');
    expect(ctx.candidates.find((c) => c.versionCode === '331')?.label).toBe('3.3.1 (331)');
    expect(ctx.languages).toEqual(['en-US', 'cs-CZ']);
  });

  it('lists the releases the planner supersedes without writing', async () => {
    const app = await addApp(FIXTURE_IDS.google.tickets, 'Tickets');
    const before = structuredClone(track(FIXTURE_IDS.google.tickets, 'alpha'));
    const review = await previewPromote({ storeAppId: app.id, versionCode: '336', track: 'alpha', notes: 'Fixes' });
    expect(review.superseded).toEqual(['3.3.2 (334), live']);
    expect(review.supersededKeys).toEqual(['334']);
    expect(review.sent).toEqual(['versionCode 336, live']);
    expect(track(FIXTURE_IDS.google.tickets, 'alpha')).toEqual(before);
    expect(rows()).toHaveLength(0);
  });

  it('formats halted and staged releases', () => {
    expect(describeRelease({ name: '3.3.0', versionCodes: ['330'], status: 'halted', userFraction: 0.2 })).toBe('3.3.0 (330), halted at 20 %');
    expect(describeRelease({ name: null, versionCodes: ['9', '10'], status: 'inProgress', userFraction: 0.05 })).toBe(
      'versionCode 9, 10, rolling out at 5 %',
    );
  });

  it('refuses production, form-factor tracks and unknown versionCodes (guard)', async () => {
    const app = await addApp(FIXTURE_IDS.google.tickets, 'Tickets');
    await expect(previewPromote({ storeAppId: app.id, versionCode: '336', track: 'production' })).rejects.toThrow(/release wizard/);
    await expect(previewPromote({ storeAppId: app.id, versionCode: '336', track: 'wear:production' })).rejects.toBeInstanceOf(GuardError);
    await expect(previewPromote({ storeAppId: app.id, versionCode: '777', track: 'alpha' })).rejects.toThrow(/not an uploaded build/);
  });
});

describe('promoteToTrack', () => {
  it('promotes with the confirmed supersede list and audits it', async () => {
    const app = await addApp(FIXTURE_IDS.google.tickets, 'Tickets');
    await promoteToTrack(actor, { storeAppId: app.id, versionCode: '336', track: 'alpha', notes: 'Hello', expectSuperseded: ['334'] });
    const alpha = track(FIXTURE_IDS.google.tickets, 'alpha');
    expect(alpha?.releases.map((r) => r.versionCodes)).toEqual([['336']]);
    expect(alpha?.releases[0]?.releaseNotes.map((n) => n.language)).toEqual(['en-US', 'cs-CZ']);
    expect(last()).toMatchObject({ action: 'google.track.promote', outcome: 'ok', userId: actor.id });
    expect(last()?.params).toMatchObject({ track: 'alpha', versionCode: '336', superseded: ['334'] });
    expect(JSON.stringify(last()?.params)).not.toContain('Hello'); // free text is not audited
  });

  it('refuses with state_conflict when the track changed since the dry-run', async () => {
    const app = await addApp(FIXTURE_IDS.google.tickets, 'Tickets');
    const e = await promoteToTrack(actor, { storeAppId: app.id, versionCode: '336', track: 'alpha', expectSuperseded: [] }).catch((x: unknown) => x);
    expect(fromStoreError(e)).toMatchObject({ ok: false, error: { kind: 'state_conflict', message: expect.stringContaining('Track changed') } });
    expect(last()).toMatchObject({ outcome: 'error', errorKind: 'state_conflict' });
    expect(track(FIXTURE_IDS.google.tickets, 'alpha')?.releases[0]?.versionCodes).toEqual(['334']);
  });

  it('refuses production and unknown builds before any store write, audited as guard', async () => {
    const app = await addApp(FIXTURE_IDS.google.tickets, 'Tickets');
    const spy = vi.spyOn(registry.google(account), 'promote');
    await expect(promoteToTrack(actor, { storeAppId: app.id, versionCode: '336', track: 'production', expectSuperseded: [] })).rejects.toBeInstanceOf(GuardError);
    await expect(promoteToTrack(actor, { storeAppId: app.id, versionCode: '777', track: 'beta', expectSuperseded: [] })).rejects.toBeInstanceOf(GuardError);
    expect(spy).not.toHaveBeenCalled();
    expect(rows().map((r) => r.errorKind)).toEqual(['guard', 'guard']);
  });

  it('shows the in-review message when any change of the app is in review', async () => {
    const app = await addApp(FIXTURE_IDS.google.kiosk, 'Kiosk');
    const e = await promoteToTrack(actor, { storeAppId: app.id, versionCode: '11', track: 'internal', expectSuperseded: ['10'] }).catch((x: unknown) => x);
    const result = fromStoreError(e);
    expect(result).toMatchObject({ ok: false, error: { kind: 'state_conflict', message: IN_REVIEW_MESSAGE } });
    expect(last()).toMatchObject({ outcome: 'error', errorKind: 'state_conflict', errorCode: 'CHANGES_ALREADY_IN_REVIEW' });
  });
});

describe('tester groups', () => {
  it('reads Google Groups on demand for a known track only', async () => {
    const app = await addApp(FIXTURE_IDS.google.tickets, 'Tickets');
    expect(await getTrackTesters(app.id, 'beta')).toEqual({ googleGroups: ['acme-public-beta@googlegroups.com'] });
    await expect(getTrackTesters(app.id, 'nope')).rejects.toBeInstanceOf(GuardError);
  });
});

describe('channels (design v2-rework §4.6)', () => {
  it('lists the Play testing channels of the snapshot without production', async () => {
    const app = await addApp(FIXTURE_IDS.google.tickets, 'Tickets');
    const view = getPlayChannelList(app.id);
    expect(view.channels.length).toBeGreaterThan(0);
    expect(view.channels.every((c) => c.store === 'google' && c.kind !== 'production')).toBe(true);
    expect(view.channels.some((c) => c.track === 'alpha')).toBe(true);
    expect(view.links).toEqual({});
  });

  it('is empty for an app without a snapshot', () => {
    expect(getPlayChannelList('nope').channels).toEqual([]);
  });

  it('reads one track on a fresh context: releases, builds, testers, link', async () => {
    const app = await addApp(FIXTURE_IDS.google.tickets, 'Tickets');
    database.insert(playJoinLinks).values({ storeAppId: app.id, track: 'alpha', url: 'https://play.google.com/apps/testing/com.acme.tickets' }).run();
    const view = await getPlayChannel(app.id, 'alpha');
    expect(view).toMatchObject({ track: 'alpha', kind: 'closed', joinLink: 'https://play.google.com/apps/testing/com.acme.tickets' });
    expect(view.releases.length).toBeGreaterThan(0);
    expect(view.releases[0]?.slot.refs.track).toBe('alpha');
    expect(view.promote.candidates.length).toBeGreaterThan(0);
    expect('googleGroups' in view.testers).toBe(true);
  });

  it('includes APK builds among the candidates', async () => {
    const app = await addApp(FIXTURE_IDS.google.tickets, 'Tickets');
    const ctx = await getPromoteContext(app.id);
    expect(ctx.candidates.find((c) => c.versionCode === '300')?.type).toBe('apk');
  });

  it('refuses production, form-factor tracks and returns a null link by default', async () => {
    const app = await addApp(FIXTURE_IDS.google.tickets, 'Tickets');
    await expect(getPlayChannel(app.id, 'production')).rejects.toBeInstanceOf(GuardError);
    await expect(getPlayChannel(app.id, 'wear:internal')).rejects.toBeInstanceOf(GuardError);
    expect((await getPlayChannel(app.id, 'alpha')).joinLink).toBeNull();
  });
});

describe('open testing is a channel only while it holds a release (function 2)', () => {
  const emptyBeta = async () => {
    const app = await addApp(FIXTURE_IDS.google.tickets, 'Tickets');
    const g = mockWorld().google[FIXTURE_IDS.google.tickets];
    const beta = track(FIXTURE_IDS.google.tickets, 'beta');
    if (!g || !beta) throw new Error('fixture missing');
    beta.releases = [];
    g.summaries.beta = [];
    await refreshApp(app.id, 'schedule');
    return app;
  };

  it('hides the row, refuses the channel page and refuses sending a build, audited as guard without a store write', async () => {
    const app = await emptyBeta();
    expect(getPlayChannelList(app.id).channels.map((c) => c.track)).not.toContain('beta');
    await expect(getPlayChannel(app.id, 'beta')).rejects.toThrow(/Open testing holds no release/);
    await expect(previewPromote({ storeAppId: app.id, versionCode: '336', track: 'beta' })).rejects.toThrow(/Open testing holds no release/);
    const spy = vi.spyOn(registry.google(account), 'promote');
    await expect(promoteToTrack(actor, { storeAppId: app.id, versionCode: '336', track: 'beta', expectSuperseded: [] })).rejects.toThrow(
      /Open testing holds no release/,
    );
    expect(spy).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ action: 'google.track.promote', outcome: 'error', errorKind: 'guard' });
  });

  it('keeps managing open testing that holds a release, and an empty closed or internal track', async () => {
    const app = await addApp(FIXTURE_IDS.google.tickets, 'Tickets');
    expect((await getPlayChannel(app.id, 'beta')).kind).toBe('open');
    const alpha = track(FIXTURE_IDS.google.tickets, 'alpha');
    const g = mockWorld().google[FIXTURE_IDS.google.tickets];
    if (!alpha || !g) throw new Error('fixture missing');
    alpha.releases = [];
    g.summaries.alpha = [];
    await refreshApp(app.id, 'schedule');
    expect((await getPlayChannel(app.id, 'alpha')).releases).toEqual([]);
  });
});
