import { describe, expect, it } from 'vitest';
import type { PlayStatsInput } from '@/lib/stores/google/types';
import type { FetchLike } from '@/lib/stores/http';
import { type FakeFetch, type FakeRoute, createFakeFetch } from '@/test/fake-fetch';
import { FIXTURE_ENCODINGS, encodeText, gzipBytes, statsFixtureBytes, statsFixtureJson } from '@/test/stats-fixtures';
import { GCS_OBJECT_NOT_FOUND } from './gcs';
import { PLAY_STATS_FORMAT_CODE, createPlayStatsMethods, pickInstallsObject, playInstallsPrefix } from './stats';

/**
 * Fake-fetch tests of the LIVE Play stats methods (docs/design/stats.md §9): prefix + alt=media, overview preferred,
 * country fallback, unchanged generation → no download, UTF-16 / UTF-8 decoding, 403/404. The storage token is
 * injected (its scope is asserted in gcs.test.ts).
 */

const PKG = 'com.acme.tickets';
const BUCKET = 'pubsite_prod_rev_01234567890123456789';
const LIST_PATH = `/storage/v1/b/${BUCKET}/o`;
const PREFIX_202609 = playInstallsPrefix(PKG, '202609');
const OVERVIEW = `${PREFIX_202609}_overview.csv`;
const COUNTRY = `${PREFIX_202609}_country.csv`;
const OVERVIEW_FIXTURE = 'synth-installs_com.acme.tickets_202609_overview.csv';
const COUNTRY_FIXTURE = 'synth-installs_com.acme.tickets_202609_country.csv';
const mediaPath = (name: string) => `${LIST_PATH}/${encodeURIComponent(name)}`;

/** Routes reply with a header naming a binary body; the wrapper swaps it in (the fake fetch only sends text). */
function binaryFetch(ff: FakeFetch, bodies: Record<string, Uint8Array>): FetchLike {
  return async (input, init) => {
    const res = await ff.fetch(input, init);
    const key = res.headers.get('x-test-body');
    if (!key) return res;
    const bytes = bodies[key];
    if (!bytes) throw new Error(`no test body ${key}`);
    return new Response(Buffer.from(bytes), { status: res.status });
  };
}

const listRoute = (prefix: string, fixture: string): FakeRoute => ({
  method: 'GET',
  path: LIST_PATH,
  query: (q) => q.get('prefix') === prefix && q.get('fields') === 'items(name,generation,size),nextPageToken',
  reply: { json: statsFixtureJson('google', fixture) },
});
const mediaRoute = (name: string, body: string): FakeRoute => ({
  method: 'GET',
  path: mediaPath(name),
  query: { alt: 'media' },
  reply: { text: '', headers: { 'x-test-body': body } },
});

function setup(routes: FakeRoute[], bodies: Record<string, Uint8Array> = {}) {
  const ff = createFakeFetch(routes);
  const methods = createPlayStatsMethods({
    credentials: { clientEmail: 'sm@example.iam.gserviceaccount.com', serviceAccountJson: '{}' },
    fetch: binaryFetch(ff, bodies),
    storageTokenProvider: async () => 'storage-token',
    sleep: async () => undefined,
  });
  return { ff, methods };
}

const input = (over: Partial<PlayStatsInput> = {}): PlayStatsInput => ({ pkg: PKG, bucket: BUCKET, months: ['202609'], known: {}, ...over });

describe('LIVE Play fetchStats (fake fetch)', () => {
  it('overview preferred: lists the month prefix, downloads only _overview.csv, rows for both metrics', async () => {
    const { ff, methods } = setup([listRoute(PREFIX_202609, 'synth-objects-list.json'), mediaRoute(OVERVIEW, 'ov')], {
      ov: statsFixtureBytes('google', OVERVIEW_FIXTURE, { encoding: 'utf-16le-bom' }),
    });
    const { months } = await methods.fetchStats(input());
    ff.assertDone();
    expect(months).toHaveLength(1);
    const m = months[0];
    expect(m).toMatchObject({ month: '202609', object: OVERVIEW, file: 'overview', generation: '1759300000000007', changed: true });
    const installs = m?.rows.filter((r) => r.metric === 'play_user_installs') ?? [];
    const active = m?.rows.filter((r) => r.metric === 'play_active_devices') ?? [];
    expect(installs).toHaveLength(30);
    expect(active).toHaveLength(30);
    expect(installs[0]).toEqual({ metric: 'play_user_installs', date: '2026-09-01', value: 67, processingDate: '1759300000000007', source: 'play_overview' });
    expect(active[29]).toEqual({ metric: 'play_active_devices', date: '2026-09-30', value: 15390, processingDate: '1759300000000007', source: 'play_overview' });
    for (const c of ff.calls) expect(c.headers.authorization).toBe('Bearer storage-token');
  });

  it.each([...FIXTURE_ENCODINGS.map((encoding) => ({ encoding, gzip: false })), { encoding: 'utf-16le' as const, gzip: true }])(
    'decodes the same rows from $encoding (gzip $gzip)',
    async ({ encoding, gzip }) => {
      const { methods } = setup([listRoute(PREFIX_202609, 'synth-objects-list.json'), mediaRoute(OVERVIEW, 'ov')], {
        ov: statsFixtureBytes('google', OVERVIEW_FIXTURE, { encoding, gzip }),
      });
      const rows = (await methods.fetchStats(input())).months[0]?.rows ?? [];
      expect(rows).toHaveLength(60);
      expect(rows.find((r) => r.metric === 'play_user_installs' && r.date === '2026-09-17')?.value).toBe(97);
    },
  );

  it('country fallback: no overview listed → _country.csv, installs summed per date, no active-device rows', async () => {
    const { ff, methods } = setup([listRoute(PREFIX_202609, 'synth-objects-list-country-only.json'), mediaRoute(COUNTRY, 'co')], {
      co: statsFixtureBytes('google', COUNTRY_FIXTURE, { encoding: 'utf-16le' }),
    });
    const m = (await methods.fetchStats(input())).months[0];
    ff.assertDone();
    expect(m).toMatchObject({ object: COUNTRY, file: 'country', generation: '1759300000000003', changed: true });
    expect(m?.rows).toHaveLength(30);
    expect(m?.rows.every((r) => r.metric === 'play_user_installs' && r.source === 'play_country')).toBe(true);
    expect(m?.rows[0]).toMatchObject({ date: '2026-09-01', value: 40 + 20 + 7 });
  });

  it('unchanged generation → listed but not downloaded; a new generation or another object → downloaded', async () => {
    const unchanged = setup([listRoute(PREFIX_202609, 'synth-objects-list.json')]);
    const known = { '202609': { object: OVERVIEW, generation: '1759300000000007' } };
    expect((await unchanged.methods.fetchStats(input({ known }))).months).toEqual([
      { month: '202609', object: OVERVIEW, file: 'overview', generation: '1759300000000007', changed: false, rows: [] },
    ]);
    unchanged.ff.assertDone();

    const ov = statsFixtureBytes('google', OVERVIEW_FIXTURE);
    for (const k of [{ object: OVERVIEW, generation: '1759300000000001' }, { object: COUNTRY, generation: '1759300000000007' }]) {
      const s = setup([listRoute(PREFIX_202609, 'synth-objects-list.json'), mediaRoute(OVERVIEW, 'ov')], { ov });
      const m = (await s.methods.fetchStats(input({ known: { '202609': k } }))).months[0];
      s.ff.assertDone();
      expect(m?.changed).toBe(true);
      expect(m?.rows).toHaveLength(60);
    }
  });

  it('no file in a month → object/file/generation null; months keep the input order (newest first)', async () => {
    const prefix10 = playInstallsPrefix(PKG, '202610');
    const { ff, methods } = setup(
      [listRoute(prefix10, 'synth-objects-list-empty.json'), listRoute(PREFIX_202609, 'synth-objects-list.json'), mediaRoute(OVERVIEW, 'ov')],
      { ov: statsFixtureBytes('google', OVERVIEW_FIXTURE) },
    );
    const { months } = await methods.fetchStats(input({ months: ['202610', '202609'] }));
    ff.assertDone();
    expect(months.map((m) => [m.month, m.file, m.changed])).toEqual([
      ['202610', null, false],
      ['202609', 'overview', true],
    ]);
    expect(months[0]).toEqual({ month: '202610', object: null, file: null, generation: null, changed: false, rows: [] });
  });

  it('the package name is used as is in the prefix and the object name is encoded once', async () => {
    const pkg = 'com.acme.tickets_beta';
    const prefix = playInstallsPrefix(pkg, '202609');
    const name = `${prefix}_overview.csv`;
    const text = `Date,Package Name,Daily User Installs,Installs on active devices\n2026-09-01,${pkg},5,50\n`;
    const { ff, methods } = setup(
      [
        { method: 'GET', path: LIST_PATH, query: { prefix }, reply: { json: { items: [{ name, generation: '9', size: '80' }] } } },
        mediaRoute(name, 'b'),
      ],
      { b: encodeText(text, 'utf-8') },
    );
    const m = (await methods.fetchStats(input({ pkg }))).months[0];
    ff.assertDone();
    expect(ff.calls[1]?.url).toContain('/o/stats%2Finstalls%2Finstalls_com.acme.tickets_beta_202609_overview.csv?alt=media');
    expect(m?.rows.map((r) => [r.metric, r.value])).toEqual([
      ['play_user_installs', 5],
      ['play_active_devices', 50],
    ]);
  });

  it('rows dated outside the month are dropped (a month replace never touches another month)', async () => {
    const text = 'Date,Daily User Installs,Installs on active devices\n2026-08-31,1,10\n2026-09-01,2,20\n';
    const { methods } = setup([listRoute(PREFIX_202609, 'synth-objects-list.json'), mediaRoute(OVERVIEW, 'b')], { b: encodeText(text, 'utf-16le-bom') });
    const rows = (await methods.fetchStats(input())).months[0]?.rows ?? [];
    expect(rows.map((r) => r.date)).toEqual(['2026-09-01', '2026-09-01']);
  });

  it('a file without the expected columns → StoreError unknown, code format (details name the columns)', async () => {
    const { methods } = setup([listRoute(PREFIX_202609, 'synth-objects-list.json'), mediaRoute(OVERVIEW, 'b')], {
      b: encodeText('Date,Daily Device Installs\n2026-09-01,3\n', 'utf-8'),
    });
    const e = await methods.fetchStats(input()).catch((err: unknown) => err);
    expect(e).toMatchObject({ kind: 'unknown', store: 'google', op: 'fetchStats', code: PLAY_STATS_FORMAT_CODE });
    expect(JSON.stringify(e)).not.toContain('storage-token');
    expect((e as { details: { detail: string }[] }).details[0]?.detail).toContain('Daily User Installs');
  });

  it('bucket 403 → permission, 404 → not_found, object 404 → GCS_OBJECT_NOT_FOUND', async () => {
    const forbidden = setup([{ method: 'GET', path: LIST_PATH, reply: { status: 403, json: statsFixtureJson('google', 'synth-gcs-error-403.json') } }]);
    await expect(forbidden.methods.fetchStats(input())).rejects.toMatchObject({ kind: 'permission', httpStatus: 403 });
    const missing = setup([{ method: 'GET', path: LIST_PATH, reply: { status: 404, json: statsFixtureJson('google', 'synth-gcs-error-404.json') } }]);
    await expect(missing.methods.fetchStats(input())).rejects.toMatchObject({ kind: 'not_found', code: 'notFound' });
    const gone = setup([
      listRoute(PREFIX_202609, 'synth-objects-list.json'),
      { method: 'GET', path: mediaPath(OVERVIEW), reply: { status: 404, json: { error: { code: 404, message: 'No such object' } } } },
    ]);
    await expect(gone.methods.fetchStats(input())).rejects.toMatchObject({ kind: 'not_found', code: GCS_OBJECT_NOT_FOUND });
  });

  it('pickInstallsObject: exact names only, overview over country, other dimensions ignored', () => {
    const o = (name: string) => ({ name, generation: '1', size: 1 });
    expect(pickInstallsObject([o(`${PREFIX_202609}_device.csv`)], PREFIX_202609)).toBeNull();
    expect(pickInstallsObject([o(COUNTRY), o(OVERVIEW)], PREFIX_202609)?.file).toBe('overview');
    expect(pickInstallsObject([o(`${PREFIX_202609}_overview.csv.tmp`), o(COUNTRY)], PREFIX_202609)?.file).toBe('country');
  });

  it('gzip magic is only honoured when present: plain bytes are never gunzipped', async () => {
    const bytes = gzipBytes(encodeText('Date,Daily User Installs,Installs on active devices\n2026-09-02,4,40\n', 'utf-8'));
    const { methods } = setup([listRoute(PREFIX_202609, 'synth-objects-list.json'), mediaRoute(OVERVIEW, 'b')], { b: bytes });
    expect((await methods.fetchStats(input())).months[0]?.rows).toHaveLength(2);
  });
});
