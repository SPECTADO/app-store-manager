import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe } from 'vitest';
import { z } from 'zod';
import { redact } from '@/lib/log';
import { createLiveGoogleStore } from '@/lib/stores/google/live/adapter';
import type { GoogleCredentials } from '@/lib/stores/google/types';
import type { FetchLike } from '@/lib/stores/http';
import { googleContract } from './google.contract';

/**
 * LIVE runner of the GoogleStore contract (testing.md §3). Skips unless ./.local-credentials/google.json exists:
 *   { "serviceAccountPath": "<path to the service-account JSON, relative to the repo root>",
 *     "testPackage": "com.example.app", "scratchTrack": "<throwaway closed track, optional>" }
 * Read-only by default; the mutation case also needs LIVE_MUTATIONS=1 and scratchTrack. Never touches production.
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
});
const serviceAccountSchema = z.object({ type: z.literal('service_account'), client_email: z.string().min(1), private_key: z.string().min(1) });

interface LiveConfig {
  credentials: GoogleCredentials;
  testPackage: string;
  scratchTrack?: string;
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
  };
}

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;

/** Wraps fetch to save each androidpublisher response body (emails replaced, secrets redacted). Token calls are never recorded. */
function recordingFetch(): FetchLike {
  let n = 0;
  mkdirSync(RECORD_DIR, { recursive: true });
  return async (input, init) => {
    const res = await fetch(input, init);
    const url = new URL(input);
    if (url.hostname !== 'androidpublisher.googleapis.com') return res;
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
    };
  });
});
