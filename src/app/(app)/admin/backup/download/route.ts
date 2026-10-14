import { adminOrRefusal, NO_STORE } from '@/lib/backup/http';
import { downloadBackup } from '@/lib/backup/service';

// "Download backup" (docs/design/backup.md §3): a fresh encrypted snapshot of the whole DB, admins only, audited.
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const actor = await adminOrRefusal();
  if (actor instanceof Response) return actor;
  const backup = await downloadBackup(actor);
  const body = new Uint8Array(backup.bytes.buffer, backup.bytes.byteOffset, backup.bytes.length) as Uint8Array<ArrayBuffer>;
  return new Response(body, {
    headers: {
      ...NO_STORE,
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${backup.fileName}"`,
      'Content-Length': String(backup.bytes.length),
    },
  });
}
