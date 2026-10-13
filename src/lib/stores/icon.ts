import { StoreError, type StoreName } from '@/lib/stores/errors';
import { type FetchBytesOptions, fetchBytes, urlHost } from '@/lib/stores/download';

/**
 * App icons (ADR-0020, store-adapter.md §8): the adapters find the store's icon URL plus a key that changes with the
 * icon (Apple: the build's iconAssetToken template URL; Play: the image sha256), and download it only when the key
 * differs from the stored one. Only PNG, JPEG and WebP are accepted, sniffed from the bytes (never SVG): the icon
 * route serves them from our own origin.
 */

export type IconContentType = 'image/png' | 'image/jpeg' | 'image/webp';

export interface StoreIcon {
  key: string;
  contentType: IconContentType;
  bytes: Uint8Array;
}

export type IconRead =
  /** the store has no icon for the app (no processed build, no listing icon) */
  | { kind: 'none' }
  /** the icon key equals `knownKey`: nothing downloaded */
  | { kind: 'unchanged'; key: string }
  | { kind: 'icon'; icon: StoreIcon };

/** Larger downloads fail with DOWNLOAD_TOO_LARGE (a 512 px Play icon is well under 1 MiB). */
export const ICON_MAX_BYTES = 2 * 1024 * 1024;
/** Apple icon edge requested from the iconAssetToken template (shown at 32 px, 2x/3x displays). */
export const APPLE_ICON_PX = 128;

/** Image type from the magic bytes; null for anything else (SVG and HTML included). */
export function sniffImageType(b: Uint8Array): IconContentType | null {
  const at = (i: number, ...v: number[]) => v.every((x, j) => b[i + j] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}

/** Apple iconAssetToken.templateUrl → a PNG URL of `px` × `px`. */
export function appleIconUrl(templateUrl: string, px: number = APPLE_ICON_PX): string {
  return templateUrl.replace('{w}', String(px)).replace('{h}', String(px)).replace('{f}', 'png');
}

/** Downloads the icon (no auth header) and checks its type. Throws StoreError only. */
export async function downloadIcon(
  url: string,
  key: string,
  opts: { op: string; store: StoreName } & Pick<FetchBytesOptions, 'fetch' | 'sleep' | 'random'>,
): Promise<StoreIcon> {
  const bytes = await fetchBytes(url, { ...opts, maxBytes: ICON_MAX_BYTES });
  const contentType = sniffImageType(bytes);
  if (!contentType) {
    const message = `Icon from ${urlHost(url)} is not a PNG, JPEG or WebP image`;
    throw new StoreError({ kind: 'unknown', store: opts.store, op: opts.op, message, code: 'ICON_INVALID', details: [{ detail: message }] });
  }
  return { key, contentType, bytes };
}
