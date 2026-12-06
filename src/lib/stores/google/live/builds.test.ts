import { describe, expect, it } from 'vitest';
import { createFakeFetch } from '@/test/fake-fetch';
import apks from '../../__fixtures__/google/apks.json';
import bundles from '../../__fixtures__/google/bundles.json';
import editInsert from '../../__fixtures__/google/edit-insert.json';
import tracksList from '../../__fixtures__/google/tracks-list.json';
import { createLiveGoogleStore } from './adapter';

const PKG = 'com.acme.tickets';
const APP = `/androidpublisher/v3/applications/${PKG}`;
const EDIT = editInsert.id;

function setup(routes: Parameters<typeof createFakeFetch>[0]) {
  const ff = createFakeFetch(routes);
  const store = createLiveGoogleStore({
    credentials: { clientEmail: 'sa@example.iam.gserviceaccount.com', serviceAccountJson: '{}' },
    accountId: 'acc-g',
    fetch: ff.fetch,
    tokenProvider: async () => 'ya29.fake',
    sleep: async () => undefined,
  });
  return { ff, store };
}
const insert = { method: 'POST', path: `${APP}/edits`, reply: { json: { id: EDIT } } };
const get = (suffix: string, json: unknown) => ({ method: 'GET', path: `${APP}/edits/${EDIT}/${suffix}`, reply: { json } });
const del = { method: 'DELETE', path: `${APP}/edits/${EDIT}`, reply: { status: 204 } };

describe('LIVE listBuilds (design v2-rework §2.4)', () => {
  it('E{ bundles, apks, tracks } without a commit: artifacts of both types, tracks as readAppState', async () => {
    const { ff, store } = setup([insert, get('bundles', bundles), get('apks', apks), get('tracks', tracksList), del]);
    const inv = await store.listBuilds(PKG);
    ff.assertDone();
    expect(ff.calls.map((c) => `${c.method} ${c.path.split(`${PKG}/`)[1]}`)).toEqual([
      'POST edits',
      `GET edits/${EDIT}/bundles`,
      `GET edits/${EDIT}/apks`,
      `GET edits/${EDIT}/tracks`,
      `DELETE edits/${EDIT}`,
    ]);
    expect(inv.artifacts).toEqual([
      { versionCode: '320', type: 'bundle', sha256: bundles.bundles[0]?.sha256 },
      { versionCode: '336', type: 'bundle', sha256: bundles.bundles[1]?.sha256 },
      { versionCode: '300', type: 'apk', sha256: apks.apks[0]?.binary.sha256 },
    ]);
    expect(inv.tracks.length).toBe(tracksList.tracks.length);
    expect(inv.tracks[0]?.kind).toBeDefined();
  });

  it('empty lists → no artifacts; a missing sha256 is null', async () => {
    const { store } = setup([
      insert,
      get('bundles', { bundles: [{ versionCode: 5 }] }),
      get('apks', {}),
      get('tracks', {}),
      del,
    ]);
    expect(await store.listBuilds(PKG)).toEqual({ artifacts: [{ versionCode: '5', type: 'bundle', sha256: null }], tracks: [] });
  });

  it('an unknown package → not_found from edits.insert', async () => {
    const { store } = setup([
      { method: 'POST', path: `${APP}/edits`, reply: { status: 404, json: { error: { code: 404, message: 'Package not found', status: 'NOT_FOUND' } } } },
    ]);
    await expect(store.listBuilds(PKG)).rejects.toMatchObject({ kind: 'not_found', op: 'listBuilds' });
  });
});
