'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { safeNextPath } from '@/components/users/safe-next';
import { type ActionResult, errorResult, fromStoreError } from '@/lib/actions/result';
import { clientIp } from '@/lib/auth/rate-limit';
import { setSessionCookie, signIn } from '@/lib/auth/session';

const loginSchema = z.object({
  email: z.string().trim().min(1).max(320),
  password: z.string().min(1).max(1024),
  next: z.string().max(2048).optional(),
});

const GENERIC = 'Invalid email or password';

/** Public, rate-limited inside signIn. One generic error for lockout, unknown email, bad password, inactive user. */
export async function loginAction(_prev: ActionResult, formData: FormData): Promise<ActionResult> {
  try {
    const parsed = loginSchema.safeParse({
      email: formData.get('email'),
      password: formData.get('password'),
      next: formData.get('next') ?? undefined,
    });
    if (!parsed.success) return errorResult('guard', GENERIC);
    const h = await headers();
    const result = await signIn({
      email: parsed.data.email,
      password: parsed.data.password,
      ip: clientIp(h),
      userAgent: h.get('user-agent'),
    });
    if (!result) return errorResult('guard', GENERIC);
    await setSessionCookie(result.session);
    redirect(safeNextPath(parsed.data.next));
  } catch (e) {
    return fromStoreError(e);
  }
}
