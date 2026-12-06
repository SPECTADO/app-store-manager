import { z } from 'zod';
import { StoreError } from '@/lib/stores/errors';
import type { GoogleBuildMethods } from '@/lib/stores/google/interface';
import type { PlayArtifact, PlayBundle, PlayTrack } from '@/lib/stores/google/types';
import type { EditHandle } from './edit-session';

/**
 * LIVE Play build inventory (design v2-rework §2.4): E{ bundles.list · apks.list · tracks.list }, no commit.
 * The bundle and apk reads are shared with getReleaseContext, which adds apks.list to its edit.
 */

const versionCodeSchema = z.union([z.string(), z.number()]).transform((v) => String(v));
const bundlesSchema = z.object({
  bundles: z.array(z.object({ versionCode: versionCodeSchema, sha256: z.string().optional() })).optional(),
});
const apksSchema = z.object({
  apks: z.array(z.object({ versionCode: versionCodeSchema, binary: z.object({ sha256: z.string().optional() }).optional() })).optional(),
});

function unexpected(op: string, what: string): StoreError {
  const detail = `Unexpected response from Google Play (${what})`;
  return new StoreError({ kind: 'unknown', store: 'google', op, message: detail, details: [{ detail }] });
}

/** GET edits/{editId}/bundles */
export async function readBundles(op: string, edit: EditHandle): Promise<PlayBundle[]> {
  const r = bundlesSchema.safeParse((await edit.get('bundles', 'bundles')) ?? {});
  if (!r.success) throw unexpected(op, 'edits.bundles.list');
  return (r.data.bundles ?? []).map((b) => ({ versionCode: b.versionCode, sha256: b.sha256 ?? '' }));
}

/** GET edits/{editId}/apks (Apk.binary.sha256) */
export async function readApks(op: string, edit: EditHandle): Promise<PlayBundle[]> {
  const r = apksSchema.safeParse((await edit.get('apks', 'apks')) ?? {});
  if (!r.success) throw unexpected(op, 'edits.apks.list');
  return (r.data.apks ?? []).map((a) => ({ versionCode: a.versionCode, sha256: a.binary?.sha256 ?? '' }));
}

export interface PlayBuildDeps {
  session: <T>(pkg: string, op: string, fn: (edit: EditHandle) => Promise<T>) => Promise<T>;
  readTracks: (op: string, edit: EditHandle) => Promise<PlayTrack[]>;
}

export function createPlayBuildMethods(deps: PlayBuildDeps): GoogleBuildMethods {
  return {
    async listBuilds(pkg) {
      const op = 'listBuilds';
      return deps.session(pkg, op, async (edit) => {
        const bundles = await readBundles(op, edit);
        const apks = await readApks(op, edit);
        const tracks = await deps.readTracks(op, edit);
        const artifacts: PlayArtifact[] = [
          ...bundles.map((b) => ({ versionCode: b.versionCode, type: 'bundle' as const, sha256: b.sha256 || null })),
          ...apks.map((a) => ({ versionCode: a.versionCode, type: 'apk' as const, sha256: a.sha256 || null })),
        ];
        return { artifacts, tracks };
      });
    },
  };
}
