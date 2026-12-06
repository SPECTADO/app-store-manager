import { asc } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { auditLog, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAppRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';
import { CHANGES_ALREADY_IN_REVIEW, IN_REVIEW_MESSAGE, StoreError } from '@/lib/stores/errors';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS, type MockGoogleApp, type MockWorld, seedFixture } from '@/lib/stores/mock/fixture';
import { createMockWorld } from '@/lib/stores/mock/world';
import { insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { type FakeClock, createFakeClock } from '@/test/fake-clock';
import {
  findPlayReleaseApp,
  getPlayProduction,
  getPlayWizard,
  percentToFraction,
  sendPlayBuildToProduction,
  submitPlayRelease,
  updatePlayRollout,
} from './google-release';

let database: AppDb;
let actor: Actor;
let clock: FakeClock;
let world: MockWorld;

const PKG = FIXTURE_IDS.google;

/** Account (mock credentials, encrypted like production) + product + linked store app. */
function addApp(store: 'apple' | 'google', ref: string, name: string): StoreAppRow {
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  database
    .insert(storeAccounts)
    .values({
      id,
      store,
      label: `${store} ${name}`,
      keyIdentity: `${store === 'apple' ? creds.apple.keyId : creds.google.clientEmail}-${id.slice(0, 8)}`, // unique per account
      issuerId: store === 'apple' ? creds.apple.issuerId : null,
      secretEnc: encryptSecret(
        store === 'apple' ? JSON.stringify({ p8: creds.apple.p8 }) : creds.google.serviceAccountJson,
        accountSecretAad(id),
      ),
      secretUpdatedAt: new Date(),
    })
    .run();
  const product = database.insert(products).values({ name }).returning().get();
  return database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: id, store, storeRef: ref, name })
    .returning()
    .get();
}

const audit = () => database.select().from(auditLog).orderBy(asc(auditLog.id)).all();
const lastAudit = () => audit().at(-1);
const calls = (op: string) => world.calls.filter((c) => c.store === 'google' && c.op === op).length;
const advance = (delays: number) => clock.advance(delays * world.reviewDelayMs);
const pkgState = (pkg: string): MockGoogleApp => {
  const app = world.google[pkg];
  if (!app) throw new Error(`no mock package ${pkg}`);
  return app;
};
const production = (pkg: string) =>
  pkgState(pkg).tracks.find((t) => t.track === 'production')?.releases.map((r) => [r.versionCodes.join(','), r.status, r.userFraction]);

beforeEach(() => {
  database = createTestDb();
  clock = createFakeClock();
  world = createMockWorld(seedFixture(), { clock: clock.now });
  actor = insertMember(database);
});

describe('wizard view (fresh release context)', () => {
  it('com.acme.tickets: rolling out, dry-run lists the 20 % rollout as superseded and the live release as retired on a full start', async () => {
    const v = await getPlayWizard(addApp('google', PKG.tickets, 'Tickets').id);
    expect(v).toMatchObject({
      stage: 'rolling_out',
      packageName: PKG.tickets,
      managedPublishing: 'unknown',
      pending: { key: '330', status: 'inProgress', fraction: 0.2, label: '3.3.0 (330)' },
      defaultVersionCode: '335',
      languages: ['en-US', 'cs-CZ'],
      expectSuperseded: ['330'],
    });
    expect(v.allowed).toEqual(['setFraction', 'halt', 'complete', 'startRelease']);
    expect(v.dryRun.superseded.map((r) => r.description)).toEqual(['3.3.0 (330), rolling out at 20 %']);
    expect(v.dryRun.retiredOnFull.map((r) => r.description)).toEqual(['3.2.0 (320), live']);
    expect(v.candidates.find((c) => c.versionCode === '336')).toMatchObject({ where: 'not on any track' });
  });

  it('halted with a fraction (wallet), in review (kiosk), approved_unpublished (scanner): only allowed actions', async () => {
    const wallet = await getPlayWizard(addApp('google', PKG.wallet, 'Wallet').id);
    expect(wallet).toMatchObject({ stage: 'halted', allowed: ['resume', 'complete', 'startRelease'] });
    expect(wallet.dryRun.superseded.map((r) => r.description)).toEqual(['1.9.9 (199), halted at 20 %']);
    const kiosk = await getPlayWizard(addApp('google', PKG.kiosk, 'Kiosk').id);
    expect(kiosk).toMatchObject({ stage: 'in_review', allowed: [], pending: { key: '10', lifecycle: 'IN_REVIEW' } });
    const scanner = await getPlayWizard(addApp('google', PKG.scanner, 'Scanner').id);
    expect(scanner).toMatchObject({ stage: 'approved_unpublished', allowed: [] });
  });

  it('refuses an Apple app; findPlayReleaseApp maps product → Google app', async () => {
    const a = addApp('apple', FIXTURE_IDS.apple.tickets, 'A only');
    await expect(getPlayWizard(a.id)).rejects.toBeInstanceOf(GuardError);
    expect(findPlayReleaseApp(a.productId)).toMatchObject({ app: null });
    const g = addApp('google', PKG.tickets, 'G');
    expect(findPlayReleaseApp(g.productId)?.app?.id).toBe(g.id);
    expect(findPlayReleaseApp('missing')).toBeNull();
  });

  it('percentToFraction rounds to 0.1 % steps', () => {
    expect(percentToFraction(10)).toBe(0.1);
    expect(percentToFraction(0.1)).toBe(0.001);
    expect(percentToFraction(99.9)).toBe(0.999);
    expect(percentToFraction(33.33)).toBe(0.333);
  });
});

describe('mock walk: submit → approve → rollout → complete', () => {
  it('com.acme.tickets: staged 10 % (notes to every language) → in review → rolling out → 50 % → halt → resume → complete', async () => {
    const app = addApp('google', PKG.tickets, 'Tickets');
    const r = await submitPlayRelease(actor, app.id, {
      versionCode: '336',
      releaseName: '3.5.0',
      notes: 'Faster checkout',
      mode: 'staged',
      percent: 10,
      expectSuperseded: ['330'],
      confirm: PKG.tickets,
    });
    expect(r.superseded.map((x) => x.versionCodes)).toEqual([['330']]);
    expect(production(PKG.tickets)).toEqual([
      ['320', 'completed', null],
      ['336', 'inProgress', 0.1],
    ]);
    const sent = pkgState(PKG.tickets).tracks.find((t) => t.track === 'production')?.releases[1];
    expect(sent?.releaseNotes).toEqual([
      { language: 'en-US', text: 'Faster checkout' },
      { language: 'cs-CZ', text: 'Faster checkout' },
    ]);
    expect(lastAudit()).toMatchObject({
      action: 'google.release.submit',
      outcome: 'ok',
      params: { track: 'production', versionCode: '336', status: 'inProgress', mode: 'staged', fraction: 0.1, releaseName: '3.5.0', superseded: ['3.3.0 (330), rolling out at 20 %'] },
    });
    expect((await getPlayWizard(app.id)).stage).toBe('in_review');

    advance(2);
    let v = await getPlayWizard(app.id);
    expect(v).toMatchObject({ stage: 'rolling_out', pending: { key: '336', fraction: 0.1, label: '3.5.0 (336)' } });

    await updatePlayRollout(actor, app.id, { versionCodes: ['336'], op: 'set_fraction', percent: 50 });
    expect(lastAudit()).toMatchObject({ action: 'google.release.rollout', outcome: 'ok', params: { op: 'set_fraction', from: 0.1, to: 0.5 } });
    // increase only: refused on the fresh read, before any edit
    const before = calls('updateRollout');
    await expect(updatePlayRollout(actor, app.id, { versionCodes: ['336'], op: 'set_fraction', percent: 30 })).rejects.toThrow('can only increase');
    expect(calls('updateRollout')).toBe(before);

    await updatePlayRollout(actor, app.id, { versionCodes: ['336'], op: 'halt' });
    v = await getPlayWizard(app.id);
    expect(v).toMatchObject({ stage: 'halted', allowed: ['resume', 'complete', 'startRelease'] });
    await expect(updatePlayRollout(actor, app.id, { versionCodes: ['336'], op: 'halt' })).rejects.toBeInstanceOf(GuardError);

    await updatePlayRollout(actor, app.id, { versionCodes: ['336'], op: 'resume' });
    expect(production(PKG.tickets)).toEqual([
      ['320', 'completed', null],
      ['336', 'inProgress', 0.5],
    ]);

    await expect(updatePlayRollout(actor, app.id, { versionCodes: ['336'], op: 'complete', confirm: 'nope' })).rejects.toThrow('Type "com.acme.tickets"');
    await updatePlayRollout(actor, app.id, { versionCodes: ['336'], op: 'complete', confirm: PKG.tickets });
    expect(production(PKG.tickets)).toEqual([['336', 'completed', null]]);
    v = await getPlayWizard(app.id);
    expect(v).toMatchObject({ stage: 'idle', allowed: ['startRelease'], pending: null });

    const ok = audit().filter((x) => x.outcome === 'ok').map((x) => [x.action, (x.params as { op?: string }).op ?? null]);
    expect(ok).toEqual([
      ['google.release.submit', null],
      ['google.release.rollout', 'set_fraction'],
      ['google.release.rollout', 'halt'],
      ['google.release.rollout', 'resume'],
      ['google.release.rollout', 'complete'],
    ]);
  });

  it('full start: the live release retires; after approval the new build is live', async () => {
    const app = addApp('google', PKG.tickets, 'Tickets');
    const r = await submitPlayRelease(actor, app.id, { versionCode: '336', notes: '', mode: 'full', expectSuperseded: ['330'], confirm: PKG.tickets });
    expect(r.retired.map((x) => x.versionCodes)).toEqual([['320']]);
    expect(production(PKG.tickets)).toEqual([['336', 'completed', null]]);
    advance(2);
    const v = await getPlayWizard(app.id);
    expect(v).toMatchObject({ stage: 'idle', production: [{ key: '336', lifecycle: 'PUBLISHED' }] });
  });

  it('com.acme.wallet: staged hotfix supersedes the halted rollout and keeps the completed fallback', async () => {
    const app = addApp('google', PKG.wallet, 'Wallet');
    await submitPlayRelease(actor, app.id, { versionCode: '201', mode: 'staged', percent: 5, expectSuperseded: ['199'], confirm: PKG.wallet });
    expect(production(PKG.wallet)).toEqual([
      ['198', 'completed', null],
      ['201', 'inProgress', 0.05],
    ]);
    advance(2);
    expect((await getPlayWizard(app.id)).stage).toBe('rolling_out');
  });
});

describe('supersede of a draft and of a rejected production release (C2 with the dry-run list)', () => {
  it('draft: listed in the dry-run and replaced by the new release', async () => {
    const app = addApp('google', PKG.tickets, 'Tickets');
    const pkg = pkgState(PKG.tickets);
    const prod = pkg.tracks.find((t) => t.track === 'production');
    if (prod) prod.releases[1] = { name: '3.5.0', versionCodes: ['336'], status: 'draft', userFraction: null, releaseNotes: [] };
    pkg.summaries.production = [
      { track: 'production', versionCodes: ['320'], lifecycle: 'PUBLISHED', releaseName: '3.2.0' },
      { track: 'production', versionCodes: ['336'], lifecycle: 'DRAFT', releaseName: '3.5.0' },
    ];
    const v = await getPlayWizard(app.id);
    expect(v).toMatchObject({ stage: 'draft', allowed: ['startRelease'], expectSuperseded: ['336'] });
    expect(v.dryRun.superseded.map((r) => r.description)).toEqual(['3.5.0 (336), draft']);
    const r = await submitPlayRelease(actor, app.id, { versionCode: '335', mode: 'staged', percent: 20, expectSuperseded: ['336'], confirm: PKG.tickets });
    expect(r.superseded.map((x) => x.status)).toEqual(['draft']);
    expect(production(PKG.tickets)).toEqual([
      ['320', 'completed', null],
      ['335', 'inProgress', 0.2],
    ]);
  });

  it('rejected (NOT_APPROVED): superseded, never kept as live; a full start retires the live release', async () => {
    const app = addApp('google', PKG.tickets, 'Tickets');
    const pkg = pkgState(PKG.tickets);
    const s330 = pkg.summaries.production?.find((s) => s.versionCodes.includes('330'));
    if (s330) s330.lifecycle = 'NOT_APPROVED';
    const v = await getPlayWizard(app.id);
    expect(v).toMatchObject({ stage: 'rejected', allowed: ['startRelease'], expectSuperseded: ['330'] });
    expect(v.dryRun.superseded.map((r) => r.description)).toEqual(['3.3.0 (330), rejected']);
    const r = await submitPlayRelease(actor, app.id, { versionCode: '336', mode: 'full', expectSuperseded: ['330'], confirm: PKG.tickets });
    expect(r.superseded.map((x) => x.versionCodes)).toEqual([['330']]);
    expect(r.retired.map((x) => x.versionCodes)).toEqual([['320']]);
    expect(lastAudit()?.params).toMatchObject({ superseded: ['3.3.0 (330), rejected'] });
  });
});

describe('refusals (fresh data, before any commit)', () => {
  it('wrong C2 token with a superseded release: refused on the fresh plan, before any commit', async () => {
    const app = addApp('google', PKG.tickets, 'Tickets');
    await expect(
      submitPlayRelease(actor, app.id, { versionCode: '336', mode: 'full', expectSuperseded: ['330'], confirm: 'com.acme' }),
    ).rejects.toBeInstanceOf(GuardError);
    expect(calls('promote')).toBe(0);
    expect(lastAudit()).toMatchObject({ action: 'google.release.submit', outcome: 'error', errorKind: 'guard' });
  });

  it('a supersede list that changed since the dry-run is refused as state_conflict', async () => {
    const app = addApp('google', PKG.tickets, 'Tickets');
    await expect(
      submitPlayRelease(actor, app.id, { versionCode: '336', mode: 'full', expectSuperseded: [], confirm: PKG.tickets }),
    ).rejects.toMatchObject({ kind: 'state_conflict' });
    expect(calls('promote')).toBe(0);
    expect(lastAudit()).toMatchObject({ outcome: 'error', errorKind: 'state_conflict' });
  });

  it('an unknown versionCode is refused as validation', async () => {
    const app = addApp('google', PKG.tickets, 'Tickets');
    await expect(
      submitPlayRelease(actor, app.id, { versionCode: '999', mode: 'full', expectSuperseded: ['330'], confirm: PKG.tickets }),
    ).rejects.toMatchObject({ kind: 'validation' });
    expect(calls('promote')).toBe(0);
  });

  it('in_review and approved_unpublished: no release can be started', async () => {
    const kiosk = addApp('google', PKG.kiosk, 'Kiosk');
    await expect(
      submitPlayRelease(actor, kiosk.id, { versionCode: '11', mode: 'full', expectSuperseded: [], confirm: PKG.kiosk }),
    ).rejects.toThrow(IN_REVIEW_MESSAGE);
    const scanner = addApp('google', PKG.scanner, 'Scanner');
    await expect(
      submitPlayRelease(actor, scanner.id, { versionCode: '192', mode: 'full', expectSuperseded: [], confirm: PKG.scanner }),
    ).rejects.toThrow('awaiting manual publish');
    expect(calls('promote')).toBe(0);
  });

  it('CHANGES_ALREADY_IN_REVIEW from the commit is surfaced once, never retried', async () => {
    const app = addApp('google', PKG.tickets, 'Tickets');
    const beta = pkgState(PKG.tickets).summaries.beta?.[0];
    if (beta) beta.lifecycle = 'IN_REVIEW'; // another track's change is in review
    const err = await submitPlayRelease(actor, app.id, {
      versionCode: '336',
      mode: 'full',
      expectSuperseded: ['330'],
      confirm: PKG.tickets,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect(err).toMatchObject({ kind: 'state_conflict', code: CHANGES_ALREADY_IN_REVIEW });
    expect(calls('promote')).toBe(1);
    expect(lastAudit()).toMatchObject({ outcome: 'error', errorKind: 'state_conflict', errorCode: CHANGES_ALREADY_IN_REVIEW });
  });

  it('halted without a fraction: resume refused, complete ("Resume to 100 %") allowed', async () => {
    const app = addApp('google', PKG.wallet, 'Wallet');
    const halted = pkgState(PKG.wallet).tracks.find((t) => t.track === 'production')?.releases[1];
    if (halted) halted.userFraction = null;
    expect((await getPlayWizard(app.id)).allowed).toEqual(['complete', 'startRelease']);
    await expect(updatePlayRollout(actor, app.id, { versionCodes: ['199'], op: 'resume' })).rejects.toThrow('only resume to 100 %');
    await updatePlayRollout(actor, app.id, { versionCodes: ['199'], op: 'complete', confirm: PKG.wallet });
    expect(production(PKG.wallet)).toEqual([['199', 'completed', null]]);
  });

  it('a rollout op on a release that is no longer pending is refused as stale', async () => {
    const app = addApp('google', PKG.tickets, 'Tickets');
    await expect(updatePlayRollout(actor, app.id, { versionCodes: ['320'], op: 'halt' })).rejects.toThrow('reload');
    expect(calls('updateRollout')).toBe(0);
  });
});

/** tickets with no pending release: only the live 3.2.0 (320) stays on production. */
function idleTickets(): MockGoogleApp {
  const pkg = pkgState(PKG.tickets);
  const prod = pkg.tracks.find((t) => t.track === 'production');
  if (prod) prod.releases = prod.releases.filter((r) => r.versionCodes.includes('320'));
  pkg.summaries.production = (pkg.summaries.production ?? []).filter((x) => x.versionCodes.includes('320'));
  return pkg;
}

describe('getPlayProduction (live view)', () => {
  it('shows the fully live release and the rolling one, each with the slot state', async () => {
    const v = await getPlayProduction(addApp('google', PKG.tickets, 'Tickets').id);
    expect(v.live.map((r) => [r.key, r.name, r.state, r.fraction])).toEqual([
      ['330', '3.3.0', 'rolling_out', 0.2],
      ['320', '3.2.0', 'available', null],
    ]);
    expect(v.live[0]).toMatchObject({ build: '330', lifecycle: expect.any(String) });
    expect(v.stage).toBe('rolling_out');
  });

  it('a halted rollout is live with state halted; in-review releases are not live', async () => {
    const wallet = await getPlayProduction(addApp('google', PKG.wallet, 'Wallet').id);
    expect(wallet.live.map((r) => [r.key, r.state])).toEqual([
      ['199', 'halted'],
      ['198', 'available'],
    ]);
    const kiosk = await getPlayProduction(addApp('google', PKG.kiosk, 'Kiosk').id);
    expect(kiosk.live.every((r) => r.state !== 'in_review')).toBe(true);
  });

  it('lists bundles and APKs with their type; builds that cannot be sent carry the reason', async () => {
    const v = await getPlayProduction(addApp('google', PKG.tickets, 'Tickets').id);
    const by = (vc: string) => v.candidates.find((c) => c.versionCode === vc);
    expect(by('336')).toMatchObject({ type: 'bundle', ineligible: null });
    expect(by('300')).toMatchObject({ type: 'apk', ineligible: expect.stringContaining('not newer than the live versionCode 320') });
    expect(by('330')).toMatchObject({ ineligible: expect.stringContaining('already rolling out') });
    expect(v.defaultVersionCode).not.toBe('300');
  });

  it('refuses an Apple app', async () => {
    await expect(getPlayProduction(addApp('apple', FIXTURE_IDS.apple.tickets, 'A').id)).rejects.toBeInstanceOf(GuardError);
  });
});

describe('sendPlayBuildToProduction: token rule and eligibility', () => {
  it('no release superseded: no token needed (C1), the dry-run is empty', async () => {
    const app = addApp('google', PKG.tickets, 'Tickets');
    idleTickets();
    const v = await getPlayProduction(app.id);
    expect(v).toMatchObject({ stage: 'idle', expectSuperseded: [] });
    expect(v.dryRun.superseded).toEqual([]);
    const r = await sendPlayBuildToProduction(actor, app.id, { versionCode: '336', mode: 'staged', percent: 10, expectSuperseded: [], confirm: undefined });
    expect(r.superseded).toEqual([]);
    expect(production(PKG.tickets)).toEqual([
      ['320', 'completed', null],
      ['336', 'inProgress', 0.1],
    ]);
    expect(lastAudit()).toMatchObject({ action: 'google.release.submit', outcome: 'ok', params: { superseded: [] } });
  });

  it('a superseded release still needs the typed package name', async () => {
    const app = addApp('google', PKG.tickets, 'Tickets');
    await expect(
      sendPlayBuildToProduction(actor, app.id, { versionCode: '336', mode: 'full', expectSuperseded: ['330'], confirm: undefined }),
    ).rejects.toThrow('Type "com.acme.tickets"');
    expect(calls('promote')).toBe(0);
    await sendPlayBuildToProduction(actor, app.id, { versionCode: '336', mode: 'full', expectSuperseded: ['330'], confirm: PKG.tickets });
    expect(production(PKG.tickets)).toEqual([['336', 'completed', null]]);
  });

  it('an APK can be sent; a build not newer than live or already rolling out is refused before any edit', async () => {
    const app = addApp('google', PKG.tickets, 'Tickets');
    idleTickets().apks.push('340');
    await expect(sendPlayBuildToProduction(actor, app.id, { versionCode: '300', mode: 'full', expectSuperseded: [], confirm: undefined })).rejects.toThrow(
      'not newer than the live versionCode 320',
    );
    expect(lastAudit()).toMatchObject({ outcome: 'error', errorKind: 'guard' });
    expect(calls('promote')).toBe(0);
    await sendPlayBuildToProduction(actor, app.id, { versionCode: '340', mode: 'full', expectSuperseded: [], confirm: undefined });
    expect(production(PKG.tickets)).toEqual([['340', 'completed', null]]);

    const rolling = addApp('google', PKG.wallet, 'Wallet');
    await expect(
      sendPlayBuildToProduction(actor, rolling.id, { versionCode: '199', mode: 'full', expectSuperseded: ['199'], confirm: PKG.wallet }),
    ).rejects.toThrow('already rolling out');
  });

  it('ERROR_IF_IN_REVIEW stays: another change in review is surfaced once', async () => {
    const app = addApp('google', PKG.tickets, 'Tickets');
    idleTickets();
    const beta = pkgState(PKG.tickets).summaries.beta?.[0];
    if (beta) beta.lifecycle = 'IN_REVIEW';
    await expect(
      sendPlayBuildToProduction(actor, app.id, { versionCode: '336', mode: 'full', expectSuperseded: [], confirm: undefined }),
    ).rejects.toMatchObject({ kind: 'state_conflict', code: CHANGES_ALREADY_IN_REVIEW });
    expect(calls('promote')).toBe(1);
  });
});
