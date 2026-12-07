'use client';

import type { DashboardAvailability, DashboardOptions, DashboardSort } from '@/lib/domain/dashboard';

const AVAILABILITY_LABELS: Record<DashboardAvailability, string> = {
  all: 'Any',
  apple: 'In App Store',
  google: 'In Google Play',
  both: 'In both stores',
  none: 'In no store',
};

const SORT_LABELS: Record<DashboardSort, string> = {
  attention: 'Needs attention',
  name: 'Name',
  production: 'Newest production version',
  testing: 'Newest test version',
  downloads: 'Downloads',
  active: 'Active users',
};

const control =
  'rounded-md border border-gray-300 bg-white py-1 pl-2 pr-7 text-sm text-gray-900 focus-visible:outline-2 focus-visible:outline-blue-600';

/**
 * Filter and sort of the dashboard (screens.md §7.3): a GET form on `/`, so the state lives in the URL
 * (`?store=`, `?sort=`, `?attention=1`). Each change submits; without JS the Apply button does.
 */
export function DashboardControls({ value }: { value: Required<DashboardOptions> }) {
  const submit = (e: { currentTarget: HTMLInputElement | HTMLSelectElement }) => e.currentTarget.form?.requestSubmit();
  return (
    <form method="get" action="/" className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm" aria-label="Filter and sort">
      <label className="inline-flex items-center gap-1.5 text-gray-600">
        Availability
        <select name="store" defaultValue={value.availability} onChange={submit} className={control}>
          {Object.entries(AVAILABILITY_LABELS).map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className="inline-flex items-center gap-1.5 text-gray-600">
        Sort by
        <select name="sort" defaultValue={value.sort} onChange={submit} className={control}>
          {Object.entries(SORT_LABELS).map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className="inline-flex items-center gap-1.5 text-gray-600">
        <input
          type="checkbox"
          name="attention"
          value="1"
          defaultChecked={value.attentionOnly}
          onChange={submit}
          className="size-4 rounded border-gray-300 text-blue-600 focus-visible:outline-2 focus-visible:outline-blue-600"
        />
        Only needing attention
      </label>
      <noscript>
        <button type="submit" className="rounded-md border border-gray-300 px-2 py-1">
          Apply
        </button>
      </noscript>
    </form>
  );
}
