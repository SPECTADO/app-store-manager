/** Injectable deterministic clock (testing.md §4). Domain code takes `now` as a parameter; mocks take `clock`. */
export interface FakeClock {
  /** current time in ms; safe to pass as a bare function (`clock: fake.now`) */
  now: () => number;
  date: () => Date;
  iso: () => string;
  advance: (ms: number) => number;
  set: (ms: number | string | Date) => number;
}

export const FIXED_NOW = Date.parse('2026-10-12T10:00:00.000Z');

export function createFakeClock(start: number | string | Date = FIXED_NOW): FakeClock {
  const toMs = (v: number | string | Date) => (typeof v === 'number' ? v : new Date(v).getTime());
  let t = toMs(start);
  return {
    now: () => t,
    date: () => new Date(t),
    iso: () => new Date(t).toISOString(),
    advance: (ms) => (t += ms),
    set: (v) => (t = toMs(v)),
  };
}
