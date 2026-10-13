import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { config, proxy } from './proxy';
import { safeNextPath } from '@/components/users/safe-next';

const req = (path: string, init: { method?: string; cookie?: string } = {}) =>
  new NextRequest(`http://localhost:3000${path}`, {
    method: init.method ?? 'GET',
    headers: init.cookie ? { cookie: init.cookie } : {},
  });

describe('proxy', () => {
  it('redirects a cookie-less GET to /login with a relative next', () => {
    const res = proxy(req('/admin/users?x=1'));
    expect(res.status).toBe(307);
    const loc = new URL(res.headers.get('location') ?? '');
    expect(loc.pathname).toBe('/login');
    expect(loc.searchParams.get('next')).toBe('/admin/users?x=1');
  });

  it('answers 401 with no body to other methods', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = proxy(req('/products', { method }));
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('');
    }
  });

  it('passes public paths regardless of method', () => {
    for (const [path, method] of [['/login', 'GET'], ['/login', 'POST'], ['/invite/abc', 'POST'], ['/invite/abc', 'GET']] as const) {
      expect(proxy(req(path, { method })).headers.get('x-middleware-next')).toBe('1');
    }
  });

  it('passes when the session cookie is present', () => {
    expect(proxy(req('/', { cookie: 'sm_session=abc' })).headers.get('x-middleware-next')).toBe('1');
    expect(proxy(req('/', { cookie: 'other=abc' })).status).toBe(307);
  });

  it('excludes /api/health and static assets in the matcher', () => {
    const re = new RegExp(`^${config.matcher[0]}$`);
    expect(re.test('/api/health')).toBe(false);
    expect(re.test('/_next/static/x.js')).toBe(false);
    expect(re.test('/audit')).toBe(true);
  });
});

describe('safeNextPath', () => {
  it('accepts only same-origin relative paths', () => {
    expect(safeNextPath('/audit?x=1')).toBe('/audit?x=1');
    for (const bad of ['//evil.com', 'https://evil.com', '/\\evil.com', 'evil', '', undefined, 5]) {
      expect(safeNextPath(bad)).toBe('/');
    }
  });
});
