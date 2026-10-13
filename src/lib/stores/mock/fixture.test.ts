import { describe, expect, it } from 'vitest';
import { FIXTURE_IDS, seedFixture } from './fixture';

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
});
