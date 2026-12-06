import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { aTeamInvitation, aTeamUser } from '@/test/builders';
import type { PlayDeveloperUser } from '@/lib/stores/google/types';
import { STORE_USER_SETUP } from '@/lib/domain/store-users';

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: vi.fn() }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { UsersAccessLine } from './access-status';
import { StoreUsersIndex } from './accounts-index';
import { INDIVIDUAL_KEY_WARNING } from './apple-user-dialogs';
import { AppleUsers } from './apple-users';
import { GoogleUsers } from './google-users';
import { StoreUsersPanel } from './users-view';

const NOW = Date.parse('2026-10-12T12:00:00Z');
const apps = [
  { id: 'a1', name: 'Tickets', bundleId: 'com.acme.tickets', sku: 's1' },
  { id: 'a2', name: 'Kiosk', bundleId: 'com.acme.kiosk', sku: 's2' },
];

describe('UsersAccessLine', () => {
  it('is neutral: ready, needs setup, not checked', () => {
    expect(renderToStaticMarkup(h(UsersAccessLine, { usersAccess: { status: 'ok', at: 1 } }))).toContain('ready');
    expect(renderToStaticMarkup(h(UsersAccessLine, { usersAccess: { status: 'forbidden', at: 1 } }))).toContain('needs setup');
    expect(renderToStaticMarkup(h(UsersAccessLine, { usersAccess: undefined }))).toContain('not checked');
  });
});

describe('StoreUsersIndex', () => {
  it('lists accounts with status and a users link; empty state otherwise', () => {
    const html = renderToStaticMarkup(
      h(StoreUsersIndex, { accounts: [{ id: 'x1', label: 'Acme Apple', store: 'apple', keyIdentity: 'KEY', usersAccess: { status: 'ok', at: 1 } }] }),
    );
    expect(html).toContain('Acme Apple');
    expect(html).toContain('href="/admin/accounts/x1/users"');
    expect(renderToStaticMarkup(h(StoreUsersIndex, { accounts: [] }))).toContain('No store accounts yet');
  });
});

describe('AppleUsers', () => {
  const users = [
    aTeamUser({ id: 'u1', username: 'owner@acme.example', roles: ['ACCOUNT_HOLDER', 'ADMIN'], allAppsVisible: true }),
    aTeamUser({ id: 'u2', username: 'bob@acme.example', roles: ['DEVELOPER'], allAppsVisible: false, visibleApps: [{ id: 'a1', name: 'Tickets' }], visibleAppsTruncated: true }),
  ];
  const html = renderToStaticMarkup(
    h(AppleUsers, { accountId: 'acc1', users, invitations: [aTeamInvitation({ id: 'i1', email: 'erin@acme.example' })], apps, now: NOW }),
  );

  it('shows users, roles, pending invitations and the actions', () => {
    expect(html).toContain('bob@acme.example');
    expect(html).toContain('Account Holder');
    expect(html).toContain('erin@acme.example');
    expect(html).toContain('Cancel invitation');
    expect(html).toContain('Invite user');
  });

  it('carries the individual-key warning on the edit and remove dialogs', () => {
    expect(html.split(INDIVIDUAL_KEY_WARNING).length - 1).toBeGreaterThanOrEqual(2);
  });

  it('marks a truncated user partial and flags app changes through a hidden field', () => {
    expect(html).toContain('More than 50 apps');
    expect(html).toContain('name="appsChanged" value="0"');
  });

  it('disables edit and remove for the Account Holder, with the reason', () => {
    expect(html).toContain('The Account Holder is managed by Apple');
  });

  it('remove is C2: the user email is the typed token', () => {
    expect(html).toContain('bob@acme.example</code> to confirm');
  });
});

describe('GoogleUsers', () => {
  const self = 'tool@proj.iam.gserviceaccount.com';
  const user = (over: Partial<PlayDeveloperUser>): PlayDeveloperUser => ({
    email: 'a@acme.example', accessState: 'ACCESS_GRANTED', developerAccountPermissions: [], grants: [], partial: false, expirationTime: null, ...over,
  });
  const users = [
    user({ email: 'owner@acme.example', partial: true }),
    user({ email: self, developerAccountPermissions: ['CAN_MANAGE_PERMISSIONS_GLOBAL'] }),
    user({
      email: 'tess@acme.example',
      developerAccountPermissions: ['CAN_SEE_ALL_APPS', 'CAN_FUTURE_THING'],
      grants: [{ packageName: 'com.acme.tickets', appLevelPermissions: ['CAN_MANAGE_TRACK_APKS'] }, { packageName: 'com.other', appLevelPermissions: ['X'] }],
    }),
  ];
  const html = renderToStaticMarkup(
    h(GoogleUsers, {
      accountId: 'acc2', developerId: '4700000000000000001', users,
      packages: [{ packageName: 'com.acme.tickets', name: 'Tickets' }], serviceAccountEmail: self, now: NOW,
    }),
  );

  it('shows access states, partial and own badges and read-only grants for other packages', () => {
    expect(html).toContain('ACCESS_GRANTED');
    expect(html).toContain('not manageable through the API');
    expect(html).toContain('this tool');
    expect(html).toContain('Other apps (read-only)');
    expect(html).toContain('com.other');
  });

  it('shows deprecated and unknown permissions that are held, keeping them in the edit form', () => {
    expect(html).toContain('(deprecated)');
    expect(html).toContain('CAN_FUTURE_THING');
  });

  it('blocks self-lockout in the UI: remove and grant buttons are disabled for the service account', () => {
    expect(html).toContain('This would lock the tool out');
    expect(html).toContain('This user cannot be managed through the API');
  });
});

describe('StoreUsersPanel', () => {
  it('renders the setup hint (not an error) for a weak key and for a missing Developer ID', () => {
    const weak = renderToStaticMarkup(
      h(StoreUsersPanel, { accountId: 'a', serviceAccountEmail: 'x', now: NOW, view: { store: 'apple', state: 'setup', reason: 'forbidden', hint: STORE_USER_SETUP.apple } }),
    );
    expect(weak).toContain('team key with the Admin role');
    expect(weak).not.toContain('role="alert"');
    const noId = renderToStaticMarkup(
      h(StoreUsersPanel, { accountId: 'a', serviceAccountEmail: 'x', now: NOW, view: { store: 'google', state: 'setup', reason: 'no_developer_id', hint: { title: 'Enter the Developer ID', steps: ['s'] } } }),
    );
    expect(noId).toContain('Enter the Developer ID');
  });
});
