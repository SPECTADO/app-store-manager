import { describe, expect, it } from 'vitest';
import { createFakeClock } from '@/test/fake-clock';
import { FIXTURE_IDS, seedFixture } from './fixture';
import { advanceReview, applyDue, schedule, schedulePlayReview, unschedule } from './transitions';
import { createMockWorld } from './world';

const PKG = FIXTURE_IDS.google.tickets;

function worldWithReview(track: string, vc: string) {
  const clock = createFakeClock();
  const world = createMockWorld(seedFixture(), { clock: clock.now, reviewDelayMs: 1000 });
  const app = world.google[PKG];
  if (!app) throw new Error('fixture');
  app.summaries[track] = [{ track, versionCodes: [vc], lifecycle: 'IN_REVIEW', releaseName: null }];
  return { clock, world, app };
}

describe('mock transitions', () => {
  it('schedules relative to the clock and applies only what is due', () => {
    const { clock, world, app } = worldWithReview('production', '400');
    schedulePlayReview(world, PKG, 'production', '400');
    expect(world.scheduled).toEqual([{ at: clock.now() + 2000, store: 'google', ref: PKG, transition: 'play:production:400:DECIDE' }]);
    clock.advance(1999);
    applyDue(world);
    expect(app.summaries.production?.[0]?.lifecycle).toBe('IN_REVIEW');
    clock.advance(1);
    applyDue(world);
    expect(app.summaries.production?.[0]?.lifecycle).toBe('PUBLISHED');
    expect(world.scheduled).toEqual([]);
  });

  it('parses track names that contain ":" and multi-code release keys', () => {
    const { world, app } = worldWithReview('wear:production', '9400');
    app.summaries['wear:production'] = [{ track: 'wear:production', versionCodes: ['9401', '9400'], lifecycle: 'IN_REVIEW', releaseName: null }];
    schedulePlayReview(world, PKG, 'wear:production', '9400,9401');
    expect(advanceReview(world, 'google', PKG)).toEqual(['play:wear:production:9400,9401:DECIDE']);
    expect(app.summaries['wear:production']?.[0]?.lifecycle).toBe('PUBLISHED');
  });

  it('unschedule matches whole ids only', () => {
    const { world } = worldWithReview('production', '1');
    schedule(world, 'apple', 'x', 1, 'asr:m-1:DECIDE');
    schedule(world, 'apple', 'x', 1, 'asr:m-12:DECIDE');
    unschedule(world, 'asr:m-1:');
    expect(world.scheduled.map((t) => t.transition)).toEqual(['asr:m-12:DECIDE']);
  });

  it('advanceReview with nothing to do returns no transitions', () => {
    const { world } = worldWithReview('production', '1');
    expect(advanceReview(world, 'apple', FIXTURE_IDS.apple.kiosk)).toEqual([]);
    expect(advanceReview(world, 'google', 'com.example.unknown')).toEqual([]);
  });
});
