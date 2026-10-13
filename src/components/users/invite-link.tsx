'use client';

import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';

/** One-time invite URL in a copyable field (the server never stores it). */
export function InviteLink({ url, expiresAt }: { url: string; expiresAt?: number }) {
  return (
    <div className="space-y-1">
      <div className="flex gap-2">
        <Input readOnly value={url} aria-label="Invite link" onFocus={(e) => e.currentTarget.select()} />
        <Button
          onClick={() => {
            void navigator.clipboard?.writeText(url);
          }}
        >
          Copy
        </Button>
      </div>
      {expiresAt ? <p className="text-xs text-gray-500">Valid until {new Date(expiresAt).toISOString().slice(0, 16).replace('T', ' ')} UTC</p> : null}
    </div>
  );
}
