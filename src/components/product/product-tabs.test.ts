import { describe, expect, it } from 'vitest';
import { activeTab, productTabs, storeToggle } from './product-tabs';

const both = { apple: true, google: true };

describe('productTabs', () => {
  it('lists the tabs, Settings for admins only', () => {
    expect(productTabs('p1', false).map((t) => t.label)).toEqual(['Overview', 'Production', 'Channels', 'Builds']);
    const admin = productTabs('p1', true);
    expect(admin.at(-1)).toEqual({ key: 'settings', href: '/products/p1/settings', label: 'Settings' });
    expect(admin[1]?.href).toBe('/products/p1/production');
  });
});

describe('activeTab', () => {
  it.each([
    ['/products/p1', 'overview'],
    ['/products/p1/production/apple', 'production'],
    ['/products/p1/channels/apple/g1', 'channels'],
    ['/products/p1/builds', 'builds'],
    ['/products/p1/settings', 'settings'],
  ])('%s -> %s', (path, tab) => {
    expect(activeTab(path, 'p1')).toBe(tab);
  });
  it('is null for other paths', () => {
    expect(activeTab('/products/p2/channels', 'p1')).toBeNull();
    expect(activeTab(null, 'p1')).toBeNull();
    expect(activeTab('/products/p1/channelsx', 'p1')).toBeNull();
  });
});

describe('storeToggle', () => {
  it('links to the sibling store path and marks the current one', () => {
    const t = storeToggle('/products/p1/channels/apple/g1', 'p1', both);
    expect(t).toEqual([
      { store: 'apple', label: 'Apple', href: '/products/p1/channels/apple', active: true },
      { store: 'google', label: 'Google', href: '/products/p1/channels/google', active: false },
    ]);
  });
  it('is shown on production and builds too', () => {
    expect(storeToggle('/products/p1/production/google', 'p1', both)?.[1]?.active).toBe(true);
    expect(storeToggle('/products/p1/builds/apple', 'p1', both)?.[0]?.href).toBe('/products/p1/builds/apple');
  });
  it('is hidden on overview and settings, and unless both stores are linked', () => {
    expect(storeToggle('/products/p1', 'p1', both)).toBeNull();
    expect(storeToggle('/products/p1/settings', 'p1', both)).toBeNull();
    expect(storeToggle('/products/p1/channels/apple', 'p1', { apple: true, google: false })).toBeNull();
  });
});
