import { describe, expect, it } from 'vitest';
import { decodeText } from './decode';

const TEXT = 'Date,Package Name,Daily User Installs\n2026-09-01,com.acme.tickets,12\nZürich ✓\n';

function utf16le(s: string, bom: boolean): Uint8Array {
  const body = Buffer.from(s, 'utf16le');
  return new Uint8Array(bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body);
}

function utf16be(s: string): Uint8Array {
  const le = Buffer.from(s, 'utf16le');
  const be = Buffer.alloc(le.length);
  for (let i = 0; i < le.length; i += 2) {
    be[i] = le[i + 1] ?? 0;
    be[i + 1] = le[i] ?? 0;
  }
  return new Uint8Array(Buffer.concat([Buffer.from([0xfe, 0xff]), be]));
}

describe('decodeText', () => {
  it('UTF-16LE with BOM (FF FE), BOM stripped', () => {
    expect(decodeText(utf16le(TEXT, true))).toEqual({ text: TEXT, encoding: 'utf-16le' });
  });

  it('UTF-16BE with BOM (FE FF), BOM stripped', () => {
    expect(decodeText(utf16be(TEXT))).toEqual({ text: TEXT, encoding: 'utf-16be' });
  });

  it('UTF-8 with BOM (EF BB BF), BOM stripped', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(TEXT)]);
    expect(decodeText(bytes)).toEqual({ text: TEXT, encoding: 'utf-8' });
  });

  it('UTF-16LE without BOM via the NUL-at-odd-offsets heuristic', () => {
    expect(decodeText(utf16le(TEXT, false))).toEqual({ text: TEXT, encoding: 'utf-16le' });
  });

  it('falls back to UTF-8 (no BOM, no NUL pattern), including a stray NUL', () => {
    expect(decodeText(new TextEncoder().encode(TEXT))).toEqual({ text: TEXT, encoding: 'utf-8' });
    const stray = new Uint8Array([...new TextEncoder().encode('Date,Counts'), 0, ...new TextEncoder().encode('\n1,2\n')]);
    expect(decodeText(stray).encoding).toBe('utf-8');
  });

  it('copes with empty and one-byte input', () => {
    expect(decodeText(new Uint8Array(0))).toEqual({ text: '', encoding: 'utf-8' });
    expect(decodeText(new Uint8Array([0x41]))).toEqual({ text: 'A', encoding: 'utf-8' });
    expect(decodeText(new Uint8Array([0xff, 0xfe]))).toEqual({ text: '', encoding: 'utf-16le' });
  });
});
