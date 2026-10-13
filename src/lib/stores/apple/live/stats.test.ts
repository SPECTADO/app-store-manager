import { generateKeyPairSync } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { APPLE_REPORT_ERROR } from '@/lib/domain/stats/apple-reports';
import type { StatsDailyRow } from '@/lib/domain/stats/types';
import type { AppleStatsInput } from '@/lib/stores/apple/types';
import { StoreError } from '@/lib/stores/errors';
import type { FetchLike } from '@/lib/stores/http';
import { createFakeClock } from '@/test/fake-clock';
import { type FixtureEncoding, encodeText, gzipBytes, segmentsDocument, statsFixtureJson, statsFixtureText } from '@/test/stats-fixtures';
import { createLiveAppleStore } from './adapter';

/**
 * LIVE Apple usage stats over a scripted transport (docs/design/stats.md §3, §9 "Adapter fake-fetch"). Every call
 * is pinned by method and the exact URL as sent (path, query, encoding and order), so the documented calls of
 * apple-analytics-reports.md §1 cannot drift. Segment downloads go to a pre-signed host and must carry no
 * Authorization header.
 */

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const CREDS = {
  issuerId: '57246542-96fe-1a63-e053-0824d011072a',
  keyId: '2X9R4HXF34',
  p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};
const API = 'https://api.appstoreconnect.apple.com';
const SEG = 'https://analytics-segments.s3.amazonaws.com';
const APP = '1500000001';
const REQ = '7d2f1b80-5c3e-4a8e-9a51-3c0d1e2f4a6b';
const R_DL = `r12-${REQ}`;
const R_SE = `r25-${REQ}`;

// ── the documented calls (apple-analytics-reports.md §1, stats.md §3) ──────────────────────────────────────
const U = {
  requests: `${API}/v1/apps/${APP}/analyticsReportRequests?filter[accessType]=ONGOING`,
  create: `${API}/v1/analyticsReportRequests`,
  request: (id: string) => `${API}/v1/analyticsReportRequests/${id}`,
  reportsCommerce: `${API}/v1/analyticsReportRequests/${REQ}/reports?filter[category]=COMMERCE&limit=200`,
  reportsUsage: `${API}/v1/analyticsReportRequests/${REQ}/reports?filter[category]=APP_USAGE&limit=200`,
  reportsAll: `${API}/v1/analyticsReportRequests/${REQ}/reports?limit=200`,
  instances: (rid: string) => `${API}/v1/analyticsReports/${rid}/instances?filter[granularity]=DAILY&limit=200`,
  segments: (iid: string) => `${API}/v1/analyticsReportInstances/${iid}/segments`,
  /** a pre-signed segment URL (5 minutes); `n` distinguishes a re-listed one */
  blob: (iid: string, n = 0) => `${SEG}/${iid}/0.csv.gz?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=300&X-Amz-Signature=sig${n}`,
};

const CREATE_BODY = {
  data: {
    type: 'analyticsReportRequests',
    attributes: { accessType: 'ONGOING' },
    relationships: { app: { data: { type: 'apps', id: APP } } },
  },
};

// ── scripted transport ─────────────────────────────────────────────────────────────────────────────────────

interface Reply {
  status?: number;
  json?: unknown;
  bytes?: Uint8Array;
  headers?: Record<string, string>;
}
interface Step {
  method: string;
  url: string;
  body?: unknown;
  reply: Reply;
}
interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

const RATE = { 'x-rate-limit': 'user-hour-lim:3500;user-hour-rem:3400;' };
const get = (url: string, reply: Reply): Step => ({ method: 'GET', url, reply });
const ok = (json: unknown): Reply => ({ status: 200, json, headers: RATE });
const blob = (bytes: Uint8Array): Reply => ({ status: 200, bytes });

function scripted(steps: Step[]) {
  const sent: Sent[] = [];
  const queue = [...steps];
  const fetchFn: FetchLike = async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const method = (init.method ?? 'GET').toUpperCase();
    sent.push({ method, url: input, headers, body });
    const next = queue[0];
    if (!next || next.method !== method || next.url !== input || !isDeepStrictEqual(next.body, body)) {
      throw new Error(`unexpected request #${sent.length}: ${method} ${input}`);
    }
    queue.shift();
    const r = next.reply;
    const h = new Headers(r.headers);
    if (r.json !== undefined) h.set('content-type', 'application/json');
    const payload = r.status === 204 ? null : r.bytes ? r.bytes : r.json !== undefined ? JSON.stringify(r.json) : '';
    return new Response(payload as BodyInit | null, { status: r.status ?? 200, headers: h });
  };
  return {
    fetchFn,
    sent,
    /** every step consumed, in order */
    done: () => expect(queue.map((s) => `${s.method} ${s.url}`)).toEqual([]),
  };
}

function mk(steps: Step[]) {
  const t = scripted(steps);
  const sleeps: number[] = [];
  const store = createLiveAppleStore({
    credentials: CREDS,
    fetch: t.fetchFn,
    now: createFakeClock().now,
    random: () => 0,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { ...t, store, sleeps };
}

async function caught(p: Promise<unknown>): Promise<StoreError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(StoreError);
  return e as StoreError;
}

// ── fixtures ───────────────────────────────────────────────────────────────────────────────────────────────

const requestsDoc = statsFixtureJson('apple', 'synth-report-requests.json');
const requestsEmpty = statsFixtureJson('apple', 'synth-report-requests-empty.json');
const forbiddenBody = statsFixtureJson('apple', 'error-stats-forbidden.json');
const placeholderSegments = statsFixtureJson<{ data: { attributes: { checksum: string; sizeInBytes: number } }[] }>(
  'apple',
  'synth-segments.json',
);
interface ReportsPage {
  data: { id: string; attributes: { name: string; category: string } }[];
}
const reportsPage = statsFixtureJson<ReportsPage>('apple', 'reports-page.json');
const reportsOf = (category: string) => ({ ...reportsPage, data: reportsPage.data.filter((r) => r.attributes.category === category) });
const emptyList = { data: [], links: { self: 'x' }, meta: { paging: { total: 0, limit: 200 } } };
const instancesDoc = statsFixtureJson<{ data: { id: string; attributes: { processingDate: string } }[] }>(
  'apple',
  'synth-instances.json',
);
const instancesOf = (...ids: string[]) => ({ ...instancesDoc, data: instancesDoc.data.filter((i) => ids.includes(i.id)) });
const instance = (id: string, processingDate: string) => ({
  type: 'analyticsReportInstances',
  id,
  attributes: { granularity: 'DAILY', processingDate },
});

const DL_HEADER = 'Date\tApp Name\tApp Apple Identifier\tDownload Type\tApp Version\tDevice\tPlatform Version\tSource Type\tPage Type\tPre-Order\tTerritory\tCounts';
/** a downloads TSV: [date, type, counts][] for APP (plus one row of another app that must be ignored) */
function dlText(rows: [string, string, number][]): string {
  const line = ([date, type, n]: [string, string, number], app = APP) =>
    [date, 'Acme Tickets', app, type, '3.2.0', 'iPhone', 'iOS 26.0', 'App Store search', 'Product page', '', 'US', String(n)].join('\t');
  return [DL_HEADER, ...rows.map((r) => line(r)), line([rows[0]?.[0] ?? '2026-10-01', 'First-time Download', 999], '1500000099')].join('\n') + '\n';
}
const gz = (text: string, encoding: FixtureEncoding = 'utf-8') => gzipBytes(encodeText(text, encoding));

const SESSIONS_CSV = statsFixtureText('apple', 'synth-app-sessions-standard.csv');

/** segments call + immediate download of each body, for one instance */
function instanceSteps(iid: string, bodies: Uint8Array[]): Step[] {
  const segs = bodies.map((bytes, i) => ({ url: `${U.blob(iid).replace('/0.csv.gz', `/${i}.csv.gz`)}`, bytes }));
  return [get(U.segments(iid), ok(segmentsDocument(iid, segs))), ...segs.map((s) => get(s.url, blob(s.bytes)))];
}

const row = (metric: StatsDailyRow['metric'], date: string, value: number, processingDate: string): StatsDailyRow => ({
  metric,
  date,
  value,
  processingDate,
  source: 'apple_analytics',
});

const input = (over: Partial<AppleStatsInput> = {}): AppleStatsInput => ({
  appId: APP,
  requestId: REQ,
  reportIds: {},
  seen: {},
  ...over,
});

// ── tests ──────────────────────────────────────────────────────────────────────────────────────────────────

describe('findStatsRequest', () => {
  it('GET /v1/apps/{id}/analyticsReportRequests?filter[accessType]=ONGOING → the request', async () => {
    const t = mk([get(U.requests, ok(requestsDoc))]);
    await expect(t.store.findStatsRequest(APP)).resolves.toEqual({ id: REQ, stoppedDueToInactivity: false });
    t.done();
    expect(t.sent[0]?.headers.authorization).toMatch(/^Bearer /);
  });

  it('empty list → null', async () => {
    const t = mk([get(U.requests, ok(requestsEmpty))]);
    await expect(t.store.findStatsRequest(APP)).resolves.toBeNull();
    t.done();
  });

  it('prefers a non-stopped request; a stopped one is returned when it is the only one', async () => {
    const two = {
      data: [
        { type: 'analyticsReportRequests', id: 'old', attributes: { accessType: 'ONGOING', stoppedDueToInactivity: true } },
        { type: 'analyticsReportRequests', id: 'new', attributes: { accessType: 'ONGOING', stoppedDueToInactivity: false } },
      ],
    };
    const t = mk([get(U.requests, ok(two)), get(U.requests, ok({ data: [two.data[0]] }))]);
    await expect(t.store.findStatsRequest(APP)).resolves.toEqual({ id: 'new', stoppedDueToInactivity: false });
    await expect(t.store.findStatsRequest(APP)).resolves.toEqual({ id: 'old', stoppedDueToInactivity: true });
    t.done();
  });

  it('403 (no reporting role) → permission; 429 → rate_limited at once, never retried', async () => {
    const t = mk([get(U.requests, { status: 403, json: forbiddenBody }), get(U.requests, { status: 429, json: { errors: [{ status: '429', code: 'RATE_LIMIT_EXCEEDED' }] } })]);
    expect((await caught(t.store.findStatsRequest(APP))).kind).toBe('permission');
    expect((await caught(t.store.findStatsRequest(APP))).kind).toBe('rate_limited');
    expect(t.sleeps).toEqual([]);
    t.done();
  });
});

describe('ensureStatsSetup', () => {
  const createdDoc = (id: string) => ({
    data: { type: 'analyticsReportRequests', id, attributes: { accessType: 'ONGOING', stoppedDueToInactivity: false } },
  });

  it('no request → POST /v1/analyticsReportRequests ONGOING with the app relationship → 201', async () => {
    const t = mk([{ method: 'POST', url: U.create, body: CREATE_BODY, reply: { status: 201, json: createdDoc('fresh') } }]);
    await expect(t.store.ensureStatsSetup(APP, null)).resolves.toEqual({ id: 'fresh', stoppedDueToInactivity: false });
    t.done();
    expect(t.sent[0]?.headers['content-type']).toBe('application/json');
  });

  it('stopped request → DELETE it, then POST', async () => {
    const t = mk([
      { method: 'DELETE', url: U.request(REQ), reply: { status: 204 } },
      { method: 'POST', url: U.create, body: CREATE_BODY, reply: { status: 201, json: createdDoc('fresh') } },
    ]);
    await expect(t.store.ensureStatsSetup(APP, { id: REQ, stoppedDueToInactivity: true })).resolves.toEqual({
      id: 'fresh',
      stoppedDueToInactivity: false,
    });
    t.done();
  });

  it('a DELETE answered 404 (already gone) still POSTs', async () => {
    const t = mk([
      { method: 'DELETE', url: U.request(REQ), reply: { status: 404, json: { errors: [{ status: '404', code: 'NOT_FOUND' }] } } },
      { method: 'POST', url: U.create, body: CREATE_BODY, reply: { status: 201, json: createdDoc('fresh') } },
    ]);
    await expect(t.store.ensureStatsSetup(APP, { id: REQ, stoppedDueToInactivity: true })).resolves.toMatchObject({ id: 'fresh' });
    t.done();
  });

  it('a usable request → returned as is, no call', async () => {
    const t = mk([]);
    await expect(t.store.ensureStatsSetup(APP, { id: REQ, stoppedDueToInactivity: false })).resolves.toEqual({
      id: REQ,
      stoppedDueToInactivity: false,
    });
    t.done();
  });

  it('POST 409 → re-list and return the found request', async () => {
    const conflict = { status: 409, json: { errors: [{ status: '409', code: 'STATE_ERROR', detail: 'You already have such an entity' }] } };
    const t = mk([{ method: 'POST', url: U.create, body: CREATE_BODY, reply: conflict }, get(U.requests, ok(requestsDoc))]);
    await expect(t.store.ensureStatsSetup(APP, null)).resolves.toEqual({ id: REQ, stoppedDueToInactivity: false });
    t.done();
  });

  it('POST 409 and nothing usable on re-list → state_conflict', async () => {
    const conflict = { status: 409, json: { errors: [{ status: '409', code: 'STATE_ERROR', detail: 'You already have such an entity' }] } };
    const t = mk([{ method: 'POST', url: U.create, body: CREATE_BODY, reply: conflict }, get(U.requests, ok(requestsEmpty))]);
    const e = await caught(t.store.ensureStatsSetup(APP, null));
    expect(e).toMatchObject({ kind: 'state_conflict', httpStatus: 409 });
    t.done();
  });

  it('the observed 403 body (non-Admin key) → permission, body kept, not retried', async () => {
    const t = mk([{ method: 'POST', url: U.create, body: CREATE_BODY, reply: { status: 403, json: forbiddenBody } }]);
    const e = await caught(t.store.ensureStatsSetup(APP, null));
    expect(e).toMatchObject({ kind: 'permission', httpStatus: 403, code: 'FORBIDDEN_ERROR', op: 'ensureStatsSetup' });
    expect(e.details[0]).toMatchObject({
      code: 'FORBIDDEN_ERROR',
      title: 'This request is forbidden for security reasons',
      detail: 'The API key in use does not allow this request',
    });
    expect(t.sleeps).toEqual([]);
    t.done();
  });
});

describe('fetchStats', () => {
  // instance → downloads file; inst-1010a and inst-1010b share processingDate 2026-10-10 (b republished)
  const DL = {
    'inst-1009': dlText([
      ['2026-10-07', 'First-time Download', 10],
      ['2026-10-08', 'First-time Download', 18], // provisional
      ['2026-10-08', 'Redownload', 2],
    ]),
    'inst-1010a': dlText([
      ['2026-10-08', 'First-time Download', 20],
      ['2026-10-09', 'First-time Download', 30],
    ]),
    'inst-1010b': dlText([
      ['2026-10-08', 'First-time Download', 21],
      ['2026-10-09', 'first-time download', 31],
      ['2026-10-09', 'REDOWNLOAD', 4],
    ]),
    'inst-1011': statsFixtureText('apple', 'synth-app-downloads-standard.tsv'), // 10-09: 45/9, 10-10: 37/5
  } as const;
  const dlInstances = Object.keys(DL) as (keyof typeof DL)[];
  const dlSteps = (ids: readonly (keyof typeof DL)[] = dlInstances, encoding: FixtureEncoding = 'utf-8') =>
    ids.flatMap((iid) => instanceSteps(iid, [gz(DL[iid], encoding)]));
  const sessionsInstances = { data: [instance('sess-1011', '2026-10-11')] };
  const sessionsSteps = () => [get(U.instances(R_SE), ok(sessionsInstances)), ...instanceSteps('sess-1011', [gz(SESSIONS_CSV)])];

  it('first run: reports by category, DAILY instances, segments, downloads without Authorization; latest processingDate wins', async () => {
    const t = mk([
      get(U.reportsCommerce, ok(reportsOf('COMMERCE'))),
      get(U.reportsUsage, ok(reportsOf('APP_USAGE'))),
      get(U.instances(R_DL), ok(instancesDoc)),
      ...dlSteps(),
      ...sessionsSteps(),
    ]);
    const r = await t.store.fetchStats(input());
    t.done();

    // pre-signed segment URLs: no Authorization header; API calls: bearer
    for (const s of t.sent) {
      if (s.url.startsWith(SEG)) expect(s.headers.authorization).toBeUndefined();
      else expect(s.headers.authorization).toMatch(/^Bearer /);
    }
    // each segment is downloaded right after its listing
    const order = t.sent.map((s) => (s.url.startsWith(SEG) ? 'blob' : s.url.includes('/segments') ? 'segments' : 'api'));
    expect(order.filter((x) => x !== 'api')).toEqual(Array.from({ length: 5 }, () => ['segments', 'blob']).flat());

    const dl = r.reports.downloads;
    if ('error' in dl) throw new Error('downloads failed');
    expect(dl.reportId).toBe(R_DL);
    expect(dl.processed).toEqual([
      { id: 'inst-1009', processingDate: '2026-10-09' },
      { id: 'inst-1010a', processingDate: '2026-10-10' },
      { id: 'inst-1010b', processingDate: '2026-10-10' },
      { id: 'inst-1011', processingDate: '2026-10-11' },
    ]);
    expect(dl.rows).toEqual([
      row('apple_first_time_downloads', '2026-10-07', 10, '2026-10-09'),
      row('apple_first_time_downloads', '2026-10-08', 21, '2026-10-10'), // 1010b replaces 1010a (same processingDate)
      row('apple_first_time_downloads', '2026-10-09', 45, '2026-10-11'), // never 30 + 31 + 45
      row('apple_first_time_downloads', '2026-10-10', 37, '2026-10-11'),
      row('apple_redownloads', '2026-10-07', 0, '2026-10-09'),
      row('apple_redownloads', '2026-10-08', 0, '2026-10-10'),
      row('apple_redownloads', '2026-10-09', 9, '2026-10-11'),
      row('apple_redownloads', '2026-10-10', 5, '2026-10-11'),
    ]);
    const se = r.reports.sessions;
    if ('error' in se) throw new Error('sessions failed');
    expect(se).toEqual({
      reportId: R_SE,
      rows: [row('apple_active_devices', '2026-10-06', 135, '2026-10-11'), row('apple_active_devices', '2026-10-07', 124, '2026-10-11')],
      processed: [{ id: 'sess-1011', processingDate: '2026-10-11' }],
    });
    expect(r.rateLimit).toEqual({ limit: 3500, remaining: 3400 });
  });

  it('cached report ids: no report listing; seen ids skipped; an unseen instance with a seen processingDate is fetched', async () => {
    const t = mk([
      get(U.instances(R_DL), ok(instancesDoc)),
      ...dlSteps(['inst-1010b', 'inst-1011']),
      get(U.instances(R_SE), ok(sessionsInstances)),
    ]);
    const r = await t.store.fetchStats(
      input({
        reportIds: { downloads: R_DL, sessions: R_SE },
        seen: { downloads: { 'inst-1009': '2026-10-09', 'inst-1010a': '2026-10-10' }, sessions: { 'sess-1011': '2026-10-11' } },
      }),
    );
    t.done();
    expect('error' in r.reports.downloads ? null : r.reports.downloads.processed.map((p) => p.id)).toEqual(['inst-1010b', 'inst-1011']);
    expect(r.reports.sessions).toEqual({ reportId: R_SE, rows: [], processed: [] });
  });

  it('maxInstances keeps the newest instances only', async () => {
    const t = mk([get(U.instances(R_DL), ok(instancesDoc)), ...dlSteps(['inst-1010b', 'inst-1011']), get(U.instances(R_SE), ok({ data: [] }))]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE }, maxInstances: 2 }));
    t.done();
    expect('error' in r.reports.downloads ? null : r.reports.downloads.processed.map((p) => p.id)).toEqual(['inst-1010b', 'inst-1011']);
  });

  it('empty filtered lists → one unfiltered listing (~190 reports, one page) still picks the Standard reports', async () => {
    const t = mk([
      get(U.reportsCommerce, ok(emptyList)),
      get(U.reportsUsage, ok(emptyList)),
      get(U.reportsAll, ok(reportsPage)),
      get(U.instances(R_DL), ok({ data: [] })),
      get(U.instances(R_SE), ok({ data: [] })),
    ]);
    const r = await t.store.fetchStats(input());
    t.done();
    expect(r.reports).toEqual({
      downloads: { reportId: R_DL, rows: [], processed: [] },
      sessions: { reportId: R_SE, rows: [], processed: [] },
    });
  });

  it('a report found in neither listing → that report errors with the candidates; the other is still fetched', async () => {
    const commerceDetailedOnly = { data: reportsOf('COMMERCE').data.filter((r) => r.attributes.name !== 'App Downloads Standard') };
    const t = mk([
      get(U.reportsCommerce, ok(commerceDetailedOnly)),
      get(U.reportsUsage, ok(reportsOf('APP_USAGE'))),
      get(U.reportsAll, ok(commerceDetailedOnly)),
      ...sessionsSteps(),
    ]);
    const r = await t.store.fetchStats(input());
    t.done();
    expect(r.reports.downloads).toMatchObject({
      error: { kind: 'not_found', code: APPLE_REPORT_ERROR.notFound },
      candidates: ['App Downloads Detailed'],
    });
    expect('error' in r.reports.sessions ? null : r.reports.sessions.rows).toHaveLength(2);
  });

  it('a cached report id that is gone (404) is resolved again by name', async () => {
    const notFound = { status: 404, json: { errors: [{ status: '404', code: 'NOT_FOUND' }] } };
    const t = mk([
      get(U.instances('r1-stale'), notFound),
      get(U.reportsCommerce, ok(reportsOf('COMMERCE'))),
      get(U.instances(R_DL), ok({ data: [] })),
      get(U.instances(R_SE), ok({ data: [] })),
    ]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: 'r1-stale', sessions: R_SE } }));
    t.done();
    expect(r.reports.downloads).toEqual({ reportId: R_DL, rows: [], processed: [] });
  });

  it('expired segment URL (403 from the segment host) → segments re-listed once, then downloaded', async () => {
    const body = gz(DL['inst-1011']);
    const expired = { status: 403, bytes: new TextEncoder().encode('<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>') };
    const t = mk([
      get(U.instances(R_DL), ok(instancesOf('inst-1011'))),
      get(U.segments('inst-1011'), ok(segmentsDocument('inst-1011', [{ url: U.blob('inst-1011', 0), bytes: body }]))),
      get(U.blob('inst-1011', 0), expired),
      get(U.segments('inst-1011'), ok(segmentsDocument('inst-1011', [{ url: U.blob('inst-1011', 1), bytes: body }]))),
      get(U.blob('inst-1011', 1), blob(body)),
      get(U.instances(R_SE), ok({ data: [] })),
    ]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } }));
    t.done();
    expect('error' in r.reports.downloads ? null : r.reports.downloads.processed).toEqual([{ id: 'inst-1011', processingDate: '2026-10-11' }]);
  });

  it('a URL that expires again after the re-list → the instance is skipped (not processed), the next one is kept', async () => {
    const expired = { status: 403, bytes: new Uint8Array() };
    const body = gz(DL['inst-1011']);
    const t = mk([
      get(U.instances(R_DL), ok(instancesOf('inst-1010b', 'inst-1011'))),
      get(U.segments('inst-1010b'), ok(segmentsDocument('inst-1010b', [{ url: U.blob('inst-1010b', 0), bytes: body }]))),
      get(U.blob('inst-1010b', 0), expired),
      get(U.segments('inst-1010b'), ok(segmentsDocument('inst-1010b', [{ url: U.blob('inst-1010b', 1), bytes: body }]))),
      get(U.blob('inst-1010b', 1), expired),
      ...dlSteps(['inst-1011']),
      get(U.instances(R_SE), ok({ data: [] })),
    ]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } }));
    t.done();
    expect('error' in r.reports.downloads ? null : r.reports.downloads.processed.map((p) => p.id)).toEqual(['inst-1011']);
  });

  it('size mismatch or checksum mismatch → that instance fails and is not in processed; others are', async () => {
    const good = gz(DL['inst-1011']);
    const sizeDoc = segmentsDocument('inst-1009', [{ url: U.blob('inst-1009'), bytes: good }]);
    const firstSize = sizeDoc.data[0];
    if (firstSize) firstSize.attributes.sizeInBytes += 1;
    const sumDoc = segmentsDocument('inst-1010a', [{ url: U.blob('inst-1010a'), bytes: good }]);
    const firstSum = sumDoc.data[0];
    if (firstSum) firstSum.attributes.checksum = placeholderSegments.data[0]?.attributes.checksum ?? '0'.repeat(32);
    const t = mk([
      get(U.instances(R_DL), ok(instancesOf('inst-1009', 'inst-1010a', 'inst-1011'))),
      get(U.segments('inst-1009'), ok(sizeDoc)),
      get(U.blob('inst-1009'), blob(good)),
      get(U.segments('inst-1010a'), ok(sumDoc)),
      get(U.blob('inst-1010a'), blob(good)),
      ...dlSteps(['inst-1011']),
      get(U.instances(R_SE), ok({ data: [] })),
    ]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } }));
    t.done();
    const dl = r.reports.downloads;
    if ('error' in dl) throw new Error('downloads failed');
    expect(dl.processed.map((p) => p.id)).toEqual(['inst-1011']);
    expect(new Set(dl.rows.map((x) => x.processingDate))).toEqual(new Set(['2026-10-11']));
  });

  it('a corrupt gzip body skips the instance', async () => {
    const corrupt = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3]);
    const t = mk([
      get(U.instances(R_DL), ok(instancesOf('inst-1009'))),
      ...instanceSteps('inst-1009', [corrupt]),
      get(U.instances(R_SE), ok({ data: [] })),
    ]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } }));
    t.done();
    expect(r.reports.downloads).toEqual({ reportId: R_DL, rows: [], processed: [] });
  });

  it('several segments of one instance are summed per Date; UTF-16 and plain (not gzipped) bodies decode', async () => {
    const a = gz(dlText([['2026-10-09', 'First-time Download', 3], ['2026-10-09', 'Redownload', 2]]), 'utf-16le-bom');
    const b = encodeText(dlText([['2026-10-09', 'First-time Download', 4], ['2026-10-09', 'Redownload', 5]]), 'utf-8');
    const t = mk([
      get(U.instances(R_DL), ok(instancesOf('inst-1011'))),
      ...instanceSteps('inst-1011', [a, b]),
      get(U.instances(R_SE), ok({ data: [] })),
    ]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } }));
    t.done();
    expect('error' in r.reports.downloads ? null : r.reports.downloads.rows).toEqual([
      row('apple_first_time_downloads', '2026-10-09', 7, '2026-10-11'),
      row('apple_redownloads', '2026-10-09', 7, '2026-10-11'),
    ]);
  });

  it('a file without the needed columns → that report errors with format; the other report is kept', async () => {
    const wrong = gz('Date\tApp Apple Identifier\tUnits\n2026-10-09\t1500000001\t4\n');
    const t = mk([
      get(U.instances(R_DL), ok(instancesOf('inst-1011'))),
      ...instanceSteps('inst-1011', [wrong]),
      ...sessionsSteps(),
    ]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } }));
    t.done();
    expect(r.reports.downloads).toMatchObject({ error: { code: APPLE_REPORT_ERROR.format, kind: 'unknown' } });
    expect('error' in r.reports.downloads ? r.reports.downloads.error.message : '').toContain('Download Type, Counts');
    expect('error' in r.reports.sessions ? null : r.reports.sessions.processed).toHaveLength(1);
  });

  it('only DAILY instances are used: WEEKLY / MONTHLY ones in the listing are never downloaded nor processed', async () => {
    const mixed = {
      data: [
        instance('inst-1011', '2026-10-11'),
        { type: 'analyticsReportInstances', id: 'inst-weekly', attributes: { granularity: 'WEEKLY', processingDate: '2026-10-11' } },
        { type: 'analyticsReportInstances', id: 'inst-monthly', attributes: { granularity: 'MONTHLY', processingDate: '2026-10-12' } },
      ],
    };
    const sessionsMixed = {
      data: [
        { type: 'analyticsReportInstances', id: 'sess-monthly', attributes: { granularity: 'MONTHLY', processingDate: '2026-10-12' } },
        instance('sess-1011', '2026-10-11'),
      ],
    };
    const t = mk([
      get(U.instances(R_DL), ok(mixed)),
      ...dlSteps(['inst-1011']),
      get(U.instances(R_SE), ok(sessionsMixed)),
      ...instanceSteps('sess-1011', [gz(SESSIONS_CSV)]),
    ]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } }));
    t.done(); // any segments call for a WEEKLY / MONTHLY instance would be an unexpected request
    expect('error' in r.reports.downloads ? null : r.reports.downloads.processed).toEqual([{ id: 'inst-1011', processingDate: '2026-10-11' }]);
    expect('error' in r.reports.sessions ? null : r.reports.sessions.processed).toEqual([{ id: 'sess-1011', processingDate: '2026-10-11' }]);
    expect(t.sent.some((s) => /weekly|monthly/.test(s.url))).toBe(false);
  });

  it('rows of the app with no readable value (Date or Counts format) → format error, the instance is not processed', async () => {
    // e.g. the first real file writes '2026/10/09' or '12.0': fail closed, so a fixed parser reads it again later
    const slashDates = gz(dlText([['2026/10/09', 'First-time Download', 3], ['2026/10/10', 'Redownload', 1]]));
    const t = mk([
      get(U.instances(R_DL), ok(instancesOf('inst-1010b', 'inst-1011'))),
      ...dlSteps(['inst-1010b']),
      ...instanceSteps('inst-1011', [slashDates]),
      ...sessionsSteps(),
    ]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } }));
    t.done();
    expect(r.reports.downloads).toMatchObject({ error: { code: APPLE_REPORT_ERROR.format, kind: 'unknown', store: 'apple' } });
    expect('processed' in r.reports.downloads).toBe(false);
    expect('error' in r.reports.downloads ? r.reports.downloads.error.message : '').toMatch(/App Downloads.*valid Date and integer Counts.*2 of 3 rows/);
    expect('error' in r.reports.sessions ? null : r.reports.sessions.processed).toHaveLength(1);
  });

  it('sessions whose Unique Devices are not integers → format error, not processed', async () => {
    const decimals = SESSIONS_CSV.split('\n')
      .map((line, i) => (i === 0 || line === '' ? line : line.replace(/,(\d+)(\r?)$/, ',$1.0$2')))
      .join('\n');
    const t = mk([get(U.instances(R_DL), ok({ data: [] })), get(U.instances(R_SE), ok(sessionsInstances)), ...instanceSteps('sess-1011', [gz(decimals)])]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } }));
    t.done();
    expect(r.reports.sessions).toMatchObject({ error: { code: APPLE_REPORT_ERROR.format } });
    expect('error' in r.reports.sessions ? r.reports.sessions.error.message : '').toContain('Unique Devices');
  });

  it('a file whose rows are all for another App Apple Identifier → format error, not processed', async () => {
    const otherApp = gz(`${DL_HEADER}\n${['2026-10-09', 'Acme Tickets', 'id1500000001', 'First-time Download', '3.2.0', 'iPhone', 'iOS 26.0', 'x', 'y', '', 'US', '5'].join('\t')}\n`);
    const t = mk([get(U.instances(R_DL), ok(instancesOf('inst-1011'))), ...instanceSteps('inst-1011', [otherApp]), get(U.instances(R_SE), ok({ data: [] }))]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } }));
    t.done();
    expect(r.reports.downloads).toMatchObject({ error: { code: APPLE_REPORT_ERROR.format } });
    expect('error' in r.reports.downloads ? r.reports.downloads.error.message : '').toContain(`App Apple Identifier ${APP}`);
  });

  it('some invalid rows next to valid ones → valid rows kept, the instance is processed (logged only)', async () => {
    const mixed = gz(`${dlText([['2026-10-09', 'First-time Download', 3]])}${['2026/10/09', 'Acme Tickets', APP, 'Redownload', '3.2.0', 'iPhone', 'iOS 26.0', 'x', 'y', '', 'US', '1'].join('\t')}\n`);
    const t = mk([get(U.instances(R_DL), ok(instancesOf('inst-1011'))), ...instanceSteps('inst-1011', [mixed]), get(U.instances(R_SE), ok({ data: [] }))]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } }));
    t.done();
    const dl = r.reports.downloads;
    if ('error' in dl) throw new Error('downloads failed');
    expect(dl.processed.map((p) => p.id)).toEqual(['inst-1011']);
    expect(dl.rows).toContainEqual(row('apple_first_time_downloads', '2026-10-09', 3, '2026-10-11'));
  });

  it('a header-only file (no rows, e.g. below the threshold) is processed with no rows', async () => {
    const t = mk([
      get(U.instances(R_DL), ok({ data: [] })),
      get(U.instances(R_SE), ok(sessionsInstances)),
      ...instanceSteps('sess-1011', [gz(`${SESSIONS_CSV.split('\n')[0] ?? ''}\n`)]),
    ]);
    const r = await t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } }));
    t.done();
    expect(r.reports.sessions).toEqual({ reportId: R_SE, rows: [], processed: [{ id: 'sess-1011', processingDate: '2026-10-11' }] });
  });

  it('429 on a listing → rate_limited at once, never retried', async () => {
    const limited = { status: 429, json: { errors: [{ status: '429', code: 'RATE_LIMIT_EXCEEDED' }] }, headers: { 'x-rate-limit': 'user-hour-lim:3500;user-hour-rem:0;' } };
    const t = mk([get(U.instances(R_DL), limited)]);
    const e = await caught(t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } })));
    expect(e.kind).toBe('rate_limited');
    expect(t.sleeps).toEqual([]);
    t.done();
  });

  it('429 from the segment host fails the call; the error names the host only, never the signed URL', async () => {
    const t = mk([
      get(U.instances(R_DL), ok(instancesOf('inst-1011'))),
      get(U.segments('inst-1011'), ok(segmentsDocument('inst-1011', [{ url: U.blob('inst-1011'), bytes: gz('x') }]))),
      get(U.blob('inst-1011'), { status: 429, bytes: new Uint8Array() }),
    ]);
    const e = await caught(t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } })));
    expect(e.kind).toBe('rate_limited');
    const json = JSON.stringify(e.toJSON());
    expect(json).toContain('analytics-segments.s3.amazonaws.com');
    expect(json).not.toMatch(/X-Amz|sig0|inst-1011\/0/);
    t.done();
  });

  it('403 on the reports listing (no reporting role) → permission for the whole call', async () => {
    const t = mk([get(U.reportsCommerce, { status: 403, json: forbiddenBody })]);
    expect((await caught(t.store.fetchStats(input()))).kind).toBe('permission');
    t.done();
  });

  it('401 → auth', async () => {
    const t = mk([get(U.instances(R_DL), { status: 401, json: { errors: [{ status: '401', code: 'NOT_AUTHORIZED' }] } })]);
    expect((await caught(t.store.fetchStats(input({ reportIds: { downloads: R_DL, sessions: R_SE } })))).kind).toBe('auth');
    t.done();
  });
});
