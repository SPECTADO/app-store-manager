import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditLog, invites, sessions, users } from '@/db/schema';
import type { AppDb } from '@/lib/db';
import { createSession, signIn, validateSession } from '@/lib/auth/session';
import { hashPassword } from '@/lib/auth/password';
import { acceptInvite } from '@/lib/auth/invites';
import { tokenId } from '@/lib/crypto/tokens';
import { insertAdmin, insertMember, insertUser } from '@/test/actors';
import { createTestDb } from '@/test/db';
import {
  changeRole,
  disableUser,
  enableUser,
  inviteSummary,
  inviteUser,
  listUsers,
  reissueInvite,
  revokeSessions,
} from './users';

vi.mock('next/headers', () => ({ cookies: vi.fn() }));

let database: AppDb;
beforeEach(() => {
  database = createTestDb();
});

const audits = () => database.select().from(auditLog).all();
const tokenOf = (url: string) => url.split('/invite/')[1] ?? '';

describe('inviteUser', () => {
  it('creates an invited user, returns the URL once and stores only the hash', async () => {
    const admin = insertAdmin(database);
    const r = await inviteUser(admin, { email: ' New@Acme.example ', name: 'New', role: 'member' });
    expect(r.inviteUrl).toMatch(/^http:\/\/localhost:3000\/invite\/[\w-]{43}$/);
    const user = database.select().from(users).where(eq(users.email, 'new@acme.example')).get();
    expect(user).toMatchObject({ status: 'invited', role: 'member', passwordHash: null });
    const invite = database.select().from(invites).get();
    expect(invite?.id).toBe(tokenId(tokenOf(r.inviteUrl)));
    expect(invite?.id).not.toBe(tokenOf(r.inviteUrl));
    expect(audits()).toMatchObject([{ action: 'user.invite', outcome: 'ok', target: 'new@acme.example', params: { role: 'member' } }]);
    expect(inviteSummary(tokenOf(r.inviteUrl))).toEqual({ email: 'new@acme.example', name: 'New', role: 'member' });
  });

  it('refuses a duplicate email and audits the refusal', async () => {
    const admin = insertAdmin(database);
    const other = insertMember(database);
    await expect(inviteUser(admin, { email: other.email, name: '', role: 'member' })).rejects.toThrow(/already exists/);
    expect(audits()).toMatchObject([{ outcome: 'error', errorKind: 'guard' }]);
  });

  it('invite accept sets the password and activates (end to end with FA)', async () => {
    const admin = insertAdmin(database);
    const r = await inviteUser(admin, { email: 'n@acme.example', name: '', role: 'member' });
    const accepted = await acceptInvite({ token: tokenOf(r.inviteUrl), password: 'correct horse battery' });
    expect(accepted.ok).toBe(true);
    expect(listUsers().find((u) => u.email === 'n@acme.example')?.status).toBe('active');
    expect(inviteSummary(tokenOf(r.inviteUrl))).toBeNull();
  });
});

describe('reissueInvite', () => {
  it('replaces the old invite, revokes sessions, audits', async () => {
    const admin = insertAdmin(database);
    const first = await inviteUser(admin, { email: 'n@acme.example', name: '', role: 'member' });
    const userId = database.select().from(users).where(eq(users.email, 'n@acme.example')).get()?.id ?? '';
    createSession(userId);
    const second = await reissueInvite(admin, userId);
    expect(inviteSummary(tokenOf(first.inviteUrl))).toBeNull();
    expect(inviteSummary(tokenOf(second.inviteUrl))).not.toBeNull();
    expect(database.select().from(sessions).all()).toHaveLength(0);
    expect(audits().map((a) => a.action)).toEqual(['user.invite', 'user.reinvite']);
  });

  it('is a password reset: the old password stops working until the new invite is accepted', async () => {
    const admin = insertAdmin(database);
    const member = insertMember(database, { passwordHash: await hashPassword('old leaked password') });
    expect(await signIn({ email: member.email, password: 'old leaked password' })).not.toBeNull();
    const r = await reissueInvite(admin, member.id);
    expect(database.select().from(users).where(eq(users.id, member.id)).get()).toMatchObject({
      status: 'invited',
      passwordHash: null,
    });
    expect(await signIn({ email: member.email, password: 'old leaked password' })).toBeNull();
    const accepted = await acceptInvite({ token: tokenOf(r.inviteUrl), password: 'a brand new passphrase' });
    expect(accepted.ok).toBe(true);
    expect(await signIn({ email: member.email, password: 'a brand new passphrase' })).not.toBeNull();
  });

  it('refuses self and disabled users', async () => {
    const admin = insertAdmin(database);
    const off = insertMember(database, { status: 'disabled' });
    await expect(reissueInvite(admin, admin.id)).rejects.toThrow(/your own/);
    await expect(reissueInvite(admin, off.id)).rejects.toThrow(/Enable/);
  });
});

describe('changeRole', () => {
  it('changes the role, revokes sessions, audits from/to', async () => {
    const admin = insertAdmin(database);
    const member = insertMember(database);
    const s = createSession(member.id);
    await changeRole(admin, member.id, 'admin');
    expect(database.select().from(users).where(eq(users.id, member.id)).get()?.role).toBe('admin');
    expect(validateSession(s.token)).toBeNull();
    expect(audits()[0]).toMatchObject({ action: 'user.role_change', params: { from: 'member', to: 'admin' } });
  });

  it('protects self and the last admin', async () => {
    const admin = insertAdmin(database);
    const other = insertAdmin(database);
    await expect(changeRole(admin, admin.id, 'member')).rejects.toThrow(/your own/);
    await changeRole(admin, other.id, 'member');
    // now `admin` is the only active admin; another admin-actor cannot demote them
    const ghost = insertAdmin(database, { status: 'disabled' });
    await expect(changeRole(ghost, admin.id, 'member')).rejects.toThrow(/last active admin/);
  });
});

describe('disable / enable', () => {
  it('disable revokes sessions and blocks validation; enable restores', async () => {
    const admin = insertAdmin(database);
    const member = insertMember(database);
    const s = createSession(member.id);
    await disableUser(admin, member.id);
    expect(validateSession(s.token)).toBeNull();
    expect(database.select().from(sessions).all()).toHaveLength(0);
    await enableUser(admin, member.id);
    expect(listUsers().find((u) => u.id === member.id)?.status).toBe('invited');
    expect(audits().map((a) => a.action)).toEqual(['user.disable', 'user.enable']);
  });

  it('enable returns a user with a password to active', async () => {
    const admin = insertAdmin(database);
    const u = insertUser(database, { status: 'disabled', passwordHash: 'x' });
    await enableUser(admin, u.id);
    expect(listUsers().find((r) => r.id === u.id)?.status).toBe('active');
  });

  it('refuses self-disable and the last admin', async () => {
    const admin = insertAdmin(database);
    await expect(disableUser(admin, admin.id)).rejects.toThrow(/your own/);
    const ghost = insertAdmin(database, { status: 'disabled' });
    await expect(disableUser(ghost, admin.id)).rejects.toThrow(/last active admin/);
    expect(audits().every((a) => a.errorKind === 'guard')).toBe(true);
  });
});

describe('revokeSessions', () => {
  it('removes sessions, audits the count, refuses self', async () => {
    const admin = insertAdmin(database);
    const member = insertMember(database);
    createSession(member.id);
    createSession(member.id);
    expect(listUsers().find((u) => u.id === member.id)?.activeSessions).toBe(2);
    expect(await revokeSessions(admin, member.id)).toBe(2);
    expect(audits()[0]).toMatchObject({ action: 'user.sessions_revoke', params: { count: 2 } });
    await expect(revokeSessions(admin, admin.id)).rejects.toThrow(/your own/);
  });
});
