import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { classifyGoogle } from '@/lib/domain/classify-google';
import type { GoogleStore } from '@/lib/stores/google/interface';
import { releaseKey } from '@/lib/stores/google/plan-track-update';
import { expectStoreError } from './apple.contract';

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
}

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
      expect(result.superseded.map(releaseKey).sort()).toEqual([...drafts].sort());
      expect(result.sent.map(releaseKey)).toEqual([...kept, versionCode]);
      expect(result.sent.some((r) => r.status === 'draft' && r.versionCodes.includes(versionCode))).toBe(true);

      const after = await ctx.store.readAppState(ctx.packageName);
      const releases = after.tracks.find((x) => x.track === track)?.releases ?? [];
      expect(releases.some((r) => r.status === 'draft' && r.versionCodes.includes(versionCode))).toBe(true);
    });

    it('bad credentials → StoreError kind auth|permission', async () => {
      await expectStoreError(ctx.badStore.testConnection(), ['auth', 'permission']);
    });
  });
}
