import { describe, expect, it } from 'vitest';
import { keyFingerprint } from '@/lib/crypto/secretbox';
import { BackupFormatError, backupFileName, BACKUP_NAME_PATTERN, decodeBackup, encodeBackup, manifestFor, readManifest } from './format';

const KEY = Buffer.alloc(32, 7);
const OTHER = Buffer.alloc(32, 9);
const db = Buffer.from('SQLite format 3\0 pretend database bytes '.repeat(50));
const manifest = manifestFor(db, { masterKey: KEY, appVersion: '0.1.0', createdAt: Date.UTC(2026, 9, 14, 3), migrations: { count: 4, lastCreatedAt: 123 } });

describe('.smbak format', () => {
  it('round-trips and carries a clear-text manifest', async () => {
    const file = await encodeBackup(db, manifest, KEY);
    expect(file.subarray(0, 5).toString()).toBe('SMBAK');
    expect(file.includes(Buffer.from('pretend database'))).toBe(false); // encrypted (and gzipped)
    expect(readManifest(file).manifest).toEqual(manifest);
    expect(manifest.keyFp).toBe(keyFingerprint(KEY));
    const out = await decodeBackup(file, KEY);
    expect(out.dbFile.equals(db)).toBe(true);
    expect(out.manifest.createdAt).toBe('2026-10-14T03:00:00.000Z');
  });

  it('refuses another master key, an edited manifest, flipped ciphertext and garbage', async () => {
    const file = await encodeBackup(db, manifest, KEY);
    await expect(decodeBackup(file, OTHER)).rejects.toThrow(/different master key/);

    const edited = Buffer.from(file);
    const at = edited.indexOf(Buffer.from('"0.1.0"'));
    edited.write('"9.9.9"', at);
    await expect(decodeBackup(edited, KEY)).rejects.toThrow(/failed authentication/);

    const flipped = Buffer.from(file);
    flipped[flipped.length - 20]! ^= 1;
    await expect(decodeBackup(flipped, KEY)).rejects.toThrow(BackupFormatError);

    await expect(decodeBackup(Buffer.from('hello world, not a backup'), KEY)).rejects.toThrow(/Not a Store Manager backup/);
    await expect(decodeBackup(file.subarray(0, 30), KEY)).rejects.toThrow(/truncated/);
  });

  it('names files by UTC timestamp, matching the retention pattern', () => {
    const name = backupFileName(Date.UTC(2026, 9, 14, 3, 0, 5, 123));
    expect(name).toBe('store-manager-20261014T030005Z.smbak');
    expect(BACKUP_NAME_PATTERN.test(name)).toBe(true);
  });
});
