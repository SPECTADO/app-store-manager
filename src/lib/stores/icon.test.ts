import { describe, expect, it } from 'vitest';
import { solidPng } from '@/lib/stores/mock/icon';
import { appleIconUrl, sniffImageType } from './icon';

describe('icon helpers (ADR-0020)', () => {
  it('sniffs PNG, JPEG and WebP; rejects SVG, HTML and short bodies', () => {
    expect(sniffImageType(solidPng([1, 2, 3], 2))).toBe('image/png');
    expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffImageType(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffImageType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffImageType(new TextEncoder().encode('<!doctype html>'))).toBeNull();
    expect(sniffImageType(new Uint8Array([0x89, 0x50]))).toBeNull();
  });

  it('fills the Apple iconAssetToken template', () => {
    expect(appleIconUrl('https://is1-ssl.mzstatic.com/image/thumb/x/AppIcon.png/{w}x{h}bb.{f}')).toBe(
      'https://is1-ssl.mzstatic.com/image/thumb/x/AppIcon.png/128x128bb.png',
    );
  });
});
