import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { classifyGoogle } from '@/lib/domain/classify-google';
import { isIsoDate, monthOf, playMonths, ptDate } from '@/lib/domain/stats/dates';
import type { GoogleStore } from '@/lib/stores/google/interface';
import { isStoreError } from '@/lib/stores/errors';
import { releaseKey } from '@/lib/stores/google/plan-track-update';
import { expectStoreError } from './apple.contract';
import { sniffImageType } from '@/lib/stores/icon';

/**
 * GoogleStore contract suite (testing.md §3). One definition, two runners: MOCK (always, mutations on) and LIVE
 * (skipped without ./.local-credentials/, read-only unless LIVE_MUTATIONS=1 and a throwaway closed track).
 * It never touches the production track.
 */
export interface GoogleContractCtx {
  store: GoogleStore;
  /** built from credentials the store rejects */
  badStore: GoogleStore;
  packageName: string;
  /** a throwaway closed track for the mutation case (never production) */
  scratchTrack?: string;
  /** versionCode to promote as a draft; default: the newest uploaded bundle */
  versionCode?: string;
  mutations: boolean;
  /** a package unknown to the account; default 'com.example.storemanager.unknown' */
  unknownPackage?: string;
  /**
   * Usage stats (docs/design/stats.md §9): the Play statistics bucket that holds `packageName`'s export. MOCK always;
   * LIVE only when ./.local-credentials/google.json has `gcsBucketId`. Without it the stats cases skip.
   */
  stats?: { bucket: string; now: () => number };
  // ── v2 (design v2-rework §7.2); every case that needs one of these skips when it is absent ──────────────────
  /** the Play developer account id for the developer-user cases */
  developerId?: string;
  /** an address for the create user → grants → delete user round trip (LIVE: LIVE_USERS=1) */
  inviteEmail?: string;
  /** developer-user write cases run only when true (MOCK always; LIVE: LIVE_USERS=1) */
  users?: boolean;
}

const statsRowSchema = z.object({
  metric: z.enum(['play_user_installs', 'play_active_devices']),
  date: z.string().refine(isIsoDate, 'YYYY-MM-DD'),
  value: z.number().int().nonnegative(),
  processingDate: z.string().min(1),
  source: z.enum(['play_overview', 'play_country']),
});
const statsMonthSchema = z.object({
  month: z.string().regex(/^\d{6}$/),
  object: z.string().min(1).nullable(),
  file: z.enum(['overview', 'country']).nullable(),
  generation: z.string().min(1).nullable(),
  changed: z.boolean(),
  rows: z.array(statsRowSchema),
});

const releaseSchema = z.object({
  name: z.string().nullable(),
  versionCodes: z.array(z.string().min(1)),
  status: z.enum(['draft', 'inProgress', 'halted', 'completed', 'statusUnspecified']),
  userFraction: z.number().nullable(),
  releaseNotes: z.array(z.object({ language: z.string(), text: z.string() })),
});
const trackSchema = z.object({
  track: z.string().min(1),
  kind: z.enum(['production', 'open', 'internal', 'closed', 'form_factor']),
  releases: z.array(releaseSchema),
});
const artifactSchema = z.object({
  versionCode: z.string().min(1),
  type: z.enum(['bundle', 'apk']),
  sha256: z.string().min(1).nullable(),
});
const buildInventorySchema = z.object({ artifacts: z.array(artifactSchema), tracks: z.array(trackSchema) });
const grantSchema = z.object({ packageName: z.string(), appLevelPermissions: z.array(z.string()) });
const developerUserSchema = z.object({
  email: z.string().min(1),
  accessState: z.string(),
  developerAccountPermissions: z.array(z.string()),
  grants: z.array(grantSchema),
  partial: z.boolean(),
  expirationTime: z.string().nullable(),
});

const summarySchema = z.object({
  releaseName: z.string().nullable(),
  track: z.string(),
  versionCodes: z.array(z.string()),
  lifecycle: z.enum([
    'DRAFT',
    'NOT_SENT_FOR_REVIEW',
    'IN_REVIEW',
    'APPROVED_NOT_PUBLISHED',
    'NOT_APPROVED',
    'PUBLISHED',
    'UNSPECIFIED',
  ]),
});
export const googleAppStateSchema = z.object({
  packageName: z.string().min(1),
  tracks: z.array(trackSchema),
  summaries: z.record(z.string(), z.union([z.array(summarySchema), z.object({ error: z.object({ kind: z.string() }) })])),
});

export function googleContract(name: string, setup: () => Promise<GoogleContractCtx>): void {
  describe(`GoogleStore contract: ${name}`, () => {
    let ctx: GoogleContractCtx;
    beforeAll(async () => {
      ctx = await setup();
    });

    it('testConnection succeeds', async () => {
      await expect(ctx.store.testConnection()).resolves.toBeUndefined();
    });

    it('verifyPackage succeeds for the test package', async () => {
      await expect(ctx.store.verifyPackage(ctx.packageName)).resolves.toBeUndefined();
    });

    it('verifyPackage of an unknown package → StoreError kind not_found', async () => {
      await expectStoreError(ctx.store.verifyPackage(ctx.unknownPackage ?? 'com.example.storemanager.unknown'), ['not_found']);
    });

    it('readAppState returns normalized, classifiable state', async () => {
      const state = await ctx.store.readAppState(ctx.packageName);
      expect(() => googleAppStateSchema.parse(state)).not.toThrow();
      expect(state.packageName).toBe(ctx.packageName);
      const snap = classifyGoogle(state, { app: { id: 'contract' }, now: Date.parse('2026-10-12T10:00:00Z') });
      expect(snap.store).toBe('google');
      // every non-form-factor track with a release Play reports a status for shows up on the product page
      const shown = (t: (typeof state.tracks)[number]) =>
        t.kind !== 'form_factor' && t.releases.some((r) => r.status !== 'statusUnspecified');
      for (const t of state.tracks.filter(shown)) {
        expect(snap.entries.some((e) => e.refs?.track === t.track), `an entry for track ${t.track}`).toBe(true);
      }
    });

    it('getReleaseContext has ≥1 language and ≥1 bundle or release', async () => {
      const rc = await ctx.store.getReleaseContext(ctx.packageName);
      expect(rc.languages.length).toBeGreaterThan(0);
      const releases = rc.tracks.flatMap((t) => t.releases);
      expect(rc.bundles.length + releases.length).toBeGreaterThan(0);
      expect(() => z.array(summarySchema).parse(rc.productionSummaries)).not.toThrow();
    });

    it('readIcon returns a PNG/JPEG/WebP icon (or none), then unchanged for its key (ADR-0020)', async () => {
      const first = await ctx.store.readIcon(ctx.packageName, null);
      if (first.kind === 'none') return;
      expect(first.kind).toBe('icon');
      if (first.kind !== 'icon') return;
      expect(sniffImageType(first.icon.bytes)).toBe(first.icon.contentType);
      expect(await ctx.store.readIcon(ctx.packageName, first.icon.key)).toEqual({ kind: 'unchanged', key: first.icon.key });
    });

    it('listBuilds: schema, every track versionCode is an artifact or flagged', async () => {
      const inv = await ctx.store.listBuilds(ctx.packageName);
      expect(() => buildInventorySchema.parse(inv)).not.toThrow();
      expect(inv.artifacts.every((x) => /^\d+$/.test(x.versionCode))).toBe(true);
      const keys = inv.artifacts.map((x) => `${x.type}:${x.versionCode}`);
      expect(new Set(keys).size).toBe(keys.length);
      // a track code that is no listed artifact (an expired upload) is legal: the inventory still lists the track
      const onTracks = inv.tracks.flatMap((t) => t.releases.flatMap((r) => r.versionCodes));
      const known = new Set(inv.artifacts.map((x) => x.versionCode));
      expect(inv.artifacts.length + onTracks.filter((vc) => !known.has(vc)).length).toBeGreaterThan(0);
    });

    it('listDeveloperUsers: schema, or permission / not_found', async (t) => {
      if (!ctx.developerId) return t.skip('no developerId');
      try {
        const users = await ctx.store.listDeveloperUsers(ctx.developerId);
        expect(() => z.array(developerUserSchema).parse(users)).not.toThrow();
        expect(new Set(users.map((u) => u.email.toLowerCase())).size).toBe(users.length);
      } catch (e) {
        expect(isStoreError(e) && ['permission', 'not_found'].includes(e.kind), String(e)).toBe(true);
      }
    });

    it('create user → grant create / update / delete → delete user', async (t) => {
      if (!ctx.users || !ctx.developerId || !ctx.inviteEmail) return t.skip('LIVE_USERS / developerId / inviteEmail missing');
      const { developerId, inviteEmail: email } = ctx;
      const created = await ctx.store.createDeveloperUser(developerId, { email, developerAccountPermissions: ['CAN_VIEW_APP_QUALITY_GLOBAL'] });
      expect(() => developerUserSchema.parse(created)).not.toThrow();
      try {
        const g = await ctx.store.createGrant(developerId, email, { packageName: ctx.packageName, appLevelPermissions: ['CAN_VIEW_FINANCIAL_DATA'] });
        expect(g.packageName).toBe(ctx.packageName);
        const after = (await ctx.store.listDeveloperUsers(developerId)).find((u) => u.email.toLowerCase() === email.toLowerCase());
        expect(after?.grants.some((x) => x.packageName === ctx.packageName)).toBe(true);
        const up = await ctx.store.updateGrant(developerId, email, ctx.packageName, ['CAN_VIEW_FINANCIAL_DATA', 'CAN_MANAGE_TRACK_USERS']);
        expect(up.appLevelPermissions).toContain('CAN_MANAGE_TRACK_USERS');
        await ctx.store.deleteGrant(developerId, email, ctx.packageName);
      } finally {
        await ctx.store.deleteDeveloperUser(developerId, email);
      }
      const final = await ctx.store.listDeveloperUsers(developerId);
      expect(final.some((u) => u.email.toLowerCase() === email.toLowerCase())).toBe(false);
    });

    it('getTrackTesters returns googleGroups[]', async (t) => {
      const state = await ctx.store.readAppState(ctx.packageName);
      const track = ctx.scratchTrack ?? state.tracks.find((x) => x.kind !== 'production' && x.kind !== 'form_factor')?.track;
      if (!track) return t.skip('the test package has no testing track and no scratchTrack is configured');
      const testers = await ctx.store.getTrackTesters(ctx.packageName, track);
      expect(() => z.object({ googleGroups: z.array(z.string()) }).parse(testers)).not.toThrow();
    });

    it('promote an existing versionCode to a throwaway closed track as draft, then verify via readAppState', async (t) => {
      if (!ctx.mutations || !ctx.scratchTrack) return t.skip();
      const track = ctx.scratchTrack;
      expect(track).not.toBe('production');
      const rc = await ctx.store.getReleaseContext(ctx.packageName);
      const versionCode =
        ctx.versionCode ?? [...rc.bundles].sort((a, b) => Number(b.versionCode) - Number(a.versionCode))[0]?.versionCode;
      if (!versionCode) return t.skip();
      const current = rc.tracks.find((x) => x.track === track)?.releases ?? [];
      // pinned from store-adapter.md §2.2, not from the planner: a draft promote supersedes exactly the existing
      // draft and keeps every other release of the track
      const drafts = current.filter((r) => r.status === 'draft').map(releaseKey);
      const kept = current.filter((r) => r.status !== 'draft').map(releaseKey);
      const result = await ctx.store.promote(ctx.packageName, { track, versionCode, status: 'draft', expectSuperseded: drafts });
      expect(result.superseded.map(releaseKey).sort((a, b) => a.localeCompare(b))).toEqual([...drafts].sort((a, b) => a.localeCompare(b)));
      expect(result.sent.map(releaseKey)).toEqual([...kept, versionCode]);
      expect(result.sent.some((r) => r.status === 'draft' && r.versionCodes.includes(versionCode))).toBe(true);

      const after = await ctx.store.readAppState(ctx.packageName);
      const releases = after.tracks.find((x) => x.track === track)?.releases ?? [];
      expect(releases.some((r) => r.status === 'draft' && r.versionCodes.includes(versionCode))).toBe(true);
    });

    it('fetchStats: one entry per requested month (same order), rows of valid dates and non-negative integers', async (t) => {
      if (!ctx.stats) return t.skip('no Play statistics bucket configured (gcsBucketId)');
      const months = playMonths(ptDate(ctx.stats.now()));
      const pkg = ctx.packageName;
      const first = await ctx.store.fetchStats({ pkg, bucket: ctx.stats.bucket, months, known: {} });
      expect(first.months.map((m) => m.month)).toEqual(months);
      for (const m of first.months) {
        expect(() => statsMonthSchema.parse(m)).not.toThrow();
        if (m.object === null) {
          expect(m).toMatchObject({ file: null, generation: null, changed: false, rows: [] });
          continue;
        }
        expect(m.object.startsWith(`stats/installs/installs_${pkg}_${m.month}_`)).toBe(true);
        expect(m.changed).toBe(true); // nothing known yet
        const source = m.file === 'overview' ? 'play_overview' : 'play_country';
        for (const r of m.rows) {
          expect(monthOf(r.date)).toBe(m.month);
          expect(r.processingDate).toBe(m.generation);
          expect(r.source).toBe(source);
        }
        if (m.file === 'country') expect(m.rows.some((r) => r.metric === 'play_active_devices')).toBe(false);
        const dates = m.rows.filter((r) => r.metric === 'play_user_installs').map((r) => r.date);
        expect(new Set(dates).size).toBe(dates.length); // one installs row per date (country rows summed)
      }
      expect(first.months.some((m) => m.rows.length > 0), 'the bucket holds an installs export of the test package').toBe(true);

      // incremental: what was just ingested is not downloaded again
      const known = Object.fromEntries(
        first.months.flatMap((m) => (m.object && m.generation ? [[m.month, { object: m.object, generation: m.generation }]] : [])),
      );
      const second = await ctx.store.fetchStats({ pkg, bucket: ctx.stats.bucket, months, known });
      for (const m of second.months) {
        const before = first.months.find((x) => x.month === m.month);
        if (m.object !== null && m.object === before?.object && m.generation === before.generation) {
          expect(m).toMatchObject({ changed: false, rows: [] });
        }
      }
    });

    it('fetchStats with bad credentials → StoreError kind auth|permission', async (t) => {
      if (!ctx.stats) return t.skip('no Play statistics bucket configured (gcsBucketId)');
      const months = playMonths(ptDate(ctx.stats.now())).slice(0, 1);
      await expectStoreError(ctx.badStore.fetchStats({ pkg: ctx.packageName, bucket: ctx.stats.bucket, months, known: {} }), ['auth', 'permission']);
    });

    it('bad credentials → StoreError kind auth|permission', async () => {
      await expectStoreError(ctx.badStore.testConnection(), ['auth', 'permission']);
    });
  });
}
