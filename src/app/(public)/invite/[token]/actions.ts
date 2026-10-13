'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { type ActionResult, errorResult, fromStoreError, fromZod } from '@/lib/actions/result';
import { acceptInvite } from '@/lib/auth/invites';
import { checkInviteAllowed, clientIp } from '@/lib/auth/rate-limit';
import { setSessionCookie } from '@/lib/auth/session';

const schema = z
  .object({
    token: z.string().min(1).max(200),
    password: z.string().min(1).max(1024),
    confirm: z.string().max(1024),
  })
  .refine((v) => v.password === v.confirm, { path: ['confirm'], message: 'Passwords do not match' });

/** Public (the token is the credential), rate-limited per IP. Length rules are enforced by acceptInvite. */
export async function acceptInviteAction(_prev: ActionResult, formData: FormData): Promise<ActionResult> {
  try {
    const parsed = schema.safeParse({
      token: formData.get('token'),
      password: formData.get('password'),
      confirm: formData.get('confirm'),
    });
    if (!parsed.success) return fromZod(parsed.error);
    const h = await headers();
    const ip = clientIp(h);
    if (!checkInviteAllowed(ip)) return errorResult('guard', 'Too many attempts. Try again later');
    const result = await acceptInvite({
      token: parsed.data.token,
      password: parsed.data.password,
      ip,
      userAgent: h.get('user-agent'),
    });
    if (!result.ok) {
      return errorResult('guard', result.message, result.reason === 'weak_password' ? { fieldErrors: { password: [result.message] } } : {});
    }
    await setSessionCookie(result.session);
    redirect('/');
  } catch (e) {
    return fromStoreError(e);
  }
}
