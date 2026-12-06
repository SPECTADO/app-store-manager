import type {
  AppleAppState,
  AppleBetaGroup,
  AppleBuild,
  AppleInventoryBuild,
  AppleSubmission,
  AppleTeamInvitation,
  AppleTeamUser,
  AppleVersion,
} from '@/lib/stores/apple/types';
import type {
  GoogleAppState,
  PlayDeveloperUser,
  PlayReleaseSummary,
  PlayTrack,
  PlayTrackKind,
  PlayTrackRelease,
} from '@/lib/stores/google/types';

/** Small hand-built states for table tests (testing.md §4). Every builder takes a partial override. */

export function aVersion(over: Partial<AppleVersion> = {}): AppleVersion {
  return {
    id: 'asv-1',
    versionString: '1.0.0',
    state: 'PREPARE_FOR_SUBMISSION',
    legacyState: null,
    releaseType: 'MANUAL',
    earliestReleaseDate: null,
    createdDate: '2026-10-01T10:00:00Z',
    build: null,
    phased: null,
    ...over,
  };
}

export function aPhased(over: Partial<NonNullable<AppleVersion['phased']>> = {}): NonNullable<AppleVersion['phased']> {
  return { id: 'pr-1', state: 'INACTIVE', startDate: null, day: null, totalPauseDuration: null, ...over };
}

export function aBuild(over: Partial<AppleBuild> = {}): AppleBuild {
  return {
    id: 'b-1',
    number: '1',
    marketingVersion: '1.0.0',
    uploadedDate: '2026-10-01T08:00:00Z',
    expirationDate: '2026-12-30T08:00:00Z',
    expired: false,
    processingState: 'VALID',
    audience: 'APP_STORE_ELIGIBLE',
    usesNonExemptEncryption: false,
    internalState: 'IN_BETA_TESTING',
    externalState: 'READY_FOR_BETA_SUBMISSION',
    betaReview: null,
    groupIds: [],
    ...over,
  };
}

export function aGroup(over: Partial<AppleBetaGroup> = {}): AppleBetaGroup {
  return {
    id: 'bg-1',
    name: 'Beta',
    isInternal: false,
    hasAccessToAllBuilds: false,
    publicLinkEnabled: false,
    publicLink: null,
    publicLinkId: null,
    publicLinkLimitEnabled: false,
    publicLinkLimit: null,
    ...over,
  };
}

/** A build of the on-demand inventory (design v2-rework §2.2); no store version unless given. */
export function anInventoryBuild(over: Partial<AppleInventoryBuild> = {}): AppleInventoryBuild {
  return { ...aBuild(), storeVersion: null, ...over };
}

/** An App Store Connect team user (design v2-rework §2.2): a developer limited to no apps unless given. */
export function aTeamUser(over: Partial<AppleTeamUser> = {}): AppleTeamUser {
  return {
    id: 'ascu-1',
    username: 'user@example.com',
    firstName: 'Test',
    lastName: 'User',
    roles: ['DEVELOPER'],
    allAppsVisible: false,
    provisioningAllowed: false,
    visibleApps: [],
    visibleAppsTruncated: false,
    ...over,
  };
}

export function aTeamInvitation(over: Partial<AppleTeamInvitation> = {}): AppleTeamInvitation {
  return {
    id: 'ascinv-1',
    email: 'invitee@example.com',
    firstName: 'New',
    lastName: 'User',
    roles: ['DEVELOPER'],
    allAppsVisible: false,
    provisioningAllowed: false,
    visibleApps: [],
    visibleAppsTruncated: false,
    expirationDate: null,
    ...over,
  };
}

export function aSubmission(over: Partial<AppleSubmission> = {}): AppleSubmission {
  return { id: 'rs-1', state: 'READY_FOR_REVIEW', versionId: 'asv-1', items: [], ...over };
}

export function anAppleState(over: Partial<AppleAppState> = {}): AppleAppState {
  return { appId: '1500000099', versions: [], builds: [], groups: [], rateLimit: null, ...over };
}

export function aRelease(over: Partial<PlayTrackRelease> = {}): PlayTrackRelease {
  return { name: null, versionCodes: ['1'], status: 'completed', userFraction: null, releaseNotes: [], ...over };
}

const kindOf = (track: string): PlayTrackKind =>
  track === 'production'
    ? 'production'
    : track === 'beta'
      ? 'open'
      : track === 'internal' || track === 'qa'
        ? 'internal'
        : track.includes(':')
          ? 'form_factor'
          : 'closed';

export function aTrack(over: Partial<PlayTrack> = {}): PlayTrack {
  const track = over.track ?? 'production';
  return { track, kind: kindOf(track), releases: [], ...over };
}

export function aSummary(over: Partial<PlayReleaseSummary> = {}): PlayReleaseSummary {
  return { releaseName: null, track: 'production', versionCodes: ['1'], lifecycle: 'PUBLISHED', ...over };
}

/** A Play developer-account user (design v2-rework §2.4): access granted, no permissions unless given. */
export function aDeveloperUser(over: Partial<PlayDeveloperUser> = {}): PlayDeveloperUser {
  return {
    email: 'user@example.com',
    accessState: 'ACCESS_GRANTED',
    developerAccountPermissions: [],
    grants: [],
    partial: false,
    expirationTime: null,
    ...over,
  };
}

export function aGoogleState(over: Partial<GoogleAppState> = {}): GoogleAppState {
  return { packageName: 'com.example.app', tracks: [], summaries: {}, ...over };
}
