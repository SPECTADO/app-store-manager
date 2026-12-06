import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { okResult } from '@/lib/actions/result';
import { appleBuildRows, playBuildRows, protectedBuilds } from '@/lib/domain/build-usage';
import { aGroup, aRelease, aTrack, aVersion, anInventoryBuild } from '@/test/builders';
import { AppleBuilds } from './apple-builds';
import { describeItems, isInUse, isSelectable, resultLabel, usedByText } from './build-view';
import { GoogleBuilds } from './google-builds';

const NOW = Date.parse('2026-10-12T12:00:00Z');
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const action = async () => okResult('');

const group = aGroup({ id: 'g-qa', name: 'QA', isInternal: true });
const rows = appleBuildRows(
  {
    builds: [
      anInventoryBuild({ id: 'b-free', number: '10', marketingVersion: '1.0.0', uploadedDate: '2026-10-01T00:00:00Z' }),
      anInventoryBuild({ id: 'b-group', number: '11', marketingVersion: '1.1.0', uploadedDate: '2026-10-02T00:00:00Z', groupIds: ['g-qa'] }),
      anInventoryBuild({ id: 'b-live', number: '12', marketingVersion: '1.2.0', uploadedDate: '2026-10-03T00:00:00Z' }),
      anInventoryBuild({ id: 'b-old', number: '5', marketingVersion: '0.9.0', uploadedDate: '2026-06-01T00:00:00Z', expired: true }),
    ],
    groups: [group],
    truncated: false,
  },
  protectedBuilds([aVersion({ id: 'v-live', versionString: '1.2.0', state: 'READY_FOR_DISTRIBUTION', build: { id: 'b-live', number: '12' } })]),
);

function render(canExpire: boolean, truncated = false): string {
  return html(h(AppleBuilds, { storeAppId: 'sa-1', rows, canExpire, truncated, now: NOW, action }));
}

describe('AppleBuilds', () => {
  it('an admin gets checkboxes only for expirable rows, an in-use mark and the reason on blocked rows', () => {
    const out = render(true);
    const boxes = [...out.matchAll(/<input [^>]*name="select"[^>]*>/g)].map((m) => m[0]);
    expect(boxes).toHaveLength(4);
    expect(boxes.filter((b) => b.includes('disabled=""'))).toHaveLength(2);
    expect(out).toContain('in use');
    expect(out).toContain('Build of the live version 1.2.0');
    expect(out).toContain('Already expired');
    expect(out).toContain('Expire builds');
  });

  it('names the 50-build limit and labels the checkboxes by build, not by store id', () => {
    const out = render(true);
    expect(out).toContain('At most 50 builds can be expired in one run');
    expect(out).toContain('aria-label="Select 1.0.0 (10)"');
    expect(out).not.toContain('aria-label="Select b-free"');
  });

  it('a member sees the table without checkboxes or the bulk button', () => {
    const out = render(false);
    expect(out).not.toContain('name="select"');
    expect(out).not.toContain('Select all');
    expect(out).not.toContain('Expire builds');
    expect(out).toContain('1.1.0');
  });

  it('says expire and never delete', () => {
    expect(render(true).toLowerCase()).not.toContain('delete');
    expect(render(false).toLowerCase()).not.toContain('delete');
  });

  it('warns about a truncated inventory', () => {
    expect(render(true, true)).toContain('more builds');
    expect(render(true, false)).not.toContain('more builds');
  });
});

describe('build view helpers', () => {
  const by = (id: string) => {
    const r = rows.find((x) => x.build.id === id);
    if (!r) throw new Error(id);
    return r;
  };
  it('classifies rows', () => {
    expect(isSelectable(by('b-free'))).toBe(true);
    expect(isInUse(by('b-free'))).toBe(false);
    expect(isInUse(by('b-group'))).toBe(true);
    expect(isSelectable(by('b-live'))).toBe(false);
    expect(isSelectable(by('b-old'))).toBe(false);
  });

  it('describes uses', () => {
    expect(by('b-group').uses.map(usedByText)).toEqual(['Internal group QA']);
    expect(by('b-live').uses.map(usedByText)[0]).toBe('Version 1.2.0 (live)');
  });

  it('maps result ids to build labels', () => {
    expect(resultLabel(rows, 'b-free')).toBe('1.0.0 (10)');
    expect(resultLabel(rows, 'gone')).toBe('gone');
    expect(describeItems(rows, [{ label: 'b-group', status: 'refused', message: 'x' }])).toEqual([
      { label: '1.1.0 (11)', status: 'refused', message: 'x' },
    ]);
  });
});

describe('GoogleBuilds', () => {
  const play = playBuildRows(
    {
      artifacts: [
        { type: 'bundle', versionCode: '331', sha256: 'aa' },
        { type: 'apk', versionCode: '300', sha256: 'bb' },
      ],
      tracks: [aTrack({ track: 'beta', releases: [aRelease({ versionCodes: ['331'], status: 'completed' })] })],
    },
    { '331': '3.3.1' },
  );
  it('renders a read-only table with type, label and tracks', () => {
    const out = html(h(GoogleBuilds, { rows: play }));
    expect(out).toContain('AAB');
    expect(out).toContain('APK');
    expect(out).toContain('3.3.1 (331)');
    expect(out).toContain('beta');
    expect(out).toContain('no upload date');
    expect(out).not.toContain('<input');
    expect(out.toLowerCase()).not.toContain('delete');
  });
});
