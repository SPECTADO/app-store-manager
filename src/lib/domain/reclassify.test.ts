import { describe, expect, it } from 'vitest';
import { FIXTURE_IDS, seedFixture } from '@/lib/stores/mock/fixture';
import { classifyApple } from './classify-apple';
import { classifyGoogle } from './classify-google';
import { attentionCount } from './dashboard';
import { reclassify } from './reclassify';
import type { StoreSnapshot } from './types';

const NOW = Date.parse('2026-10-12T20:00:00Z');

function freshApple(): StoreSnapshot {
  const app = seedFixture().apple[FIXTURE_IDS.apple.wallet];
  if (!app) throw new Error('fixture');
  return classifyApple(
    { appId: FIXTURE_IDS.apple.wallet, versions: app.versions, builds: app.builds, groups: app.groups, rateLimit: { limit: 3500, remaining: 3000 } },
    { app: { id: 'sa-apple' }, now: NOW, durationMs: 42 },
  );
}

function freshGoogle(): StoreSnapshot {
  const pkg = seedFixture().google[FIXTURE_IDS.google.wallet];
  if (!pkg) throw new Error('fixture');
  const prev = { google: { tracks: [], summaries: {}, reviewStateKnown: true, versionLabels: { '150': '1.5.0' } } };
  return classifyGoogle(
    { packageName: FIXTURE_IDS.google.wallet, tracks: pkg.tracks, summaries: pkg.summaries },
    { app: { id: 'sa-google' }, now: NOW, durationMs: 9, prev },
  );
}

/** An "older schema" row: same normalized state, stale derived fields (round-tripped through JSON like the DB). */
function older(s: StoreSnapshot): unknown {
  const row = JSON.parse(JSON.stringify(s)) as Record<string, unknown>;
  return { ...row, schema: 0, entries: [{ bucket: 'live', key: 'stale' }], stage: {} };
}

describe('reclassify', () => {
  it.each([
    ['apple', freshApple],
    ['google', freshGoogle],
  ])('an older %s row yields the same entries and stage as a fresh classify', (_store, fresh) => {
    const expected = fresh();
    const result = reclassify(older(expected));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot).toEqual(expected);
    expect(result.attention).toBe(attentionCount(expected.entries));
    expect(result.attention).toBeGreaterThan(0);
  });

  it('keeps versionLabels (idempotent carry-forward) and the original read time', () => {
    const row = older(freshGoogle()) as Record<string, unknown>;
    row.fetchedAt = '2026-10-12T20:00:00Z';
    const result = reclassify(row);
    expect(result.ok && result.snapshot.google?.versionLabels['150']).toBe('1.5.0');
    expect(result.ok && result.snapshot.fetchedAt).toBe('2026-10-12T20:00:00Z');
  });

  it.each([
    ['not an object', null],
    ['no ids', { store: 'apple' }],
    ['unknown store', { store: 'amazon', storeAppId: 's', appRef: 'a' }],
    ['apple state missing', { store: 'apple', storeAppId: 's', appRef: 'a' }],
    ['apple builds of an old shape', { store: 'apple', storeAppId: 's', appRef: 'a', apple: { versions: [], builds: [{ id: 'b', buildNumber: 1 }], groups: [] } }],
    ['google tracks of an old shape', { store: 'google', storeAppId: 's', appRef: 'a', google: { tracks: [{ name: 'production' }], summaries: {} } }],
    ['google summaries of an old shape', { store: 'google', storeAppId: 's', appRef: 'a', google: { tracks: [], summaries: { production: 'x' } } }],
  ])('unreadable state (%s) → error result, input untouched', (_name, data) => {
    const before = JSON.stringify(data);
    const result = reclassify(data);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toBeTruthy();
    expect(JSON.stringify(data)).toBe(before);
  });
});
