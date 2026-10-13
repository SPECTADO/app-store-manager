import { type NextRequest, NextResponse } from 'next/server';
import { safeNextPath } from '@/components/users/safe-next';

/**
 * Optimistic auth gate (security.md §4 layer 1): cookie presence only, no DB access, no headers. The real check
 * is the DAL (requireUser/requireAdmin) in every page, layout and action.
 * The cookie name rule mirrors auth/session.ts (kept inline so the proxy imports neither the DB nor env()).
 */
const cookieName = () => ((process.env.BASE_URL ?? '').startsWith('https://') ? '__Host-sm_session' : 'sm_session');

const isPublic = (path: string) => path === '/login' || path === '/invite' || path.startsWith('/invite/');

export function proxy(request: NextRequest): NextResponse {
  const { pathname, search } = request.nextUrl;
  if (isPublic(pathname)) return NextResponse.next();
  if (request.cookies.get(cookieName())?.value) return NextResponse.next();
  if (request.method === 'GET' || request.method === 'HEAD') {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.search = '';
    const next = safeNextPath(pathname + search);
    if (next !== '/') url.searchParams.set('next', next);
    return NextResponse.redirect(url);
  }
  return new NextResponse(null, { status: 401 });
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|api/health).*)'],
};
