import { Badge } from '@/components/ui/badge';

/** Shown only while STORE_MODE=mock, so nobody mistakes the demo data for a real store. */
export function ModeBadge({ mode }: { mode: 'mock' | 'live' }) {
  if (mode !== 'mock') return null;
  return (
    <Badge tone="warning" title="Store calls go to the in-memory mock stores">
      STORE_MODE=mock
    </Badge>
  );
}
