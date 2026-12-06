import Link from 'next/link';
import { Card } from '@/components/ui/card';
import { ChannelStateBadge } from '@/components/ui/channel-state-badge';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import type { PlayChannelListView } from '@/lib/services/play-tracks';

/** Play channels (design v2-rework §4.6): one row per testing channel of the snapshot, linking to its page. */
export function TracksTable({ productId, view }: { productId: string; view: PlayChannelListView }) {
  return (
    <Card>
      <Table>
        <THead>
          <Tr>
            <Th>Channel</Th>
            <Th>State</Th>
            <Th>Current</Th>
            <Th>Next</Th>
            <Th>Join link</Th>
          </Tr>
        </THead>
        <TBody>
          {view.channels.map((c) => {
            const track = c.track ?? '';
            return (
              <Tr key={c.key}>
                <Td>
                  <Link href={`/products/${productId}/channels/google/${encodeURIComponent(track)}`} className="text-blue-700 hover:underline">
                    {c.name}
                  </Link>
                  <span className="ml-2 font-mono text-xs text-gray-500">{track}</span>
                </Td>
                <Td>
                  <ChannelStateBadge state={c.state} />
                </Td>
                <Td>{c.current ? `${c.current.version ?? 'versionCode'} (${c.current.build ?? '-'})` : <span className="text-gray-400">nothing</span>}</Td>
                <Td>
                  {c.next ? (
                    <span>
                      {c.next.version ?? 'versionCode'} ({c.next.build ?? '-'}) <ChannelStateBadge state={c.next.state} title={c.next.rawState} />
                    </span>
                  ) : (
                    <span className="text-gray-400">-</span>
                  )}
                </Td>
                <Td>{view.links[track] ? 'Stored' : <span className="text-gray-400">-</span>}</Td>
              </Tr>
            );
          })}
        </TBody>
      </Table>
    </Card>
  );
}
