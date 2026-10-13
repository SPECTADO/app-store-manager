import { ExternalLink } from 'lucide-react';
import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import type { AppleBetaGroup } from '@/lib/stores/apple/types';

/** TestFlight groups: kind, "auto-distributes all builds" badge, public link, link to the tester list. */
export function GroupsList({ productId, groups, selected }: { productId: string; groups: AppleBetaGroup[]; selected?: string }) {
  return (
    <Card>
      <Table>
        <THead>
          <Tr>
            <Th>Group</Th>
            <Th>Kind</Th>
            <Th>Public link</Th>
            <Th>Testers</Th>
          </Tr>
        </THead>
        <TBody>
          {groups.map((g) => (
            <Tr key={g.id} className={g.id === selected ? 'bg-blue-50' : undefined}>
              <Td>
                {g.name}
                {g.hasAccessToAllBuilds ? (
                  <Badge className="ml-2" title="Builds are distributed automatically: add and remove are disabled">
                    auto-distributes all builds
                  </Badge>
                ) : null}
              </Td>
              <Td>{g.isInternal ? 'Internal' : 'External'}</Td>
              <Td>
                {g.publicLinkEnabled && g.publicLink ? (
                  <a href={g.publicLink} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-blue-700 hover:underline">
                    Open <ExternalLink className="size-3" aria-hidden />
                  </a>
                ) : (
                  <span className="text-gray-400">-</span>
                )}
              </Td>
              <Td>
                <Link href={`/products/${productId}/apple?group=${encodeURIComponent(g.id)}`} className="text-blue-700 hover:underline">
                  Show testers
                </Link>
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </Card>
  );
}
