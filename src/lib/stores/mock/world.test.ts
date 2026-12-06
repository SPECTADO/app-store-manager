import { describe, expect, it, vi } from 'vitest';
import { runtime } from '@/lib/runtime';
import { FIXTURE_IDS, seedFixture } from './fixture';
import { createMockWorld, injectFault, mockWorld, nextId, recordCall, setMockUserManagement, throwFault } from './world';

describe('mock world (store-adapter.md §5)', () => {
  it('is built from the seed on first use and lives on the runtime object', () => {
    expect(runtime().mockWorld).toBeNull();
    const w = mockWorld();
    expect(runtime().mockWorld).toBe(w);
    expect(mockWorld()).toBe(w);
    expect(Object.keys(w.apple)).toContain(FIXTURE_IDS.apple.tickets);
    expect(w.reviewDelayMs).toBe(1000); // MOCK_REVIEW_SECONDS=1 in tests
  });

  it('createMockWorld copies the seed, takes the clock and installs itself on the runtime', () => {
    const seed = seedFixture();
    const w = createMockWorld(seed, { clock: () => 42, reviewDelayMs: 5 });
    expect(runtime().mockWorld).toBe(w);
    expect(w.clock()).toBe(42);
    w.apple[FIXTURE_IDS.apple.tickets]?.versions.pop();
    expect(seed.apple[FIXTURE_IDS.apple.tickets]?.versions).toHaveLength(3);
  });

  it('two module instances (instrumentation vs route bundle) see the same world', async () => {
    vi.resetModules();
    const a = await import('./world');
    vi.resetModules();
    const b = await import('./world');
    expect(a).not.toBe(b);
    expect(a.mockWorld()).toBe(b.mockWorld());
  });

  it('ids are deterministic and calls are logged without callbacks', () => {
    const w = createMockWorld(seedFixture(), { clock: () => 0 });
    expect([nextId(w), nextId(w)]).toEqual(['m-1', 'm-2']);
    recordCall(w, 'apple', 'setWhatsNew', ['asv-1', 'text', () => undefined]);
    expect(w.calls).toEqual([{ store: 'apple', op: 'setWhatsNew', args: ['asv-1', 'text'] }]);
  });

  it('faults match the op with or without a store prefix and count down', () => {
    const w = createMockWorld(seedFixture(), { clock: () => 0 });
    injectFault(w, { op: 'google:readAppState', kind: 'transient', code: 'UNAVAILABLE' });
    expect(() => throwFault(w, 'apple', 'readAppState')).not.toThrow();
    expect(() => throwFault(w, 'google', 'readAppState', { step: 1 })).toThrow(
      expect.objectContaining({ kind: 'transient', code: 'UNAVAILABLE', progress: { step: 1 } }),
    );
    expect(() => throwFault(w, 'google', 'readAppState')).not.toThrow();
  });

  it('setMockUserManagement flips the user-management flag of one store only', () => {
    const w = createMockWorld(seedFixture(), { clock: () => 0 });
    expect([w.appleTeam.canManageUsers, w.playDeveloper.canManageUsers]).toEqual([true, true]);
    setMockUserManagement(w, 'apple', false);
    expect([w.appleTeam.canManageUsers, w.playDeveloper.canManageUsers]).toEqual([false, true]);
    setMockUserManagement(w, 'google', false);
    setMockUserManagement(w, 'apple', true);
    expect([w.appleTeam.canManageUsers, w.playDeveloper.canManageUsers]).toEqual([true, false]);
  });
});
