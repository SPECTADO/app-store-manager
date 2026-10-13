import { describe, expect, it } from 'vitest';
import { aRelease } from '@/test/builders';
import { StoreError } from '@/lib/stores/errors';
import { type PlanContext, planTrackUpdate, releaseKey } from './plan-track-update';
import type { PlayTrackRelease, PromoteInput, RolloutInput } from './types';

const LANGS = ['en-US', 'cs-CZ'];
const ctx = (over: Partial<PlanContext> = {}): PlanContext => ({
  languages: LANGS,
  candidates: ['198', '199', '200', '201', '320', '330', '331', '334', '335', '336'],
  ...over,
});

const completed = (vc: string, name = vc) => aRelease({ versionCodes: [vc], status: 'completed', name });
const inProgress = (vc: string, f: number) => aRelease({ versionCodes: [vc], status: 'inProgress', userFraction: f, name: vc });
const halted = (vc: string, f: number | null) => aRelease({ versionCodes: [vc], status: 'halted', userFraction: f, name: vc });
const draft = (vc: string) => aRelease({ versionCodes: [vc], status: 'draft', name: vc });

const promote = (over: Partial<PromoteInput> = {}): PromoteInput => ({
  track: 'beta',
  versionCode: '336',
  status: 'completed',
  expectSuperseded: [],
  ...over,
});
const rollout = (over: Partial<RolloutInput> = {}): RolloutInput => ({
  track: 'production',
  versionCodes: ['330'],
  op: 'set_fraction',
  ...over,
});

function expectStoreError(fn: () => unknown, kind: StoreError['kind'], message?: RegExp) {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(StoreError);
    expect((e as StoreError).kind).toBe(kind);
    if (message) expect((e as StoreError).message).toMatch(message);
    return;
  }
  throw new Error(`expected StoreError ${kind}`);
}

const keys = (rs: PlayTrackRelease[]) => rs.map(releaseKey);

describe('planTrackUpdate: promote to a testing track', () => {
  it('completed: sends [new completed] and supersedes every previous release', () => {
    const current = [completed('331'), draft('334')];
    const plan = planTrackUpdate(current, promote({ expectSuperseded: ['331', '334'] }), ctx());
    expect(plan.releases).toEqual([
      { name: null, versionCodes: ['336'], status: 'completed', userFraction: null, releaseNotes: [] },
    ]);
    expect(keys(plan.superseded)).toEqual(['331', '334']);
    expect(plan.retired).toEqual([]);
  });

  it('draft: keeps existing non-draft releases, adds the draft, supersedes an existing draft', () => {
    const current = [completed('331'), draft('334')];
    const plan = planTrackUpdate(current, promote({ status: 'draft', expectSuperseded: ['334'] }), ctx());
    expect(plan.releases.map((r) => [releaseKey(r), r.status])).toEqual([
      ['331', 'completed'],
      ['336', 'draft'],
    ]);
    expect(keys(plan.superseded)).toEqual(['334']);
  });

  it('refuses inProgress outside production, a fraction on a non-staged release and unknown versionCodes', () => {
    expectStoreError(() => planTrackUpdate([], promote({ status: 'inProgress', userFraction: 0.1 }), ctx()), 'validation', /production/);
    expectStoreError(() => planTrackUpdate([], promote({ userFraction: 0.1 }), ctx()), 'validation', /fraction/);
    expectStoreError(() => planTrackUpdate([], promote({ status: 'draft', userFraction: 0.1 }), ctx()), 'validation', /fraction/);
    expectStoreError(
      () => planTrackUpdate([], promote({ track: 'production', status: 'draft', userFraction: 0.1 }), ctx()),
      'validation',
      /only allowed for a staged/,
    );
    expectStoreError(() => planTrackUpdate([], promote({ versionCode: '999' }), ctx()), 'validation', /999/);
  });
});

describe('planTrackUpdate: production start', () => {
  const pendingCases: [string, PlayTrackRelease][] = [
    ['draft', draft('331')],
    ['inProgress', inProgress('331', 0.2)],
    ['halted', halted('331', 0.2)],
  ];

  it.each(pendingCases)('full start supersedes a pending %s release and retires the live completed one', (_label, pending) => {
    const current = [completed('320'), pending];
    const plan = planTrackUpdate(current, promote({ track: 'production', expectSuperseded: ['331'] }), ctx());
    expect(plan.releases.map((r) => [releaseKey(r), r.status])).toEqual([['336', 'completed']]);
    expect(keys(plan.superseded)).toEqual(['331']);
    expect(keys(plan.retired)).toEqual(['320']);
  });

  it.each(pendingCases)('staged start keeps the live completed release and supersedes a pending %s release', (_label, pending) => {
    const current = [completed('320'), pending];
    const plan = planTrackUpdate(
      current,
      promote({ track: 'production', status: 'inProgress', userFraction: 0.1, expectSuperseded: ['331'] }),
      ctx(),
    );
    expect(plan.releases.map((r) => [releaseKey(r), r.status, r.userFraction])).toEqual([
      ['320', 'completed', null],
      ['336', 'inProgress', 0.1],
    ]);
    expect(keys(plan.superseded)).toEqual(['331']);
    expect(plan.retired).toEqual([]);
  });

  it('a NOT_APPROVED release (reported by key) is superseded, never kept or retired', () => {
    const current = [completed('198'), completed('200')];
    const staged = planTrackUpdate(
      current,
      promote({ track: 'production', versionCode: '201', status: 'inProgress', userFraction: 0.05, expectSuperseded: ['200'] }),
      ctx({ notApprovedKeys: ['200'] }),
    );
    expect(keys(staged.releases)).toEqual(['198', '201']);
    expect(keys(staged.superseded)).toEqual(['200']);
    const full = planTrackUpdate(
      current,
      promote({ track: 'production', versionCode: '201', expectSuperseded: ['200'] }),
      ctx({ notApprovedKeys: ['200'] }),
    );
    expect(keys(full.retired)).toEqual(['198']);
    expect(keys(full.superseded)).toEqual(['200']);
  });

  it('hotfix over a halted rollout (wallet fixture): halted 199 dropped, completed 198 kept', () => {
    const current = [completed('198'), halted('199', 0.2)];
    const plan = planTrackUpdate(
      current,
      promote({ track: 'production', versionCode: '201', status: 'inProgress', userFraction: 0.1, expectSuperseded: ['199'] }),
      ctx(),
    );
    expect(keys(plan.releases)).toEqual(['198', '201']);
    expect(keys(plan.superseded)).toEqual(['199']);
  });

  it('validates the staged fraction bounds', () => {
    for (const f of [0, 1, -0.1, 1.5, Number.NaN]) {
      expectStoreError(
        () => planTrackUpdate([], promote({ track: 'production', status: 'inProgress', userFraction: f }), ctx()),
        'validation',
        /fraction/,
      );
    }
    expectStoreError(() => planTrackUpdate([], promote({ track: 'production', status: 'inProgress' }), ctx()), 'validation');
  });
});

describe('planTrackUpdate: release notes and names', () => {
  it('copies notes to every listing language and uses the given release name', () => {
    const plan = planTrackUpdate([], promote({ notes: 'Bug fixes', releaseName: ' 3.4.1 ' }), ctx());
    expect(plan.releases[0]?.releaseNotes).toEqual([
      { language: 'en-US', text: 'Bug fixes' },
      { language: 'cs-CZ', text: 'Bug fixes' },
    ]);
    expect(plan.releases[0]?.name).toBe('3.4.1');
  });

  it('reuses notes and name of a known release with that versionCode when omitted', () => {
    const known = [aRelease({ versionCodes: ['335'], name: '3.4.0', releaseNotes: [{ language: 'en-US', text: 'Old notes' }] })];
    const plan = planTrackUpdate([], promote({ versionCode: '335' }), ctx({ knownReleases: known }));
    expect(plan.releases[0]?.releaseNotes).toEqual([{ language: 'en-US', text: 'Old notes' }]);
    expect(plan.releases[0]?.name).toBe('3.4.0');
  });

  it('skips a known release without notes or name and reuses the next one that has them', () => {
    const known = [
      aRelease({ versionCodes: ['335'], name: null, releaseNotes: [] }),
      aRelease({
        versionCodes: ['335'],
        name: '3.4.0',
        releaseNotes: [
          { language: 'en-US', text: 'Seat maps' },
          { language: 'cs-CZ', text: 'Mapy sedadel' },
        ],
      }),
    ];
    const plan = planTrackUpdate([], promote({ versionCode: '335' }), ctx({ knownReleases: known }));
    expect(plan.releases[0]?.releaseNotes).toEqual([
      { language: 'en-US', text: 'Seat maps' },
      { language: 'cs-CZ', text: 'Mapy sedadel' },
    ]);
    expect(plan.releases[0]?.name).toBe('3.4.0');
  });

  it('whitespace-only notes and name count as omitted: the known ones are reused, never blank text', () => {
    const known = [aRelease({ versionCodes: ['335'], name: '3.4.0', releaseNotes: [{ language: 'en-US', text: 'Old notes' }] })];
    const plan = planTrackUpdate([], promote({ versionCode: '335', notes: '   ', releaseName: '  ' }), ctx({ knownReleases: known }));
    expect(plan.releases[0]?.releaseNotes).toEqual([{ language: 'en-US', text: 'Old notes' }]);
    expect(plan.releases[0]?.name).toBe('3.4.0');
    const none = planTrackUpdate([], promote({ versionCode: '335', notes: ' \n ' }), ctx());
    expect(none.releases[0]?.releaseNotes).toEqual([]);
    expect(none.releases[0]?.name).toBeNull();
  });

  it('refuses notes when the app has no listing languages', () => {
    expectStoreError(() => planTrackUpdate([], promote({ notes: 'x' }), ctx({ languages: [] })), 'validation', /languages/);
  });
});

describe('planTrackUpdate: rollout operations (production read-back)', () => {
  const live = () => completed('320');
  const extra = { countryTargeting: { countries: ['CZ'], includeRestOfWorld: false }, inAppUpdatePriority: 3 };

  it('set_fraction: full read-back, target gets the new fraction, kept fields survive', () => {
    const current = [{ ...live(), ...extra }, inProgress('330', 0.2)];
    const plan = planTrackUpdate(current, rollout({ op: 'set_fraction', userFraction: 0.5 }), ctx());
    expect(plan.releases).toEqual([{ ...live(), ...extra }, { ...inProgress('330', 0.5) }]);
    expect(plan.superseded).toEqual([]);
    expect(plan.retired).toEqual([]);
  });

  it('set_fraction must increase and needs an active rollout', () => {
    expectStoreError(() => planTrackUpdate([inProgress('330', 0.2)], rollout({ userFraction: 0.2 }), ctx()), 'validation', /increase/);
    expectStoreError(() => planTrackUpdate([inProgress('330', 0.2)], rollout({ userFraction: 0.1 }), ctx()), 'validation', /increase/);
    expectStoreError(() => planTrackUpdate([halted('330', 0.2)], rollout({ userFraction: 0.5 }), ctx()), 'validation');
    expectStoreError(() => planTrackUpdate([inProgress('330', 0.2)], rollout({ userFraction: 1 }), ctx()), 'validation', /fraction/);
  });

  it('halt: inProgress → halted with the fraction kept; only from inProgress', () => {
    const plan = planTrackUpdate([live(), inProgress('330', 0.2)], rollout({ op: 'halt' }), ctx());
    expect(plan.releases[1]).toMatchObject({ status: 'halted', userFraction: 0.2 });
    expect(plan.releases[0]).toEqual(live());
    expectStoreError(() => planTrackUpdate([completed('330')], rollout({ op: 'halt' }), ctx()), 'validation');
  });

  it('halt and other rollout ops only on production', () => {
    const notProduction = { ...rollout({ op: 'halt' }), track: 'beta' } as unknown as RolloutInput;
    expectStoreError(() => planTrackUpdate([inProgress('330', 0.2)], notProduction, ctx()), 'validation', /production/);
  });

  it('resume: halted with a fraction → inProgress with the retained or the given fraction', () => {
    const current = [live(), halted('330', 0.2)];
    expect(planTrackUpdate(current, rollout({ op: 'resume' }), ctx()).releases[1]).toMatchObject({
      status: 'inProgress',
      userFraction: 0.2,
    });
    expect(planTrackUpdate(current, rollout({ op: 'resume', userFraction: 0.3 }), ctx()).releases[1]).toMatchObject({
      status: 'inProgress',
      userFraction: 0.3,
    });
  });

  it('resume without a userFraction is refused: can only resume to 100 %', () => {
    expectStoreError(() => planTrackUpdate([halted('330', null)], rollout({ op: 'resume' }), ctx()), 'validation', /100 %.*Complete/);
    expectStoreError(() => planTrackUpdate([inProgress('330', 0.2)], rollout({ op: 'resume' }), ctx()), 'validation');
  });

  it('complete drops countryTargeting (allowed only on inProgress releases) and keeps other fields', () => {
    const target = { ...inProgress('330', 0.2), ...extra };
    const plan = planTrackUpdate([live(), target], rollout({ op: 'complete' }), ctx());
    expect(plan.releases).toEqual([{ ...inProgress('330', 0.2), status: 'completed', userFraction: null, inAppUpdatePriority: 3 }]);
    expect(plan.releases[0]).not.toHaveProperty('countryTargeting');
    expect(target.countryTargeting).toEqual(extra.countryTargeting);
  });

  it('complete: [target as completed] without fraction; older completed retire; nothing superseded', () => {
    for (const target of [inProgress('330', 0.2), halted('330', 0.2), halted('330', null)]) {
      const plan = planTrackUpdate([live(), target], rollout({ op: 'complete' }), ctx());
      expect(plan.releases).toEqual([{ ...target, status: 'completed', userFraction: null }]);
      expect(keys(plan.retired)).toEqual(['320']);
      expect(plan.superseded).toEqual([]);
    }
    expectStoreError(() => planTrackUpdate([completed('330')], rollout({ op: 'complete' }), ctx()), 'validation');
  });

  it('complete keeps another pending release (e.g. a Play Console draft) unchanged instead of dropping it', () => {
    const plan = planTrackUpdate([live(), inProgress('330', 0.5), draft('340')], rollout({ op: 'complete' }), ctx());
    expect(plan.releases).toEqual([{ ...inProgress('330', 0.5), status: 'completed', userFraction: null }, draft('340')]);
    expect(plan.superseded).toEqual([]);
    expect(keys(plan.retired)).toEqual(['320']);
  });

  it('the target must exist (versionCodes set-equal)', () => {
    expectStoreError(() => planTrackUpdate([live()], rollout({ op: 'halt' }), ctx()), 'validation', /no longer/);
    const multi = aRelease({ versionCodes: ['331', '330'], status: 'inProgress', userFraction: 0.1 });
    const plan = planTrackUpdate([multi], rollout({ versionCodes: ['330', '331'], op: 'halt' }), ctx());
    expect(plan.releases[0]?.status).toBe('halted');
  });
});

describe('planTrackUpdate: expectSuperseded guard', () => {
  const current = [completed('320'), halted('330', 0.2)];
  const input = (expectSuperseded: string[]) => promote({ track: 'production', expectSuperseded });

  it('throws state_conflict when the plan differs from what the user confirmed', () => {
    expectStoreError(() => planTrackUpdate(current, input([]), ctx()), 'state_conflict', /changed since you confirmed/);
    expectStoreError(() => planTrackUpdate(current, input(['330', '331']), ctx()), 'state_conflict');
  });

  it('passes when it matches (order-insensitive) and is skipped for a dry run', () => {
    expect(keys(planTrackUpdate(current, input(['330']), ctx()).superseded)).toEqual(['330']);
    expect(keys(planTrackUpdate(current, input([]), ctx({ dryRun: true })).superseded)).toEqual(['330']);
  });

  it('never mutates its input', () => {
    const snapshot = structuredClone(current);
    planTrackUpdate(current, input(['330']), ctx());
    planTrackUpdate(current, rollout({ op: 'complete', versionCodes: ['330'] }), ctx());
    expect(current).toEqual(snapshot);
  });
});

describe('releaseKey', () => {
  it('sorts versionCodes numerically', () => {
    expect(releaseKey({ versionCodes: ['10', '9', '100'] })).toBe('9,10,100');
  });
});
