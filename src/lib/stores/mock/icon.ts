import { crc32, deflateSync } from 'node:zlib';
import type { IconRead } from '@/lib/stores/icon';

/**
 * MOCK app icons (ADR-0020): a solid 64 × 64 PNG whose colour is derived from the app ref, so mock-mode dashboards
 * show distinct icons. The key is stable per ref, so a second read with that key is 'unchanged'.
 */

const PX = 64;

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** A solid RGB PNG. */
export function solidPng(rgb: readonly [number, number, number], px: number = PX): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(px, 0);
  ihdr.writeUInt32BE(px, 4);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit, truecolour, deflate, no filter set, no interlace
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: px }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: px }, () => row));
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return new Uint8Array(
    Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]),
  );
}

function colourOf(ref: string): [number, number, number] {
  const h = crc32(ref);
  return [64 + (h & 0x7f), 64 + ((h >>> 8) & 0x7f), 64 + ((h >>> 16) & 0x7f)];
}

export function mockIconRead(store: 'apple' | 'google', ref: string, knownKey: string | null): IconRead {
  const key = `mock-${store}:${ref}`;
  if (key === knownKey) return { kind: 'unchanged', key };
  return { kind: 'icon', icon: { key, contentType: 'image/png', bytes: solidPng(colourOf(ref)) } };
}
