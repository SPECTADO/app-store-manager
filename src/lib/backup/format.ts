import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';
import { keyFingerprint } from '@/lib/crypto/secretbox';

/**
 * The `.smbak` backup file (docs/design/backup.md §2, ADR-0022):
 *   "SMBAK" · 0x01 · uint32 BE manifest length · manifest JSON (utf8) · IV 12 B · AES-256-GCM(gzip(db)) · tag 16 B
 * The key is HKDF-SHA256(master key, info "store-manager/backup/v1"); everything before the IV is the AAD, so the
 * clear-text manifest cannot be edited without failing the tag. Pure apart from the random IV; gzip runs off the
 * event loop (zlib thread pool).
 */

export const BACKUP_MAGIC = Buffer.from('SMBAK', 'ascii');
export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_EXTENSION = '.smbak';
const gzip = promisify(gzipCb);
const gunzip = promisify(gunzipCb);
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_FIXED = BACKUP_MAGIC.length + 1 + 4;
const MAX_MANIFEST_BYTES = 16_384;

export interface BackupManifest {
  format: typeof BACKUP_FORMAT_VERSION;
  app: 'store-manager';
  appVersion: string;
  /** ISO 8601 UTC */
  createdAt: string;
  /** fingerprint of the master key the backup is encrypted with (secretbox keyFingerprint) */
  keyFp: string;
  /** applied migrations: count and the newest `__drizzle_migrations.created_at` (the migration folderMillis) */
  migrations: { count: number; lastCreatedAt: number | null };
  /** uncompressed SQLite file */
  dbBytes: number;
  dbSha256: string;
}

/** Why a file was refused; the message is shown to the admin verbatim. */
export class BackupFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupFormatError';
  }
}

export function backupKey(masterKey: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), 'store-manager/backup/v1', 32));
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function manifestFor(
  dbFile: Buffer,
  opts: { masterKey: Buffer; appVersion: string; createdAt: number; migrations: BackupManifest['migrations'] },
): BackupManifest {
  return {
    format: BACKUP_FORMAT_VERSION,
    app: 'store-manager',
    appVersion: opts.appVersion,
    createdAt: new Date(opts.createdAt).toISOString(),
    keyFp: keyFingerprint(opts.masterKey),
    migrations: opts.migrations,
    dbBytes: dbFile.length,
    dbSha256: sha256Hex(dbFile),
  };
}

export async function encodeBackup(dbFile: Buffer, manifest: BackupManifest, masterKey: Buffer): Promise<Buffer> {
  const json = Buffer.from(JSON.stringify(manifest), 'utf8');
  const header = Buffer.alloc(HEADER_FIXED);
  BACKUP_MAGIC.copy(header, 0);
  header.writeUInt8(BACKUP_FORMAT_VERSION, BACKUP_MAGIC.length);
  header.writeUInt32BE(json.length, BACKUP_MAGIC.length + 1);
  const aad = Buffer.concat([header, json]);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', backupKey(masterKey), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(await gzip(dbFile)), cipher.final()]);
  return Buffer.concat([aad, iv, ciphertext, cipher.getAuthTag()]);
}

/** Reads the clear-text manifest only (no key needed): S3 listings and refusal messages. */
export function readManifest(file: Buffer): { manifest: BackupManifest; aadLength: number } {
  if (file.length < HEADER_FIXED || !file.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    throw new BackupFormatError('Not a Store Manager backup file');
  }
  const version = file.readUInt8(BACKUP_MAGIC.length);
  if (version !== BACKUP_FORMAT_VERSION) {
    throw new BackupFormatError(`Unsupported backup format version ${version}`);
  }
  const length = file.readUInt32BE(BACKUP_MAGIC.length + 1);
  if (length > MAX_MANIFEST_BYTES || file.length < HEADER_FIXED + length + IV_BYTES + TAG_BYTES) {
    throw new BackupFormatError('The backup file is truncated');
  }
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(file.subarray(HEADER_FIXED, HEADER_FIXED + length).toString('utf8')) as BackupManifest;
  } catch {
    throw new BackupFormatError('The backup manifest is not valid JSON');
  }
  if (manifest?.app !== 'store-manager' || manifest.format !== BACKUP_FORMAT_VERSION || typeof manifest.keyFp !== 'string') {
    throw new BackupFormatError('The backup manifest is not a Store Manager manifest');
  }
  return { manifest, aadLength: HEADER_FIXED + length };
}

/**
 * Verifies and decrypts. Refuses a different master key (by fingerprint, before trying), a failed tag (tampered or
 * truncated) and a checksum mismatch. Returns the SQLite file bytes and the manifest.
 */
export async function decodeBackup(file: Buffer, masterKey: Buffer): Promise<{ manifest: BackupManifest; dbFile: Buffer }> {
  const { manifest, aadLength } = readManifest(file);
  if (manifest.keyFp !== keyFingerprint(masterKey)) {
    throw new BackupFormatError(
      `This backup was made with a different master key (fingerprint ${manifest.keyFp}). Restore needs that key.`,
    );
  }
  const iv = file.subarray(aadLength, aadLength + IV_BYTES);
  const tag = file.subarray(file.length - TAG_BYTES);
  const ciphertext = file.subarray(aadLength + IV_BYTES, file.length - TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', backupKey(masterKey), iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(file.subarray(0, aadLength));
  decipher.setAuthTag(tag);
  let compressed: Buffer;
  try {
    compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new BackupFormatError('The backup file failed authentication (damaged or modified)');
  }
  let dbFile: Buffer;
  try {
    dbFile = await gunzip(compressed);
  } catch {
    throw new BackupFormatError('The backup file could not be decompressed');
  }
  if (dbFile.length !== manifest.dbBytes || sha256Hex(dbFile) !== manifest.dbSha256) {
    throw new BackupFormatError('The backup checksum does not match its manifest');
  }
  return { manifest, dbFile };
}

/** `20261014T030000Z` (UTC, second precision): backup names, safety copies, SigV4 dates. */
export function utcStamp(at: number): string {
  return new Date(at).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/** `store-manager-20261014T030000Z.smbak` */
export function backupFileName(at: number): string {
  return `store-manager-${utcStamp(at)}${BACKUP_EXTENSION}`;
}

export const BACKUP_NAME_PATTERN = /^store-manager-\d{8}T\d{6}Z\.smbak$/;
