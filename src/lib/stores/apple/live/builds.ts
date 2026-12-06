import { appleVersionState } from '@/lib/domain/release-stage';
import type { AppleBuildMethods } from '@/lib/stores/apple/interface';
import type { AppleBetaGroup, AppleBuildInventory, AppleInventoryBuild } from '@/lib/stores/apple/types';
import { type AppleClient, type GetOptions, type JsonApiDocument, indexIncluded, qs, relId, seg } from './client';
import { unexpectedResponse } from './errors';
import { attrs, lookup, normalizeBuild, normalizeGroup, str } from './parse';
import { z } from 'zod';

/**
 * Build inventory, build expiry and the public link of a beta group (design v2-rework §2.3, ADR-0024/ADR-0015).
 * Pure I/O over the shared client; throws only StoreError.
 */

/** 200 builds per page, at most 5 pages (1000 builds) */
const PAGE_SIZE = 200;
export const MAX_INVENTORY_PAGES = 5;

/** `GET /v1/builds` of listBuilds: every state, expired or not; the app store version comes with `include`. */
const inventoryQuery = (appId: string, groupId: string | undefined) =>
  qs`filter[app]=${appId}` +
  (groupId ? qs`&filter[betaGroups]=${groupId}` : '') +
  `&filter[preReleaseVersion.platform]=IOS&sort=-uploadedDate&limit=${PAGE_SIZE}` +
  '&include=preReleaseVersion,buildBetaDetail,betaGroups,appStoreVersion,betaAppReviewSubmission&limit[betaGroups]=50' +
  '&fields[builds]=version,uploadedDate,expirationDate,expired,processingState,buildAudienceType,usesNonExemptEncryption,preReleaseVersion,buildBetaDetail,betaGroups,appStoreVersion,betaAppReviewSubmission' +
  '&fields[preReleaseVersions]=version,platform' +
  '&fields[buildBetaDetails]=internalBuildState,externalBuildState,autoNotifyEnabled' +
  '&fields[betaGroups]=name,isInternalGroup,publicLinkEnabled,publicLink,hasAccessToAllBuilds,publicLinkId,publicLinkLimitEnabled,publicLinkLimit' +
  '&fields[betaAppReviewSubmissions]=betaReviewState,submittedDate' +
  '&fields[appStoreVersions]=versionString,appVersionState,appStoreState';

const storeVersionAttrs = z.object({ versionString: str, appVersionState: str, appStoreState: str });

/** sync call C: the beta groups of an app */
export async function readBetaGroups(client: AppleClient, op: string, appId: string, o?: GetOptions): Promise<AppleBetaGroup[]> {
  const doc = await client.getAll(op, `/v1/apps/${seg(appId)}/betaGroups`, 'limit=200', o);
  return doc.data.map((r) => normalizeGroup(r, op));
}

function normalizeInventory(doc: JsonApiDocument, op: string): AppleInventoryBuild[] {
  const inc = indexIncluded(doc.included);
  return doc.data.map((r) => {
    const versionRes = lookup(inc, 'appStoreVersions', relId(r, 'appStoreVersion'));
    let storeVersion: AppleInventoryBuild['storeVersion'] = null;
    if (versionRes) {
      const v = attrs(storeVersionAttrs, versionRes, op);
      storeVersion = {
        id: versionRes.id,
        versionString: v.versionString ?? '',
        state: appleVersionState(v.appVersionState, v.appStoreState),
      };
    }
    return { ...normalizeBuild(r, inc, op), storeVersion };
  });
}

export function createAppleBuildMethods(client: AppleClient): AppleBuildMethods {
  return {
    async listBuilds(appId, opts = {}): Promise<AppleBuildInventory> {
      const op = 'listBuilds';
      const maxPages = Math.min(Math.max(Math.trunc(opts.maxPages ?? MAX_INVENTORY_PAGES), 1), MAX_INVENTORY_PAGES);
      const readBuilds = async () => {
        const builds: AppleInventoryBuild[] = [];
        let doc = await client.get(op, '/v1/builds', inventoryQuery(appId, opts.groupId));
        builds.push(...normalizeInventory(doc, op));
        for (let page = 1; doc.next && page < maxPages; page++) {
          doc = await client.getNext(op, doc.next);
          builds.push(...normalizeInventory(doc, op));
        }
        return { builds, truncated: doc.next !== null };
      };
      const [{ builds, truncated }, groups] = await Promise.all([readBuilds(), readBetaGroups(client, op, appId)]);
      return { builds, groups, truncated };
    },

    listBetaGroups: (appId) => readBetaGroups(client, 'listBetaGroups', appId),

    async expireBuild(buildId) {
      // irreversible and one-way: only `expired: true` is ever sent (409 → state_conflict, 422 → validation)
      await client.send('expireBuild', 'PATCH', `/v1/builds/${seg(buildId)}`, {
        data: { type: 'builds', id: buildId, attributes: { expired: true } },
      });
    },

    async updateGroupPublicLink(groupId, patch) {
      const op = 'updateGroupPublicLink';
      const attributes: Record<string, boolean | number | null> = {};
      if (patch.enabled !== undefined) attributes.publicLinkEnabled = patch.enabled;
      if (patch.limitEnabled !== undefined) attributes.publicLinkLimitEnabled = patch.limitEnabled;
      if (patch.limit !== undefined) attributes.publicLinkLimit = patch.limit;
      const doc = await client.send(op, 'PATCH', `/v1/betaGroups/${seg(groupId)}`, {
        data: { type: 'betaGroups', id: groupId, attributes },
      });
      const group = doc?.data[0];
      if (!group) throw unexpectedResponse(op, 'missing data');
      return normalizeGroup(group, op);
    },
  };
}

