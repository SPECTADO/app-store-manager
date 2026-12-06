import { ExternalLink } from 'lucide-react';
import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { ChannelStateBadge } from '@/components/ui/channel-state-badge';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import type { ChannelRow, ChannelSlot } from '@/lib/domain/types';

const KIND: Record<ChannelRow['kind'], string> = {
  production: 'App Store',
  testflight_internal: 'Internal',
  testflight_external: 'External',
  play_internal: 'Internal',
  play_closed: 'Closed',
  play_open: 'Open',
};

function SlotText({ slot }: { slot: ChannelSlot | null }) {
  if (!slot) return <span className="text-gray-400">-</span>;
  const label = [slot.version, slot.build ? `(${slot.build})` : null].filter(Boolean).join(' ');
  return (
    <span>
      {label || '-'}
      {slot.hint ? <span className="block text-xs text-gray-500">{slot.hint}</span> : null}
    </span>
  );
}

/** The Apple channels of the last snapshot: production and every TestFlight group, linked to their detail page. */
export function ChannelList({ productId, rows }: { productId: string; rows: ChannelRow[] }) {
  return (
    <Card>
      <Table>
        <THead>
          <Tr>
            <Th>Channel</Th>
            <Th>Kind</Th>
            <Th>State</Th>
            <Th>Current</Th>
            <Th>Next</Th>
            <Th>Public link</Th>
          </Tr>
        </THead>
        <TBody>
          {rows.map((r) => {
            const href =
              r.kind === 'production'
                ? `/products/${productId}/production/apple`
                : `/products/${productId}/channels/apple/${encodeURIComponent(r.groupId ?? '')}`;
            return (
              <Tr key={r.key}>
                <Td>
                  <Link href={href} className="font-medium text-blue-700 hover:underline">
                    {r.name}
                  </Link>
                  {r.allBuilds ? (
                    <Badge className="ml-2" title="Builds are distributed automatically: send and remove are disabled">
                      all builds
                    </Badge>
                  ) : null}
                </Td>
                <Td>{KIND[r.kind]}</Td>
                <Td>
                  <ChannelStateBadge state={r.state} quiet={r.current?.quiet} title={r.current?.hint} />
                </Td>
                <Td>
                  <SlotText slot={r.current} />
                </Td>
                <Td>
                  <SlotText slot={r.next} />
                </Td>
                <Td>
                  {r.publicLink ? (
                    <a
                      href={r.publicLink}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex items-center gap-1 text-blue-700 hover:underline"
                    >
                      Open <ExternalLink className="size-3" aria-hidden />
                    </a>
                  ) : (
                    <span className="text-gray-400">-</span>
                  )}
                </Td>
              </Tr>
            );
          })}
        </TBody>
      </Table>
    </Card>
  );
}
