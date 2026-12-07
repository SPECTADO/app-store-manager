import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import type { DashboardRow } from '@/lib/domain/dashboard';
import { StoreCell } from './store-cell';

/** Cached store icon (Apple preferred, ADR-0020); a blank tile keeps names aligned when there is none. */
function ProductIcon({ src }: { src: string | null }) {
  const box = 'size-8 shrink-0 rounded-lg border border-gray-200';
  // a plain <img>: next/image would fetch the cookie-protected /icons route server-side without the session
  // eslint-disable-next-line @next/next/no-img-element
  return src ? <img src={src} alt="" width={32} height={32} className={`${box} object-cover`} /> : <div className={`${box} bg-gray-100`} aria-hidden />;
}

/** One card per product with a compact Apple and Google section (screens.md §7.3). Rows arrive filtered and sorted. */
export function DashboardCards({ rows, now }: { rows: DashboardRow[]; now: number }) {
  return (
    <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 2xl:grid-cols-3" aria-label="Products">
      {rows.map((r) => (
        <li key={r.productId}>
          <Card className="flex h-full flex-col" data-product={r.productId}>
            <div className="flex items-center gap-2 border-b border-gray-100 px-3 py-2">
              <ProductIcon src={r.iconUrl} />
              <Link href={`/products/${r.productId}`} className="min-w-0 flex-1 truncate font-medium text-blue-700 hover:underline">
                {r.name}
              </Link>
              {r.attention > 0 ? <Badge tone="warning">{r.attention} need attention</Badge> : null}
            </div>
            <div className="grid flex-1 grid-cols-1 divide-y divide-gray-100 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
              <StoreCell label="Apple" cell={r.apple} productId={r.productId} now={now} />
              <StoreCell label="Google" cell={r.google} productId={r.productId} now={now} />
            </div>
          </Card>
        </li>
      ))}
    </ul>
  );
}
