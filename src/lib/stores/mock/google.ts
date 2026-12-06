import { createHash } from 'node:crypto';
import { CHANGES_ALREADY_IN_REVIEW, IN_REVIEW_MESSAGE, type StoreErrorKind, isStoreError } from '@/lib/stores/errors';
import { withEditLock } from '@/lib/stores/google/edit-lock';
import type { GoogleStore } from '@/lib/stores/google/interface';
import { type PlanContext, planTrackUpdate, releaseKey } from '@/lib/stores/google/plan-track-update';
import type {
  GoogleAppState,
  PlayBuildInventory,
  PlayCommitResult,
  PlayReleaseContext,
  PlayReleaseSummary,
  PlayTrack,
  PlayTrackRelease,
  PromoteInput,
  RolloutInput,
} from '@/lib/stores/google/types';
import { MOCK_BAD_GOOGLE_EMAIL_PREFIX, type MockGoogleApp, type MockWorld } from './fixture';
import { createMockGoogleStatsMethods } from './google-stats';
import { createMockGoogleUserMethods } from './google-users';
import { mockIconRead } from './icon';
import { applyDue, schedulePlayReview, unschedule } from './transitions';
import {
  type MockErrorInit,
  type WorldSource,
  clone,
  mockError,
  nextId,
  recordCall,
  resolveWorld,
  throwFault,
  yieldTurn,
} from './world';

/**
 * MOCK GoogleStore (store-adapter.md §5). It runs the same edit protocol as LIVE (account edit lock, insert,
 * reads, planTrackUpdate, PUT, validate, commit with ERROR_IF_IN_REVIEW semantics, delete in finally) against
 * the world. Inserting an edit replaces the package's open edit, and any later call with the old edit id fails
 * with `edit_invalid`, so a lock violation becomes visible in tests.
 */

export interface MockGoogleOptions {
  /** only clientEmail matters: 'bad@…' → auth on every call */
  credentials: { clientEmail: string };
  /** edit-lock key (the store account id) */
  accountId: string;
  /** explicit world (tests) or omitted: the runtime world, resolved on every call */
  world?: WorldSource;
}

const SUMMARY_KINDS: readonly PlayTrack['kind'][] = ['production', 'open', 'closed'];

// ── Edit primitives (exported for tests of the "second edit invalidates the first" rule) ─────────────────────

export function insertEdit(world: MockWorld, pkg: string, accountId: string): string {
  const app = world.google[pkg];
  if (!app) throw notFound('edits.insert', pkg);
  const id = nextId(world);
  app.openEdit = { id, accountId };
  return id;
}

export function assertEdit(world: MockWorld, pkg: string, editId: string, op = 'edit'): void {
  if (world.google[pkg]?.openEdit?.id !== editId) {
    throw mockError('google', op, 'edit_invalid', `This Edit has been deleted: ${editId}`, { code: 'editNotFound', httpStatus: 404 });
  }
}

/** Deleting an edit that is no longer open is ignored (a 404 on delete is ignored by LIVE too). */
export function deleteEdit(world: MockWorld, pkg: string, editId: string): void {
  const app = world.google[pkg];
  if (app?.openEdit?.id === editId) app.openEdit = null;
}

function notFound(op: string, pkg: string) {
  return mockError('google', op, 'not_found', `Package not found: ${pkg}.`, { code: 'applicationNotFound' });
}

interface Edit {
  id: string;
  app: MockGoogleApp;
  /** one edit-scoped API call: yields (like a round trip), then checks that the edit is still open */
  call(op: string): Promise<void>;
  commit(): void;
}

export function createMockGoogleStore(opts: MockGoogleOptions): GoogleStore {
  const fail = (op: string, kind: StoreErrorKind, message: string, init?: MockErrorInit) =>
    mockError('google', op, kind, message, init);

  function begin(op: string, args: unknown[]): MockWorld {
    const w = resolveWorld(opts.world);
    recordCall(w, 'google', op, args);
    if (opts.credentials.clientEmail.toLowerCase().startsWith(MOCK_BAD_GOOGLE_EMAIL_PREFIX)) {
      throw fail(op, 'auth', 'invalid_grant: Invalid JWT Signature.', { code: 'UNAUTHENTICATED' });
    }
    applyDue(w);
    throwFault(w, 'google', op);
    return w;
  }

  /** E{…}: lock → insert → fn → delete in finally unless committed. */
  function editSession<T>(w: MockWorld, pkg: string, op: string, fn: (edit: Edit) => Promise<T>): Promise<T> {
    return withEditLock(
      opts.accountId,
      async () => {
        const app = w.google[pkg];
        if (!app) throw notFound(op, pkg);
        const id = insertEdit(w, pkg, opts.accountId);
        let committed = false;
        const edit: Edit = {
          id,
          app,
          async call(step) {
            await yieldTurn();
            assertEdit(w, pkg, id, op);
            throwFault(w, 'google', `${op}.${step}`);
          },
          commit() {
            committed = true;
            app.openEdit = null;
          },
        };
        try {
          return await fn(edit);
        } finally {
          if (!committed) deleteEdit(w, pkg, id);
        }
      },
      { op },
    );
  }

  function trackOf(op: string, app: MockGoogleApp, track: string): PlayTrack {
    const t = app.tracks.find((x) => x.track === track);
    if (!t) throw fail(op, 'not_found', `Track not found: ${track}.`, { code: 'notFound' });
    return t;
  }

  /** promote / updateRollout: plan on a fresh read, PUT, validate, commit; one full re-run on edit_invalid. */
  async function commitTrack(op: string, pkg: string, intent: PromoteInput | RolloutInput): Promise<PlayCommitResult> {
    const w = begin(op, [pkg, intent]);
    const attempt = () =>
      editSession(w, pkg, op, async (edit) => {
        await edit.call('tracks.get');
        const track = trackOf(op, edit.app, intent.track);
        const notes = 'notes' in intent ? intent.notes : undefined;
        if (notes !== undefined) await edit.call('listings.list');
        const ctx: PlanContext = {
          languages: notes !== undefined ? [...edit.app.languages] : [],
          candidates: candidates(edit.app),
          knownReleases: edit.app.tracks.flatMap((t) => t.releases),
          notApprovedKeys: (edit.app.summaries[track.track] ?? [])
            .filter((s) => s.lifecycle === 'NOT_APPROVED')
            .map(releaseKey),
        };
        const plan = planTrackUpdate(clone(track.releases), intent, ctx);
        await edit.call('tracks.update');
        await edit.call('validate');
        const unknown = plan.releases.flatMap((r) => r.versionCodes).find((vc) => !edit.app.bundles.includes(vc) && !edit.app.apks.includes(vc));
        if (unknown) {
          throw fail(op, 'validation', `Version code ${unknown} has not been uploaded`, { code: 'INVALID_ARGUMENT', httpStatus: 400 });
        }
        await edit.call('commit');
        if (Object.values(edit.app.summaries).some((list) => list.some((s) => s.lifecycle === 'IN_REVIEW'))) {
          throw fail(op, 'state_conflict', IN_REVIEW_MESSAGE, { code: CHANGES_ALREADY_IN_REVIEW, httpStatus: 400 });
        }
        applyCommit(w, pkg, edit.app, track, plan.releases, 'op' in intent);
        edit.commit();
        return { editId: edit.id, sent: clone(plan.releases), superseded: plan.superseded, retired: plan.retired };
      });
    try {
      return await attempt();
    } catch (e) {
      if (isStoreError(e) && e.kind === 'edit_invalid') return attempt();
      throw e;
    }
  }

  return {
    ...createMockGoogleStatsMethods(begin),
    ...createMockGoogleUserMethods(begin),

    async testConnection() {
      begin('testConnection', []);
    },

    async verifyPackage(pkg) {
      const w = begin('verifyPackage', [pkg]);
      await editSession(w, pkg, 'verifyPackage', async () => undefined);
    },

    async readIcon(pkg, knownKey) {
      const op = 'readIcon';
      const w = begin(op, [pkg]);
      await editSession(w, pkg, op, (edit) => edit.call('images.list'));
      return mockIconRead('google', pkg, knownKey);
    },

    async readAppState(pkg): Promise<GoogleAppState> {
      const op = 'readAppState';
      const w = begin(op, [pkg]);
      const tracks = await editSession(w, pkg, op, async (edit) => {
        await edit.call('tracks.list');
        return clone(edit.app.tracks);
      });
      // releases.list runs outside the lock (no edit), for every production / open / closed track
      const app = w.google[pkg];
      const summaries: GoogleAppState['summaries'] = {};
      for (const t of tracks.filter((x) => SUMMARY_KINDS.includes(x.kind))) {
        try {
          throwFault(w, 'google', 'releases.list');
          summaries[t.track] = clone(app?.summaries[t.track] ?? []);
        } catch (e) {
          if (!isStoreError(e)) throw e;
          summaries[t.track] = { error: e.toJSON() };
        }
      }
      return { packageName: pkg, tracks, summaries };
    },

    async getReleaseContext(pkg): Promise<PlayReleaseContext> {
      const op = 'getReleaseContext';
      const w = begin(op, [pkg]);
      return editSession(w, pkg, op, async (edit) => {
        await edit.call('tracks.list');
        await edit.call('bundles.list');
        await edit.call('apks.list');
        await edit.call('listings.list');
        await edit.call('details.get');
        return {
          tracks: clone(edit.app.tracks),
          bundles: edit.app.bundles.map((versionCode) => ({ versionCode, sha256: sha256(`${pkg}:${versionCode}`) })),
          apks: edit.app.apks.map((versionCode) => ({ versionCode, sha256: sha256(`${pkg}:apk:${versionCode}`) })),
          languages: [...edit.app.languages],
          defaultLanguage: edit.app.languages[0] ?? null,
          productionSummaries: clone(edit.app.summaries.production ?? []),
        };
      });
    },

    async listBuilds(pkg): Promise<PlayBuildInventory> {
      const op = 'listBuilds';
      const w = begin(op, [pkg]);
      return editSession(w, pkg, op, async (edit) => {
        await edit.call('bundles.list');
        await edit.call('apks.list');
        await edit.call('tracks.list');
        return {
          artifacts: [
            ...edit.app.bundles.map((versionCode) => ({ versionCode, type: 'bundle' as const, sha256: sha256(`${pkg}:${versionCode}`) })),
            ...edit.app.apks.map((versionCode) => ({ versionCode, type: 'apk' as const, sha256: sha256(`${pkg}:apk:${versionCode}`) })),
          ],
          tracks: clone(edit.app.tracks),
        };
      });
    },

    async getTrackTesters(pkg, track) {
      const op = 'getTrackTesters';
      const w = begin(op, [pkg, track]);
      return editSession(w, pkg, op, async (edit) => {
        await edit.call('testers.get');
        trackOf(op, edit.app, track);
        return { googleGroups: [...(edit.app.testers[track] ?? [])] };
      });
    },

    promote(pkg, input) {
      return commitTrack('promote', pkg, input);
    },

    updateRollout(pkg, input) {
      return commitTrack('updateRollout', pkg, input);
    },
  };
}

function candidates(app: MockGoogleApp): string[] {
  return [...new Set([...app.bundles, ...app.apks, ...app.tracks.flatMap((t) => t.releases.flatMap((r) => r.versionCodes))])];
}

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/**
 * Applies a committed track and rebuilds its release summaries: a release that was already on the track keeps its
 * lifecycle (rollout changes are not reviewed), a draft is DRAFT, a new production release goes IN_REVIEW and is
 * decided after two review delays, and a new testing-track release is PUBLISHED at once. Internal and form-factor
 * tracks have no summaries (sync never lists them).
 */
function applyCommit(
  world: MockWorld,
  pkg: string,
  app: MockGoogleApp,
  track: PlayTrack,
  releases: PlayTrackRelease[],
  rolloutOnly: boolean,
): void {
  const before = track.releases.map(releaseKey);
  track.releases = clone(releases);
  if (!SUMMARY_KINDS.includes(track.kind)) return;
  const prev = app.summaries[track.track] ?? [];
  const next: PlayReleaseSummary[] = releases.map((r) => {
    const key = releaseKey(r);
    const existing = prev.find((s) => releaseKey(s) === key);
    const base = { releaseName: r.name, track: track.track, versionCodes: [...r.versionCodes] };
    if (r.status === 'draft') return { ...base, lifecycle: 'DRAFT' };
    if (existing && existing.lifecycle !== 'DRAFT' && (rolloutOnly || before.includes(key))) {
      return { ...base, lifecycle: existing.lifecycle };
    }
    if (track.kind === 'production') {
      schedulePlayReview(world, pkg, track.track, key);
      return { ...base, lifecycle: 'IN_REVIEW' };
    }
    return { ...base, lifecycle: 'PUBLISHED' };
  });
  for (const s of prev) {
    if (!next.some((n) => releaseKey(n) === releaseKey(s))) unschedule(world, `play:${track.track}:${releaseKey(s)}:`);
  }
  app.summaries[track.track] = next;
}
