import { z } from 'zod';
import { classifyTrack } from '@/lib/domain/classify-google';
import { log } from '@/lib/log';
import { StoreError, isStoreError } from '@/lib/stores/errors';
import type { FetchLike } from '@/lib/stores/http';
import { type IconRead, downloadIcon } from '@/lib/stores/icon';
import type { GoogleStore } from '@/lib/stores/google/interface';
import { planTrackUpdate, releaseKey } from '@/lib/stores/google/plan-track-update';
import type {
  GoogleAppState,
  GoogleCredentials,
  PlayCommitResult,
  PlayLifecycle,
  PlayReleaseContext,
  PlayReleaseSummary,
  PlayStatus,
  PlaySummaries,
  PlayTrack,
  PlayTrackKind,
  PlayTrackRelease,
  PromoteInput,
  RolloutInput,
} from '@/lib/stores/google/types';
import { type PlayClient, type TokenProvider, createPlayClient, seg } from './client';
import { type EditHandle, editSession } from './edit-session';
import { createPlayStatsMethods } from './stats';

/**
 * LIVE GoogleStore over androidpublisher v3 (store-adapter.md §2.1). Built only by stores/registry.ts, which caches
 * the instance (with its JWT client) on runtime().adapterCache. Every edit runs under the account's edit lock;
 * `releases.list` needs no edit and runs outside it. Tracks are only ever PUT with the full planned state.
 */
export interface LiveGoogleOptions {
  credentials: GoogleCredentials;
  /** edit-lock key: the store account id (`unsaved:<client_email>` for test-connection before save) */
  accountId: string;
  /** injectable transport for fake-fetch tests; default global fetch */
  fetch?: FetchLike;
  /** tests: replaces the google-auth-library JWT token fetch */
  tokenProvider?: TokenProvider;
  /** tests: replaces the read-only Cloud Storage token fetch (GCS_READ_SCOPE) of the stats methods */
  storageTokenProvider?: TokenProvider;
  /** tests: backoff sleep / jitter of GET retries */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** edit-lock acquire timeout (default 60 s) */
  lockTimeoutMs?: number;
}

/** Tracks whose review state is read with releases.list (sync.md §3.2; internal testing is not reviewed). */
const SUMMARY_KINDS: readonly PlayTrackKind[] = ['production', 'open', 'closed'];
/** releases.list calls in flight per app (sync.md §3.2) */
const RELEASES_PARALLEL = 3;

// ── Response schemas (research §4–§7; int64 versionCodes arrive as strings, Bundle.versionCode as int32) ─────────

const versionCodeSchema = z.union([z.string(), z.number()]).transform((v) => String(v));
const apiReleaseSchema = z.object({
  name: z.string().optional(),
  versionCodes: z.array(versionCodeSchema).optional(),
  status: z.string().optional(),
  userFraction: z.number().optional(),
  releaseNotes: z.array(z.object({ language: z.string(), text: z.string() })).optional(),
  countryTargeting: z.unknown().optional(),
  inAppUpdatePriority: z.number().optional(),
});
const apiTrackSchema = z.object({ track: z.string(), releases: z.array(apiReleaseSchema).optional() });
const tracksListSchema = z.object({ tracks: z.array(apiTrackSchema).optional() });
const releasesListSchema = z.object({
  releases: z
    .array(
      z.object({
        releaseName: z.string().optional(),
        track: z.string().optional(),
        activeArtifacts: z.array(z.object({ versionCode: versionCodeSchema.optional() })).optional(),
        releaseLifecycleState: z.string().optional(),
      }),
    )
    .optional(),
});
const bundlesSchema = z.object({
  bundles: z.array(z.object({ versionCode: versionCodeSchema, sha256: z.string().optional() })).optional(),
});
const listingsSchema = z.object({ listings: z.array(z.object({ language: z.string() })).optional() });
const detailsSchema = z.object({ defaultLanguage: z.string().optional() });
const imagesSchema = z.object({
  images: z.array(z.object({ url: z.string().optional(), sha256: z.string().optional(), sha1: z.string().optional() })).optional(),
});
const testersSchema = z.object({ googleGroups: z.array(z.string()).optional() });

const STATUSES: readonly PlayStatus[] = ['draft', 'inProgress', 'halted', 'completed', 'statusUnspecified'];
const LIFECYCLES: readonly PlayLifecycle[] = [
  'DRAFT',
  'NOT_SENT_FOR_REVIEW',
  'IN_REVIEW',
  'APPROVED_NOT_PUBLISHED',
  'NOT_APPROVED',
  'PUBLISHED',
];

function parse<T>(op: string, what: string, schema: z.ZodType<T>, json: unknown): T {
  const r = schema.safeParse(json ?? {});
  if (r.success) return r.data;
  const detail = `Unexpected response from Google Play (${what})`;
  throw new StoreError({ kind: 'unknown', store: 'google', op, message: detail, details: [{ detail }] });
}

function toRelease(r: z.infer<typeof apiReleaseSchema>): PlayTrackRelease {
  const status = STATUSES.find((s) => s === r.status) ?? 'statusUnspecified';
  const out: PlayTrackRelease = {
    name: r.name ?? null,
    versionCodes: r.versionCodes ?? [],
    status,
    userFraction: r.userFraction ?? null,
    releaseNotes: r.releaseNotes ?? [],
  };
  if (r.countryTargeting !== undefined) out.countryTargeting = r.countryTargeting;
  if (r.inAppUpdatePriority !== undefined) out.inAppUpdatePriority = r.inAppUpdatePriority;
  return out;
}

function toTrack(t: z.infer<typeof apiTrackSchema>): PlayTrack {
  return { track: t.track, kind: classifyTrack(t.track).kind, releases: (t.releases ?? []).map(toRelease) };
}

function toLifecycle(raw: string | undefined): PlayLifecycle {
  const name = (raw ?? '').replace(/^RELEASE_LIFECYCLE_STATE_/, '');
  return LIFECYCLES.find((l) => l === name) ?? 'UNSPECIFIED';
}

/** The TrackRelease body Play accepts back: kept fields only, nulls and empty notes omitted (doc example shapes). */
export function toApiRelease(r: PlayTrackRelease): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (r.name) out.name = r.name;
  out.versionCodes = [...r.versionCodes];
  out.status = r.status;
  if (r.userFraction !== null) out.userFraction = r.userFraction;
  if (r.releaseNotes.length) out.releaseNotes = r.releaseNotes.map((n) => ({ language: n.language, text: n.text }));
  if (r.countryTargeting !== undefined) out.countryTargeting = r.countryTargeting;
  if (r.inAppUpdatePriority !== undefined) out.inAppUpdatePriority = r.inAppUpdatePriority;
  return out;
}

/** Runs fn over items with at most `limit` in flight; results keep the input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const hasNotes = (notes: string | undefined): notes is string => notes !== undefined && notes.trim() !== '';

export function createLiveGoogleStore(opts: LiveGoogleOptions): GoogleStore {
  const client: PlayClient = createPlayClient({
    credentials: opts.credentials,
    fetch: opts.fetch,
    tokenProvider: opts.tokenProvider,
    sleep: opts.sleep,
    random: opts.random,
  });

  const session = <T>(pkg: string, op: string, fn: (edit: EditHandle) => Promise<T>) =>
    editSession({ client, accountId: opts.accountId, pkg, op, lockTimeoutMs: opts.lockTimeoutMs }, fn);

  /** GET applications/{pkg}/tracks/{track}/releases (no edit, no lock) */
  async function listReleases(op: string, pkg: string, track: string): Promise<PlayReleaseSummary[]> {
    const json = await client.request(op, {
      method: 'GET',
      path: `applications/${seg(pkg)}/tracks/${seg(track)}/releases`,
      pathTemplate: 'applications/{pkg}/tracks/{track}/releases',
    });
    return (parse(op, 'tracks.releases.list', releasesListSchema, json).releases ?? []).map((s) => ({
      releaseName: s.releaseName ?? null,
      track: s.track ?? track,
      versionCodes: (s.activeArtifacts ?? []).flatMap((a) => (a.versionCode === undefined ? [] : [a.versionCode])),
      lifecycle: toLifecycle(s.releaseLifecycleState),
    }));
  }

  async function readTrack(op: string, edit: EditHandle, track: string): Promise<PlayTrackRelease[]> {
    const json = await edit.get(`tracks/${seg(track)}`, 'tracks/{track}');
    return (parse(op, 'edits.tracks.get', apiTrackSchema, json).releases ?? []).map(toRelease);
  }

  async function readLanguages(op: string, edit: EditHandle): Promise<string[]> {
    const json = await edit.get('listings', 'listings');
    return (parse(op, 'edits.listings.list', listingsSchema, json).listings ?? []).map((l) => l.language);
  }

  /**
   * releaseKey()s that Play reports NOT_APPROVED on the target track: only the summaries identify a rejected
   * release (plan-track-update.ts). A failed read leaves it empty; the expectSuperseded guard then refuses any
   * plan that differs from what the user confirmed, so nothing is dropped silently.
   */
  async function notApprovedKeys(op: string, pkg: string, track: string): Promise<string[]> {
    if (!SUMMARY_KINDS.includes(classifyTrack(track).kind)) return [];
    try {
      return (await listReleases(op, pkg, track)).filter((s) => s.lifecycle === 'NOT_APPROVED').map(releaseKey);
    } catch (e) {
      if (!isStoreError(e)) throw e;
      log.warn('play releases.list failed during commit planning', { op, kind: e.kind, status: e.httpStatus });
      return [];
    }
  }

  async function readTracks(op: string, edit: EditHandle): Promise<PlayTrack[]> {
    return (parse(op, 'edits.tracks.list', tracksListSchema, await edit.get('tracks', 'tracks')).tracks ?? []).map(toTrack);
  }

  /**
   * The target track's releases plus the releases of every track, for promote. Omitted notes and name are reused
   * from any track (the build usually comes from a testing track), as the mock and the service dry-run do.
   * A track missing from the list is read directly, so an unknown track still fails as before.
   */
  async function readForPromote(op: string, edit: EditHandle, track: string) {
    const tracks = await readTracks(op, edit);
    const listed = tracks.find((t) => t.track === track);
    const current = listed ? listed.releases : await readTrack(op, edit, track);
    return { current, known: listed ? tracks.flatMap((t) => t.releases) : [...current, ...tracks.flatMap((t) => t.releases)] };
  }

  /** E{ insert; GET tracks (promote) | GET tracks/{track} (rollout); [GET listings]; [releases.list]; plan; PUT; :validate; :commit } */
  function commitOnce(op: string, pkg: string, intent: PromoteInput | RolloutInput): Promise<PlayCommitResult> {
    return session(pkg, op, async (edit) => {
      const promote = 'op' in intent ? null : intent;
      const { current, known } = promote
        ? await readForPromote(op, edit, intent.track)
        : await readTrack(op, edit, intent.track).then((releases) => ({ current: releases, known: releases }));
      const languages = promote && hasNotes(promote.notes) ? await readLanguages(op, edit) : [];
      const rejected = promote ? await notApprovedKeys(op, pkg, intent.track) : [];
      const plan = planTrackUpdate(current, intent, {
        languages,
        // Play validates the versionCode itself (PUT / :validate → validation); bundles are not read here.
        candidates: promote ? [promote.versionCode] : [],
        knownReleases: known,
        notApprovedKeys: rejected,
      });
      await edit.put(`tracks/${seg(intent.track)}`, 'tracks/{track}', {
        track: intent.track,
        releases: plan.releases.map(toApiRelease),
      });
      await edit.validate();
      await edit.commit();
      return { editId: edit.id, sent: plan.releases, superseded: plan.superseded, retired: plan.retired };
    });
  }

  /** An invalidated edit re-runs the whole session once: fresh insert, re-read, re-plan, same guard (§4). */
  async function commitTrack(op: string, pkg: string, intent: PromoteInput | RolloutInput): Promise<PlayCommitResult> {
    try {
      return await commitOnce(op, pkg, intent);
    } catch (e) {
      if (isStoreError(e) && e.kind === 'edit_invalid') return commitOnce(op, pkg, intent);
      throw e;
    }
  }

  return {
    ...createPlayStatsMethods(opts),

    async testConnection() {
      await client.accessToken('testConnection');
    },

    async verifyPackage(pkg) {
      await session(pkg, 'verifyPackage', async () => undefined);
    },

    async readAppState(pkg): Promise<GoogleAppState> {
      const op = 'readAppState';
      const tracks = await session(pkg, op, (edit) => readTracks(op, edit));
      // outside the lock: releases.list needs no edit (sync.md §3.2)
      const reviewed = tracks.filter((t) => SUMMARY_KINDS.includes(t.kind));
      const lists = await mapLimit(reviewed, RELEASES_PARALLEL, async (t) => {
        try {
          return await listReleases(op, pkg, t.track);
        } catch (e) {
          if (!isStoreError(e)) throw e;
          return { error: e.toJSON() };
        }
      });
      const summaries: PlaySummaries = {};
      reviewed.forEach((t, i) => {
        const list = lists[i];
        if (list) summaries[t.track] = list;
      });
      return { packageName: pkg, tracks, summaries };
    },

    async readIcon(pkg, knownKey): Promise<IconRead> {
      const op = 'readIcon';
      const image = await session(pkg, op, async (edit) => {
        const language = parse(op, 'edits.details.get', detailsSchema, await edit.get('details', 'details')).defaultLanguage;
        if (!language) return null;
        const json = await edit.get(`listings/${seg(language)}/icon`, 'listings/{language}/icon');
        return parse(op, 'edits.images.list', imagesSchema, json).images?.find((i) => i.url) ?? null;
      });
      if (!image?.url) return { kind: 'none' };
      const key = image.sha256 ?? image.sha1 ?? image.url;
      if (key === knownKey) return { kind: 'unchanged', key };
      const icon = await downloadIcon(image.url, key, { op, store: 'google', fetch: opts.fetch, sleep: opts.sleep, random: opts.random });
      return { kind: 'icon', icon };
    },

    async getReleaseContext(pkg): Promise<PlayReleaseContext> {
      const op = 'getReleaseContext';
      const read = await session(pkg, op, async (edit) => {
        const tracks = await readTracks(op, edit);
        const bundles = (parse(op, 'edits.bundles.list', bundlesSchema, await edit.get('bundles', 'bundles')).bundles ?? []).map(
          (b) => ({ versionCode: b.versionCode, sha256: b.sha256 ?? '' }),
        );
        const languages = await readLanguages(op, edit);
        const details = parse(op, 'edits.details.get', detailsSchema, await edit.get('details', 'details'));
        return { tracks, bundles, languages, defaultLanguage: details.defaultLanguage ?? null };
      });
      const productionSummaries = await listReleases(op, pkg, 'production');
      return { ...read, productionSummaries };
    },

    async getTrackTesters(pkg, track) {
      const op = 'getTrackTesters';
      return session(pkg, op, async (edit) => {
        const json = await edit.get(`testers/${seg(track)}`, 'testers/{track}');
        return { googleGroups: parse(op, 'edits.testers.get', testersSchema, json).googleGroups ?? [] };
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
