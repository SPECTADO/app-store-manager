import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/app/(app)/admin/accounts/actions', () => ({
  setDeveloperIdAction: vi.fn(),
  createAppleAccountAction: vi.fn(),
  createGoogleAccountAction: vi.fn(),
  mockCredentialsAction: vi.fn(),
}));

const { DeveloperIdForm } = await import('./developer-id-form');
const { AccountForm } = await import('./account-form');
const { UserManagementLine, userManagementState } = await import('./user-management-line');

describe('DeveloperIdForm', () => {
  it('renders the stored id, the account id and a save button', () => {
    const html = renderToStaticMarkup(h(DeveloperIdForm, { accountId: 'acc1', developerId: '4976000000000000001' }));
    expect(html).toContain('name="developerId"');
    expect(html).toContain('value="4976000000000000001"');
    expect(html).toContain('name="accountId"');
    expect(html).toContain('value="acc1"');
    expect(html).toContain('Save Developer ID');
  });
  it('renders empty when none is stored', () => {
    expect(renderToStaticMarkup(h(DeveloperIdForm, { accountId: 'a', developerId: null }))).toContain('value=""');
  });
});

describe('AccountForm Developer ID field', () => {
  it('is on the Google form only', () => {
    expect(renderToStaticMarkup(h(AccountForm, { store: 'google', mockMode: false }))).toContain('name="developerId"');
    expect(renderToStaticMarkup(h(AccountForm, { store: 'apple', mockMode: false }))).not.toContain('developerId');
  });
});

describe('UserManagementLine', () => {
  it('maps health.usersAccess to ready | needs setup | not checked', () => {
    expect(userManagementState({})).toBe('not checked');
    expect(userManagementState({ usersAccess: { status: 'ok', at: 1 } })).toBe('ready');
    expect(userManagementState({ usersAccess: { status: 'forbidden', at: 1 } })).toBe('needs setup');
  });
  it('links to the fixed users route', () => {
    const html = renderToStaticMarkup(h(UserManagementLine, { accountId: 'acc1', health: { usersAccess: { status: 'forbidden', at: 1 } } }));
    expect(html).toContain('User management:');
    expect(html).toContain('needs setup');
    expect(html).toContain('href="/admin/accounts/acc1/users"');
  });
});
