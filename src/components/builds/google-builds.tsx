import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import type { PlayBuildRow } from '@/lib/domain/build-usage';

export const PLAY_BUILDS_NOTE = 'The Play API has no upload date and cannot expire or deactivate an artifact.';

/** Play builds, read-only (design v2-rework §4.7): versionCode, AAB / APK, label, tracks. */
export function GoogleBuilds({ rows }: { rows: PlayBuildRow[] }) {
  return (
    <div className="space-y-2">
      <Card>
        <Table>
          <THead>
            <Tr>
              <Th>Version code</Th>
              <Th>Type</Th>
              <Th>Label</Th>
              <Th>Tracks</Th>
            </Tr>
          </THead>
          <TBody>
            {rows.map((r) => (
              <Tr key={`${r.type}-${r.versionCode}`}>
                <Td className="font-mono">{r.versionCode}</Td>
                <Td>
                  <Badge>{r.type === 'bundle' ? 'AAB' : 'APK'}</Badge>
                </Td>
                <Td>{r.label}</Td>
                <Td>
                  {r.tracks.length === 0 ? (
                    <span className="text-gray-500">{r.where}</span>
                  ) : (
                    <ul className="space-y-0.5 text-xs">
                      {r.tracks.map((t) => (
                        <li key={`${t.track}-${t.status}`}>{`${t.track} (${t.status})`}</li>
                      ))}
                    </ul>
                  )}
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>
      <p className="text-xs text-gray-500">{PLAY_BUILDS_NOTE}</p>
    </div>
  );
}
