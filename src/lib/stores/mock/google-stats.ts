import { addDays, monthOf, ptDate } from '@/lib/domain/stats/dates';
import type { StatsDailyRow } from '@/lib/domain/stats/types';
import type { GoogleStatsMethods } from '@/lib/stores/google/interface';
import type { PlayStatsMonth } from '@/lib/stores/google/types';
import { MOCK_STATS, type MockBegin, mockStatValue } from './fixture';
import { mockError, recordCall, throwFault, yieldTurn } from './world';

/**
 * MOCK Play usage stats (docs/design/stats.md §8) over `world.stats.google` (seeded in fixture.ts, keyed by package)
 * and `mockStatValue`. Deterministic from the world clock:
 * - the export's newest date is todayPT − MOCK_STATS.playLagDays; a month with no date ≤ that has no file yet;
 * - generation = `<yyyyMM>-<newest date in that month>`, so a closed month is never downloaded twice;
 * - seed `overview` lists the overview file (preferred over its country file), `country` only the country file
 *   (installs only, as if summed over the countries; no active devices), `null` (or an unknown package) none;
 * - buckets: MOCK_STATS.bucketForbidden → permission, MOCK_STATS.bucketNotFound or an id that is not
 *   `pubsite_prod_rev_<digits>` → not_found; any other id works.
 * Calls are recorded as `fetchStats` (plus `fetchStats.download` per changed month, args [object]); faults may be
 * injected on `fetchStats` or `fetchStats.download`.
 */

const BUCKET_ID = /^pubsite_prod_rev_\d+$/;

/** Every 'YYYY-MM-DD' of `month` (yyyyMM) up to and including `last`, ascending. */
function datesOfMonth(month: string, last: string): string[] {
  const out: string[] = [];
  let d = `${month.slice(0, 4)}-${month.slice(4, 6)}-01`;
  while (monthOf(d) === month && d <= last) {
    out.push(d);
    d = addDays(d, 1);
  }
  return out;
}

export function createMockGoogleStatsMethods(begin: MockBegin): GoogleStatsMethods {
  return {
    async fetchStats(input) {
      const op = 'fetchStats';
      const w = begin(op, [input]);
      await yieldTurn();
      if (input.bucket === MOCK_STATS.bucketForbidden) {
        throw mockError(
          'google',
          op,
          'permission',
          `The service account does not have storage.objects.list access to the Google Cloud Storage bucket ${input.bucket}.`,
          { code: 'forbidden', httpStatus: 403 },
        );
      }
      if (input.bucket === MOCK_STATS.bucketNotFound || !BUCKET_ID.test(input.bucket)) {
        throw mockError('google', op, 'not_found', 'The specified bucket does not exist.', { code: 'notFound', httpStatus: 404 });
      }

      const file = w.stats.google[input.pkg]?.file ?? null;
      const newest = addDays(ptDate(w.clock()), -MOCK_STATS.playLagDays);
      const months: PlayStatsMonth[] = [];
      for (const month of input.months) {
        const dates = file ? datesOfMonth(month, newest) : [];
        const last = dates[dates.length - 1];
        if (!file || last === undefined) {
          months.push({ month, object: null, file: null, generation: null, changed: false, rows: [] });
          continue;
        }
        const object = `stats/installs/installs_${input.pkg}_${month}_${file}.csv`;
        const generation = `${month}-${last}`;
        const known = input.known?.[month];
        if (known && known.object === object && known.generation === generation) {
          months.push({ month, object, file, generation, changed: false, rows: [] });
          continue;
        }
        recordCall(w, 'google', `${op}.download`, [object]);
        throwFault(w, 'google', `${op}.download`);
        const source = file === 'overview' ? 'play_overview' : 'play_country';
        const rows: StatsDailyRow[] = [];
        for (const date of dates) {
          const installs = mockStatValue(input.pkg, 'play_user_installs', date);
          if (installs !== null) rows.push({ metric: 'play_user_installs', date, value: installs, processingDate: generation, source });
          const active = file === 'overview' ? mockStatValue(input.pkg, 'play_active_devices', date) : null;
          if (active !== null) rows.push({ metric: 'play_active_devices', date, value: active, processingDate: generation, source });
        }
        months.push({ month, object, file, generation, changed: true, rows });
      }
      return { months };
    },
  };
}
