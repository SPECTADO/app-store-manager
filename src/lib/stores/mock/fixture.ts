import type {
  AppleAppSummary,
  AppleBetaGroup,
  AppleBuild,
  AppleLocalization,
  AppleSubmission,
  AppleTester,
  AppleVersion,
  ApplePhasedRelease,
} from '@/lib/stores/apple/types';
import type { StoreErrorKind, StoreName } from '@/lib/stores/errors';
import type { PlayReleaseSummary, PlayStatus, PlayTrack, PlayTrackRelease } from '@/lib/stores/google/types';

/**
 * Seeded raw store state for MOCK mode (store-adapter.md §5). Raw state only: no buckets, stages or labels.
 * The single source for mock-mode dev UI, the mock contract runner, flow tests and the golden classification test.
 */

// ── MockWorld contract (implemented by FM in mock/world.ts) ────────────────────────────────────────────────

export interface MockAppleApp {
  summary: AppleAppSummary;
  versions: AppleVersion[];
  builds: AppleBuild[];
  groups: AppleBetaGroup[];
  testers: Record<string /* groupId */, AppleTester[]>;
  /** App Store Connect usernames (emails) that may join internal groups */
  ascUsers: string[];
  submissions: AppleSubmission[];
  localizations: Record<string /* versionId */, AppleLocalization[]>;
  betaInfoComplete: boolean;
  hasLiveHistory: boolean;
}

export interface MockGoogleApp {
  tracks: PlayTrack[];
  summaries: Record<string /* track */, PlayReleaseSummary[]>;
  /** uploaded versionCodes (a bundle may be on no track) */
  bundles: string[];
  languages: string[];
  testers: Record<string /* track */, string[]>;
  managedPublishing: boolean;
  openEdit: { id: string; accountId: string } | null;
}

export interface MockSeed {
  apple: Record<string /* appId */, MockAppleApp>;
  google: Record<string /* packageName */, MockGoogleApp>;
}

export interface MockScheduledTransition {
  at: number;
  store: StoreName;
  ref: string;
  /** e.g. 'asv:m-12:IN_REVIEW' */
  transition: string;
}

export interface MockFault {
  op: string;
  kind: StoreErrorKind;
  code?: string;
  times: number;
}

export interface MockWorld extends MockSeed {
  /** Date.now in dev; a fake clock in tests */
  clock: () => number;
  /** id counter → ids like 'm-17' (deterministic) */
  seq: number;
  /** MOCK_REVIEW_SECONDS × 1000 */
  reviewDelayMs: number;
  scheduled: MockScheduledTransition[];
  /** assertion log */
  calls: { store: StoreName; op: string; args: unknown[] }[];
  /** injected failures */
  faults: MockFault[];
}

// ── Fixture ids ────────────────────────────────────────────────────────────────────────────────────────────

export const FIXTURE_IDS = {
  apple: {
    tickets: '1500000001',
    scanner: '1500000002',
    wallet: '1500000003',
    promo: '1500000004',
    kiosk: '1500000005',
  },
  google: {
    tickets: 'com.acme.tickets',
    scanner: 'com.acme.scanner',
    wallet: 'com.acme.wallet',
    kiosk: 'com.acme.kiosk',
  },
  /** manual (not auto-distribution) groups, for contract round-trips */
  appleGroups: {
    ticketsPublic: 'bg-t-public',
    ticketsTeamAllBuilds: 'bg-t-team',
    ticketsQa: 'bg-t-qa',
  },
} as const;

/** Mock credentials that the mock adapters reject with `auth` (store-adapter.md §5). */
export const MOCK_BAD_APPLE_KEY_ID = 'MOCKBAD000';
export const MOCK_BAD_GOOGLE_EMAIL_PREFIX = 'bad@';

// ── Small builders (fixture-local; tests use src/test/builders.ts) ─────────────────────────────────────────

const day = (d: string, time = '10:00:00') => `2026-${d}T${time}Z`;

function version(
  id: string,
  versionString: string,
  state: string,
  createdDate: string,
  build: AppleVersion['build'],
  extra: Partial<AppleVersion> = {},
): AppleVersion {
  return {
    id,
    versionString,
    state,
    legacyState: null,
    releaseType: 'MANUAL',
    earliestReleaseDate: null,
    createdDate,
    build,
    phased: null,
    ...extra,
  };
}

function phased(id: string, state: ApplePhasedRelease['state'], extra: Partial<ApplePhasedRelease> = {}): ApplePhasedRelease {
  return { id, state, startDate: null, day: null, totalPauseDuration: null, ...extra };
}

function build(
  id: string,
  number: string,
  marketingVersion: string,
  uploadedDate: string,
  extra: Partial<AppleBuild> = {},
): AppleBuild {
  return {
    id,
    number,
    marketingVersion,
    uploadedDate,
    expirationDate: null,
    expired: false,
    processingState: 'VALID',
    audience: 'APP_STORE_ELIGIBLE',
    usesNonExemptEncryption: false,
    internalState: 'IN_BETA_TESTING',
    externalState: 'READY_FOR_BETA_SUBMISSION',
    betaReview: null,
    groupIds: [],
    ...extra,
  };
}

function group(id: string, name: string, isInternal: boolean, extra: Partial<AppleBetaGroup> = {}): AppleBetaGroup {
  return { id, name, isInternal, hasAccessToAllBuilds: false, publicLinkEnabled: false, publicLink: null, ...extra };
}

function tester(id: string, email: string, firstName: string, lastName: string, state = 'ACCEPTED'): AppleTester {
  return { id, email, firstName, lastName, inviteType: 'EMAIL', state };
}

function expires(uploaded: string): string {
  return new Date(Date.parse(uploaded) + 90 * 86_400_000).toISOString();
}

function rel(
  versionCode: string,
  status: PlayStatus,
  name: string | null,
  extra: Partial<PlayTrackRelease> = {},
): PlayTrackRelease {
  return {
    name,
    versionCodes: [versionCode],
    status,
    userFraction: null,
    releaseNotes: name ? [{ language: 'en-US', text: `Release ${name}` }] : [],
    ...extra,
  };
}

function track(name: string, kind: PlayTrack['kind'], releases: PlayTrackRelease[]): PlayTrack {
  return { track: name, kind, releases };
}

function summary(
  trackName: string,
  versionCode: string,
  lifecycle: PlayReleaseSummary['lifecycle'],
  releaseName: string | null,
): PlayReleaseSummary {
  return { track: trackName, versionCodes: [versionCode], lifecycle, releaseName };
}

function withExpiry(b: AppleBuild): AppleBuild {
  return { ...b, expirationDate: expires(b.uploadedDate) };
}

// ── Apple apps ─────────────────────────────────────────────────────────────────────────────────────────────

/** Live 3.2.0 phased ACTIVE day 3 over 3.1.4; external 3.3.0 (415); internal 3.3.1 (420) via an all-builds group; draft 3.3.1. */
function acmeTickets(): MockAppleApp {
  const id = FIXTURE_IDS.apple.tickets;
  return {
    summary: { id, name: 'Acme Tickets', bundleId: 'com.acme.tickets', sku: 'ACME-TICKETS' },
    versions: [
      version('asv-t-331', '3.3.1', 'PREPARE_FOR_SUBMISSION', day('10-10'), { id: 'b-t-420', number: '420' }),
      version('asv-t-320', '3.2.0', 'READY_FOR_DISTRIBUTION', day('09-20'), { id: 'b-t-400', number: '400' }, {
        phased: phased('pr-t-320', 'ACTIVE', { startDate: day('10-10'), day: 3, totalPauseDuration: 0 }),
      }),
      version('asv-t-314', '3.1.4', 'REPLACED_WITH_NEW_VERSION', day('08-01'), { id: 'b-t-380', number: '380' }),
    ],
    builds: [
      build('b-t-420', '420', '3.3.1', day('10-10', '08:00:00'), {
        internalState: 'IN_BETA_TESTING',
        externalState: 'READY_FOR_BETA_SUBMISSION',
      }),
      build('b-t-415', '415', '3.3.0', day('10-05', '08:00:00'), {
        internalState: 'IN_BETA_TESTING',
        externalState: 'IN_BETA_TESTING',
        betaReview: { state: 'APPROVED', submittedDate: day('10-05', '09:00:00') },
        groupIds: ['bg-t-public', 'bg-t-qa'],
      }),
      build('b-t-400', '400', '3.2.0', day('09-19', '08:00:00'), {
        externalState: 'BETA_APPROVED',
        betaReview: { state: 'APPROVED', submittedDate: day('09-19', '09:00:00') },
      }),
    ].map(withExpiry),
    groups: [
      group('bg-t-public', 'Public Beta', false, {
        publicLinkEnabled: true,
        publicLink: 'https://testflight.apple.com/join/MOCKTIX1',
      }),
      group('bg-t-team', 'Acme Team', true, { hasAccessToAllBuilds: true }),
      group('bg-t-qa', 'QA', true),
    ],
    testers: {
      'bg-t-public': [tester('bt-1', 'alice@example.com', 'Alice', 'Tester'), tester('bt-2', 'eve@example.com', 'Eve', 'Beta', 'INVITED')],
      'bg-t-team': [tester('bt-3', 'carol@acme.example', 'Carol', 'Dev')],
      'bg-t-qa': [tester('bt-4', 'bob@acme.example', 'Bob', 'QA')],
    },
    ascUsers: ['bob@acme.example', 'carol@acme.example', 'dave@acme.example'],
    submissions: [],
    localizations: {
      'asv-t-331': [
        { id: 'loc-t-331-en', locale: 'en-US', whatsNew: null },
        { id: 'loc-t-331-cs', locale: 'cs', whatsNew: null },
      ],
    },
    betaInfoComplete: true,
    hasLiveHistory: true,
  };
}

/** 1.9.0 PENDING_DEVELOPER_RELEASE (MANUAL, phased armed); newest build MISSING_EXPORT_COMPLIANCE. */
function acmeScanner(): MockAppleApp {
  const id = FIXTURE_IDS.apple.scanner;
  return {
    summary: { id, name: 'Acme Scanner', bundleId: 'com.acme.scanner', sku: 'ACME-SCANNER' },
    versions: [
      version('asv-s-190', '1.9.0', 'PENDING_DEVELOPER_RELEASE', day('10-02'), { id: 'b-s-190', number: '190' }, {
        phased: phased('pr-s-190', 'INACTIVE'),
      }),
      version('asv-s-182', '1.8.2', 'READY_FOR_DISTRIBUTION', day('07-15'), { id: 'b-s-182', number: '182' }),
    ],
    builds: [
      build('b-s-191', '191', '1.9.1', day('10-11', '08:00:00'), {
        usesNonExemptEncryption: null,
        internalState: 'MISSING_EXPORT_COMPLIANCE',
        externalState: 'MISSING_EXPORT_COMPLIANCE',
      }),
      build('b-s-190', '190', '1.9.0', day('10-02', '08:00:00'), {
        internalState: 'IN_BETA_TESTING',
        externalState: 'READY_FOR_BETA_SUBMISSION',
        groupIds: ['bg-s-int'],
      }),
    ].map(withExpiry),
    groups: [group('bg-s-ext', 'External Testers', false), group('bg-s-int', 'Internal', true)],
    testers: {
      'bg-s-ext': [],
      'bg-s-int': [tester('bt-10', 'qa@acme.example', 'Quinn', 'QA')],
    },
    ascUsers: ['qa@acme.example'],
    submissions: [],
    localizations: {},
    betaInfoComplete: true,
    hasLiveHistory: true,
  };
}

/** 2.0.0 METADATA_REJECTED with submission UNRESOLVED_ISSUES; newest build BETA_REJECTED. */
function acmeWallet(): MockAppleApp {
  const id = FIXTURE_IDS.apple.wallet;
  return {
    summary: { id, name: 'Acme Wallet', bundleId: 'com.acme.wallet', sku: 'ACME-WALLET' },
    versions: [
      version('asv-w-200', '2.0.0', 'METADATA_REJECTED', day('10-03'), { id: 'b-w-200', number: '200' }),
      version('asv-w-195', '1.9.5', 'READY_FOR_DISTRIBUTION', day('06-01'), { id: 'b-w-195', number: '195' }),
    ],
    builds: [
      build('b-w-210', '210', '2.0.0', day('10-06', '08:00:00'), {
        internalState: 'READY_FOR_BETA_TESTING',
        externalState: 'BETA_REJECTED',
        betaReview: { state: 'REJECTED', submittedDate: day('10-06', '09:00:00') },
        groupIds: ['bg-w-ext'],
      }),
      build('b-w-200', '200', '2.0.0', day('09-25', '08:00:00'), {
        internalState: 'IN_BETA_TESTING',
        externalState: 'IN_BETA_TESTING',
        betaReview: { state: 'APPROVED', submittedDate: day('09-25', '09:00:00') },
        groupIds: ['bg-w-ext', 'bg-w-int'],
      }),
    ].map(withExpiry),
    groups: [group('bg-w-ext', 'Beta Club', false), group('bg-w-int', 'Devs', true)],
    testers: {
      'bg-w-ext': [tester('bt-20', 'frank@example.com', 'Frank', 'Beta')],
      'bg-w-int': [tester('bt-21', 'dave@acme.example', 'Dave', 'Dev')],
    },
    ascUsers: ['dave@acme.example'],
    submissions: [
      {
        id: 'rs-w-1',
        state: 'UNRESOLVED_ISSUES',
        versionId: 'asv-w-200',
        items: [{ id: 'rsi-w-1', state: 'REJECTED', versionId: 'asv-w-200' }],
      },
    ],
    localizations: {
      'asv-w-200': [{ id: 'loc-w-200-en', locale: 'en-US', whatsNew: 'A brand new wallet.' }],
    },
    betaInfoComplete: true,
    hasLiveHistory: true,
  };
}

/** 1.2.0 ACCEPTED in an UNRESOLVED_ISSUES submission whose other item (an in-app event) is REJECTED. */
function acmePromo(): MockAppleApp {
  const id = FIXTURE_IDS.apple.promo;
  return {
    summary: { id, name: 'Acme Promo', bundleId: 'com.acme.promo', sku: 'ACME-PROMO' },
    versions: [
      version('asv-p-120', '1.2.0', 'ACCEPTED', day('10-02'), { id: 'b-p-120', number: '120' }),
      version('asv-p-110', '1.1.0', 'READY_FOR_DISTRIBUTION', day('05-10'), { id: 'b-p-110', number: '110' }),
    ],
    builds: [
      build('b-p-121', '121', '1.2.1', day('10-09', '08:00:00'), {
        internalState: 'IN_BETA_TESTING',
        externalState: 'WAITING_FOR_BETA_REVIEW',
        betaReview: { state: 'WAITING_FOR_REVIEW', submittedDate: day('10-09', '09:00:00') },
        groupIds: ['bg-p-ext'],
      }),
      build('b-p-120', '120', '1.2.0', day('10-01', '08:00:00'), {
        internalState: 'IN_BETA_TESTING',
        externalState: 'IN_BETA_TESTING',
        betaReview: { state: 'APPROVED', submittedDate: day('10-01', '09:00:00') },
        groupIds: ['bg-p-ext'],
      }),
    ].map(withExpiry),
    groups: [group('bg-p-ext', 'Promo Beta', false)],
    testers: { 'bg-p-ext': [tester('bt-30', 'grace@example.com', 'Grace', 'Beta')] },
    ascUsers: [],
    submissions: [
      {
        id: 'rs-p-1',
        state: 'UNRESOLVED_ISSUES',
        versionId: 'asv-p-120',
        items: [
          { id: 'rsi-p-1', state: 'ACCEPTED', versionId: 'asv-p-120' },
          { id: 'rsi-p-2', state: 'REJECTED', versionId: null },
        ],
      },
    ],
    localizations: {
      'asv-p-120': [{ id: 'loc-p-120-en', locale: 'en-US', whatsNew: 'Seasonal promotions.' }],
    },
    betaInfoComplete: true,
    hasLiveHistory: true,
  };
}

/** First version, PREPARE_FOR_SUBMISSION, no live history (whatsNew disabled). */
function acmeKiosk(): MockAppleApp {
  const id = FIXTURE_IDS.apple.kiosk;
  return {
    summary: { id, name: 'Acme Kiosk', bundleId: 'com.acme.kiosk', sku: 'ACME-KIOSK' },
    versions: [version('asv-k-100', '1.0.0', 'PREPARE_FOR_SUBMISSION', day('10-08'), null)],
    builds: [
      build('b-k-1', '1', '1.0.0', day('10-08', '08:00:00'), {
        internalState: 'IN_BETA_TESTING',
        externalState: 'READY_FOR_BETA_SUBMISSION',
        groupIds: ['bg-k-int'],
      }),
    ].map(withExpiry),
    groups: [group('bg-k-int', 'Kiosk Internal', true)],
    testers: { 'bg-k-int': [] },
    ascUsers: ['carol@acme.example'],
    submissions: [],
    localizations: { 'asv-k-100': [{ id: 'loc-k-100-en', locale: 'en-US', whatsNew: null }] },
    betaInfoComplete: false,
    hasLiveHistory: false,
  };
}

// ── Google apps ────────────────────────────────────────────────────────────────────────────────────────────

const LANGS = ['en-US', 'cs-CZ'];

/** production completed 320 + inProgress 330 @ 0.2; beta 331; internal 335; alpha 334; wear:production. */
function googleTickets(): MockGoogleApp {
  return {
    tracks: [
      track('production', 'production', [
        rel('320', 'completed', '3.2.0'),
        rel('330', 'inProgress', '3.3.0', { userFraction: 0.2 }),
      ]),
      track('beta', 'open', [rel('331', 'completed', '3.3.1')]),
      track('alpha', 'closed', [rel('334', 'completed', '3.3.2')]),
      track('internal', 'internal', [rel('335', 'completed', '3.4.0')]),
      track('wear:production', 'form_factor', [rel('9320', 'completed', '3.2.0-wear')]),
    ],
    summaries: {
      production: [summary('production', '320', 'PUBLISHED', '3.2.0'), summary('production', '330', 'PUBLISHED', '3.3.0')],
      beta: [summary('beta', '331', 'PUBLISHED', '3.3.1')],
      alpha: [summary('alpha', '334', 'PUBLISHED', '3.3.2')],
    },
    bundles: ['320', '330', '331', '334', '335', '336', '9320'],
    languages: LANGS,
    testers: {
      beta: ['acme-public-beta@googlegroups.com'],
      alpha: ['acme-qa@googlegroups.com'],
      internal: ['acme-devs@googlegroups.com'],
    },
    managedPublishing: false,
    openEdit: null,
  };
}

/** Managed publishing; 190 APPROVED_NOT_PUBLISHED. */
function googleScanner(): MockGoogleApp {
  return {
    tracks: [
      track('production', 'production', [rel('180', 'completed', '1.8.0'), rel('190', 'completed', '1.9.0')]),
      track('internal', 'internal', [rel('191', 'completed', '1.9.1')]),
    ],
    summaries: {
      production: [
        summary('production', '180', 'PUBLISHED', '1.8.0'),
        summary('production', '190', 'APPROVED_NOT_PUBLISHED', '1.9.0'),
      ],
    },
    bundles: ['180', '190', '191', '192'],
    languages: ['en-US'],
    testers: { internal: ['scanner-devs@googlegroups.com'] },
    managedPublishing: true,
    openEdit: null,
  };
}

/** production halted 199 (staged, fraction kept) over completed 198; NOT_APPROVED 200 on beta. */
function googleWallet(): MockGoogleApp {
  return {
    tracks: [
      track('production', 'production', [
        rel('198', 'completed', '1.9.8'),
        rel('199', 'halted', '1.9.9', { userFraction: 0.2 }),
      ]),
      track('beta', 'open', [rel('200', 'completed', '2.0.0')]),
    ],
    summaries: {
      production: [summary('production', '198', 'PUBLISHED', '1.9.8'), summary('production', '199', 'PUBLISHED', '1.9.9')],
      beta: [summary('beta', '200', 'NOT_APPROVED', '2.0.0')],
    },
    bundles: ['198', '199', '200', '201'],
    languages: LANGS,
    testers: { beta: ['wallet-beta@googlegroups.com'] },
    managedPublishing: false,
    openEdit: null,
  };
}

/**
 * First production release 10 IN_REVIEW. It is absent from the edit's track list (as Play may report it) and seen
 * only through releases.list, which exercises the summary-only classification path.
 */
function googleKiosk(): MockGoogleApp {
  return {
    tracks: [track('production', 'production', []), track('internal', 'internal', [rel('10', 'completed', '1.0.0')])],
    summaries: { production: [summary('production', '10', 'IN_REVIEW', '1.0.0')] },
    bundles: ['10', '11'],
    languages: ['en-US'],
    testers: { internal: ['kiosk-devs@googlegroups.com'] },
    managedPublishing: false,
    openEdit: null,
  };
}

/** A fresh, deeply independent copy of the seed on every call. */
export function seedFixture(): MockSeed {
  const ids = FIXTURE_IDS;
  return {
    apple: {
      [ids.apple.tickets]: acmeTickets(),
      [ids.apple.scanner]: acmeScanner(),
      [ids.apple.wallet]: acmeWallet(),
      [ids.apple.promo]: acmePromo(),
      [ids.apple.kiosk]: acmeKiosk(),
    },
    google: {
      [ids.google.tickets]: googleTickets(),
      [ids.google.scanner]: googleScanner(),
      [ids.google.wallet]: googleWallet(),
      [ids.google.kiosk]: googleKiosk(),
    },
  };
}
