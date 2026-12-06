import { beforeEach, describe, expect, it } from 'vitest';
import { parseTesterLines } from '@/app/(app)/products/[productId]/channels/apple/parse-testers';
import { GuardError } from '@/lib/actions/result';
import type { Actor } from '@/lib/domain/types';
import { getPlayJoinLinks, setPlayJoinLink } from '@/lib/services/play-links';
import { NOT_AN_ASC_USER, addTesters, listGroupTesters, setPublicLink } from '@/lib/services/testflight';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { insertAdmin, insertMember } from '@/test/actors';
import { type Flow, type LinkedProduct, auditSince, connectAccounts, linkProduct, startFlow, storeCalls } from './support';

// Flow 13 (design v2-rework §7.3): bulk tester add, the TestFlight public link and the stored Play join link.
let flow: Flow;
let admin: Actor;
let member: Actor;
let tickets: LinkedProduct;
let setupRows: number;

const JOIN = 'https://play.google.com/apps/testing/com.acme.tickets';
const QA = FIXTURE_IDS.appleGroups.ticketsQa;
const PUBLIC = FIXTURE_IDS.appleGroups.ticketsPublic;

beforeEach(async () => {
  flow = startFlow();
  admin = insertAdmin(flow.database);
  member = insertMember(flow.database);
  tickets = await linkProduct(admin, await connectAccounts(admin), 'Tickets', {
    apple: FIXTURE_IDS.apple.tickets,
    google: FIXTURE_IDS.google.tickets,
  });
  setupRows = auditSince(flow.database, 0).length;
});

const appleId = () => tickets.apple?.id ?? '';
const googleId = () => tickets.google?.id ?? '';
const group = (id: string) => flow.world.apple[FIXTURE_IDS.apple.tickets]?.groups.find((g) => g.id === id);

describe('flow 13: testers and links', () => {
  it('five emails into an internal group: four team users are added, the stranger is refused; one row each, emails only in targets', async () => {
    const parsed = parseTesterLines(
      ['alice@acme.example', 'bob@acme.example, Bob', 'carol@acme.example', 'dave@acme.example', 'stranger@example.com', 'ALICE@acme.example'].join('\n'),
    );
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.testers).toHaveLength(5); // the duplicate is dropped case-insensitively

    const results = await addTesters(member, { storeAppId: appleId(), groupId: QA, testers: parsed.testers });
    expect(results.map((r) => r.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'refused']);
    expect(results[4]).toMatchObject({ message: NOT_AN_ASC_USER });
    expect(storeCalls(flow.world, 'apple', 'addTester')).toBe(4);

    const rows = auditSince(flow.database, setupRows).filter((r) => r.action === 'apple.tf.tester_add');
    expect(rows).toHaveLength(5);
    expect(rows.map((r) => r.outcome)).toEqual(['ok', 'ok', 'ok', 'ok', 'error']);
    expect(rows[4]).toMatchObject({ errorKind: 'guard', userId: member.id });
    expect(rows.map((r) => r.target).join(' ')).toContain('stranger@example.com');
    expect(JSON.stringify(rows.map((r) => r.params))).not.toContain('@');
    expect(JSON.stringify(rows.map((r) => r.errorMessage))).not.toContain('alice@');

    const inGroup = (await listGroupTesters(appleId(), QA)).map((t) => t.email);
    expect(inGroup).toEqual(expect.arrayContaining(['alice@acme.example', 'bob@acme.example', 'carol@acme.example', 'dave@acme.example']));
    expect(inGroup).not.toContain('stranger@example.com');
  });

  it('public link: disable (the link stops), enable, set and clear the limit; one audit row each', async () => {
    expect(group(PUBLIC)?.publicLinkEnabled).toBe(true);
    await setPublicLink(member, { storeAppId: appleId(), groupId: PUBLIC, patch: { enabled: false } });
    expect(group(PUBLIC)?.publicLinkEnabled).toBe(false);
    await setPublicLink(member, { storeAppId: appleId(), groupId: PUBLIC, patch: { enabled: true } });
    expect(group(PUBLIC)?.publicLink).toMatch(/^https:\/\/testflight\.apple\.com\/join\//);
    await setPublicLink(member, { storeAppId: appleId(), groupId: PUBLIC, patch: { limitEnabled: true, limit: 25 } });
    expect(group(PUBLIC)).toMatchObject({ publicLinkLimitEnabled: true, publicLinkLimit: 25 });
    await setPublicLink(member, { storeAppId: appleId(), groupId: PUBLIC, patch: { limitEnabled: false } });
    expect(group(PUBLIC)?.publicLinkLimitEnabled).toBe(false);

    await expect(setPublicLink(member, { storeAppId: appleId(), groupId: PUBLIC, patch: { limitEnabled: true, limit: 20000 } })).rejects.toBeInstanceOf(
      GuardError,
    );
    await expect(setPublicLink(member, { storeAppId: appleId(), groupId: QA, patch: { enabled: true } })).rejects.toThrow(/Internal groups have no public link/);

    const rows = auditSince(flow.database, setupRows);
    expect(rows.map((r) => [r.action, r.outcome, r.errorKind])).toEqual([
      ['apple.tf.public_link_set', 'ok', null],
      ['apple.tf.public_link_set', 'ok', null],
      ['apple.tf.public_link_set', 'ok', null],
      ['apple.tf.public_link_set', 'ok', null],
      ['apple.tf.public_link_set', 'error', 'guard'],
      ['apple.tf.public_link_set', 'error', 'guard'],
    ]);
    expect(rows.every((r) => r.userId === member.id)).toBe(true);
  });

  it('Play join link: an admin stores it, a member sees it and cannot change it', async () => {
    expect(getPlayJoinLinks(googleId())).toEqual({});
    await setPlayJoinLink(admin, { storeAppId: googleId(), track: 'beta', url: JOIN });
    expect(getPlayJoinLinks(googleId())).toEqual({ beta: JOIN }); // what a member's page reads: no role needed

    await expect(setPlayJoinLink(member, { storeAppId: googleId(), track: 'beta', url: 'https://play.google.com/apps/testing/other' })).rejects.toBeInstanceOf(
      GuardError,
    );
    await expect(setPlayJoinLink(member, { storeAppId: googleId(), track: 'beta', url: null })).rejects.toBeInstanceOf(GuardError);
    expect(getPlayJoinLinks(googleId())).toEqual({ beta: JOIN });

    // a foreign host is refused for the admin too; no store call is ever made (DB only)
    await expect(setPlayJoinLink(admin, { storeAppId: googleId(), track: 'beta', url: 'https://evil.example/x' })).rejects.toBeInstanceOf(GuardError);
    expect(storeCalls(flow.world, 'google', 'promote')).toBe(0);

    const rows = auditSince(flow.database, setupRows).filter((r) => r.action === 'google.link.set');
    // refusals (member, bad host) are made before any write and leave no row
    expect(rows.map((r) => [r.outcome, r.userId])).toEqual([['ok', admin.id]]);
  });
});
