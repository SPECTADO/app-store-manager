import type { AppleBuildMethods } from '@/lib/stores/apple/interface';
import type { AppleBetaGroup, AppleInventoryBuild } from '@/lib/stores/apple/types';
import type { StoreErrorKind } from '@/lib/stores/errors';
import type { MockAppleApp, MockBegin, MockWorld } from './fixture';
import { clone, mockError, nextId, nowIso } from './world';

/**
 * MOCK Apple builds methods (design v2-rework §2.5): the on-demand inventory, expire and the public link. `begin` is
 * the mock adapter's shared preamble (call log, bad-key auth, due transitions, injected faults).
 */

const LIMIT_MIN = 1;
const LIMIT_MAX = 10_000;
const JOIN_URL = 'https://testflight.apple.com/join/';

export function createMockAppleBuildMethods(begin: MockBegin): AppleBuildMethods {
  const fail = (op: string, kind: StoreErrorKind, message: string, code: string) =>
    mockError('apple', op, kind, message, { code });

  const appOf = (w: MockWorld, op: string, appId: string): MockAppleApp => {
    const app = w.apple[appId];
    if (!app) throw fail(op, 'not_found', `There is no app with id '${appId}'`, 'NOT_FOUND');
    return app;
  };

  return {
    async listBuilds(appId, opts) {
      const w = begin('listBuilds', [appId, opts]);
      const app = appOf(w, 'listBuilds', appId);
      const builds: AppleInventoryBuild[] = [...app.builds]
        .filter((b) => !opts?.groupId || b.groupIds.includes(opts.groupId))
        .sort((a, b) => b.uploadedDate.localeCompare(a.uploadedDate))
        .map((b) => {
          const v = app.versions.find((x) => x.build?.id === b.id);
          return {
            ...clone(b),
            storeVersion: v ? { id: v.id, versionString: v.versionString, state: v.state } : null,
          };
        });
      return { builds, groups: clone(app.groups), truncated: false };
    },

    async listBetaGroups(appId) {
      const w = begin('listBetaGroups', [appId]);
      return clone(appOf(w, 'listBetaGroups', appId).groups);
    },

    async expireBuild(buildId) {
      const op = 'expireBuild';
      const w = begin(op, [buildId]);
      for (const app of Object.values(w.apple)) {
        const b = app.builds.find((x) => x.id === buildId);
        if (!b) continue;
        if (b.expired) {
          throw fail(op, 'state_conflict', `Build ${b.number} is already expired`, 'STATE_ERROR');
        }
        b.expired = true;
        b.expirationDate = nowIso(w);
        b.internalState = 'EXPIRED';
        b.externalState = 'EXPIRED';
        b.groupIds = [];
        return;
      }
      throw fail(op, 'not_found', `There is no build with id '${buildId}'`, 'NOT_FOUND');
    },

    async updateGroupPublicLink(groupId, patch): Promise<AppleBetaGroup> {
      const op = 'updateGroupPublicLink';
      const w = begin(op, [groupId, patch]);
      const group = Object.values(w.apple)
        .flatMap((a) => a.groups)
        .find((g) => g.id === groupId);
      if (!group) throw fail(op, 'not_found', `There is no betaGroup with id '${groupId}'`, 'NOT_FOUND');
      if (group.isInternal) {
        throw fail(op, 'state_conflict', `Group '${group.name}' is internal and has no public link`, 'STATE_ERROR');
      }
      if (patch.limit !== undefined && patch.limit !== null) {
        if (!Number.isInteger(patch.limit) || patch.limit < LIMIT_MIN || patch.limit > LIMIT_MAX) {
          throw fail(
            op,
            'validation',
            `The public link limit must be a whole number from ${LIMIT_MIN} to ${LIMIT_MAX}`,
            'ENTITY_ERROR.ATTRIBUTE.INVALID',
          );
        }
      }
      if (patch.enabled === true && !group.publicLinkEnabled) {
        group.publicLinkId = group.publicLinkId ?? nextId(w);
        group.publicLink = `${JOIN_URL}${group.publicLinkId}`;
        group.publicLinkEnabled = true;
      } else if (patch.enabled === false) {
        group.publicLinkEnabled = false;
        group.publicLink = null; // the limit fields are kept
      }
      if (patch.limitEnabled !== undefined) group.publicLinkLimitEnabled = patch.limitEnabled;
      if (patch.limit !== undefined) group.publicLinkLimit = patch.limit;
      return clone(group);
    },
  };
}
