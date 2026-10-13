import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { classifyApple } from '@/lib/domain/classify-apple';
import { isIsoDate } from '@/lib/domain/stats/dates';
import type { AppleStore } from '@/lib/stores/apple/interface';
import type { AppleBuild, AppleStatsRequest } from '@/lib/stores/apple/types';
import { StoreError, type StoreErrorKind } from '@/lib/stores/errors';
import { sniffImageType } from '@/lib/stores/icon';

/**
 * AppleStore contract suite (testing.md §3). One definition, two runners: MOCK (always, mutations on) and LIVE
 * (skipped without ./.local-credentials/, read-only unless LIVE_MUTATIONS=1 and a dedicated group/tester).
 */
export interface AppleContractCtx {
  store: AppleStore;
  /** built from credentials the store rejects */
  badStore: AppleStore;
  appId: string;
  /** a group without hasAccessToAllBuilds, used for the build round-trip and the tester round-trip */
  manualGroupId?: string;
  /** an email that may join manualGroupId (an App Store Connect user if the group is internal) */
  testerEmail?: string;
  mutations: boolean;
  /** an app id unknown to the store; default '0000000000' */
  unknownAppId?: string;
  /**
   * Usage stats (docs/design/stats.md §9). ensureStatsSetup runs only when true (MOCK always; LIVE only with
   * LIVE_STATS_SETUP=1). It only ever POSTs for an app without a request: a stopped request is recreated (DELETE +
   * POST) only when `statsRecreate` is also true (MOCK). LIVE never deletes a request.
   */
  statsSetup?: boolean;
  statsRecreate?: boolean;
  /** app for the setup case; default appId */
  statsSetupAppId?: string;
  /** app whose stats are fetched; default appId (skipped when it has no request) */
  statsAppId?: string;
  /** instances per report for the fetchStats case (LIVE keeps it small to save calls); default 3 */
  statsMaxInstances?: number;
}

const iso = z.string().min(1);
const versionSchema = z.object({
  id: z.string().min(1),
  versionString: z.string().min(1),
  state: z.string().min(1),
  legacyState: z.string().nullable(),
  releaseType: z.enum(['MANUAL', 'AFTER_APPROVAL', 'SCHEDULED']).nullable(),
  earliestReleaseDate: iso.nullable(),
  createdDate: iso,
  build: z.object({ id: z.string(), number: z.string() }).nullable(),
  phased: z
    .object({
      id: z.string(),
      state: z.enum(['INACTIVE', 'ACTIVE', 'PAUSED', 'COMPLETE']),
      startDate: iso.nullable(),
      day: z.number().nullable(),
      totalPauseDuration: z.number().nullable(),
    })
    .nullable(),
});
const buildSchema = z.object({
  id: z.string().min(1),
  number: z.string().min(1),
  marketingVersion: z.string().nullable(),
  uploadedDate: iso,
  expirationDate: iso.nullable(),
  expired: z.boolean(),
  processingState: z.string(),
  audience: z.enum(['INTERNAL_ONLY', 'APP_STORE_ELIGIBLE']).nullable(),
  usesNonExemptEncryption: z.boolean().nullable(),
  internalState: z.string().nullable(),
  externalState: z.string().nullable(),
  betaReview: z.object({ state: z.string(), submittedDate: iso.nullable() }).nullable(),
  groupIds: z.array(z.string()),
});
const groupSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  isInternal: z.boolean(),
  hasAccessToAllBuilds: z.boolean(),
  publicLinkEnabled: z.boolean(),
  publicLink: z.string().nullable(),
});
const testerSchema = z.object({
  id: z.string().min(1),
  email: z.string().nullable(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  inviteType: z.string().nullable(),
  state: z.string().nullable(),
});
export const appleAppStateSchema = z.object({
  appId: z.string().min(1),
  versions: z.array(versionSchema),
  builds: z.array(buildSchema),
  groups: z.array(groupSchema),
  rateLimit: z.object({ limit: z.number(), remaining: z.number() }).nullable(),
});
const submissionSchema = z.object({
  id: z.string().min(1),
  state: z.string(),
  versionId: z.string().nullable(),
  items: z.array(z.object({ id: z.string(), state: z.string(), versionId: z.string().nullable() })),
});
const releaseContextSchema = z.object({
  versions: z.array(versionSchema),
  submissions: z.array(submissionSchema),
  localizations: z.array(z.object({ id: z.string(), locale: z.string(), whatsNew: z.string().nullable() })),
  builds: z.array(buildSchema),
  hasLiveHistory: z.boolean(),
});

const statsRequestSchema = z.object({ id: z.string().min(1), stoppedDueToInactivity: z.boolean() });
const isoDate = z.string().refine(isIsoDate, 'YYYY-MM-DD');
const statsRowSchema = z.object({
  metric: z.enum(['apple_first_time_downloads', 'apple_redownloads', 'apple_active_devices']),
  date: isoDate,
  value: z.number().int().nonnegative(),
  processingDate: isoDate,
  source: z.literal('apple_analytics'),
});
const storeErrorJsonSchema = z.object({
  kind: z.string(),
  store: z.literal('apple'),
  op: z.string(),
  message: z.string(),
  details: z.array(z.object({ detail: z.string() })),
});
const reportOutcomeSchema = z.union([
  z.object({
    reportId: z.string().min(1),
    rows: z.array(statsRowSchema),
    processed: z.array(z.object({ id: z.string().min(1), processingDate: isoDate })),
  }),
  z.object({ error: storeErrorJsonSchema, candidates: z.array(z.string()).optional() }),
]);
export const appleStatsResultSchema = z.object({
  reports: z.object({ downloads: reportOutcomeSchema, sessions: reportOutcomeSchema }),
  rateLimit: z.object({ limit: z.number(), remaining: z.number() }).nullable(),
});

export async function expectStoreError(p: Promise<unknown>, kinds: StoreErrorKind[]): Promise<StoreError> {
  const e: unknown = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e, 'expected a StoreError').toBeInstanceOf(StoreError);
  const se = e as StoreError;
  expect(kinds).toContain(se.kind);
  return se;
}

export function appleContract(name: string, setup: () => Promise<AppleContractCtx>): void {
  describe(`AppleStore contract: ${name}`, () => {
    let ctx: AppleContractCtx;
    beforeAll(async () => {
      ctx = await setup();
    });

    it('testConnection succeeds', async () => {
      await expect(ctx.store.testConnection()).resolves.toBeUndefined();
    });

    it('listApps contains the fixture app with id/name/bundleId', async () => {
      const apps = await ctx.store.listApps();
      const app = apps.find((a) => a.id === ctx.appId);
      expect(app).toBeDefined();
      expect(app?.name).toEqual(expect.any(String));
      expect(app?.bundleId).toEqual(expect.any(String));
    });

    it('readAppState returns normalized, classifiable state', async () => {
      const state = await ctx.store.readAppState(ctx.appId);
      expect(() => appleAppStateSchema.parse(state)).not.toThrow();
      expect(state.appId).toBe(ctx.appId);
      const snap = classifyApple(state, { app: { id: 'contract' }, now: Date.parse('2026-10-12T10:00:00Z') });
      expect(snap.store).toBe('apple');
      expect(Array.isArray(snap.entries)).toBe(true);
    });

    it('readIcon returns a PNG/JPEG/WebP icon (or none), then unchanged for its key (ADR-0020)', async () => {
      const first = await ctx.store.readIcon(ctx.appId, null);
      if (first.kind === 'none') return;
      expect(first.kind).toBe('icon');
      if (first.kind !== 'icon') return;
      expect(sniffImageType(first.icon.bytes)).toBe(first.icon.contentType);
      expect(await ctx.store.readIcon(ctx.appId, first.icon.key)).toEqual({ kind: 'unchanged', key: first.icon.key });
    });

    it('getReleaseContext returns versions, submissions and builds', async () => {
      const rc = await ctx.store.getReleaseContext(ctx.appId);
      expect(() => releaseContextSchema.parse(rc)).not.toThrow();
    });

    it('listGroupTesters returns an array of AppleTester', async () => {
      const state = await ctx.store.readAppState(ctx.appId);
      const groupId = ctx.manualGroupId ?? state.groups[0]?.id;
      if (!groupId) return; // an app without beta groups has nothing to list
      const testers = await ctx.store.listGroupTesters(groupId);
      expect(() => z.array(testerSchema).parse(testers)).not.toThrow();
    });

    it('build add/remove on a manual group round-trips', async (t) => {
      if (!ctx.mutations || !ctx.manualGroupId) return t.skip();
      const groupId = ctx.manualGroupId;
      const before = await ctx.store.readAppState(ctx.appId);
      const group = before.groups.find((g) => g.id === groupId);
      expect(group?.hasAccessToAllBuilds).toBe(false);
      const eligible = (b: AppleBuild) =>
        b.processingState === 'VALID' &&
        !b.expired &&
        !b.groupIds.includes(groupId) &&
        (group?.isInternal || b.audience === 'APP_STORE_ELIGIBLE');
      const build = before.builds.find(eligible);
      if (!build) return t.skip();

      await ctx.store.addBuildToGroup(groupId, build.id);
      const added = await ctx.store.readAppState(ctx.appId);
      expect(added.builds.find((b) => b.id === build.id)?.groupIds).toContain(groupId);

      await ctx.store.removeBuildFromGroup(groupId, build.id);
      const removed = await ctx.store.readAppState(ctx.appId);
      expect(removed.builds.find((b) => b.id === build.id)?.groupIds).not.toContain(groupId);
    });

    it('tester add then remove (group only)', async (t) => {
      if (!ctx.mutations || !ctx.manualGroupId || !ctx.testerEmail) return t.skip();
      const groupId = ctx.manualGroupId;
      const email = ctx.testerEmail.toLowerCase();
      const tester = await ctx.store.addTester(ctx.appId, groupId, { email: ctx.testerEmail });
      expect(tester.email?.toLowerCase()).toBe(email);
      expect((await ctx.store.listGroupTesters(groupId)).some((x) => x.id === tester.id)).toBe(true);

      await ctx.store.removeTester(groupId, tester.id);
      expect((await ctx.store.listGroupTesters(groupId)).some((x) => x.id === tester.id)).toBe(false);
    });

    it('bad credentials → StoreError kind auth|permission', async () => {
      await expectStoreError(ctx.badStore.listApps(), ['auth', 'permission']);
    });

    it('unknown app id → StoreError kind not_found', async () => {
      await expectStoreError(ctx.store.readAppState(ctx.unknownAppId ?? '0000000000'), ['not_found']);
    });

    // ── usage stats (docs/design/stats.md §9 "Contract") ───────────────────────────────────────────────────

    it('findStatsRequest returns null or { id, stoppedDueToInactivity }', async () => {
      const req = await ctx.store.findStatsRequest(ctx.statsAppId ?? ctx.appId);
      if (req !== null) expect(() => statsRequestSchema.parse(req)).not.toThrow();
    });

    it('fetchStats for an app with a request: both reports, valid rows, incremental by seen ids', async (t) => {
      const appId = ctx.statsAppId ?? ctx.appId;
      const req = await ctx.store.findStatsRequest(appId);
      if (!req) return t.skip();
      const maxInstances = ctx.statsMaxInstances ?? 3;
      const first = await ctx.store.fetchStats({ appId, requestId: req.id, reportIds: {}, seen: {}, maxInstances });
      expect(() => appleStatsResultSchema.parse(first)).not.toThrow();
      for (const [kind, outcome] of Object.entries(first.reports)) {
        if ('error' in outcome) continue;
        const metrics = kind === 'downloads' ? ['apple_first_time_downloads', 'apple_redownloads'] : ['apple_active_devices'];
        for (const row of outcome.rows) expect(metrics).toContain(row.metric);
        expect(outcome.processed.length).toBeLessThanOrEqual(maxInstances);
      }
      // second run with the resolved ids and everything seen: nothing new is fetched
      const reportIds: Partial<Record<'downloads' | 'sessions', string>> = {};
      const seen: Partial<Record<'downloads' | 'sessions', Record<string, string>>> = {};
      for (const kind of ['downloads', 'sessions'] as const) {
        const outcome = first.reports[kind];
        if ('error' in outcome) continue;
        reportIds[kind] = outcome.reportId;
        seen[kind] = Object.fromEntries(outcome.processed.map((p) => [p.id, p.processingDate]));
      }
      const second = await ctx.store.fetchStats({ appId, requestId: req.id, reportIds, seen, maxInstances });
      for (const kind of ['downloads', 'sessions'] as const) {
        const outcome = second.reports[kind];
        if ('error' in outcome || 'error' in first.reports[kind]) continue;
        expect(outcome.reportId).toBe(reportIds[kind]);
        // an instance that failed in the first run may be retried; nothing already processed comes back
        for (const p of outcome.processed) expect(seen[kind]).not.toHaveProperty(p.id);
      }
    });

    it('ensureStatsSetup (only with ctx.statsSetup): a usable request, or permission (Admin role needed)', async (t) => {
      if (!ctx.statsSetup) return t.skip();
      const appId = ctx.statsSetupAppId ?? ctx.appId;
      const existing = await ctx.store.findStatsRequest(appId);
      // never DELETE a live request: recreating a stopped one is a MOCK-only case
      if (existing?.stoppedDueToInactivity && !ctx.statsRecreate) return t.skip();
      let result: AppleStatsRequest;
      try {
        result = await ctx.store.ensureStatsSetup(appId, existing);
      } catch (e) {
        await expectStoreError(Promise.reject(e), ['permission']);
        return;
      }
      expect(() => statsRequestSchema.parse(result)).not.toThrow();
      expect(result.stoppedDueToInactivity).toBe(false);
      if (existing && !existing.stoppedDueToInactivity) expect(result).toEqual(existing);
      expect((await ctx.store.findStatsRequest(appId))?.id).toBe(result.id);
    });

    it('stats with bad credentials → StoreError kind auth|permission', async () => {
      await expectStoreError(ctx.badStore.findStatsRequest(ctx.appId), ['auth', 'permission']);
    });
  });
}
