import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { adminActor, memberActor } from '@/test/actors';
import { AppShell, navItemsFor } from './app-shell';

const render = (user: typeof adminActor, mode: 'mock' | 'live') =>
  renderToStaticMarkup(h(AppShell, { user, mode, children: h('p', null, 'page body') }));

describe('AppShell', () => {
  it('renders brand, nav, user menu with logout and the page body for a signed-in user', () => {
    const out = render(memberActor, 'live');
    expect(out).toContain('Store Manager');
    expect(out).toContain('Dashboard');
    expect(out).toContain(memberActor.email);
    expect(out).toContain('Log out');
    expect(out).toContain('page body');
    expect(out).not.toContain('STORE_MODE=mock');
  });
  it('shows the mock badge in mock mode', () => {
    expect(render(memberActor, 'mock')).toContain('STORE_MODE=mock');
  });
  it('shows admin links only to admins', () => {
    expect(navItemsFor('member').map((i) => i.href)).not.toContain('/admin/users');
    expect(navItemsFor('member').map((i) => i.href)).not.toContain('/admin/backup');
    expect(navItemsFor('admin').map((i) => i.href)).toEqual(
      expect.arrayContaining(['/admin/accounts', '/admin/users', '/admin/backup']),
    );
    expect(render(adminActor, 'live')).toContain('/admin/users');
    expect(render(memberActor, 'live')).not.toContain('/admin/users');
  });
  it('labels the admin links Store users and Tool users', () => {
    const items = navItemsFor('admin');
    expect(items).toContainEqual({ href: '/admin/store-users', label: 'Store users' });
    expect(items).toContainEqual({ href: '/admin/users', label: 'Tool users' });
    expect(items.map((i) => i.label)).not.toContain('Users');
    expect(navItemsFor('member').map((i) => i.href)).not.toContain('/admin/store-users');
  });
});
