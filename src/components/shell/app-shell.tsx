import Link from 'next/link';
import type { ReactNode } from 'react';
import type { Actor } from '@/lib/domain/types';
import { ModeBadge } from './mode-badge';
import { Nav, type NavItem } from './nav';
import { UserMenu } from './user-menu';

export function navItemsFor(role: Actor['role']): NavItem[] {
  const items: NavItem[] = [
    { href: '/', label: 'Dashboard' },
    { href: '/audit', label: 'Audit log' },
    { href: '/health', label: 'Health' },
  ];
  if (role === 'admin') {
    items.push(
      { href: '/admin/accounts', label: 'Store accounts' },
      { href: '/admin/store-users', label: 'Store users' },
      { href: '/admin/users', label: 'Tool users' },
      { href: '/admin/backup', label: 'Backup' },
    );
  }
  return items;
}

export interface AppShellProps {
  user: Actor;
  mode: 'mock' | 'live';
  children: ReactNode;
}

/** Header (brand, nav, mode badge, user menu) + main column. Server component. */
export function AppShell({ user, mode, children }: AppShellProps) {
  return (
    <div className="min-h-screen bg-gray-50">
      <header className="border-b border-gray-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-2">
          <Link href="/" className="text-base font-semibold text-gray-900">
            Store Manager
          </Link>
          <Nav items={navItemsFor(user.role)} />
          <div className="ml-auto flex items-center gap-3">
            <ModeBadge mode={mode} />
            <UserMenu user={user} />
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-7xl px-4 py-6">{children}</main>
    </div>
  );
}
