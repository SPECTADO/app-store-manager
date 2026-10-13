import { describe, expect, it } from 'vitest';
import { FIXTURE_IDS, MOCK_STATS, mockStatValue, seedFixture } from './fixture';

describe('seed fixture (raw store state)', () => {
  it('returns an independent copy on every call', () => {
    const a = seedFixture();
    const b = seedFixture();
    expect(a).toEqual(b);
    a.apple[FIXTURE_IDS.apple.tickets]?.versions.pop();
    expect(b.apple[FIXTURE_IDS.apple.tickets]?.versions).toHaveLength(3);
  });

  it('has 5 Apple apps and 4 Google packages with consistent references', () => {
    const seed = seedFixture();
    expect(Object.keys(seed.apple)).toHaveLength(5);
    expect(Object.keys(seed.google)).toHaveLength(4);
    const ids = new Set<string>();
    for (const app of Object.values(seed.apple)) {
      const groupIds = new Set(app.groups.map((g) => g.id));
      for (const b of app.builds) for (const g of b.groupIds) expect(groupIds.has(g)).toBe(true);
      for (const g of Object.keys(app.testers)) expect(groupIds.has(g)).toBe(true);
      for (const s of app.submissions) expect(app.versions.some((v) => v.id === s.versionId)).toBe(true);
      for (const id of [...app.versions.map((v) => v.id), ...app.builds.map((b) => b.id), ...app.groups.map((g) => g.id)]) {
        expect(ids.has(id)).toBe(false);
        ids.add(id);
      }
    }
  });

  it('every Apple app has a VALID APP_STORE_ELIGIBLE build newer than live; every Google app an unused bundle', () => {
    const seed = seedFixture();
    for (const app of Object.values(seed.apple)) {
      const live = app.versions.find((v) => v.state === 'READY_FOR_DISTRIBUTION');
      const liveBuild = Number(live?.build?.number ?? 0);
      expect(
        app.builds.some((b) => b.processingState === 'VALID' && b.audience === 'APP_STORE_ELIGIBLE' && Number(b.number) > liveBuild),
      ).toBe(true);
    }
    for (const pkg of Object.values(seed.google)) {
      const onTracks = new Set(pkg.tracks.flatMap((t) => t.releases.flatMap((r) => r.versionCodes)));
      expect(pkg.bundles.some((vc) => !onTracks.has(vc))).toBe(true);
    }
  });

  it('covers the states the design names (store-adapter.md §5)', () => {
    const seed = seedFixture();
    const appleStates = Object.values(seed.apple).flatMap((a) => a.versions.map((v) => v.state));
    for (const s of ['READY_FOR_DISTRIBUTION', 'REPLACED_WITH_NEW_VERSION', 'PENDING_DEVELOPER_RELEASE', 'METADATA_REJECTED', 'ACCEPTED', 'PREPARE_FOR_SUBMISSION']) {
      expect(appleStates).toContain(s);
    }
    const tickets = seed.apple[FIXTURE_IDS.apple.tickets];
    expect(tickets?.versions.find((v) => v.state === 'READY_FOR_DISTRIBUTION')?.phased).toMatchObject({ state: 'ACTIVE', day: 3 });
    expect(tickets?.groups.some((g) => g.isInternal && g.hasAccessToAllBuilds)).toBe(true);
    expect(seed.apple[FIXTURE_IDS.apple.kiosk]?.hasLiveHistory).toBe(false);
    const buildStates = Object.values(seed.apple).flatMap((a) => a.builds.flatMap((b) => [b.internalState, b.externalState]));
    for (const s of ['MISSING_EXPORT_COMPLIANCE', 'BETA_REJECTED', 'WAITING_FOR_BETA_REVIEW', 'IN_BETA_TESTING']) expect(buildStates).toContain(s);

    const lifecycles = Object.values(seed.google).flatMap((g) => Object.values(g.summaries).flat().map((s) => s.lifecycle));
    for (const l of ['PUBLISHED', 'APPROVED_NOT_PUBLISHED', 'NOT_APPROVED', 'IN_REVIEW']) expect(lifecycles).toContain(l);
    const statuses = Object.values(seed.google).flatMap((g) => g.tracks.flatMap((t) => t.releases.map((r) => r.status)));
    for (const s of ['completed', 'inProgress', 'halted']) expect(statuses).toContain(s);
    expect(seed.google[FIXTURE_IDS.google.scanner]?.managedPublishing).toBe(true);
    expect(seed.google[FIXTURE_IDS.google.tickets]?.tracks.map((t) => t.track)).toEqual(['production', 'beta', 'alpha', 'internal', 'wear:production']);
  });

  it('seeds usage stats per design §8 (Apple per app id, Google per package)', () => {
    const seed = seedFixture();
    const a = FIXTURE_IDS.apple;
    const g = FIXTURE_IDS.google;
    expect(Object.keys(seed.stats.apple).sort()).toEqual(Object.keys(seed.apple).sort());
    expect(Object.keys(seed.stats.google).sort()).toEqual(Object.keys(seed.google).sort());
    expect(seed.stats.apple[a.tickets]).toMatchObject({ request: { stoppedDueToInactivity: false, createdAt: null }, setup: 'ok' });
    expect(seed.stats.apple[a.scanner]).toMatchObject({ request: null, setup: 'ok' });
    expect(seed.stats.apple[a.wallet]).toMatchObject({ request: null, setup: 'forbidden' });
    expect(seed.stats.apple[a.promo]).toMatchObject({ sessionsBelowThreshold: true });
    expect(seed.stats.apple[a.kiosk]?.request?.stoppedDueToInactivity).toBe(true);
    expect(seed.stats.google).toEqual({
      [g.tickets]: { file: 'overview' },
      [g.scanner]: { file: 'country' },
      [g.wallet]: { file: null },
      [g.kiosk]: { file: 'overview' },
    });
    expect(MOCK_STATS.bucketForbidden).toMatch(/^pubsite_prod_rev_\d+$/);
    expect(MOCK_STATS.bucketNotFound).toMatch(/^pubsite_prod_rev_\d+$/);
  });
});

describe('mockStatValue', () => {
  const t = FIXTURE_IDS.apple.tickets;
  it('is deterministic, non-negative and integer', () => {
    for (const m of ['apple_first_time_downloads', 'apple_redownloads', 'apple_active_devices', 'play_user_installs', 'play_active_devices'] as const) {
      const v = mockStatValue(t, m, '2026-10-01');
      expect(v).toBe(mockStatValue(t, m, '2026-10-01'));
      expect(Number.isInteger(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
    }
  });

  it('varies by app, metric and date, with a weekday curve', () => {
    expect(mockStatValue(t, 'apple_first_time_downloads', '2026-10-01')).not.toBe(
      mockStatValue(FIXTURE_IDS.apple.scanner, 'apple_first_time_downloads', '2026-10-01'),
    );
    const days = Array.from({ length: 28 }, (_, i) => `2026-09-${String(i + 1).padStart(2, '0')}`);
    const values = days.map((d) => mockStatValue(t, 'apple_first_time_downloads', d) ?? 0);
    expect(new Set(values).size).toBeGreaterThan(10);
    // Sundays (2026-09-06, 13, 20, 27) average below Fridays (2026-09-04, 11, 18, 25)
    const avg = (ds: string[]) => ds.reduce((s, d) => s + (mockStatValue(t, 'apple_first_time_downloads', d) ?? 0), 0) / ds.length;
    expect(avg(['2026-09-06', '2026-09-13', '2026-09-20', '2026-09-27'])).toBeLessThan(avg(['2026-09-04', '2026-09-11', '2026-09-18', '2026-09-25']));
  });

  it('is null for Apple sessions of promo (below threshold)', () => {
    expect(mockStatValue(FIXTURE_IDS.apple.promo, 'apple_active_devices', '2026-10-01')).toBeNull();
    expect(mockStatValue(FIXTURE_IDS.apple.promo, 'apple_first_time_downloads', '2026-10-01')).not.toBeNull();
  });
});
