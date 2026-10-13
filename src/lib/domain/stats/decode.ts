/**
 * Text decoding of downloaded report files (docs/design/stats.md §4; google-play-reporting.md gap fill: the Play
 * export is UTF-16). Pure, TextDecoder only. BOM first: FF FE → UTF-16LE, FE FF → UTF-16BE, EF BB BF → UTF-8 (the
 * BOM is stripped in every case). Without a BOM: NUL bytes at odd offsets of the first 64 bytes → UTF-16LE (ASCII
 * text encoded as UTF-16LE), else UTF-8.
 */

export type TextEncodingName = 'utf-8' | 'utf-16le' | 'utf-16be';

const SNIFF_BYTES = 64;

/** True when the sample looks like ASCII-range UTF-16LE: most odd bytes are NUL and fewer even bytes are. */
function looksUtf16le(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, SNIFF_BYTES) & ~1;
  if (n < 2) return false;
  let oddNul = 0;
  let evenNul = 0;
  for (let i = 0; i < n; i++) {
    if (bytes[i] !== 0) continue;
    if (i % 2 === 1) oddNul += 1;
    else evenNul += 1;
  }
  return oddNul * 2 >= n / 2 && oddNul > evenNul;
}

function decodeWith(encoding: TextEncodingName, bytes: Uint8Array): string {
  return new TextDecoder(encoding, { ignoreBOM: true }).decode(bytes);
}

export function decodeText(bytes: Uint8Array): { text: string; encoding: TextEncodingName } {
  const [a, b, c] = bytes;
  if (a === 0xff && b === 0xfe) return { text: decodeWith('utf-16le', bytes.subarray(2)), encoding: 'utf-16le' };
  if (a === 0xfe && b === 0xff) return { text: decodeWith('utf-16be', bytes.subarray(2)), encoding: 'utf-16be' };
  if (a === 0xef && b === 0xbb && c === 0xbf) return { text: decodeWith('utf-8', bytes.subarray(3)), encoding: 'utf-8' };
  if (looksUtf16le(bytes)) return { text: decodeWith('utf-16le', bytes), encoding: 'utf-16le' };
  return { text: decodeWith('utf-8', bytes), encoding: 'utf-8' };
}
