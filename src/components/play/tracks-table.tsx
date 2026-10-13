import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import { classifyTrack, releaseLabel, trackSummaries } from '@/lib/domain/classify-google';
import { joinReleases, playRawState } from '@/lib/domain/release-stage';
import type { GoogleSnapshotState } from '@/lib/domain/types';

const KIND_LABEL = {
  production: 'Production',
  open: 'Open testing',
  closed: 'Closed testing',
  internal: 'Internal testing',
  form_factor: 'Form factor',
} as const;

/** Play tracks (screens.md §3): kind, releases (label, versionCodes, status, fraction, lifecycle). Form-factor tracks are greyed. */
export function TracksTable({ productId, google, selected }: { productId: string; google: GoogleSnapshotState; selected?: string }) {
  return (
    <Card>
      <Table>
        <THead>
          <Tr>
            <Th>Track</Th>
            <Th>Kind</Th>
            <Th>Releases</Th>
            <Th>Testers</Th>
          </Tr>
        </THead>
        <TBody>
          {google.tracks.map((t) => {
            const { kind } = classifyTrack(t.track);
            const managed = kind !== 'form_factor';
            const joined = joinReleases(t.releases, trackSummaries(google.summaries, t.track));
            return (
              <Tr key={t.track} className={!managed ? 'text-gray-400' : t.track === selected ? 'bg-blue-50' : undefined}>
                <Td className="font-mono">{t.track}</Td>
                <Td>
                  {KIND_LABEL[kind]}
                  {!managed ? <span className="ml-1 text-xs">(not managed)</span> : null}
                </Td>
                <Td>
                  {joined.length === 0 ? (
                    <span className="text-gray-400">no releases</span>
                  ) : (
                    <ul className="space-y-1">
                      {joined.map((j, i) => (
                        <li key={`${j.maxVersionCode}-${i}`} className="text-sm">
                          <span className="font-medium">{releaseLabel(j, google.versionLabels)}</span>
                          <span className="ml-2 text-xs text-gray-500">codes {j.versionCodes.join(', ')}</span>
                          <Badge className="ml-2" title="release status / lifecycle state">
                            {playRawState(j)}
                          </Badge>
                          {j.release?.userFraction != null ? (
                            <span className="ml-2 text-xs">{Math.round(j.release.userFraction * 1000) / 10} %</span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </Td>
                <Td>
                  {managed && kind !== 'production' ? (
                    <Link href={`/products/${productId}/google?testers=${encodeURIComponent(t.track)}`} className="text-blue-700 hover:underline">
                      Show tester groups
                    </Link>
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
