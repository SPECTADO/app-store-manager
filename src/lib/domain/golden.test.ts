import { describe, expect, it } from 'vitest';
import { seedFixture, type MockAppleApp, type MockGoogleApp, type MockSeed } from '@/lib/stores/mock/fixture';
import { classifyApple } from './classify-apple';
import { classifyGoogle } from './classify-google';
import { BUCKET_ORDER } from './dashboard';
import { deriveAppleStage } from './release-stage';
import type { ApplePendingStage, ChannelRow, ChannelSlot, PhasedState, PlayReleaseStage, SnapshotEntry, StoreSnapshot } from './types';

/**
 * Golden classification of the seeded mock world (testing.md §4): generated from the classifiers and reviewed,
 * never hand-written in parallel. Variants derived from the seed cover the stages the seed itself does not reach.
 */

const NOW = Date.parse('2026-10-12T20:00:00Z');

const classifyAppleApp = (id: string, a: MockAppleApp) =>
  classifyApple({ appId: id, versions: a.versions, builds: a.builds, groups: a.groups, rateLimit: null }, { app: { id: `sa-${id}` }, now: NOW });
const classifyGoogleApp = (pkg: string, g: MockGoogleApp) =>
  classifyGoogle({ packageName: pkg, tracks: g.tracks, summaries: g.summaries }, { app: { id: `sa-${pkg}` }, now: NOW });

function classifySeed(seed: MockSeed): StoreSnapshot[] {
  return [
    ...Object.entries(seed.apple).map(([id, a]) => classifyAppleApp(id, a)),
    ...Object.entries(seed.google).map(([pkg, g]) => classifyGoogleApp(pkg, g)),
  ];
}

function line(e: SnapshotEntry): string {
  const rollout = e.rollout
    ? e.rollout.kind === 'phased'
      ? ` phased:${e.rollout.state}/day${e.rollout.day ?? '-'}`
      : ` staged:${e.rollout.status}/${e.rollout.fraction ?? '-'}`
    : '';
  return [
    `  ${e.bucket.padEnd(15)} ${e.key} "${e.label}" ${e.rawState}`,
    e.liveRole ? ` ${e.liveRole}` : '',
    rollout,
    e.channel ? ` [${e.channel}]` : '',
    e.hint ? ` — ${e.hint}` : '',
  ].join('');
}

function render(s: StoreSnapshot): string {
  const stage = s.stage.apple ? `pending=${s.stage.apple.pending} rollout=${s.stage.apple.rollout}` : `stage=${s.stage.google}`;
  return [`${s.store} ${s.appRef} (${stage})`, ...s.entries.map(line)].join('\n');
}

describe('golden: classify*(seedFixture())', () => {
  const snapshots = classifySeed(seedFixture());

  it('matches the reviewed classification', () => {
    expect(`\n${snapshots.map(render).join('\n')}\n`).toMatchInlineSnapshot(`
      "
      apple 1500000001 (pending=draft rollout=ACTIVE)
        live            asv:asv-t-320 "3.2.0 (400)" READY_FOR_DISTRIBUTION rolling_out phased:ACTIVE/day3
        live            asv:asv-t-314 "3.1.4 (380)" REPLACED_WITH_NEW_VERSION current — Served to users not yet in the phased rollout
        public_testing  build:b-t-415 "3.3.0 (415)" IN_BETA_TESTING [Public Beta]
        private_testing build:b-t-420 "3.3.1 (420)" IN_BETA_TESTING [Acme Team (all builds)]
        draft           asv:asv-t-331 "3.3.1 (420)" PREPARE_FOR_SUBMISSION
      apple 1500000002 (pending=awaiting_release rollout=null)
        live            asv:asv-s-182 "1.8.2 (182)" READY_FOR_DISTRIBUTION current
        private_testing build:b-s-190 "1.9.0 (190)" IN_BETA_TESTING [Internal]
        needs_action    asv:asv-s-190 "1.9.0 (190)" PENDING_DEVELOPER_RELEASE — Approved: release when ready. Phased release armed
        needs_action    build:b-s-191 "1.9.1 (191)" MISSING_EXPORT_COMPLIANCE — Missing export compliance
      apple 1500000003 (pending=draft rollout=null)
        live            asv:asv-w-195 "1.9.5 (195)" READY_FOR_DISTRIBUTION current
        public_testing  build:b-w-200 "2.0.0 (200)" IN_BETA_TESTING [Beta Club]
        private_testing build:b-w-200:private_testing "2.0.0 (200)" IN_BETA_TESTING [Devs]
        rejected        asv:asv-w-200 "2.0.0 (200)" METADATA_REJECTED — Rejected: see Resolution Center in App Store Connect, then resolve in the release wizard
        rejected        build:b-w-210 "2.0.0 (210)" BETA_REJECTED — Beta App Review rejected
      apple 1500000004 (pending=unresolved rollout=null)
        live            asv:asv-p-110 "1.1.0 (110)" READY_FOR_DISTRIBUTION current
        public_testing  build:b-p-120 "1.2.0 (120)" IN_BETA_TESTING [Promo Beta]
        pending_review  build:b-p-121 "1.2.1 (121)" WAITING_FOR_BETA_REVIEW — Beta App Review
        needs_action    asv:asv-p-120 "1.2.0 (120)" ACCEPTED — Partially accepted: another item in the submission was rejected. Resolve or remove it.
      apple 1500000005 (pending=draft rollout=null)
        private_testing build:b-k-1 "1.0.0 (1)" IN_BETA_TESTING [Kiosk Internal]
        draft           asv:asv-k-100 "1.0.0" PREPARE_FOR_SUBMISSION
      google com.acme.tickets (stage=rolling_out)
        live            play:production:320 "3.2.0 (320)" completed/PUBLISHED current [production]
        live            play:production:330 "3.3.0 (330)" inProgress/PUBLISHED rolling_out staged:inProgress/0.2 [production]
        public_testing  play:beta:331 "3.3.1 (331)" completed/PUBLISHED [beta]
        private_testing play:alpha:334 "3.3.2 (334)" completed/PUBLISHED [alpha]
        private_testing play:internal:335 "3.4.0 (335)" completed [internal]
      google com.acme.scanner (stage=approved_unpublished)
        live            play:production:180 "1.8.0 (180)" completed/PUBLISHED current [production]
        private_testing play:internal:191 "1.9.1 (191)" completed [internal]
        needs_action    play:production:190 "1.9.0 (190)" completed/APPROVED_NOT_PUBLISHED [production] — Approved, awaiting manual publish in Play Console
      google com.acme.wallet (stage=halted)
        live            play:production:198 "1.9.8 (198)" completed/PUBLISHED current [production]
        live            play:production:199 "1.9.9 (199)" halted/PUBLISHED rolling_out staged:halted/0.2 [production]
        needs_action    play:production:199:needs_action "1.9.9 (199)" halted/PUBLISHED staged:halted/0.2 [production] — Rollout halted
        rejected        play:beta:200 "2.0.0 (200)" completed/NOT_APPROVED [beta] — Rejected in review; see Play Console
      google com.acme.kiosk (stage=in_review)
        private_testing play:internal:10 "1.0.0 (10)" completed [internal]
        pending_review  play:production:10 "1.0.0 (10)" IN_REVIEW [production]
      "
    `);
  });

  it('matches the reviewed channel rows', () => {
    const slot = (x: ChannelSlot | null) =>
      x
        ? `${x.version ?? '-'} (${x.build ?? '-'}) ${x.state}${x.quiet ? ' quiet' : ''}${x.rollout ? ` ${x.rollout.kind === 'phased' ? `phased:${x.rollout.state}/day${x.rollout.day ?? '-'}` : `staged:${x.rollout.status}/${x.rollout.fraction ?? '-'}`}` : ''}${x.hint ? ` - ${x.hint}` : ''}`
        : '-';
    const rowLine = (c: ChannelRow) => `  ${c.key} [${c.kind}] "${c.name}" ${c.state}: ${slot(c.current)} | next ${slot(c.next)}${c.publicLink ? ' link' : ''}${c.allBuilds ? ' all-builds' : ''}`;
    expect(`\n${snapshots.map((s) => [`${s.store} ${s.appRef}`, ...(s.channels ?? []).map(rowLine)].join('\n')).join('\n')}\n`).toMatchInlineSnapshot(`
      "
      apple 1500000001
        apple:production [production] "Production" rolling_out: 3.1.4 (380) available - Served to users not yet in the phased rollout | next 3.2.0 (400) rolling_out phased:ACTIVE/day3
        apple:group:bg-t-team [testflight_internal] "Acme Team" available: 3.3.1 (420) available | next 3.4.0 (430) processing all-builds
        apple:group:bg-t-qa [testflight_internal] "QA" available: 3.3.0 (415) available | next -
        apple:group:bg-t-public [testflight_external] "Public Beta" available: 3.3.0 (415) available | next - link
      apple 1500000002
        apple:production [production] "Production" available: 1.8.2 (182) available | next 1.9.0 (190) approved - Approved: release when ready
        apple:group:bg-s-int [testflight_internal] "Internal" available: 1.9.0 (190) available | next -
        apple:group:bg-s-ext [testflight_external] "External Testers" empty: - | next -
      apple 1500000003
        apple:production [production] "Production" available: 1.9.5 (195) available | next 2.0.0 (200) rejected
        apple:group:bg-w-int [testflight_internal] "Devs" available: 2.0.0 (200) available | next -
        apple:group:bg-w-ext [testflight_external] "Beta Club" available: 2.0.0 (200) available | next 2.0.0 (210) rejected - Beta App Review rejected
      apple 1500000004
        apple:production [production] "Production" available: 1.1.0 (110) available | next 1.2.0 (120) needs_action - Partially accepted: resolve or remove the rejected item
        apple:group:bg-p-ext [testflight_external] "Promo Beta" available: 1.2.0 (120) available | next 1.2.1 (121) waiting_for_review - Beta App Review
      apple 1500000005
        apple:production [production] "Production" empty: - | next -
        apple:group:bg-k-int [testflight_internal] "Kiosk Internal" available: 1.0.0 (1) available | next -
      google com.acme.tickets
        google:track:production [production] "Production" rolling_out: 3.2.0 (320) available | next 3.3.0 (330) rolling_out staged:inProgress/0.2
        google:track:internal [play_internal] "Internal testing" available: 3.4.0 (335) available | next -
        google:track:alpha [play_closed] "Closed testing · alpha" available: 3.3.2 (334) available | next -
        google:track:partners [play_closed] "Closed testing · partners" empty: - | next -
        google:track:beta [play_open] "Open testing" available: 3.3.1 (331) available | next -
      google com.acme.scanner
        google:track:production [production] "Production" available: 1.8.0 (180) available | next 1.9.0 (190) approved - Publish in Play Console
        google:track:internal [play_internal] "Internal testing" available: 1.9.1 (191) available | next -
      google com.acme.wallet
        google:track:production [production] "Production" halted: 1.9.8 (198) available | next 1.9.9 (199) halted staged:halted/0.2 - Rollout halted
        google:track:internal [play_internal] "Internal testing" empty: - | next -
        google:track:beta [play_open] "Open testing" rejected: 2.0.0 (200) rejected - See Play Console | next -
      google com.acme.kiosk
        google:track:production [production] "Production" in_review: 1.0.0 (10) in_review | next -
        google:track:internal [play_internal] "Internal testing" available: 1.0.0 (10) available | next -
      "
    `);
  });

  it('every snapshot carries schema 2 and a Production row first', () => {
    for (const s of snapshots) {
      expect(s.schema).toBe(2);
      expect((s.channels ?? [])[0]?.kind).toBe('production');
    }
  });

  it('every bucket (incl. draft) appears at least once', () => {
    const seen = new Set(snapshots.flatMap((s) => s.entries.map((e) => e.bucket)));
    expect([...seen].sort()).toEqual([...BUCKET_ORDER].sort());
  });

  it('entry keys are unique per snapshot', () => {
    for (const s of snapshots) expect(new Set(s.entries.map((e) => e.key)).size).toBe(s.entries.length);
  });
});

describe('golden: every stage appears (seed, wizard view and seed variants)', () => {
  type Variant = { name: string; edit: (seed: MockSeed) => void };
  const tickets = (s: MockSeed) => required(s.apple['1500000001']);
  const scanner = (s: MockSeed) => required(s.apple['1500000002']);
  const gTickets = (s: MockSeed) => required(s.google['com.acme.tickets']);
  const gWallet = (s: MockSeed) => required(s.google['com.acme.wallet']);
  const setVersion = (app: MockAppleApp, id: string, state: string) => {
    for (const v of app.versions) if (v.id === id) v.state = state;
  };
  const production = (g: MockGoogleApp) => required(g.tracks.find((t) => t.track === 'production'));

  const variants: Variant[] = [
    { name: 'apple none: Scanner without the pending 1.9.0', edit: (s) => void (scanner(s).versions = scanner(s).versions.filter((v) => v.id !== 'asv-s-190')) },
    { name: 'apple ready_for_review: Tickets 3.3.1 assembled', edit: (s) => setVersion(tickets(s), 'asv-t-331', 'READY_FOR_REVIEW') },
    { name: 'apple in_review: Tickets 3.3.1 waiting', edit: (s) => setVersion(tickets(s), 'asv-t-331', 'WAITING_FOR_REVIEW') },
    {
      name: 'apple settling: Tickets 3.3.1 cancel in progress',
      edit: (s) => {
        setVersion(tickets(s), 'asv-t-331', 'WAITING_FOR_REVIEW');
        tickets(s).submissions = [{ id: 'rs-x', state: 'CANCELING', versionId: 'asv-t-331', items: [] }];
      },
    },
    { name: 'apple releasing: Scanner 1.9.0 processing', edit: (s) => setVersion(scanner(s), 'asv-s-190', 'PROCESSING_FOR_DISTRIBUTION') },
    {
      name: 'apple rollout PAUSED: Tickets 3.2.0',
      edit: (s) => {
        const v = required(tickets(s).versions.find((x) => x.id === 'asv-t-320'));
        if (v.phased) v.phased.state = 'PAUSED';
      },
    },
    { name: 'google idle: Tickets 330 completed away', edit: (s) => void (production(gTickets(s)).releases = production(gTickets(s)).releases.slice(0, 1)) },
    {
      name: 'google draft: Tickets 336 drafted in Play Console',
      edit: (s) => {
        const p = production(gTickets(s));
        p.releases = [required(p.releases[0]), { name: null, versionCodes: ['336'], status: 'draft', userFraction: null, releaseNotes: [] }];
      },
    },
    {
      name: 'google not_sent: Tickets 330 not sent',
      edit: (s) => {
        const sums = required(gTickets(s).summaries.production);
        gTickets(s).summaries.production = sums.map((x) => (x.versionCodes.includes('330') ? { ...x, lifecycle: 'NOT_SENT_FOR_REVIEW' } : x));
      },
    },
    {
      name: 'google rejected: Tickets 330 not approved',
      edit: (s) => {
        const sums = required(gTickets(s).summaries.production);
        gTickets(s).summaries.production = sums.map((x) => (x.versionCodes.includes('330') ? { ...x, lifecycle: 'NOT_APPROVED' } : x));
      },
    },
    {
      name: 'google halted_no_fraction: Wallet 199 halted from completed',
      edit: (s) => {
        for (const r of production(gWallet(s)).releases) if (r.status === 'halted') r.userFraction = null;
      },
    },
  ];

  function stagesOf(seed: MockSeed) {
    const snaps = classifySeed(seed);
    const pending = snaps.flatMap((s) => (s.stage.apple ? [s.stage.apple.pending] : []));
    const rollout = snaps.flatMap((s) => (s.stage.apple ? [s.stage.apple.rollout] : []));
    // the wizard view: the same versions plus the open review submissions
    const wizard = Object.values(seed.apple).map((a) => deriveAppleStage({ versions: a.versions, submissions: a.submissions }).pending);
    const google = snaps.flatMap((s) => (s.stage.google ? [s.stage.google] : []));
    return { pending: [...pending, ...wizard], rollout, google };
  }

  it('the seed covers the release walk starting points; variants cover the rest', () => {
    const base = stagesOf(seedFixture());
    const perVariant = variants.map((v) => {
      const seed = seedFixture();
      v.edit(seed);
      return { name: v.name, ...stagesOf(seed) };
    });
    const all = [base, ...perVariant];
    const allPending: (ApplePendingStage | null)[] = ['settling', 'none', 'draft', 'ready_for_review', 'in_review', 'unresolved', 'awaiting_release', 'releasing'];
    const allRollout: (PhasedState | null)[] = ['ACTIVE', 'PAUSED', null];
    const allGoogle: PlayReleaseStage[] = ['idle', 'draft', 'in_review', 'not_sent', 'approved_unpublished', 'rejected', 'rolling_out', 'halted', 'halted_no_fraction'];
    expect(new Set(all.flatMap((x) => x.pending))).toEqual(new Set(allPending));
    expect(new Set(all.flatMap((x) => x.rollout))).toEqual(new Set(allRollout));
    expect(new Set(all.flatMap((x) => x.google))).toEqual(new Set(allGoogle));
    // what the seed alone reaches (reviewed)
    expect({ pending: [...new Set(base.pending)].sort(), google: [...new Set(base.google)].sort() }).toMatchInlineSnapshot(`
      {
        "google": [
          "approved_unpublished",
          "halted",
          "in_review",
          "rolling_out",
        ],
        "pending": [
          "awaiting_release",
          "draft",
          "unresolved",
        ],
      }
    `);
  });
});

function required<T>(v: T | undefined): T {
  if (v === undefined) throw new Error('fixture changed');
  return v;
}
