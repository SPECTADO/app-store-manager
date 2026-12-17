import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { decodeText } from '@/lib/domain/stats/decode';
import { parseDelimited } from '@/lib/domain/stats/delimited';
import { redact } from '@/lib/log';
import { createLiveGoogleStore } from '@/lib/stores/google/live/adapter';
import type { GoogleCredentials } from '@/lib/stores/google/types';
import type { FetchLike } from '@/lib/stores/http';
import { googleContract } from './google.contract';

/**
 * LIVE runner of the GoogleStore contract (testing.md §3). Skips unless ./.local-credentials/google.json exists:
 *   { "serviceAccountPath": "<path to the service-account JSON, relative to the repo root>",
 *     "testPackage": "com.example.app", "scratchTrack": "<throwaway closed track, optional>",
 *     "gcsBucketId": "<pubsite_prod_rev_…, optional: enables the usage-stats cases>" }
 * Read-only by default (LIVE_USERS=1 + developerId + inviteEmail enable the developer-user round trip); the mutation case also needs LIVE_MUTATIONS=1 and scratchTrack. Never touches production.
 * LIVE_RECORD=1 writes redacted response bodies to src/lib/stores/__fixtures__/live/ for fake-fetch fixtures.
 */

const ROOT = process.cwd();
const CREDENTIALS_FILE = path.join(ROOT, '.local-credentials', 'google.json');
const RECORD_DIR = path.join(ROOT, 'src', 'lib', 'stores', '__fixtures__', 'live');

const localSchema = z.object({
  serviceAccountPath: z.string().min(1),
  testPackage: z.string().min(1),
  scratchTrack: z
    .string()
    .min(1)
    .refine((t) => !/(^|:)production$/.test(t), 'scratchTrack must never be a production track')
    .optional(),
  /** usage stats: the Play statistics bucket ('pubsite_prod_rev_<digits>'); the stats cases skip without it */
  /** the Play Developer ID (digits in the Play Console URL); enables the developer-user cases */
  developerId: z.string().regex(/^\d+$/).optional(),
  /** a throwaway address for the create user → grants → delete user round trip (needs LIVE_USERS=1) */
  inviteEmail: z.string().email().optional(),
  gcsBucketId: z
    .string()
    .regex(/^pubsite_prod_rev_\d+$/, 'gcsBucketId must look like pubsite_prod_rev_<digits>')
    .optional(),
});
const serviceAccountSchema = z.object({ type: z.literal('service_account'), client_email: z.string().min(1), private_key: z.string().min(1) });

interface LiveConfig {
  credentials: GoogleCredentials;
  testPackage: string;
  scratchTrack?: string;
  gcsBucketId?: string;
  developerId?: string;
  inviteEmail?: string;
}

function loadConfig(): LiveConfig | null {
  if (!existsSync(CREDENTIALS_FILE)) return null;
  const local = localSchema.parse(JSON.parse(readFileSync(CREDENTIALS_FILE, 'utf8')));
  const serviceAccountJson = readFileSync(path.resolve(ROOT, local.serviceAccountPath), 'utf8');
  const sa = serviceAccountSchema.parse(JSON.parse(serviceAccountJson));
  return {
    credentials: { clientEmail: sa.client_email, serviceAccountJson },
    testPackage: local.testPackage,
    scratchTrack: local.scratchTrack,
    gcsBucketId: local.gcsBucketId,
    developerId: local.developerId,
    inviteEmail: local.inviteEmail,
  };
}

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;

/**
 * The shape of a downloaded Play statistics file, not its numbers: size, leading bytes (BOM), detected encoding,
 * delimiter, header and row count (docs/design/stats.md §9 "record real file shapes").
 */
async function recordStatsFile(res: Response, url: URL, n: number): Promise<void> {
  const bytes = new Uint8Array(await res.clone().arrayBuffer());
  const { text, encoding } = decodeText(bytes);
  const table = parseDelimited(text);
  const object = decodeURIComponent(url.pathname.split('/o/')[1] ?? '');
  const record = {
    object: object.replace(/installs_[^/]+?_(\d{6})_/, 'installs_<pkg>_$1_'),
    status: res.status,
    bytes: bytes.byteLength,
    leadingBytesHex: Buffer.from(bytes.subarray(0, 4)).toString('hex'),
    encoding,
    delimiter: table.delimiter === '\t' ? 'tab' : 'comma',
    header: table.header,
    rows: table.rows.length,
  };
  const name = `google-stats-${String(n).padStart(3, '0')}-media-${object.split('/').pop() ?? 'object'}`;
  writeFileSync(path.join(RECORD_DIR, `${name.replace(/[^\w.-]+/g, '_')}.json`), JSON.stringify(record, null, 2));
}

/**
 * Wraps fetch to save each androidpublisher and Cloud Storage objects.list response body (emails replaced, secrets
 * redacted) and the shape of each downloaded statistics file. Token calls are never recorded.
 */
function recordingFetch(): FetchLike {
  let n = 0;
  mkdirSync(RECORD_DIR, { recursive: true });
  return async (input, init) => {
    const res = await fetch(input, init);
    const url = new URL(input);
    if (url.hostname === 'storage.googleapis.com' && url.searchParams.get('alt') === 'media') {
      n += 1;
      await recordStatsFile(res, url, n);
      return res;
    }
    if (url.hostname !== 'androidpublisher.googleapis.com' && url.hostname !== 'storage.googleapis.com') return res;
    n += 1;
    const text = await res.clone().text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // keep the raw text
    }
    const name = `google-${String(n).padStart(3, '0')}-${init.method ?? 'GET'}-${url.pathname.split('/').slice(-2).join('-')}`;
    const record = { method: init.method ?? 'GET', path: url.pathname, status: res.status, body: redact(body) };
    writeFileSync(path.join(RECORD_DIR, `${name.replace(/[^\w.-]+/g, '_')}.json`), JSON.stringify(record, null, 2).replace(EMAIL, 'redacted@example.com'));
    return res;
  };
}

/** Same client_email, fresh RSA key: Google rejects the signed assertion (invalid_grant → auth). */
function badCredentials(clientEmail: string): GoogleCredentials {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const json = {
    type: 'service_account',
    client_email: clientEmail,
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
  return { clientEmail, serviceAccountJson: JSON.stringify(json) };
}

const config = loadConfig();

// always on and offline: the live config must never point the mutation case at production
describe('LIVE Google Play config', () => {
  it('rejects a production scratchTrack and accepts a closed one', () => {
    const base = { serviceAccountPath: 'sa.json', testPackage: 'com.example.app' };
    expect(localSchema.safeParse({ ...base, scratchTrack: 'production' }).success).toBe(false);
    expect(localSchema.safeParse({ ...base, scratchTrack: 'wear:production' }).success).toBe(false);
    expect(localSchema.safeParse({ ...base, scratchTrack: 'scratch' }).success).toBe(true);
  });
});

describe.skipIf(!config)('LIVE Google Play (./.local-credentials/google.json)', { timeout: 60_000 }, () => {
  // tests in a file run sequentially by default (no .concurrent anywhere in the contract suite)
  googleContract('live', async () => {
    if (!config) throw new Error('unreachable: the suite is skipped without credentials');
    const fetchFn = process.env.LIVE_RECORD === '1' ? recordingFetch() : undefined;
    const accountId = `live-test:${config.credentials.clientEmail}`;
    return {
      store: createLiveGoogleStore({ credentials: config.credentials, accountId, fetch: fetchFn }),
      badStore: createLiveGoogleStore({ credentials: badCredentials(config.credentials.clientEmail), accountId: `${accountId}:bad` }),
      packageName: config.testPackage,
      scratchTrack: config.scratchTrack,
      mutations: process.env.LIVE_MUTATIONS === '1' && config.scratchTrack !== undefined,
      developerId: config.developerId,
      inviteEmail: config.inviteEmail,
      users: process.env.LIVE_USERS === '1' && config.inviteEmail !== undefined && config.developerId !== undefined,
      stats: config.gcsBucketId ? { bucket: config.gcsBucketId, now: Date.now } : undefined,
    };
  });
});
