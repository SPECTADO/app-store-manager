import { ChevronDown } from 'lucide-react';
import { logoutAction } from '@/app/(app)/actions';
import { Badge } from '@/components/ui/badge';
import type { Actor } from '@/lib/domain/types';

/** <details> menu: signed-in email, role, logout (plain form posting to logoutAction). */
export function UserMenu({ user }: { user: Actor }) {
  return (
    <details className="relative">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md px-2 py-1.5 text-sm text-gray-700 hover:bg-gray-100 [&::-webkit-details-marker]:hidden">
        <span className="max-w-48 truncate">{user.email}</span>
        <ChevronDown className="size-4" aria-hidden />
      </summary>
      <div className="absolute right-0 z-10 mt-1 w-56 space-y-2 rounded-md border border-gray-200 bg-white p-3 shadow-lg">
        <div className="flex items-center justify-between text-xs text-gray-500">
          <span>Signed in as</span>
          <Badge tone={user.role === 'admin' ? 'info' : 'neutral'}>{user.role}</Badge>
        </div>
        <p className="truncate text-sm text-gray-900">{user.email}</p>
        <form action={logoutAction}>
          <button
            type="submit"
            className="w-full rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium hover:bg-gray-50"
          >
            Log out
          </button>
        </form>
      </div>
    </details>
  );
}
