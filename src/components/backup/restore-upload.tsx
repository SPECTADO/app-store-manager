'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { MAX_BACKUP_BYTES, RESTORE_TOKEN } from '@/lib/backup/constants';

/**
 * "Restore from file": posts multipart to the restore route handler (server actions cap bodies at 1 MB). The typed
 * token is a convenience; the route checks it again.
 */
export function RestoreUpload() {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tooBig = file !== null && file.size > MAX_BACKUP_BYTES;

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!file) return;
    setBusy(true);
    setError(null);
    const body = new FormData();
    body.set('file', file);
    body.set('confirm', typed);
    try {
      const res = await fetch('/admin/backup/restore', { method: 'POST', body });
      const out = (await res.json().catch(() => null)) as { ok: boolean; message: string } | null;
      if (res.ok && out?.ok) {
        // Sessions now come from the backup: the page guard sends to /login when ours is gone.
        router.replace('/admin/backup?restored=1');
        router.refresh();
        return;
      }
      setError(out?.message ?? (res.status === 401 ? 'Sign in again' : `Restore failed (HTTP ${res.status})`));
    } catch {
      setError('The server could not be reached');
    }
    setBusy(false);
  }

  return (
    <form onSubmit={submit} className="max-w-xl space-y-3">
      <Field htmlFor="restore-file" label="Backup file (.smbak)">
        <Input id="restore-file" type="file" accept=".smbak" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </Field>
      <Field htmlFor="restore-confirm" label={`Type ${RESTORE_TOKEN} to confirm`}>
        <Input id="restore-confirm" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
      </Field>
      {tooBig ? <Alert tone="danger">The file is larger than 512 MB.</Alert> : null}
      <Button type="submit" variant="danger" disabled={!file || tooBig || typed !== RESTORE_TOKEN || busy} aria-busy={busy}>
        {busy ? 'Restoring…' : 'Restore from file'}
      </Button>
      {error ? <Alert tone="danger">{error}</Alert> : null}
    </form>
  );
}
