import { isGuardError } from '@/lib/actions/result';
import { MAX_BACKUP_BYTES, RESTORE_TOKEN } from '@/lib/backup/constants';
import { adminOrRefusal, json, sameOrigin } from '@/lib/backup/http';
import { restoreBackup } from '@/lib/backup/service';
import { log } from '@/lib/log';

// "Restore from file" (docs/design/backup.md §3): multipart `file` + `confirm`. A route handler, not a server action,
// because server-action bodies are limited to 1 MB. Answers JSON; the page reloads on success.
export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (!sameOrigin(req)) return json(403, { ok: false, message: 'Cross-origin request refused' });
  const actor = await adminOrRefusal();
  if (actor instanceof Response) return actor;
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > MAX_BACKUP_BYTES + 1024 * 1024) return json(413, { ok: false, message: 'The file is larger than 512 MB' });

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json(400, { ok: false, message: 'Send the backup file as multipart form data' });
  }
  if (form.get('confirm') !== RESTORE_TOKEN) return json(400, { ok: false, message: `Type ${RESTORE_TOKEN} to confirm` });
  const file = form.get('file');
  if (!(file instanceof File) || file.size === 0) return json(400, { ok: false, message: 'Choose a .smbak backup file' });
  if (file.size > MAX_BACKUP_BYTES) return json(413, { ok: false, message: 'The file is larger than 512 MB' });

  try {
    const { manifest } = await restoreBackup(actor, Buffer.from(await file.arrayBuffer()), {
      kind: 'upload',
      name: file.name.slice(0, 200),
    });
    return json(200, { ok: true, message: `Restored the backup of ${manifest.createdAt}` });
  } catch (e) {
    if (isGuardError(e)) return json(422, { ok: false, message: e.message });
    log.error('restore failed', { error: e });
    return json(500, { ok: false, message: 'The restore failed. Check the server log.' });
  }
}
