import { describe, expect, it } from 'vitest';
import { isEditLockHeld, withEditLock } from '@/lib/stores/google/edit-lock';
import { type FakeRoute, createFakeFetch } from '@/test/fake-fetch';
import appNotFound from '../../__fixtures__/google/error-application-not-found.json';
import editNotFound from '../../__fixtures__/google/error-edit-not-found.json';
import inReview from '../../__fixtures__/google/error-changes-already-in-review.json';
import { createPlayClient } from './client';
import { editSession } from './edit-session';

const ACC = 'acc-1';
const PKG = 'com.acme.app';
const EDITS = `/androidpublisher/v3/applications/${PKG}/edits`;

function setup(routes: FakeRoute[]) {
  const ff = createFakeFetch(routes);
  const client = createPlayClient({
    credentials: { clientEmail: 'x@y', serviceAccountJson: '{}' },
    fetch: ff.fetch,
    tokenProvider: async () => 'tok',
    sleep: async () => undefined,
  });
  const run = <T>(fn: Parameters<typeof editSession<T>>[1], accountId = ACC) =>
    editSession({ client, accountId, pkg: PKG, op: 'test' }, fn);
  return { ff, run };
}

const insert = (id = 'e1'): FakeRoute => ({ method: 'POST', path: EDITS, reply: { json: { id, expiryTimeSeconds: '1' } } });
const del = (id = 'e1', reply: FakeRoute['reply'] = { status: 204 }): FakeRoute => ({ method: 'DELETE', path: `${EDITS}/${id}`, reply });
const lockHeld = (): FakeRoute['reply'] => () => ({ json: { held: isEditLockHeld(ACC) } });

describe('editSession (store-adapter.md §2.1 E{…})', () => {
  it('insert → reads → delete, all under the account lock; insert and commit carry no body', async () => {
    const { ff, run } = setup([
      { ...insert(), reply: () => ({ json: { id: 'e1', held: isEditLockHeld(ACC) } }) },
      { method: 'GET', path: `${EDITS}/e1/tracks`, reply: lockHeld() },
      { ...del(), reply: () => (isEditLockHeld(ACC) ? { status: 204 } : { status: 500 }) },
    ]);
    const out = await run(async (edit) => edit.get('tracks', 'tracks'));
    expect(out).toEqual({ held: true });
    expect(isEditLockHeld(ACC)).toBe(false);
    expect(ff.calls[0]?.body).toBeUndefined();
    ff.assertDone();
  });

  it('commit: POST :commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW and no delete afterwards', async () => {
    const { ff, run } = setup([
      insert(),
      { method: 'PUT', path: `${EDITS}/e1/tracks/beta`, body: { track: 'beta', releases: [] }, reply: { json: {} } },
      { method: 'POST', path: `${EDITS}/e1:validate`, reply: { json: { id: 'e1' } } },
      {
        method: 'POST',
        path: `${EDITS}/e1:commit`,
        query: (q) => q.toString() === 'changesInReviewBehavior=ERROR_IF_IN_REVIEW',
        reply: { json: { id: 'e1' } },
      },
    ]);
    await run(async (edit) => {
      await edit.put('tracks/beta', 'tracks/{track}', { track: 'beta', releases: [] });
      await edit.validate();
      await edit.commit();
    });
    ff.assertDone();
    expect(ff.calls.at(-1)?.body).toBeUndefined();
  });

  it('a thrown error inside fn still deletes the edit and releases the lock; the original error surfaces', async () => {
    const { ff, run } = setup([insert(), del()]);
    await expect(
      run(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    ff.assertDone();
    expect(isEditLockHeld(ACC)).toBe(false);
  });

  it('a failed commit (CHANGES_ALREADY_IN_REVIEW keeps the edit valid) deletes the edit', async () => {
    const { ff, run } = setup([
      insert(),
      { method: 'POST', path: `${EDITS}/e1:commit`, reply: { status: 400, json: inReview } },
      del(),
    ]);
    await expect(run((edit) => edit.commit())).rejects.toMatchObject({ kind: 'state_conflict', code: 'CHANGES_ALREADY_IN_REVIEW' });
    ff.assertDone();
  });

  it('a 404 on delete is ignored; any other delete failure never masks the result', async () => {
    const a = setup([insert(), del('e1', { status: 404, json: editNotFound })]);
    await expect(a.run(async () => 'ok')).resolves.toBe('ok');
    a.ff.assertDone();

    const b = setup([insert(), del('e1', { status: 500, json: {} })]);
    await expect(b.run(async () => 'ok')).resolves.toBe('ok');
    b.ff.assertDone();

    const c = setup([insert(), del('e1', { status: 500, json: {} })]);
    await expect(
      c.run(async () => {
        throw new Error('first');
      }),
    ).rejects.toThrow('first');
  });

  it('a failed insert (unknown package) → not_found; nothing to delete; lock released', async () => {
    const { ff, run } = setup([{ method: 'POST', path: EDITS, reply: { status: 404, json: appNotFound } }]);
    await expect(run(async () => 'never')).rejects.toMatchObject({ kind: 'not_found', code: 'applicationNotFound' });
    ff.assertDone();
    expect(isEditLockHeld(ACC)).toBe(false);
  });

  it('an insert response without an id → unknown', async () => {
    const { run } = setup([{ method: 'POST', path: EDITS, reply: { json: {} } }]);
    await expect(run(async () => 'never')).rejects.toMatchObject({ kind: 'unknown' });
  });

  it('two sessions of one account never overlap (FIFO); the second waits for the first delete', async () => {
    const { ff, run } = setup([insert('e1'), del('e1'), insert('e2'), del('e2')]);
    const order: string[] = [];
    await Promise.all([
      run(async (edit) => {
        order.push(`start ${edit.id}`);
        await new Promise((r) => setTimeout(r, 5));
        order.push(`end ${edit.id}`);
      }),
      run(async (edit) => {
        order.push(`start ${edit.id}`);
      }),
    ]);
    expect(order).toEqual(['start e1', 'end e1', 'start e2']);
    ff.assertDone();
  });

  it('a busy lock times out as transient without any request', async () => {
    const ff = createFakeFetch([]);
    const client = createPlayClient({
      credentials: { clientEmail: 'x@y', serviceAccountJson: '{}' },
      fetch: ff.fetch,
      tokenProvider: async () => 'tok',
    });
    let release: () => void = () => undefined;
    const holder = withEditLock(ACC, () => new Promise<void>((r) => (release = r)));
    await expect(
      editSession({ client, accountId: ACC, pkg: PKG, op: 'readAppState', lockTimeoutMs: 10 }, async () => 'x'),
    ).rejects.toMatchObject({ kind: 'transient', op: 'readAppState' });
    release();
    await holder;
    expect(ff.calls).toHaveLength(0);
  });
});
