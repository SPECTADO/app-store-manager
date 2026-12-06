'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from '@/components/ui/cn';

export interface ProductTab {
  key: 'overview' | 'production' | 'channels' | 'builds' | 'settings';
  href: string;
  label: string;
}

export type LinkedStores = { apple: boolean; google: boolean };

/** Overview · Production · Channels · Builds · Settings (admin only). */
export function productTabs(productId: string, isAdmin: boolean): ProductTab[] {
  const base = `/products/${productId}`;
  const tabs: ProductTab[] = [
    { key: 'overview', href: base, label: 'Overview' },
    { key: 'production', href: `${base}/production`, label: 'Production' },
    { key: 'channels', href: `${base}/channels`, label: 'Channels' },
    { key: 'builds', href: `${base}/builds`, label: 'Builds' },
  ];
  if (isAdmin) tabs.push({ key: 'settings', href: `${base}/settings`, label: 'Settings' });
  return tabs;
}

/** The tab a pathname belongs to (sub-routes such as /channels/apple/<id> count for their tab); null when none. */
export function activeTab(pathname: string | null, productId: string): ProductTab['key'] | null {
  if (!pathname) return null;
  const base = `/products/${productId}`;
  if (pathname === base || pathname === `${base}/`) return 'overview';
  for (const key of ['production', 'channels', 'builds', 'settings'] as const) {
    const href = `${base}/${key}`;
    if (pathname === href || pathname.startsWith(`${href}/`)) return key;
  }
  return null;
}

export interface StoreToggleItem {
  store: 'apple' | 'google';
  label: string;
  href: string;
  active: boolean;
}

/**
 * Apple | Google toggle under production / channels / builds when both stores are linked; each item links to the
 * sibling path (`/channels/apple/<groupId>` -> `/channels/google`). Null elsewhere or with fewer than two stores.
 */
export function storeToggle(pathname: string | null, productId: string, linked: LinkedStores): StoreToggleItem[] | null {
  if (!pathname || !linked.apple || !linked.google) return null;
  const tab = activeTab(pathname, productId);
  if (tab !== 'production' && tab !== 'channels' && tab !== 'builds') return null;
  const base = `/products/${productId}/${tab}`;
  const rest = pathname.slice(base.length).split('/').filter(Boolean);
  const current = rest[0] === 'apple' || rest[0] === 'google' ? rest[0] : null;
  return (['apple', 'google'] as const).map((store) => ({
    store,
    label: store === 'apple' ? 'Apple' : 'Google',
    href: `${base}/${store}`,
    active: current === store,
  }));
}

const linkClass = (active: boolean) =>
  cn(
    'rounded-md px-3 py-1.5 text-sm font-medium',
    active ? 'bg-gray-100 text-gray-900' : 'text-gray-600 hover:bg-gray-50 hover:text-gray-900',
  );

export function ProductTabs({ productId, isAdmin, linked }: { productId: string; isAdmin: boolean; linked: LinkedStores }) {
  const pathname = usePathname();
  const active = activeTab(pathname, productId);
  const toggle = storeToggle(pathname, productId, linked);
  return (
    <div className="mb-4 space-y-2">
      <nav aria-label="Product" className="flex flex-wrap items-center gap-1 border-b border-gray-200 pb-2">
        {productTabs(productId, isAdmin).map((t) => (
          <Link key={t.key} href={t.href} aria-current={active === t.key ? 'page' : undefined} className={linkClass(active === t.key)}>
            {t.label}
          </Link>
        ))}
      </nav>
      {toggle ? (
        <nav aria-label="Store" className="flex items-center gap-1">
          {toggle.map((s) => (
            <Link key={s.store} href={s.href} aria-current={s.active ? 'page' : undefined} className={linkClass(s.active)}>
              {s.label}
            </Link>
          ))}
        </nav>
      ) : null}
    </div>
  );
}
