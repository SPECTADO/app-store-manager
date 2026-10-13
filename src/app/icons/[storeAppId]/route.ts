import { getActor } from '@/lib/auth/guards';
import { getIcon } from '@/lib/services/queries';

// Cached app icons (ADR-0020, security.md §14): signed-in users only, bytes from `app_icons` with their sniffed type
// (PNG, JPEG or WebP; never SVG). The URL carries ?v=<fetchedAt>, so the private browser cache may keep it.
export const dynamic = 'force-dynamic';

export async function GET(_req: Request, ctx: { params: Promise<{ storeAppId: string }> }): Promise<Response> {
  if (!(await getActor())) return new Response(null, { status: 401, headers: { 'Cache-Control': 'no-store' } });
  const icon = getIcon((await ctx.params).storeAppId);
  if (!icon) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  return new Response(new Uint8Array(icon.bytes), {
    headers: {
      'Content-Type': icon.contentType,
      'Cache-Control': 'private, max-age=604800, immutable',
      'Content-Security-Policy': "default-src 'none'",
    },
  });
}
