import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createLiveAppleStore } from '@/lib/stores/apple/live/adapter';
import { APPLE_API_BASE, pathTemplate } from '@/lib/stores/apple/live/client';
import type { AppleCredentials } from '@/lib/stores/apple/types';
import type { FetchLike } from '@/lib/stores/http';
import { appleContract } from './apple.contract';

/**
 * LIVE runner of the AppleStore contract (testing.md §3). Skipped unless ./.local-credentials/apple.json exists:
 *   { "issuerId": "…", "keyId": "…", "p8Path": "AuthKey_XXXX.p8", "testAppId": "…",
 *     "manualGroupId": "…" (optional), "testerEmail": "…" (optional) }
 * `p8Path` is resolved relative to ./.local-credentials/. Read-only by default; the build and tester round-trips
 * run only with LIVE_MUTATIONS=1 and a dedicated group (and tester email). It never touches App Store versions.
 * LIVE_RECORD=1 writes redacted response bodies to src/lib/stores/__fixtures__/apple/live-*.json (App Store Connect
 * responses only: report segment downloads from pre-signed URLs are never recorded).
 *
 * Usage stats (docs/design/stats.md §9): findStatsRequest and fetchStats (a few instances) always run, read-only.
 * ensureStatsSetup runs only with LIVE_STATS_SETUP=1 and then only POSTs for an app without a request (expected
 * with a non-Admin key: permission). The live suite never DELETEs a report request.
 *
 * v2 (design v2-rework §7.2), all optional in apple.json: `publicLinkGroupId` (external group, public-link round
 * trip, LIVE_MUTATIONS=1), `expireBuildId` (a throwaway build; expiring is irreversible, LIVE_MUTATIONS=1),
 * `inviteEmail` (invite then cancel, LIVE_USERS=1; needs a team key with the Admin role). The live suite never runs
 * updateTeamUser or removeTeamUser; the first real role change is checked by hand (§9).
 */

const CREDS_DIR = path.resolve(process.cwd(), '.local-credentials');
const CREDS_FILE = path.join(CREDS_DIR, 'apple.json');
const FIXTURE_DIR = path.resolve(process.cwd(), 'src/lib/stores/__fixtures__/apple');

const credsFileSchema = z.object({
  issuerId: z.string().min(1),
  keyId: z.string().min(1),
  p8Path: z.string().min(1),
  testAppId: z.string().min(1),
  manualGroupId: z.string().min(1).optional(),
  testerEmail: z.email().optional(),
  /** v2 (design v2-rework §7.2): each optional; the matching contract case skips without it */
  publicLinkGroupId: z.string().min(1).optional(),
  expireBuildId: z.string().min(1).optional(),
  inviteEmail: z.email().optional(),
});

type LiveConfig = z.infer<typeof credsFileSchema> & { credentials: AppleCredentials };

function loadConfig(): LiveConfig | null {
  if (!existsSync(CREDS_FILE)) return null;
  // a present but malformed file fails loudly instead of skipping
  const file = credsFileSchema.parse(JSON.parse(readFileSync(CREDS_FILE, 'utf8')));
  const p8 = readFileSync(path.resolve(CREDS_DIR, file.p8Path), 'utf8');
  return { ...file, credentials: { issuerId: file.issuerId, keyId: file.keyId, p8 } };
}

const config = loadConfig();

const PERSONAL_KEYS = /^(email|username|feedbackEmail|contactEmail)$/;
const NAME_KEYS = /^(firstName|lastName|contactFirstName|contactLastName|contactPhone|demoAccountName|demoAccountPassword)$/;

function redactBody(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((v) => redactBody(v));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactBody(v, k)]));
  }
  if (typeof value === 'string' && PERSONAL_KEYS.test(key)) return 'redacted@example.com';
  if (typeof value === 'string' && NAME_KEYS.test(key)) return 'REDACTED';
  return value;
}

/** Real fetch; with LIVE_RECORD=1 also stores the redacted body per method + path template. */
const liveFetch: FetchLike = async (input, init) => {
  const res = await fetch(input, init);
  if (process.env.LIVE_RECORD === '1' && new URL(input).origin === APPLE_API_BASE) {
    const text = await res.clone().text();
    let body: unknown = text;
    try {
      body = redactBody(JSON.parse(text));
    } catch {
      // not JSON: keep the text
    }
    const slug = pathTemplate(new URL(input).pathname).replace(/[{}]/g, '').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '');
    mkdirSync(FIXTURE_DIR, { recursive: true });
    writeFileSync(
      path.join(FIXTURE_DIR, `live-${(init.method ?? 'GET').toLowerCase()}-${slug}.json`),
      `${JSON.stringify({ status: res.status, body }, null, 2)}\n`,
    );
  }
  return res;
};

// always on and offline: recorded fixtures must never carry personal data
describe('AppleStore LIVE recording', () => {
  it('redacts personal fields in recorded bodies and keeps the rest', () => {
    const body = { data: [{ id: 'u-1', attributes: { email: 'a@b.cz', firstName: 'Ada', roles: ['ADMIN'], allAppsVisible: true } }] };
    expect(redactBody(body)).toEqual({
      data: [{ id: 'u-1', attributes: { email: 'redacted@example.com', firstName: 'REDACTED', roles: ['ADMIN'], allAppsVisible: true } }],
    });
  });
});

describe.skipIf(!config)('AppleStore LIVE (./.local-credentials/apple.json)', { timeout: 60_000 }, () => {
  appleContract('live', async () => {
    if (!config) throw new Error('unreachable: the suite is skipped without credentials');
    const wrongKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    return {
      store: createLiveAppleStore({ credentials: config.credentials, fetch: liveFetch }),
      // same identity, wrong signing key → Apple answers 401
      badStore: createLiveAppleStore({ credentials: { ...config.credentials, p8: wrongKey } }),
      appId: config.testAppId,
      manualGroupId: config.manualGroupId,
      testerEmail: config.testerEmail,
      mutations: process.env.LIVE_MUTATIONS === '1' && config.manualGroupId !== undefined,
      publicLinkGroupId: process.env.LIVE_MUTATIONS === '1' ? config.publicLinkGroupId : undefined,
      expireBuildId: process.env.LIVE_MUTATIONS === '1' ? config.expireBuildId : undefined,
      inviteEmail: process.env.LIVE_USERS === '1' ? config.inviteEmail : undefined,
      users: process.env.LIVE_USERS === '1',
      statsSetup: process.env.LIVE_STATS_SETUP === '1',
      // never DELETE + POST a live request
      statsRecreate: false,
      statsMaxInstances: 2,
    };
  });
});
