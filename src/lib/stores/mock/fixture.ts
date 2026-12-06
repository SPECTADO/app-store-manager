import { parseDate } from '@/lib/domain/stats/dates';
import type { AppleReportKind, StatsMetric } from '@/lib/domain/stats/types';
import type {
  AppleAppSummary,
  AppleBetaGroup,
  AppleBuild,
  AppleLocalization,
  AppleSubmission,
  AppleTeamInvitation,
  AppleTeamUser,
  AppleTester,
  AppleUserRole,
  AppleVersion,
  ApplePhasedRelease,
} from '@/lib/stores/apple/types';
import type { StoreErrorKind, StoreName } from '@/lib/stores/errors';
import type {
  PlayDeveloperUser,
  PlayReleaseSummary,
  PlayStatus,
  PlayTrack,
  PlayTrackRelease,
} from '@/lib/stores/google/types';
import { MOCK_GOOGLE_CLIENT_EMAIL } from './credentials';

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
  /** uploaded APK versionCodes (design v2-rework §2.5) */
  apks: string[];
  languages: string[];
  testers: Record<string /* track */, string[]>;
  managedPublishing: boolean;
  openEdit: { id: string; accountId: string } | null;
}

/** One ONGOING analytics report request in the mock world (docs/design/stats.md §8). */
export interface MockAppleStatsRequest {
  id: string;
  stoppedDueToInactivity: boolean;
  /** ms when the request was created; null = long before the world started (MOCK_STATS.historyDays of instances) */
  createdAt: number | null;
}

/** An extra instance added by the 'apple.instance.republish' fault: an existing processingDate, corrected values. */
export interface MockAppleRepublish {
  report: AppleReportKind;
  instanceId: string;
  processingDate: string;
  /** multiplier on mockStatValue for the dates it holds */
  factor: number;
}

/** Apple usage-stats state of one app (keyed by app id; mutated by the mock adapter). */
export interface MockAppleStats {
  request: MockAppleStatsRequest | null;
  /** ensureStatsSetup POST: 'forbidden' → 403 FORBIDDEN_ERROR with the observed body */
  setup: 'ok' | 'forbidden';
  /** App Sessions has no rows (< 5 devices): the active metric is n/a below_threshold */
  sessionsBelowThreshold: boolean;
  republished: MockAppleRepublish[];
}

/** Play statistics export of one package (keyed by package name, not account). */
export interface MockGoogleStats {
  /** which installs file exists per month: overview (+ country), country only, or none */
  file: 'overview' | 'country' | null;
}

export interface MockStatsSeed {
  apple: Record<string /* appId */, MockAppleStats>;
  google: Record<string /* packageName */, MockGoogleStats>;
}

/**
 * The App Store Connect team of every mock Apple account (design v2-rework §2.5; the world is not account-scoped).
 * An App Store Connect user of an app = a team user with `allAppsVisible` or the app in `visibleApps`.
 */
export interface MockAppleTeam {
  /** false → every team-user method answers 403 FORBIDDEN_ERROR (a key without the Admin role) */
  canManageUsers: boolean;
  users: AppleTeamUser[];
  invitations: AppleTeamInvitation[];
}

/** The Play developer account of every mock Google account (design v2-rework §2.5). */
export interface MockPlayDeveloper {
  developerId: string;
  /** false → every developer-user method answers permission (no "Admin (all permissions)") */
  canManageUsers: boolean;
  users: PlayDeveloperUser[];
}

export interface MockSeed {
  apple: Record<string /* appId */, MockAppleApp>;
  google: Record<string /* packageName */, MockGoogleApp>;
  /** usage stats (docs/design/stats.md §8) */
  stats: MockStatsSeed;
  /** store-account users (design v2-rework §2.5, ADR-0025) */
  appleTeam: MockAppleTeam;
  playDeveloper: MockPlayDeveloper;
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

/** The mock adapters' shared preamble (call log, bad-credential auth, due transitions, injected faults). */
export type MockBegin = (op: string, args: unknown[]) => MockWorld;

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
  /** the Developer ID of the mock Play developer account (entered by an admin; not stored on the seeded account) */
  googleDeveloperId: '4700000000000000001',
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
  return {
    id,
    name,
    isInternal,
    hasAccessToAllBuilds: false,
    publicLinkEnabled: false,
    publicLink: null,
    publicLinkId: null,
    publicLinkLimitEnabled: false,
    publicLinkLimit: null,
    ...extra,
  };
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

/**
 * Live 3.2.0 phased ACTIVE day 3 over 3.1.4; external 3.3.0 (415); internal 3.3.1 (420) via an all-builds group; draft
 * 3.3.1. Inventory-only builds (design v2-rework §2.5): 430 PROCESSING (newest), 418 INTERNAL_ONLY, 360 expired,
 * 355 INVALID. The public group has a link with a limit of 500.
 */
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
      build('b-t-430', '430', '3.4.0', day('10-12', '08:00:00'), {
        processingState: 'PROCESSING',
        usesNonExemptEncryption: null,
        internalState: 'PROCESSING',
        externalState: 'PROCESSING',
      }),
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
      build('b-t-418', '418', '3.3.1', day('10-07', '08:00:00'), {
        audience: 'INTERNAL_ONLY',
        internalState: 'IN_BETA_TESTING',
        externalState: null,
      }),
      build('b-t-400', '400', '3.2.0', day('09-19', '08:00:00'), {
        externalState: 'BETA_APPROVED',
        betaReview: { state: 'APPROVED', submittedDate: day('09-19', '09:00:00') },
      }),
      build('b-t-360', '360', '3.1.0', day('06-20', '08:00:00'), {
        expired: true,
        internalState: 'EXPIRED',
        externalState: 'EXPIRED',
      }),
      build('b-t-355', '355', '3.1.0', day('06-18', '08:00:00'), {
        processingState: 'INVALID',
        usesNonExemptEncryption: null,
        internalState: 'PROCESSING_EXCEPTION',
        externalState: 'PROCESSING_EXCEPTION',
      }),
    ].map(withExpiry),
    groups: [
      group('bg-t-public', 'Public Beta', false, {
        publicLinkEnabled: true,
        publicLink: 'https://testflight.apple.com/join/MOCKTIX1',
        publicLinkId: 'MOCKTIX1',
        publicLinkLimitEnabled: true,
        publicLinkLimit: 500,
      }),
      group('bg-t-team', 'Acme Team', true, { hasAccessToAllBuilds: true }),
      group('bg-t-qa', 'QA', true),
    ],
    testers: {
      'bg-t-public': [tester('bt-1', 'alice@example.com', 'Alice', 'Tester'), tester('bt-2', 'eve@example.com', 'Eve', 'Beta', 'INVITED')],
      'bg-t-team': [tester('bt-3', 'carol@acme.example', 'Carol', 'Dev')],
      'bg-t-qa': [tester('bt-4', 'bob@acme.example', 'Bob', 'QA')],
    },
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
    submissions: [],
    localizations: { 'asv-k-100': [{ id: 'loc-k-100-en', locale: 'en-US', whatsNew: null }] },
    betaInfoComplete: false,
    hasLiveHistory: false,
  };
}

// ── Google apps ────────────────────────────────────────────────────────────────────────────────────────────

const LANGS = ['en-US', 'cs-CZ'];

/** production completed 320 + inProgress 330 @ 0.2; beta 331; internal 335; alpha 334; empty closed partners; wear:production; APK 300. */
function googleTickets(): MockGoogleApp {
  return {
    tracks: [
      track('production', 'production', [
        rel('320', 'completed', '3.2.0'),
        rel('330', 'inProgress', '3.3.0', { userFraction: 0.2 }),
      ]),
      track('beta', 'open', [rel('331', 'completed', '3.3.1')]),
      track('alpha', 'closed', [rel('334', 'completed', '3.3.2')]),
      track('partners', 'closed', []),
      track('internal', 'internal', [rel('335', 'completed', '3.4.0')]),
      track('wear:production', 'form_factor', [rel('9320', 'completed', '3.2.0-wear')]),
    ],
    summaries: {
      production: [summary('production', '320', 'PUBLISHED', '3.2.0'), summary('production', '330', 'PUBLISHED', '3.3.0')],
      beta: [summary('beta', '331', 'PUBLISHED', '3.3.1')],
      alpha: [summary('alpha', '334', 'PUBLISHED', '3.3.2')],
    },
    bundles: ['320', '330', '331', '334', '335', '336', '9320'],
    apks: ['300'],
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
    apks: [],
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
    apks: [],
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
    apks: [],
    languages: ['en-US'],
    testers: { internal: ['kiosk-devs@googlegroups.com'] },
    managedPublishing: false,
    openEdit: null,
  };
}

// ── Store-account users (design v2-rework §2.5) ────────────────────────────────────────────────────────────

function teamUser(
  id: string,
  username: string,
  name: [string, string],
  roles: AppleUserRole[],
  visibleAppIds: string[] | 'all',
): AppleTeamUser {
  const all = visibleAppIds === 'all';
  return {
    id,
    username,
    firstName: name[0],
    lastName: name[1],
    roles,
    allAppsVisible: all,
    provisioningAllowed: false,
    visibleApps: all ? [] : visibleAppIds.map(visibleApp),
    visibleAppsTruncated: false,
  };
}

function visibleApp(id: string): { id: string; name: string | null } {
  return { id, name: APPLE_APP_NAMES[id] ?? null };
}

const APPLE_APP_NAMES: Record<string, string> = {
  [FIXTURE_IDS.apple.tickets]: 'Acme Tickets',
  [FIXTURE_IDS.apple.scanner]: 'Acme Scanner',
  [FIXTURE_IDS.apple.wallet]: 'Acme Wallet',
  [FIXTURE_IDS.apple.promo]: 'Acme Promo',
  [FIXTURE_IDS.apple.kiosk]: 'Acme Kiosk',
};

/**
 * The account holder, an admin, a finance user, and the App Store Connect users that may join internal groups
 * (each with exactly the apps whose internal groups they may join); one pending invitation.
 */
function appleTeamSeed(): MockAppleTeam {
  const a = FIXTURE_IDS.apple;
  return {
    canManageUsers: true,
    users: [
      teamUser('ascu-owner', 'owner@acme.example', ['Olivia', 'Owner'], ['ACCOUNT_HOLDER', 'ADMIN'], 'all'),
      teamUser('ascu-alice', 'alice@acme.example', ['Alice', 'Admin'], ['ADMIN'], 'all'),
      teamUser('ascu-finance', 'finance@acme.example', ['Fiona', 'Finance'], ['FINANCE'], 'all'),
      teamUser('ascu-bob', 'bob@acme.example', ['Bob', 'QA'], ['DEVELOPER'], [a.tickets]),
      teamUser('ascu-carol', 'carol@acme.example', ['Carol', 'Dev'], ['DEVELOPER'], [a.tickets, a.kiosk]),
      teamUser('ascu-dave', 'dave@acme.example', ['Dave', 'Dev'], ['APP_MANAGER'], [a.tickets, a.wallet]),
      teamUser('ascu-qa', 'qa@acme.example', ['Quinn', 'QA'], ['DEVELOPER'], [a.scanner]),
    ],
    invitations: [
      {
        id: 'ascinv-erin',
        email: 'erin@acme.example',
        firstName: 'Erin',
        lastName: 'New',
        roles: ['DEVELOPER'],
        allAppsVisible: false,
        provisioningAllowed: false,
        visibleApps: [visibleApp(a.tickets)],
        visibleAppsTruncated: false,
        expirationDate: day('10-14'),
      },
    ],
  };
}

function devUser(email: string, accessState: string, extra: Partial<PlayDeveloperUser> = {}): PlayDeveloperUser {
  return {
    email,
    accessState,
    developerAccountPermissions: [],
    grants: [],
    partial: false,
    expirationTime: null,
    ...extra,
  };
}

/**
 * The owner (partial: not manageable by the API), the mock service account with "Admin (all permissions)" (its
 * email is the account's keyIdentity, which the self-lockout guard compares against), a user with a Tickets grant,
 * one pending and one expired invitation.
 */
function playDeveloperSeed(): MockPlayDeveloper {
  return {
    developerId: FIXTURE_IDS.googleDeveloperId,
    canManageUsers: true,
    users: [
      devUser('owner@acme.example', 'ACCESS_GRANTED', {
        developerAccountPermissions: ['CAN_MANAGE_PERMISSIONS_GLOBAL'],
        partial: true,
      }),
      devUser(MOCK_GOOGLE_CLIENT_EMAIL, 'ACCESS_GRANTED', {
        developerAccountPermissions: ['CAN_MANAGE_PERMISSIONS_GLOBAL'],
      }),
      devUser('tess@acme.example', 'ACCESS_GRANTED', {
        developerAccountPermissions: ['CAN_VIEW_APP_QUALITY_GLOBAL'],
        grants: [
          {
            packageName: FIXTURE_IDS.google.tickets,
            appLevelPermissions: ['CAN_MANAGE_TRACK_APKS', 'CAN_MANAGE_TRACK_USERS'],
          },
        ],
      }),
      devUser('ivan@acme.example', 'INVITED', {
        developerAccountPermissions: ['CAN_VIEW_FINANCIAL_DATA_GLOBAL'],
        expirationTime: day('10-20'),
      }),
      devUser('olga@acme.example', 'INVITATION_EXPIRED', {
        developerAccountPermissions: ['CAN_REPLY_TO_REVIEWS_GLOBAL'],
        expirationTime: day('09-01'),
      }),
    ],
  };
}

// ── Usage stats (docs/design/stats.md §8) ──────────────────────────────────────────────────────────────────

/** Mock usage-stats timing and special values. */
export const MOCK_STATS = {
  /** one Apple instance per mock day at 06:00 UTC (after the 04:30 cron: a scheduled run sees D−1 as newest) */
  instanceHourUtc: 6,
  /** instance D holds D−2 (final) and D−1 (provisional: value × this factor, replaced the next day) */
  provisionalFactor: 0.9,
  /** a request created in the mock gets its first instance 3 × reviewDelayMs later (collecting until then) */
  firstInstanceDelayReviews: 3,
  /** a request with createdAt null has this many days of instances */
  historyDays: 40,
  /** Play: newest date in the export = todayPT − 4 */
  playLagDays: 4,
  /** Play bucket ids the mock rejects: permission / not_found; any other valid id works */
  bucketForbidden: 'pubsite_prod_rev_403',
  bucketNotFound: 'pubsite_prod_rev_404',
  /** Play: countries of the per-country file */
  playCountries: ['US', 'DE', 'CZ'],
} as const;

/**
 * The analytics reports a mock request lists (ids `r<n>-<requestId>`). Names and categories as observed live on
 * 2026-10-13 (docs/research/apple-analytics-reports.md "Live observations"; every entry is in reports-page.json).
 */
export const MOCK_ANALYTICS_REPORTS: readonly { n: number; name: string; category: string }[] = [
  { n: 4, name: 'App Store Discovery and Engagement Standard', category: 'APP_STORE_ENGAGEMENT' },
  { n: 5, name: 'App Store Discovery and Engagement Detailed', category: 'APP_STORE_ENGAGEMENT' },
  { n: 12, name: 'App Downloads Standard', category: 'COMMERCE' },
  { n: 13, name: 'App Downloads Detailed', category: 'COMMERCE' },
  { n: 21, name: 'App Store Installation and Deletion Standard', category: 'APP_USAGE' },
  { n: 22, name: 'App Store Installation and Deletion Detailed', category: 'APP_USAGE' },
  { n: 25, name: 'App Sessions Standard', category: 'APP_USAGE' },
  { n: 26, name: 'App Sessions Detailed', category: 'APP_USAGE' },
  { n: 30, name: 'App Opt In', category: 'APP_USAGE' },
  { n: 31, name: 'Platform App Installs', category: 'APP_USAGE' },
  { n: 64, name: 'App Sessions Context', category: 'FRAMEWORK_USAGE' },
];

const STATS_REQUEST_IDS = {
  tickets: '6f1c0a00-5d1e-4c2a-9b00-000000000001',
  promo: '6f1c0a00-5d1e-4c2a-9b00-000000000004',
  kiosk: '6f1c0a00-5d1e-4c2a-9b00-000000000005',
} as const;

function appleStats(request: MockAppleStatsRequest | null, extra: Partial<MockAppleStats> = {}): MockAppleStats {
  return { request, setup: 'ok', sessionsBelowThreshold: false, republished: [], ...extra };
}

/**
 * Apple: tickets ONGOING with 40 days of instances; scanner none (POST succeeds, collecting until the first
 * instance); wallet none and the POST is refused (403); promo below threshold (active n/a); kiosk stopped due to
 * inactivity (recreate). Google: tickets overview, scanner country only, wallet no files, kiosk overview.
 */
function statsSeed(): MockStatsSeed {
  const a = FIXTURE_IDS.apple;
  const g = FIXTURE_IDS.google;
  return {
    apple: {
      [a.tickets]: appleStats({ id: STATS_REQUEST_IDS.tickets, stoppedDueToInactivity: false, createdAt: null }),
      [a.scanner]: appleStats(null),
      [a.wallet]: appleStats(null, { setup: 'forbidden' }),
      [a.promo]: appleStats(
        { id: STATS_REQUEST_IDS.promo, stoppedDueToInactivity: false, createdAt: null },
        { sessionsBelowThreshold: true },
      ),
      [a.kiosk]: appleStats({ id: STATS_REQUEST_IDS.kiosk, stoppedDueToInactivity: true, createdAt: null }),
    },
    google: {
      [g.tickets]: { file: 'overview' },
      [g.scanner]: { file: 'country' },
      [g.wallet]: { file: null },
      [g.kiosk]: { file: 'overview' },
    },
  };
}

/** FNV-1a 32-bit → [0, 1). Deterministic across runs and platforms. */
function hash01(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h / 0x1_0000_0000;
}

/** Typical daily magnitude per metric (scaled 0.5–2× per app). */
const MOCK_STAT_BASE: Record<StatsMetric, number> = {
  apple_first_time_downloads: 120,
  apple_redownloads: 25,
  apple_active_devices: 900,
  play_user_installs: 80,
  play_active_devices: 15_000,
};

/** Sunday … Saturday */
const WEEKDAY_FACTOR = [0.8, 1, 1.05, 1.05, 1.1, 1.15, 0.9] as const;

/**
 * Deterministic mock value of one metric on one date for a store ref (Apple app id | package name): a per-app
 * scale, a weekday curve and ±15 % daily noise, all from a hash of ref + metric + date. `play_active_devices` is a
 * stock (±2 %, flat week). Apple sessions of promo are always null (below threshold).
 */
export function mockStatValue(ref: string, metric: StatsMetric, date: string): number | null {
  if (metric === 'apple_active_devices' && ref === FIXTURE_IDS.apple.promo) return null;
  const scale = 0.5 + hash01(`${ref}|${metric}`) * 1.5;
  const weekday = new Date(parseDate(date)).getUTCDay();
  const stock = metric === 'play_active_devices';
  const weekdayFactor = stock ? 1 : (WEEKDAY_FACTOR[weekday] ?? 1);
  const noise = stock ? 0.98 + hash01(`${ref}|${metric}|${date}`) * 0.04 : 0.85 + hash01(`${ref}|${metric}|${date}`) * 0.3;
  return Math.max(0, Math.round(MOCK_STAT_BASE[metric] * scale * weekdayFactor * noise));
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
    stats: statsSeed(),
    appleTeam: appleTeamSeed(),
    playDeveloper: playDeveloperSeed(),
  };
}
