import { describe, expect, it } from 'vitest';
import { CHANGES_ALREADY_IN_REVIEW, IN_REVIEW_MESSAGE, type StoreErrorKind, storeErrorMessage } from '@/lib/stores/errors';
import type { HttpResponse } from '@/lib/stores/http';
import editNotFound from '../../__fixtures__/google/error-edit-not-found.json';
import inReview from '../../__fixtures__/google/error-changes-already-in-review.json';
import forbidden from '../../__fixtures__/google/error-forbidden.json';
import apiDisabled from '../../__fixtures__/google/error-api-disabled.json';
import rateLimit403 from '../../__fixtures__/google/error-rate-limit-403.json';
import exhausted from '../../__fixtures__/google/error-resource-exhausted.json';
import appNotFound from '../../__fixtures__/google/error-application-not-found.json';
import notFound from '../../__fixtures__/google/error-not-found.json';
import unauthenticated from '../../__fixtures__/google/error-unauthenticated.json';
import invalidArgument from '../../__fixtures__/google/error-invalid-argument.json';
import aborted from '../../__fixtures__/google/error-aborted.json';
import alreadyExists from '../../__fixtures__/google/error-already-exists.json';
import unavailable from '../../__fixtures__/google/error-unavailable.json';
import invalidGrant from '../../__fixtures__/google/error-token-invalid-grant.json';
import { googleErrorMapper, mapTokenError } from './errors';

function res(status: number, json: unknown, text = JSON.stringify(json)): HttpResponse {
  return { status, headers: new Headers(), json, text };
}

describe('googleErrorMapper (store-adapter.md §3, Google column)', () => {
  const cases: [string, number, unknown, boolean, StoreErrorKind, string | undefined][] = [
    ['401 UNAUTHENTICATED', 401, unauthenticated, false, 'auth', 'CREDENTIALS_MISSING'],
    ['403 forbidden (no permission / app not shared)', 403, forbidden, false, 'permission', 'forbidden'],
    ['403 API disabled in the GCP project', 403, apiDisabled, false, 'permission', 'SERVICE_DISABLED'],
    ['403 userRateLimitExceeded is a rate limit, not a permission error', 403, rateLimit403, false, 'rate_limited', 'userRateLimitExceeded'],
    ['429 RESOURCE_EXHAUSTED', 429, exhausted, false, 'rate_limited', 'RATE_LIMIT_EXCEEDED'],
    ['404 applicationNotFound on insert', 404, appNotFound, false, 'not_found', 'applicationNotFound'],
    ['404 notFound on insert', 404, notFound, false, 'not_found', 'notFound'],
    ['404 editNotFound', 404, editNotFound, true, 'edit_invalid', 'editNotFound'],
    ['404 editNotFound outside an edit-scoped call is still edit_invalid', 404, editNotFound, false, 'edit_invalid', 'editNotFound'],
    ['409 ABORTED on an edit-scoped call', 409, aborted, true, 'edit_invalid', 'ABORTED'],
    ['409 ABORTED outside an edit', 409, aborted, false, 'state_conflict', 'ABORTED'],
    ['409 ALREADY_EXISTS', 409, alreadyExists, true, 'state_conflict', 'ALREADY_EXISTS'],
    ['400 FAILED_PRECONDITION CHANGES_ALREADY_IN_REVIEW', 400, inReview, true, 'state_conflict', CHANGES_ALREADY_IN_REVIEW],
    ['400 INVALID_ARGUMENT (unknown versionCode)', 400, invalidArgument, true, 'validation', 'badRequest'],
    ['503 UNAVAILABLE', 503, unavailable, false, 'transient', 'UNAVAILABLE'],
    ['500 without a body', 500, null, false, 'transient', undefined],
    ['418 without a body', 418, null, false, 'unknown', undefined],
  ];

  it.each(cases)('%s', (_label, status, json, editScoped, kind, code) => {
    const e = googleErrorMapper('promote', { editScoped })(res(status, json));
    expect(e.kind).toBe(kind);
    expect(e.code).toBe(code);
    expect(e.store).toBe('google');
    expect(e.op).toBe('promote');
    expect(e.httpStatus).toBe(status);
    expect(e.details.length).toBeGreaterThan(0);
  });

  it('CHANGES_ALREADY_IN_REVIEW keeps the code, shows the in-review message and the store text verbatim', () => {
    const e = googleErrorMapper('promote', { editScoped: true })(res(400, inReview));
    expect(e.message).toBe(IN_REVIEW_MESSAGE);
    expect(storeErrorMessage(e.toJSON())).toBe(IN_REVIEW_MESSAGE);
    expect(e.details[0]?.detail).toMatch(/^You already have changes in review/);
    expect(e.retryable).toBe(false);
  });

  it('a FAILED_PRECONDITION with the in-review text but no reason is matched by message', () => {
    const body = { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'You already have changes in review.' } };
    expect(googleErrorMapper('promote')(res(400, body)).code).toBe(CHANGES_ALREADY_IN_REVIEW);
  });

  it('any other FAILED_PRECONDITION is a state conflict with the store detail', () => {
    const body = { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'Cannot update app unless a first release exists.' } };
    const e = googleErrorMapper('promote')(res(400, body));
    expect(e.kind).toBe('state_conflict');
    expect(storeErrorMessage(e.toJSON())).toBe('Cannot update app unless a first release exists.');
  });

  it('a stale-edit 400 on an edit-scoped call is matched by message text last', () => {
    const body = { error: { code: 400, message: 'Invalid request: edit 123 not found' } };
    expect(googleErrorMapper('promote', { editScoped: true })(res(400, body)).kind).toBe('edit_invalid');
    expect(googleErrorMapper('promote', { editScoped: false })(res(400, body)).kind).toBe('validation');
  });

  it('legacy errors[] become details verbatim with reason and location', () => {
    const e = googleErrorMapper('verifyPackage')(res(404, appNotFound));
    expect(e.details).toEqual([
      { code: 'applicationNotFound', detail: 'No application was found for the given package name.', pointer: 'packageName' },
    ]);
    expect(storeErrorMessage(e.toJSON())).toBe('Not found in store');
  });

  it('a non-JSON body (HTML error page) is never copied into the error', () => {
    const e = googleErrorMapper('readAppState')(res(502, null, '<html>bad gateway</html>'));
    expect(e.kind).toBe('transient');
    expect(e.message).toBe('Google Play returned HTTP 502');
    expect(JSON.stringify(e.toJSON())).not.toContain('<html>');
  });

  it('permission vs rate limit messages', () => {
    expect(storeErrorMessage(googleErrorMapper('x')(res(403, forbidden)).toJSON())).toBe(
      'No permission, app not shared, API disabled, or invite still propagating',
    );
    expect(storeErrorMessage(googleErrorMapper('x')(res(403, rateLimit403)).toJSON())).toBe('Store rate limit: try later');
  });
});

describe('mapTokenError (google-auth-library errors)', () => {
  // gaxios-like error: the config would carry the signed assertion, so it must never reach the StoreError
  const gaxiosError = (status: number, data: unknown) =>
    Object.assign(new Error('request failed'), {
      name: 'GaxiosError',
      status,
      response: { status, data },
      config: { body: 'assertion=eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJ4In0.sig' },
    });

  it('invalid_grant → auth with the OAuth code only', () => {
    const e = mapTokenError('testConnection', gaxiosError(400, invalidGrant));
    expect(e).toMatchObject({ kind: 'auth', code: 'invalid_grant', op: 'testConnection', httpStatus: 400 });
    expect(e.message).toBe('invalid_grant: Invalid JWT Signature.');
    expect(e.cause).toBeUndefined();
    expect(JSON.stringify(e.toJSON())).not.toContain('eyJ');
  });

  it('5xx from the token endpoint → transient; 429 → rate_limited', () => {
    expect(mapTokenError('t', gaxiosError(503, 'oops')).kind).toBe('transient');
    expect(mapTokenError('t', gaxiosError(429, null)).kind).toBe('rate_limited');
    expect(mapTokenError('t', gaxiosError(401, null)).kind).toBe('auth');
  });

  it('an unusable private key → auth; a network failure → transient', () => {
    const keyError = Object.assign(new Error('error:1E08010C:DECODER routines::unsupported'), { code: 'ERR_OSSL_UNSUPPORTED' });
    expect(mapTokenError('t', keyError)).toMatchObject({ kind: 'auth', code: 'invalid_key' });
    const net = Object.assign(new Error('getaddrinfo ENOTFOUND oauth2.googleapis.com'), { code: 'ENOTFOUND' });
    expect(mapTokenError('t', net)).toMatchObject({ kind: 'transient', code: 'ENOTFOUND' });
  });
});
