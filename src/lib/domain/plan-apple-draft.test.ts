import { describe, expect, it } from 'vitest';
import { aPhased, aSubmission, aVersion } from '@/test/builders';
import type { AppleReleaseContext, AppleVersion } from '@/lib/stores/apple/types';
import { AppleDraftPlanError, planAppleDraft, resolveStepVersion, type AppleDraftInput, type AppleDraftStep } from './plan-apple-draft';

const live = aVersion({ id: 'live', versionString: '1.0.0', state: 'READY_FOR_DISTRIBUTION', createdDate: '2026-09-01T00:00:00Z' });
const draft = (over: Partial<AppleVersion> = {}) =>
  aVersion({ id: 'd', versionString: '1.1.0', state: 'PREPARE_FOR_SUBMISSION', releaseType: 'MANUAL', createdDate: '2026-10-01T00:00:00Z', ...over });

function ctx(versions: AppleVersion[], over: Partial<AppleReleaseContext> = {}): AppleReleaseContext {
  return {
    versions,
    submissions: [],
    localizations: [
      { id: 'l-en', locale: 'en-US', whatsNew: null },
      { id: 'l-cs', locale: 'cs', whatsNew: null },
    ],
    builds: [],
    hasLiveHistory: true,
    ...over,
  };
}

const desired = (over: Partial<AppleDraftInput> = {}): AppleDraftInput => ({
  versionString: '1.1.0',
  releaseType: 'MANUAL',
  buildId: 'b-2',
  whatsNew: 'Bug fixes',
  phased: true,
  ...over,
});

/** Applies steps the way the store would, to simulate a fresh read after a (partial) run. */
function apply(c: AppleReleaseContext, steps: AppleDraftStep[]): AppleReleaseContext {
  let versions = c.versions.map((v) => ({ ...v }));
  let localizations = c.localizations.map((l) => ({ ...l }));
  let created: string | null = null;
  for (const s of steps) {
    switch (s.op) {
      case 'createVersion':
        created = 'new';
        versions = [
          ...versions,
          aVersion({ id: 'new', versionString: s.versionString, releaseType: s.releaseType, createdDate: '2026-10-10T00:00:00Z', build: s.buildId ? { id: s.buildId, number: '2' } : null }),
        ];
        localizations = [{ id: 'n-en', locale: 'en-US', whatsNew: null }];
        break;
      case 'updateVersion':
        versions = versions.map((v) => (v.id === s.versionId ? { ...v, ...s.patch } : v));
        break;
      case 'setVersionBuild':
        versions = versions.map((v) => (v.id === s.versionId ? { ...v, build: { id: s.buildId, number: '2' } } : v));
        break;
      case 'setWhatsNew':
        localizations = localizations.map((l) => ({ ...l, whatsNew: s.text }));
        break;
      case 'enablePhasedRelease': {
        const id = resolveStepVersion(s.versionId, created);
        versions = versions.map((v) => (v.id === id ? { ...v, phased: aPhased({ id: 'pr-new' }) } : v));
        break;
      }
      case 'disablePhasedRelease':
        versions = versions.map((v) => (v.phased?.id === s.phasedId ? { ...v, phased: null } : v));
        break;
    }
  }
  return { ...c, versions, localizations };
}

describe('planAppleDraft', () => {
  it('creates a version when none is editable (build attached on create)', () => {
    const plan = planAppleDraft(ctx([live], { localizations: [] }), desired());
    expect(plan).toEqual({
      versionId: null,
      whatsNewSkipped: false,
      steps: [
        { op: 'createVersion', versionString: '1.1.0', releaseType: 'MANUAL', buildId: 'b-2' },
        { op: 'setWhatsNew', versionId: null, text: 'Bug fixes' },
        { op: 'enablePhasedRelease', versionId: null },
      ],
    });
  });

  it('reuses the editable version and emits only the diffs', () => {
    const same = draft({ build: { id: 'b-2', number: '2' }, phased: aPhased() });
    const synced = ctx([live, same], { localizations: [{ id: 'l', locale: 'en-US', whatsNew: 'Bug fixes' }] });
    expect(planAppleDraft(synced, desired()).steps).toEqual([]);

    const plan = planAppleDraft(ctx([live, draft()]), desired({ versionString: '1.2.0', releaseType: 'AFTER_APPROVAL' }));
    expect(plan.versionId).toBe('d');
    expect(plan.steps).toEqual([
      { op: 'updateVersion', versionId: 'd', patch: { versionString: '1.2.0', releaseType: 'AFTER_APPROVAL' } },
      { op: 'setVersionBuild', versionId: 'd', buildId: 'b-2' },
      { op: 'setWhatsNew', versionId: 'd', text: 'Bug fixes' },
      { op: 'enablePhasedRelease', versionId: 'd' },
    ]);
  });

  it('updates only the changed field', () => {
    const plan = planAppleDraft(ctx([live, draft({ build: { id: 'b-2', number: '2' } })]), desired({ releaseType: 'AFTER_APPROVAL', whatsNew: null, phased: false }));
    expect(plan.steps).toEqual([{ op: 'updateVersion', versionId: 'd', patch: { releaseType: 'AFTER_APPROVAL' } }]);
  });

  it('whatsNew is set when any locale differs', () => {
    const partial = ctx([live, draft({ build: { id: 'b-2', number: '2' } })], {
      localizations: [
        { id: 'a', locale: 'en-US', whatsNew: 'Bug fixes' },
        { id: 'b', locale: 'cs', whatsNew: 'Old' },
      ],
    });
    expect(planAppleDraft(partial, desired({ phased: false })).steps).toEqual([{ op: 'setWhatsNew', versionId: 'd', text: 'Bug fixes' }]);
  });

  it('an unedited What\'s New prefill never overwrites other locales\' notes', () => {
    const localized = ctx([live, draft({ build: { id: 'b-2', number: '2' } })], {
      localizations: [
        { id: 'a', locale: 'en-US', whatsNew: 'Bug fixes' },
        { id: 'b', locale: 'cs', whatsNew: 'Opravy chyb' },
      ],
    });
    // only the build changed; the form posts the prefilled en-US text back
    const plan = planAppleDraft(localized, desired({ buildId: 'b-3', phased: false, whatsNewPrefill: 'Bug fixes' }));
    expect(plan.steps).toEqual([{ op: 'setVersionBuild', versionId: 'd', buildId: 'b-3' }]);
    // a textarea posts CRLF line breaks; the store holds LF
    const multi = ctx([live, draft({ build: { id: 'b-2', number: '2' } })], {
      localizations: [
        { id: 'a', locale: 'en-US', whatsNew: 'Fixes\nSpeed' },
        { id: 'b', locale: 'cs', whatsNew: 'Opravy' },
      ],
    });
    expect(planAppleDraft(multi, desired({ whatsNew: 'Fixes\r\nSpeed', whatsNewPrefill: 'Fixes\nSpeed', phased: false })).steps).toEqual([]);
    // an edited text is copied to every locale
    expect(planAppleDraft(localized, desired({ whatsNew: 'New notes', whatsNewPrefill: 'Bug fixes', phased: false })).steps).toEqual([
      { op: 'setWhatsNew', versionId: 'd', text: 'New notes' },
    ]);
    // an unedited prefill still fills blank locales (nothing localized is lost)
    const blank = ctx([live, draft({ build: { id: 'b-2', number: '2' } })], {
      localizations: [
        { id: 'a', locale: 'en-US', whatsNew: 'Bug fixes' },
        { id: 'b', locale: 'cs', whatsNew: null },
      ],
    });
    expect(planAppleDraft(blank, desired({ whatsNewPrefill: 'Bug fixes', phased: false })).steps).toEqual([
      { op: 'setWhatsNew', versionId: 'd', text: 'Bug fixes' },
    ]);
  });

  it('first version skips whatsNew', () => {
    const first = ctx([draft({ build: { id: 'b-2', number: '2' } })], { hasLiveHistory: false });
    const plan = planAppleDraft(first, desired({ phased: false }));
    expect(plan.steps).toEqual([]);
    expect(plan.whatsNewSkipped).toBe(true);
    const created = planAppleDraft(ctx([], { hasLiveHistory: false }), desired({ phased: false, buildId: null }));
    expect(created.steps).toEqual([{ op: 'createVersion', versionString: '1.1.0', releaseType: 'MANUAL' }]);
  });

  it('live history is also inferred from the versions', () => {
    const plan = planAppleDraft(ctx([live, draft()], { hasLiveHistory: false }), desired({ phased: false, buildId: null }));
    expect(plan.steps).toEqual([{ op: 'setWhatsNew', versionId: 'd', text: 'Bug fixes' }]);
  });

  it('phased on/off by state: disable only while INACTIVE', () => {
    const inactive = draft({ build: { id: 'b-2', number: '2' }, phased: aPhased({ id: 'pr-d', state: 'INACTIVE' }) });
    expect(planAppleDraft(ctx([live, inactive]), desired({ whatsNew: null, phased: false })).steps).toEqual([
      { op: 'disablePhasedRelease', phasedId: 'pr-d' },
    ]);
    const active = { ...inactive, phased: aPhased({ id: 'pr-d', state: 'ACTIVE' }) };
    expect(planAppleDraft(ctx([live, active]), desired({ whatsNew: null, phased: false })).steps).toEqual([]);
    expect(planAppleDraft(ctx([live, inactive]), desired({ whatsNew: null, phased: true })).steps).toEqual([]);
  });

  it.each([
    ['ready_for_review', draft({ state: 'READY_FOR_REVIEW' }), []],
    ['ready_for_review via a draft submission', draft(), [aSubmission({ state: 'READY_FOR_REVIEW', versionId: 'd' })]],
    ['unresolved (rejected)', draft({ state: 'METADATA_REJECTED' }), [aSubmission({ state: 'UNRESOLVED_ISSUES', versionId: 'd' })]],
    ['draft (developer rejected)', draft({ state: 'DEVELOPER_REJECTED' }), []],
  ])('reuses the version in %s', (_n, version, submissions) => {
    expect(planAppleDraft(ctx([live, version], { submissions }), desired({ phased: false })).versionId).toBe('d');
  });

  it.each([
    ['in_review', draft({ state: 'WAITING_FOR_REVIEW' }), []],
    ['awaiting_release', draft({ state: 'PENDING_DEVELOPER_RELEASE' }), []],
    ['releasing', draft({ state: 'PROCESSING_FOR_DISTRIBUTION' }), []],
    ['settling', draft(), [aSubmission({ state: 'CANCELING', versionId: 'd' })]],
  ])('refuses in %s', (stage, version, submissions) => {
    expect(() => planAppleDraft(ctx([live, version], { submissions }), desired())).toThrow(AppleDraftPlanError);
    try {
      planAppleDraft(ctx([live, version], { submissions }), desired());
    } catch (e) {
      expect((e as AppleDraftPlanError).stage).toBe(stage);
    }
  });

  it('re-run after each possible partial failure yields only the remaining steps', () => {
    for (const start of [ctx([live], { localizations: [] }), ctx([live, draft()])]) {
      const full = planAppleDraft(start, desired({ versionString: '1.2.0' })).steps;
      expect(full.length).toBeGreaterThan(2);
      for (let done = 0; done <= full.length; done++) {
        const after = apply(start, full.slice(0, done));
        const rest = planAppleDraft(after, desired({ versionString: '1.2.0' })).steps;
        // once the version exists, steps target it by id instead of the created placeholder
        expect(rest.map((s) => s.op)).toEqual(full.slice(done).map((s) => s.op));
        expect(planAppleDraft(apply(after, rest), desired({ versionString: '1.2.0' })).steps).toEqual([]);
      }
    }
  });

  it('resolveStepVersion substitutes the created id', () => {
    expect(resolveStepVersion(null, 'm-1')).toBe('m-1');
    expect(resolveStepVersion('v', 'm-1')).toBe('v');
    expect(() => resolveStepVersion(null, null)).toThrow();
  });
});
