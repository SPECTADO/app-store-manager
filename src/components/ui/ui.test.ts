import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { errorResult, idleResult, okResult } from '@/lib/actions/result';
import { BuildPicker } from '../play/build-picker';
import { BucketChip } from './bucket-chip';
import { channelStateMeta, ChannelStateBadge } from './channel-state-badge';
import { CopyField, copyText } from './copy-field';
import { SelectTable, selectableIds } from './select-table';
import { SetupHint } from './setup-hint';
import { ConfirmDialog } from './confirm-dialog';
import { cn } from './cn';
import { FormMessage } from './form-message';
import { formatRelative } from './relative-time';
import { StateBadge } from './state-badge';
import { SyncAge } from './sync-age';

const NOW = Date.parse('2026-10-12T12:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe('cn', () => {
  it('merges conflicting tailwind classes, last wins', () => {
    expect(cn('px-2 py-1', 'px-4', false && 'hidden')).toBe('py-1 px-4');
  });
});

describe('formatRelative', () => {
  it('formats past and future', () => {
    expect(formatRelative(NOW - 10_000, NOW)).toBe('just now');
    expect(formatRelative(NOW - 4 * 60_000, NOW)).toBe('4 min ago');
    expect(formatRelative(NOW - 3 * 3_600_000, NOW)).toBe('3 h ago');
    expect(formatRelative(NOW - 2 * 86_400_000, NOW)).toBe('2 d ago');
    expect(formatRelative(NOW + 5 * 60_000, NOW)).toBe('in 5 min');
  });
});

describe('SyncAge (sync.md §6)', () => {
  it('is neutral up to 15 min', () => {
    const out = html(h(SyncAge, { hasSnapshot: true, fetchedAt: ago(4), now: NOW }));
    expect(out).toContain('synced 4 min ago');
    expect(out).toContain('bg-gray-100');
  });
  it('is amber from 15 to 60 min', () => {
    expect(html(h(SyncAge, { hasSnapshot: true, fetchedAt: ago(25), now: NOW }))).toContain('bg-amber-50');
  });
  it('is red beyond 60 min and when never synced', () => {
    const stale = html(h(SyncAge, { hasSnapshot: true, fetchedAt: ago(90), now: NOW }));
    expect(stale).toContain('stale');
    expect(stale).toContain('bg-red-50');
    expect(html(h(SyncAge, { hasSnapshot: true, fetchedAt: null, now: NOW }))).toContain('never synced');
  });
  it('handles no snapshot, error and deferral', () => {
    expect(html(h(SyncAge, { hasSnapshot: false, now: NOW }))).toContain('waiting for first sync');
    const err = html(
      h(SyncAge, { hasSnapshot: true, status: 'error', fetchedAt: ago(5), errorMessage: 'auth failed', now: NOW }),
    );
    expect(err).toContain('sync error: auth failed');
    expect(err).toContain('synced 5 min ago');
    expect(
      html(h(SyncAge, { hasSnapshot: true, fetchedAt: ago(5), deferredUntil: NOW + 1000, now: NOW })),
    ).toContain('paused: Apple rate budget');
  });
});

describe('badges', () => {
  it('renders bucket chips and stage badges', () => {
    expect(html(h(BucketChip, { bucket: 'needs_action', count: 2 }))).toContain('Needs action 2');
    expect(html(h(StateBadge, { kind: 'apple', stage: 'unresolved' }))).toContain('Unresolved issues');
    expect(html(h(StateBadge, { kind: 'google', stage: 'halted_no_fraction' }))).toContain('Halted');
    expect(html(h(StateBadge, { kind: 'phased', stage: 'INACTIVE' }))).toContain('Phased release armed');
  });
});

describe('FormMessage', () => {
  it('renders nothing when idle, success and store errors verbatim', () => {
    expect(html(h(FormMessage, { result: idleResult }))).toBe('');
    expect(html(h(FormMessage, { result: okResult('Saved') }))).toContain('Saved');
    const out = html(h(FormMessage, { result: errorResult('validation', 'Bad', { details: ['detail one'] }) }));
    expect(out).toContain('role="alert"');
    expect(out).toContain('detail one');
  });
});

describe('ConfirmDialog markup', () => {
  const noop = () => {};
  it('C1 has no token input and posts hidden fields', () => {
    const out = html(
      h(ConfirmDialog, { action: noop, triggerLabel: 'Add', title: 'Add?', fields: { buildId: 'b1' }, children: 'Details' }),
    );
    expect(out).toContain('<dialog');
    expect(out).toContain('name="buildId"');
    expect(out).not.toContain('name="confirm"');
  });
  it('C2 shows the token, posts it as `confirm` and starts disabled', () => {
    const out = html(
      h(ConfirmDialog, { action: noop, triggerLabel: 'Go', title: 'Go?', mode: 'c2', token: '3.2.0', children: 'x' }),
    );
    expect(out).toContain('name="confirm"');
    expect(out).toContain('3.2.0');
    expect(out).toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  });
  it('gives each C2 input its own id, also for two dialogs with the same token, and the label points at it', () => {
    const one = (label: string) => h(ConfirmDialog, { key: label, action: noop, triggerLabel: label, title: label, mode: 'c2', token: 'expire 3', children: 'x' });
    const out = html(h('div', null, one('A'), one('B')));
    const ids = [...out.matchAll(/<input[^>]*name="confirm"[^>]*>/g)].map((m) => /\bid="([^"]+)"/.exec(m[0])?.[1]);
    const fors = [...out.matchAll(/<label for="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(fors).toEqual(ids);
    expect(ids.every((id) => id && !/\s/.test(id))).toBe(true);
  });
  it('form mode shows a failed result inside the dialog (it stays open) and nothing for an idle or ok result', () => {
    const dialog = (result: Parameters<typeof FormMessage>[0]['result']) =>
      html(h(ConfirmDialog, { action: noop, triggerLabel: 'Invite', title: 'Invite', result, children: 'fields' }));
    const failed = dialog(errorResult('guard', 'App access can be limited only for some roles'));
    expect(failed.slice(failed.indexOf('<dialog'))).toContain('App access can be limited only for some roles');
    expect(dialog(idleResult)).not.toContain('role="alert"');
    expect(dialog(okResult('Invitation sent'))).not.toContain('Invitation sent');
  });
  it('blocked disables confirm in C1', () => {
    const out = html(h(ConfirmDialog, { action: noop, triggerLabel: 'S', title: 'S?', blocked: true, children: 'x' }));
    expect(out).toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  });
});

describe('BuildPicker', () => {
  it('lists options and the manual input', () => {
    const out = html(
      h(BuildPicker, { options: [{ versionCode: '330', label: 'Release 3.3 (330)' }] }),
    );
    expect(out).toContain('value="330"');
    expect(out).toContain('Release 3.3 (330)');
    expect(out).toContain('name="manualVersionCode"');
    expect(html(h(BuildPicker, { options: [], allowManual: false }))).not.toContain('manualVersionCode');
  });
  it('shows a typed versionCode again', () => {
    const out = html(h(BuildPicker, { options: [], manualDefaultValue: '345' }));
    expect(out).toMatch(/<input[^>]*name="manualVersionCode"[^>]*value="345"/);
  });
});

describe('ChannelStateBadge', () => {
  it('maps states to label and tone', () => {
    expect(channelStateMeta('available')).toEqual({ label: 'Available', tone: 'success' });
    expect(channelStateMeta('rejected').tone).toBe('danger');
    expect(channelStateMeta('rolling_out').tone).toBe('info');
    // design v2-rework §3.1: review states are blue, halted / approved / needs action amber, processing gray
    expect(channelStateMeta('in_review')).toEqual({ label: 'In review', tone: 'info' });
    expect(channelStateMeta('waiting_for_review').tone).toBe('info');
    expect(channelStateMeta('halted').tone).toBe('warning');
    expect(channelStateMeta('approved').tone).toBe('warning');
    expect(channelStateMeta('needs_action').tone).toBe('warning');
    expect(channelStateMeta('processing').tone).toBe('neutral');
  });
  it('shows a quiet slot as gray Draft', () => {
    expect(channelStateMeta('in_review', true)).toEqual({ label: 'Draft', tone: 'neutral' });
    const out = html(h(ChannelStateBadge, { state: 'in_review', quiet: true }));
    expect(out).toContain('Draft');
    expect(out).toContain('bg-gray-100');
  });
  it('keeps empty gray and Empty even when quiet', () => {
    expect(channelStateMeta('empty', true)).toEqual({ label: 'Empty', tone: 'neutral' });
  });
  it('passes the title through', () => {
    expect(html(h(ChannelStateBadge, { state: 'halted', title: 'why' }))).toContain('title="why"');
  });
});

describe('SelectTable', () => {
  const rows = [
    { id: 'b1', cells: ['Build 1'] },
    { id: 'b2', cells: ['Build 2'], disabledReason: 'Expired' },
    { id: 'b3', cells: ['Build 3'], warn: 'Used by a group' },
  ];
  it('select-all ignores disabled rows', () => {
    expect(selectableIds(rows)).toEqual(['b1', 'b3']);
  });
  it('renders a checkbox per row posting name=<id>, disabled rows disabled, with warn and reason texts', () => {
    const out = html(h(SelectTable, { name: 'buildId', head: ['Build'], rows, selectable: true }));
    expect(out).toContain('aria-label="Select all"');
    expect(out.match(/name="buildId"/g)).toHaveLength(3);
    expect(out).toContain('value="b3"');
    expect(out).toMatch(/value="b2"[^>]*disabled|disabled=""[^>]*value="b2"|value="b2"[^>]*title="Expired"[^>]*disabled/);
    expect(out).toContain('Used by a group');
    expect(out).toContain('Expired');
  });
  it('names each checkbox by the row label, not the id, and points at the reason of a disabled row', () => {
    const labelled = [
      { id: '6b1f0c1e-3c5d', label: '3.4.0 (420)', cells: ['420'] },
      { id: '7c2a1d2f-4d6e', label: '3.3.0 (415)', cells: ['415'], disabledReason: 'Already expired' },
    ];
    const out = html(h(SelectTable, { name: 'select', head: ['Build'], rows: labelled, selectable: true }));
    expect(out).toContain('aria-label="Select 3.4.0 (420)"');
    expect(out).not.toContain('aria-label="Select 6b1f0c1e-3c5d"');
    const describedBy = /aria-describedby="([^"]+)"/.exec(out)?.[1];
    expect(describedBy).toBeTruthy();
    expect(out).toContain(`<p id="${describedBy}"`);
  });
  it('shows the selection the caller owns (controlled)', () => {
    const out = html(h(SelectTable, { name: 'buildId', head: ['Build'], rows, selectable: true, selected: ['b3'] }));
    expect(out).toMatch(/<input[^>]*value="b3"[^>]*checked=""|<input[^>]*checked=""[^>]*value="b3"/);
    expect(out).not.toMatch(/<input[^>]*value="b1"[^>]*checked=""|<input[^>]*checked=""[^>]*value="b1"/);
  });
  it('renders no checkbox column when not selectable', () => {
    const out = html(h(SelectTable, { name: 'buildId', head: ['Build'], rows, selectable: false }));
    expect(out).not.toContain('type="checkbox"');
    expect(out).toContain('Build 1');
  });
});

describe('CopyField', () => {
  it('renders a read-only input with the value and a Copy button', () => {
    const out = html(h(CopyField, { value: 'https://testflight.apple.com/join/abc', label: 'Public link' }));
    expect(out).toContain('readOnly=""');
    expect(out).toContain('value="https://testflight.apple.com/join/abc"');
    expect(out).toContain('aria-label="Public link"');
    expect(out).toContain('>Copy<');
  });
  describe('copyText', () => {
    const input = () => {
      const calls: string[] = [];
      return { calls, focus: () => void calls.push('focus'), select: () => void calls.push('select') };
    };
    it('uses the async clipboard when it is there', async () => {
      const written: string[] = [];
      const el = input();
      const out = await copyText('link', el, { writeText: async (t) => void written.push(t), execCopy: () => false });
      expect(out).toBe('copied');
      expect(written).toEqual(['link']);
      expect(el.calls).toEqual([]);
    });
    it('without clipboard access (plain http) selects the input and copies the selection', async () => {
      const el = input();
      expect(await copyText('link', el, { writeText: undefined, execCopy: () => true })).toBe('copied');
      expect(el.calls).toEqual(['focus', 'select']);
    });
    it('reports "selected" when nothing could copy, so the user is told to press Ctrl/Cmd+C', async () => {
      const el = input();
      const denied = async () => {
        throw new Error('NotAllowedError');
      };
      expect(await copyText('link', el, { writeText: denied, execCopy: () => false })).toBe('selected');
      expect(el.calls).toEqual(['focus', 'select']);
      const throws = () => {
        throw new Error('no execCommand');
      };
      expect(await copyText('link', input(), { writeText: undefined, execCopy: throws })).toBe('selected');
    });
  });
});

describe('SetupHint', () => {
  it('renders title, steps and the optional link, neutral not red', () => {
    const out = html(h(SetupHint, { title: 'Enable user management', steps: ['Open Console', 'Grant access'], href: 'https://x.test', hrefLabel: 'Open Console' }));
    expect(out).toContain('Enable user management');
    expect(out).toContain('<li>Open Console</li>');
    expect(out).toContain('href="https://x.test"');
    expect(out).not.toContain('red');
  });
  it('omits the link without href', () => {
    expect(html(h(SetupHint, { title: 'T', steps: ['s'] }))).not.toContain('<a ');
  });
});
