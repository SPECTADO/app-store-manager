import { describe, expect, it } from 'vitest';
import { isEditLockHeld } from '@/lib/stores/google/edit-lock';
import { type FakeReply, type FakeRoute, type RecordedRequest, createFakeFetch } from '@/test/fake-fetch';
import aborted from '../../__fixtures__/google/error-aborted.json';
import appNotFound from '../../__fixtures__/google/error-application-not-found.json';
import inReview from '../../__fixtures__/google/error-changes-already-in-review.json';
import editNotFound from '../../__fixtures__/google/error-edit-not-found.json';
import forbidden from '../../__fixtures__/google/error-forbidden.json';
import invalidArgument from '../../__fixtures__/google/error-invalid-argument.json';
import apks from '../../__fixtures__/google/apks.json';
import bundles from '../../__fixtures__/google/bundles.json';
import details from '../../__fixtures__/google/details.json';
import editInsert from '../../__fixtures__/google/edit-insert.json';
import listings from '../../__fixtures__/google/listings.json';
import betaNotApproved from '../../__fixtures__/google/releases-beta-not-approved.json';
import releasesProduction from '../../__fixtures__/google/releases-production.json';
import testersAlpha from '../../__fixtures__/google/testers-alpha.json';
import trackHalted from '../../__fixtures__/google/track-production-halted.json';
import trackProduction from '../../__fixtures__/google/track-production.json';
import tracksList from '../../__fixtures__/google/tracks-list.json';
import { createLiveGoogleStore } from './adapter';

const ACC = 'acc-g';
const PKG = 'com.acme.tickets';
const APP = `/androidpublisher/v3/applications/${PKG}`;
const EDIT = editInsert.id;
const COMMIT_QUERY = 'changesInReviewBehavior=ERROR_IF_IN_REVIEW';

function setup(routes: FakeRoute[], opts: { ordered?: boolean } = {}) {
  const ff = createFakeFetch(routes, opts);
  const store = createLiveGoogleStore({
    credentials: { clientEmail: 'sa@example.iam.gserviceaccount.com', serviceAccountJson: '{}' },
    accountId: ACC,
    fetch: ff.fetch,
    tokenProvider: async () => 'ya29.fake',
    sleep: async () => undefined,
  });
  return { ff, store };
}

const held = (reply: FakeReply): ((req: RecordedRequest) => FakeReply) => () => {
  if (!isEditLockHeld(ACC)) throw new Error('edit-scoped call outside the lock');
  return reply;
};
const free = (reply: FakeReply): ((req: RecordedRequest) => FakeReply) => () => {
  if (isEditLockHeld(ACC)) throw new Error('releases.list must run outside the lock');
  return reply;
};

const r = {
  insert: (id = EDIT): FakeRoute => ({ method: 'POST', path: `${APP}/edits`, reply: held({ json: { id, expiryTimeSeconds: '1' } }) }),
  get: (suffix: string, json: unknown, id = EDIT): FakeRoute => ({ method: 'GET', path: `${APP}/edits/${id}/${suffix}`, reply: held({ json }) }),
  /** edits.tracks.list holding one track (promote reads the whole list) */
  list: (track: unknown, id = EDIT, others: unknown[] = []): FakeRoute => r.get('tracks', { tracks: [track, ...others] }, id),
  put: (track: string, body: unknown, id = EDIT): FakeRoute => ({
    method: 'PUT',
    path: `${APP}/edits/${id}/tracks/${track}`,
    body,
    reply: held({ json: body }),
  }),
  validate: (id = EDIT): FakeRoute => ({ method: 'POST', path: `${APP}/edits/${id}:validate`, reply: held({ json: { id } }) }),
  commit: (id = EDIT, reply: FakeReply = { json: { id } }): FakeRoute => ({
    method: 'POST',
    path: `${APP}/edits/${id}:commit`,
    query: (q) => q.toString() === COMMIT_QUERY,
    reply: held(reply),
  }),
  del: (id = EDIT): FakeRoute => ({ method: 'DELETE', path: `${APP}/edits/${id}`, reply: held({ status: 204 }) }),
  releases: (track: string, json: unknown, inLock = false): FakeRoute => ({
    method: 'GET',
    path: `${APP}/tracks/${track}/releases`,
    reply: inLock ? held({ json }) : free({ json }),
  }),
};

const methods = (calls: RecordedRequest[]) => calls.map((c) => `${c.method} ${c.path.replace('/androidpublisher/v3/', '')}`);
const noPatch = (calls: RecordedRequest[]) => expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);

describe('LIVE GoogleStore (store-adapter.md §2.1)', () => {
  describe('testConnection / verifyPackage', () => {
    it('testConnection fetches an access token only', async () => {
      const { ff, store } = setup([]);
      await expect(store.testConnection()).resolves.toBeUndefined();
      expect(ff.calls).toHaveLength(0);
    });

    it('verifyPackage: POST edits → DELETE edit', async () => {
      const { ff, store } = setup([r.insert(), r.del()]);
      await store.verifyPackage(PKG);
      ff.assertDone();
      expect(methods(ff.calls)).toEqual([`POST applications/${PKG}/edits`, `DELETE applications/${PKG}/edits/${EDIT}`]);
    });

    it('verifyPackage of an unknown package → not_found (404 applicationNotFound on insert)', async () => {
      const { ff, store } = setup([{ method: 'POST', path: `${APP}/edits`, reply: { status: 404, json: appNotFound } }]);
      await expect(store.verifyPackage(PKG)).rejects.toMatchObject({ kind: 'not_found', op: 'verifyPackage' });
      ff.assertDone();
    });

    it('verifyPackage without permission → permission', async () => {
      const { store } = setup([{ method: 'POST', path: `${APP}/edits`, reply: { status: 403, json: forbidden } }]);
      await expect(store.verifyPackage(PKG)).rejects.toMatchObject({ kind: 'permission', code: 'forbidden' });
    });
  });

  describe('readAppState (sync.md §3.2)', () => {
    it('edit trio under the lock, then releases.list outside it for production / open / closed tracks only', async () => {
      const { ff, store } = setup(
        [
          r.insert(),
          r.get('tracks', tracksList),
          r.del(),
          r.releases('production', releasesProduction),
          r.releases('beta', { releases: [] }),
          r.releases('alpha', {}),
          r.releases('partners', { releases: [] }),
        ],
        { ordered: false },
      );
      const state = await store.readAppState(PKG);
      ff.assertDone();
      noPatch(ff.calls);
      expect(methods(ff.calls).slice(0, 3)).toEqual([
        `POST applications/${PKG}/edits`,
        `GET applications/${PKG}/edits/${EDIT}/tracks`,
        `DELETE applications/${PKG}/edits/${EDIT}`,
      ]);
      expect(state.packageName).toBe(PKG);
      expect(state.tracks.map((t) => [t.track, t.kind])).toEqual([
        ['production', 'production'],
        ['beta', 'open'],
        ['qa', 'internal'],
        ['alpha', 'closed'],
        ['partners', 'closed'],
        ['wear:production', 'form_factor'],
      ]);
      expect(state.tracks[0]?.releases).toEqual([
        { name: '3.2.0', versionCodes: ['320'], status: 'completed', userFraction: null, releaseNotes: [{ language: 'en-US', text: 'Faster checkout' }] },
        {
          name: '3.3.0',
          versionCodes: ['330'],
          status: 'inProgress',
          userFraction: 0.2,
          releaseNotes: [{ language: 'en-US', text: 'Seat maps' }],
          countryTargeting: { countries: ['CZ'], includeRestOfWorld: true },
        },
      ]);
      expect(state.tracks[5]?.releases[0]).toMatchObject({ name: null, versionCodes: ['2000320'] });
      expect(Object.keys(state.summaries)).toEqual(['production', 'beta', 'alpha', 'partners']);
      expect(state.summaries.production).toEqual([
        { releaseName: '3.2.0', track: 'production', versionCodes: ['320'], lifecycle: 'PUBLISHED' },
        { releaseName: '3.3.0', track: 'production', versionCodes: ['330'], lifecycle: 'PUBLISHED' },
      ]);
      expect(state.summaries.alpha).toEqual([]);
    });

    it('runs at most 3 releases.list calls in parallel', async () => {
      const many = { tracks: ['production', 'beta', 'a1', 'a2', 'a3', 'a4'].map((track) => ({ track })) };
      let inFlight = 0;
      let peak = 0;
      const slow: FakeRoute['reply'] = async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((res) => setTimeout(res, 5));
        inFlight -= 1;
        return { json: { releases: [] } };
      };
      const { ff, store } = setup(
        [
          r.insert(),
          r.get('tracks', many),
          r.del(),
          { method: 'GET', path: /\/tracks\/[^/]+\/releases$/, reply: slow, times: 6 },
        ],
        { ordered: false },
      );
      const state = await store.readAppState(PKG);
      ff.assertDone();
      expect(peak).toBe(3);
      expect(Object.keys(state.summaries)).toHaveLength(6);
    });

    it('a failed releases.list is stored per track as { error }; the read still succeeds', async () => {
      const { ff, store } = setup(
        [
          r.insert(),
          r.get('tracks', { tracks: [{ track: 'production' }, { track: 'beta' }] }),
          r.del(),
          { method: 'GET', path: `${APP}/tracks/production/releases`, reply: { status: 403, json: forbidden } },
          r.releases('beta', betaNotApproved),
        ],
        { ordered: false },
      );
      const state = await store.readAppState(PKG);
      ff.assertDone();
      expect(state.summaries.production).toMatchObject({ error: { kind: 'permission', store: 'google', op: 'readAppState' } });
      expect(state.summaries.beta).toEqual([{ releaseName: '2.0.0', track: 'beta', versionCodes: ['200'], lifecycle: 'NOT_APPROVED' }]);
    });

    it('a failure inside the edit deletes it and surfaces the error', async () => {
      const { ff, store } = setup([
        r.insert(),
        { method: 'GET', path: `${APP}/edits/${EDIT}/tracks`, reply: { status: 404, json: editNotFound } },
        r.del(),
      ]);
      await expect(store.readAppState(PKG)).rejects.toMatchObject({ kind: 'edit_invalid' });
      ff.assertDone();
      expect(isEditLockHeld(ACC)).toBe(false);
    });

    it('an unexpected response shape → unknown', async () => {
      const { store } = setup([r.insert(), r.get('tracks', { tracks: 'nope' }), r.del()]);
      await expect(store.readAppState(PKG)).rejects.toMatchObject({ kind: 'unknown', op: 'readAppState' });
    });
  });

  describe('getReleaseContext / getTrackTesters', () => {
    it('E{ tracks, bundles, apks, listings, details } then releases.list for production', async () => {
      const { ff, store } = setup([
        r.insert(),
        r.get('tracks', tracksList),
        r.get('bundles', bundles),
        r.get('apks', apks),
        r.get('listings', listings),
        r.get('details', details),
        r.del(),
        r.releases('production', releasesProduction),
      ]);
      const rc = await store.getReleaseContext(PKG);
      ff.assertDone();
      expect(rc.bundles).toEqual([
        { versionCode: '320', sha256: bundles.bundles[0]?.sha256 },
        { versionCode: '336', sha256: bundles.bundles[1]?.sha256 },
      ]);
      expect(rc.apks).toEqual([{ versionCode: '300', sha256: apks.apks[0]?.binary.sha256 }]);
      expect(rc.languages).toEqual(['en-US', 'cs-CZ']);
      expect(rc.defaultLanguage).toBe('en-US');
      expect(rc.tracks).toHaveLength(6);
      expect(rc.productionSummaries.map((s) => s.lifecycle)).toEqual(['PUBLISHED', 'PUBLISHED']);
    });

    it('getTrackTesters: E{ GET testers/{track} }', async () => {
      const { ff, store } = setup([r.insert(), r.get('testers/alpha', testersAlpha), r.del()]);
      expect(await store.getTrackTesters(PKG, 'alpha')).toEqual({ googleGroups: ['acme-closed@googlegroups.com'] });
      ff.assertDone();
    });

    it('getTrackTesters with no groups → []', async () => {
      const { store } = setup([r.insert(), r.get('testers/beta', {}), r.del()]);
      expect(await store.getTrackTesters(PKG, 'beta')).toEqual({ googleGroups: [] });
    });
  });

  describe('promote', () => {
    const stagedBody = {
      track: 'production',
      releases: [
        { name: '3.2.0', versionCodes: ['320'], status: 'completed', releaseNotes: [{ language: 'en-US', text: 'Faster checkout' }] },
        {
          versionCodes: ['336'],
          status: 'inProgress',
          userFraction: 0.1,
          releaseNotes: [
            { language: 'en-US', text: 'New seats' },
            { language: 'cs-CZ', text: 'New seats' },
          ],
        },
      ],
    };

    it('insert → GET tracks → GET listings → releases.list → PUT → :validate → :commit(ERROR_IF_IN_REVIEW); no delete', async () => {
      const { ff, store } = setup([
        r.insert(),
        r.list(trackProduction),
        r.get('listings', listings),
        r.releases('production', releasesProduction, true),
        r.put('production', stagedBody),
        r.validate(),
        r.commit(),
      ]);
      const result = await store.promote(PKG, {
        track: 'production',
        versionCode: '336',
        status: 'inProgress',
        userFraction: 0.1,
        notes: 'New seats',
        expectSuperseded: ['330'],
      });
      ff.assertDone();
      noPatch(ff.calls);
      expect(methods(ff.calls)).toEqual([
        `POST applications/${PKG}/edits`,
        `GET applications/${PKG}/edits/${EDIT}/tracks`,
        `GET applications/${PKG}/edits/${EDIT}/listings`,
        `GET applications/${PKG}/tracks/production/releases`,
        `PUT applications/${PKG}/edits/${EDIT}/tracks/production`,
        `POST applications/${PKG}/edits/${EDIT}:validate`,
        `POST applications/${PKG}/edits/${EDIT}:commit`,
      ]);
      expect(result.editId).toBe(EDIT);
      expect(result.superseded.map((x) => x.versionCodes)).toEqual([['330']]);
      expect(result.retired).toEqual([]);
      expect(result.sent.map((x) => [x.versionCodes[0], x.status])).toEqual([
        ['320', 'completed'],
        ['336', 'inProgress'],
      ]);
      expect(isEditLockHeld(ACC)).toBe(false);
    });

    it('full start without notes: no listings call; [new completed] only, the live release is retired', async () => {
      const { ff, store } = setup([
        r.insert(),
        r.list({ track: 'production', releases: [{ name: '3.2.0', versionCodes: ['320'], status: 'completed' }] }),
        r.releases('production', releasesProduction, true),
        r.put('production', { track: 'production', releases: [{ versionCodes: ['336'], status: 'completed' }] }),
        r.validate(),
        r.commit(),
      ]);
      const result = await store.promote(PKG, { track: 'production', versionCode: '336', status: 'completed', expectSuperseded: [] });
      ff.assertDone();
      expect(result.retired.map((x) => x.versionCodes)).toEqual([['320']]);
    });

    it('a NOT_APPROVED release (known only from releases.list) is superseded, the completed fallback kept', async () => {
      const current = {
        track: 'production',
        releases: [
          { versionCodes: ['198'], status: 'completed' },
          { versionCodes: ['200'], status: 'completed' },
        ],
      };
      const rejected = { releases: [{ track: 'production', activeArtifacts: [{ versionCode: 200 }], releaseLifecycleState: 'RELEASE_LIFECYCLE_STATE_NOT_APPROVED' }] };
      const { ff, store } = setup([
        r.insert(),
        r.list(current),
        r.releases('production', rejected, true),
        r.put('production', {
          track: 'production',
          releases: [
            { versionCodes: ['198'], status: 'completed' },
            { versionCodes: ['201'], status: 'inProgress', userFraction: 0.05 },
          ],
        }),
        r.validate(),
        r.commit(),
      ]);
      const result = await store.promote(PKG, {
        track: 'production',
        versionCode: '201',
        status: 'inProgress',
        userFraction: 0.05,
        expectSuperseded: ['200'],
      });
      ff.assertDone();
      expect(result.superseded.map((x) => x.versionCodes)).toEqual([['200']]);
    });

    it('omitted notes and name are reused from the build on another track (all locales), as the mock does', async () => {
      const qa = {
        track: 'qa',
        releases: [
          {
            name: '3.4.0',
            versionCodes: ['336'],
            status: 'completed',
            releaseNotes: [
              { language: 'en-US', text: 'Seat maps' },
              { language: 'cs-CZ', text: 'Mapy sedadel' },
            ],
          },
        ],
      };
      const { ff, store } = setup([
        r.insert(),
        r.list({ track: 'production', releases: [{ name: '3.2.0', versionCodes: ['320'], status: 'completed' }] }, EDIT, [qa]),
        r.releases('production', {}, true),
        r.put('production', {
          track: 'production',
          releases: [
            { name: '3.2.0', versionCodes: ['320'], status: 'completed' },
            { name: '3.4.0', versionCodes: ['336'], status: 'inProgress', userFraction: 0.05, releaseNotes: qa.releases[0]?.releaseNotes },
          ],
        }),
        r.validate(),
        r.commit(),
      ]);
      await store.promote(PKG, { track: 'production', versionCode: '336', status: 'inProgress', userFraction: 0.05, expectSuperseded: [] });
      ff.assertDone();
      expect(ff.calls.some((c) => c.path.endsWith('/listings'))).toBe(false);
    });

    it('a track missing from the list is read directly (an unknown track still fails as not_found)', async () => {
      const { ff, store } = setup([
        r.insert(),
        r.get('tracks', { tracks: [] }),
        { method: 'GET', path: `${APP}/edits/${EDIT}/tracks/nope`, reply: { status: 404, json: { error: { code: 404, message: 'Track not found: nope.', status: 'NOT_FOUND' } } } },
        r.del(),
      ]);
      await expect(store.promote(PKG, { track: 'nope', versionCode: '336', status: 'completed', expectSuperseded: [] })).rejects.toMatchObject({
        kind: 'not_found',
      });
      ff.assertDone();
    });

    it('internal track (qa): no releases.list; draft keeps the existing releases and reuses their notes', async () => {
      const current = {
        track: 'qa',
        releases: [{ name: '3.4.0', versionCodes: ['335'], status: 'completed', releaseNotes: [{ language: 'en-US', text: 'QA' }] }],
      };
      const { ff, store } = setup([
        r.insert(),
        r.list(current),
        r.put('qa', {
          track: 'qa',
          releases: [
            { name: '3.4.0', versionCodes: ['335'], status: 'completed', releaseNotes: [{ language: 'en-US', text: 'QA' }] },
            { name: 'hotfix', versionCodes: ['336'], status: 'draft' },
          ],
        }),
        r.validate(),
        r.commit(),
      ]);
      await store.promote(PKG, { track: 'qa', versionCode: '336', status: 'draft', releaseName: 'hotfix', expectSuperseded: [] });
      expect(() => ff.assertDone()).not.toThrow();
    });

    it('expectSuperseded mismatch → state_conflict before any write; the edit is deleted', async () => {
      const { ff, store } = setup([
        r.insert(),
        r.list(trackProduction),
        r.releases('production', releasesProduction, true),
        r.del(),
      ]);
      await expect(
        store.promote(PKG, { track: 'production', versionCode: '336', status: 'inProgress', userFraction: 0.1, expectSuperseded: [] }),
      ).rejects.toMatchObject({ kind: 'state_conflict', message: 'Track changed since you confirmed: review again' });
      ff.assertDone();
      expect(ff.calls.some((c) => c.method === 'PUT')).toBe(false);
    });

    it('a failed releases.list on production leaves NOT_APPROVED unknown; the guard refuses the confirmed plan, no PUT', async () => {
      const current = {
        track: 'production',
        releases: [
          { versionCodes: ['198'], status: 'completed' },
          { versionCodes: ['200'], status: 'completed' },
        ],
      };
      const { ff, store } = setup([
        r.insert(),
        r.list(current),
        { method: 'GET', path: `${APP}/tracks/production/releases`, reply: { status: 503, json: {} }, times: 3 },
        r.del(),
      ]);
      // the user confirmed dropping the rejected 200; without the summaries the planner keeps it as live
      await expect(
        store.promote(PKG, { track: 'production', versionCode: '201', status: 'inProgress', userFraction: 0.05, expectSuperseded: ['200'] }),
      ).rejects.toMatchObject({ kind: 'state_conflict', message: 'Track changed since you confirmed: review again' });
      ff.assertDone();
      expect(ff.calls.some((c) => c.method === 'PUT')).toBe(false);
    });

    it('a failed releases.list on a testing track does not matter: a completed promote supersedes every release', async () => {
      const current = { track: 'beta', releases: [{ versionCodes: ['200'], status: 'completed' }] };
      const { ff, store } = setup([
        r.insert(),
        r.list(current),
        { method: 'GET', path: `${APP}/tracks/beta/releases`, reply: { status: 503, json: {} }, times: 3 },
        r.put('beta', { track: 'beta', releases: [{ versionCodes: ['201'], status: 'completed' }] }),
        r.validate(),
        r.commit(),
      ]);
      // testing track, completed: every release is superseded anyway, so the plan still matches
      const result = await store.promote(PKG, { track: 'beta', versionCode: '201', status: 'completed', expectSuperseded: ['200'] });
      ff.assertDone();
      expect(result.superseded.map((x) => x.versionCodes)).toEqual([['200']]);
    });

    it('validation error from Play (unknown versionCode) → validation; the edit is deleted', async () => {
      const body = { track: 'beta', releases: [{ versionCodes: ['999999'], status: 'completed' }] };
      const { ff, store } = setup([
        r.insert(),
        r.list({ track: 'beta' }),
        r.releases('beta', {}, true),
        { method: 'PUT', path: `${APP}/edits/${EDIT}/tracks/beta`, body, reply: { status: 400, json: invalidArgument } },
        r.del(),
      ]);
      await expect(
        store.promote(PKG, { track: 'beta', versionCode: '999999', status: 'completed', expectSuperseded: [] }),
      ).rejects.toMatchObject({ kind: 'validation', details: [{ detail: 'Version code 999999 has not been uploaded.' }] });
      ff.assertDone();
    });

    it('CHANGES_ALREADY_IN_REVIEW at commit → state_conflict, never retried, never escalated; the edit is deleted', async () => {
      const { ff, store } = setup([
        r.insert(),
        r.list({ track: 'beta' }),
        r.releases('beta', {}, true),
        r.put('beta', { track: 'beta', releases: [{ versionCodes: ['336'], status: 'completed' }] }),
        r.validate(),
        r.commit(EDIT, { status: 400, json: inReview }),
        r.del(),
      ]);
      await expect(
        store.promote(PKG, { track: 'beta', versionCode: '336', status: 'completed', expectSuperseded: [] }),
      ).rejects.toMatchObject({ kind: 'state_conflict', code: 'CHANGES_ALREADY_IN_REVIEW', op: 'promote' });
      ff.assertDone();
      expect(ff.calls.filter((c) => c.path.endsWith(':commit'))).toHaveLength(1);
      expect(ff.calls.every((c) => !c.query.toString().includes('CANCEL'))).toBe(true);
    });

    it('edit_invalid → one full re-run: fresh insert, re-read, re-plan, same expectSuperseded check', async () => {
      const body = { track: 'beta', releases: [{ versionCodes: ['336'], status: 'completed' }] };
      const { ff, store } = setup([
        r.insert('e1'),
        r.list({ track: 'beta', releases: [{ versionCodes: ['331'], status: 'completed' }] }, 'e1'),
        r.releases('beta', {}, true),
        r.put('beta', body, 'e1'),
        r.validate('e1'),
        r.commit('e1', { status: 409, json: aborted }),
        r.del('e1'),
        r.insert('e2'),
        r.list({ track: 'beta', releases: [{ versionCodes: ['331'], status: 'completed' }] }, 'e2'),
        r.releases('beta', {}, true),
        r.put('beta', body, 'e2'),
        r.validate('e2'),
        r.commit('e2'),
      ]);
      const result = await store.promote(PKG, { track: 'beta', versionCode: '336', status: 'completed', expectSuperseded: ['331'] });
      ff.assertDone();
      expect(result.editId).toBe('e2');
    });

    it('the re-run refuses when the track changed meanwhile (guard re-checked on the fresh read)', async () => {
      const { ff, store } = setup([
        r.insert('e1'),
        { method: 'GET', path: `${APP}/edits/e1/tracks`, reply: { status: 404, json: editNotFound } },
        r.del('e1'),
        r.insert('e2'),
        r.list({ track: 'beta', releases: [{ versionCodes: ['332'], status: 'completed' }] }, 'e2'),
        r.releases('beta', {}, true),
        r.del('e2'),
      ]);
      await expect(
        store.promote(PKG, { track: 'beta', versionCode: '336', status: 'completed', expectSuperseded: ['331'] }),
      ).rejects.toMatchObject({ kind: 'state_conflict' });
      ff.assertDone();
    });

    it('a second edit_invalid is not retried again', async () => {
      const failing = (id: string): FakeRoute[] => [
        r.insert(id),
        { method: 'GET', path: `${APP}/edits/${id}/tracks`, reply: { status: 404, json: editNotFound } },
        r.del(id),
      ];
      const { ff, store } = setup([...failing('e1'), ...failing('e2')]);
      await expect(
        store.promote(PKG, { track: 'beta', versionCode: '336', status: 'completed', expectSuperseded: [] }),
      ).rejects.toMatchObject({ kind: 'edit_invalid' });
      ff.assertDone();
      expect(ff.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/edits'))).toHaveLength(2);
    });
  });

  describe('updateRollout', () => {
    it('set_fraction: full read-back PUT, only the target fraction changes; no listings / releases.list', async () => {
      const { ff, store } = setup([
        r.insert(),
        r.get('tracks/production', trackProduction),
        r.put('production', {
          track: 'production',
          releases: [
            { name: '3.2.0', versionCodes: ['320'], status: 'completed', releaseNotes: [{ language: 'en-US', text: 'Faster checkout' }] },
            {
              name: '3.3.0',
              versionCodes: ['330'],
              status: 'inProgress',
              userFraction: 0.5,
              releaseNotes: [{ language: 'en-US', text: 'Seat maps' }],
              countryTargeting: { countries: ['CZ'], includeRestOfWorld: true },
            },
          ],
        }),
        r.validate(),
        r.commit(),
      ]);
      const result = await store.updateRollout(PKG, { track: 'production', versionCodes: ['330'], op: 'set_fraction', userFraction: 0.5 });
      ff.assertDone();
      noPatch(ff.calls);
      expect(result).toMatchObject({ editId: EDIT, superseded: [], retired: [] });
    });

    it('halt sends status halted with the fraction kept', async () => {
      const { ff, store } = setup([
        r.insert(),
        r.get('tracks/production', trackProduction),
        r.put('production', {
          track: 'production',
          releases: [
            { name: '3.2.0', versionCodes: ['320'], status: 'completed', releaseNotes: [{ language: 'en-US', text: 'Faster checkout' }] },
            {
              name: '3.3.0',
              versionCodes: ['330'],
              status: 'halted',
              userFraction: 0.2,
              releaseNotes: [{ language: 'en-US', text: 'Seat maps' }],
              countryTargeting: { countries: ['CZ'], includeRestOfWorld: true },
            },
          ],
        }),
        r.validate(),
        r.commit(),
      ]);
      await store.updateRollout(PKG, { track: 'production', versionCodes: ['330'], op: 'halt' });
      expect(() => ff.assertDone()).not.toThrow();
    });

    it('resume sends inProgress with the retained userFraction', async () => {
      const { ff, store } = setup([
        r.insert(),
        r.get('tracks/production', trackHalted),
        r.put('production', {
          track: 'production',
          releases: [
            { name: '2 (2.0)', versionCodes: ['2'], status: 'inProgress', userFraction: 0.3 },
            { name: '1 (1.0)', versionCodes: ['1'], status: 'completed' },
          ],
        }),
        r.validate(),
        r.commit(),
      ]);
      await store.updateRollout(PKG, { track: 'production', versionCodes: ['2'], op: 'resume' });
      expect(() => ff.assertDone()).not.toThrow();
    });

    it('complete sends [target as completed] without userFraction; the older completed release retires', async () => {
      const { ff, store } = setup([
        r.insert(),
        r.get('tracks/production', trackHalted),
        r.put('production', { track: 'production', releases: [{ name: '2 (2.0)', versionCodes: ['2'], status: 'completed' }] }),
        r.validate(),
        r.commit(),
      ]);
      const result = await store.updateRollout(PKG, { track: 'production', versionCodes: ['2'], op: 'complete' });
      ff.assertDone();
      expect(result.retired.map((x) => x.versionCodes)).toEqual([['1']]);
    });

    it('complete of a country-targeted rollout (track-production.json) sends no countryTargeting', async () => {
      const { ff, store } = setup([
        r.insert(),
        r.get('tracks/production', trackProduction),
        r.put('production', {
          track: 'production',
          releases: [{ name: '3.3.0', versionCodes: ['330'], status: 'completed', releaseNotes: [{ language: 'en-US', text: 'Seat maps' }] }],
        }),
        r.validate(),
        r.commit(),
      ]);
      const result = await store.updateRollout(PKG, { track: 'production', versionCodes: ['330'], op: 'complete' });
      ff.assertDone();
      expect(result.retired.map((x) => x.versionCodes)).toEqual([['320']]);
    });

    it('complete keeps a coexisting draft unchanged in the body instead of refusing', async () => {
      const current = {
        track: 'production',
        releases: [
          { versionCodes: ['320'], status: 'completed' },
          { versionCodes: ['330'], status: 'inProgress', userFraction: 0.5 },
          { name: 'next', versionCodes: ['340'], status: 'draft' },
        ],
      };
      const { ff, store } = setup([
        r.insert(),
        r.get('tracks/production', current),
        r.put('production', {
          track: 'production',
          releases: [
            { versionCodes: ['330'], status: 'completed' },
            { name: 'next', versionCodes: ['340'], status: 'draft' },
          ],
        }),
        r.validate(),
        r.commit(),
      ]);
      const result = await store.updateRollout(PKG, { track: 'production', versionCodes: ['330'], op: 'complete' });
      ff.assertDone();
      expect(result.superseded).toEqual([]);
    });

    it('a planner refusal (halt of a halted release) → validation; the edit is deleted, nothing written', async () => {
      const { ff, store } = setup([r.insert(), r.get('tracks/production', trackHalted), r.del()]);
      await expect(store.updateRollout(PKG, { track: 'production', versionCodes: ['2'], op: 'halt' })).rejects.toMatchObject({
        kind: 'validation',
      });
      ff.assertDone();
    });
  });
});

describe('LIVE GoogleStore: readIcon (ADR-0020)', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const URL_PATH = '/icon-abc';
  const images = { images: [{ id: 'i1', url: `https://lh3.googleusercontent.com${URL_PATH}`, sha1: 's1', sha256: 'h256' }] };

  it('E{ details; listings/{defaultLanguage}/icon } → downloads the image outside the edit, keyed by sha256', async () => {
    const { ff, store } = setup([
      r.insert(),
      r.get('details', details),
      r.get('listings/en-US/icon', images),
      r.del(),
      { method: 'GET', path: URL_PATH, reply: free({ bytes: PNG }) },
    ]);
    expect(await store.readIcon(PKG, null)).toEqual({ kind: 'icon', icon: { key: 'h256', contentType: 'image/png', bytes: PNG } });
    ff.assertDone();
    expect(ff.calls.at(-1)?.headers.authorization).toBeUndefined();
  });

  it('same sha256 as knownKey → unchanged; no images → none', async () => {
    const { ff, store } = setup([
      r.insert(),
      r.get('details', details),
      r.get('listings/en-US/icon', images),
      r.del(),
      r.insert(),
      r.get('details', details),
      r.get('listings/en-US/icon', {}),
      r.del(),
    ]);
    expect(await store.readIcon(PKG, 'h256')).toEqual({ kind: 'unchanged', key: 'h256' });
    expect(await store.readIcon(PKG, null)).toEqual({ kind: 'none' });
    ff.assertDone();
  });
});
