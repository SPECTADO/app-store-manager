import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AuditRow } from '@/db/schema';
import { AuditFilters } from './audit-filters';
import { AuditTable } from './audit-table';

const NOW = Date.parse('2026-10-12T12:00:00Z');

function audit(over: Partial<AuditRow> = {}): AuditRow {
  return {
    id: 1,
    at: new Date(NOW - 60_000),
    finishedAt: new Date(NOW - 59_000),
    userId: 'u1',
    userEmail: 'a@acme.example',
    action: 'apple.release.release',
    store: 'apple',
    productId: null,
    storeAppId: null,
    storeAccountId: null,
    target: 'Tickets 3.4.0',
    params: { versionId: 'v1' },
    outcome: 'ok',
    errorKind: null,
    errorCode: null,
    errorMessage: null,
    progress: null,
    durationMs: 1200,
    ...over,
  };
}

const html = (rows: AuditRow[]) => renderToStaticMarkup(h(AuditTable, { rows, now: NOW }));

describe('AuditTable', () => {
  it('renders a row with a collapsed <details> holding the params', () => {
    const out = html([audit()]);
    expect(out).toContain('apple.release.release');
    expect(out).toContain('Tickets 3.4.0');
    expect(out).toContain('1.2 s');
    expect(out).toContain('<details>');
    expect(out).toContain('&quot;versionId&quot;: &quot;v1&quot;');
    expect(out).not.toContain('<details open');
  });

  it('shows error kind, code, message and progress in the details', () => {
    const out = html([
      audit({
        outcome: 'error',
        errorKind: 'state_conflict',
        errorCode: 'ENTITY_STATE_INVALID',
        errorMessage: 'already in review',
        progress: { submissionId: 's-9' },
      }),
    ]);
    expect(out).toContain('state_conflict');
    expect(out).toContain('ENTITY_STATE_INVALID');
    expect(out).toContain('already in review');
    expect(out).toContain('s-9');
  });

  it('labels swept rows "interrupted" and stale pending rows "possibly interrupted"', () => {
    const swept = html([audit({ outcome: 'error', errorKind: 'interrupted', errorMessage: 'Process stopped' })]);
    expect(swept).toContain('>interrupted<');
    const stale = html([audit({ outcome: 'pending', at: new Date(NOW - 11 * 60_000), finishedAt: null, durationMs: null })]);
    expect(stale).toContain('possibly interrupted');
    const fresh = html([audit({ outcome: 'pending', at: new Date(NOW - 60_000), finishedAt: null, durationMs: null })]);
    expect(fresh).toContain('>pending<');
  });
});

describe('AuditFilters', () => {
  it('is a GET form that preselects the active filters', () => {
    const out = renderToStaticMarkup(
      h(AuditFilters, {
        filter: { product: 'p2', outcome: 'error' },
        options: {
          products: [{ id: 'p1', name: 'A' }, { id: 'p2', name: 'B' }],
          users: [{ id: 'u1', email: 'x@y.example' }],
          prefixes: ['apple.tf.', 'google.release.'],
        },
      }),
    );
    expect(out).toContain('method="get"');
    expect(out).toMatch(/<option value="p2" selected/);
    expect(out).toMatch(/<option value="error" selected/);
    expect(out).toContain('apple.tf.*');
  });
});
