import { describe, expect, it } from 'vitest';
import betaContract from '@/lib/stores/__fixtures__/apple/error-beta-contract.json';
import conflict from '@/lib/stores/__fixtures__/apple/error-conflict.json';
import entity from '@/lib/stores/__fixtures__/apple/error-entity.json';
import forbidden from '@/lib/stores/__fixtures__/apple/error-forbidden.json';
import notAuthorized from '@/lib/stores/__fixtures__/apple/error-not-authorized.json';
import notFound from '@/lib/stores/__fixtures__/apple/error-not-found.json';
import parameter from '@/lib/stores/__fixtures__/apple/error-parameter.json';
import pathError from '@/lib/stores/__fixtures__/apple/error-path.json';
import rateLimit from '@/lib/stores/__fixtures__/apple/error-rate-limit.json';
import stateAssociated from '@/lib/stores/__fixtures__/apple/error-state-associated.json';
import stateTester from '@/lib/stores/__fixtures__/apple/error-state-tester.json';
import type { StoreErrorKind } from '@/lib/stores/errors';
import type { HttpResponse } from '@/lib/stores/http';
import { BETA_CONTRACT_HINT, classifyAppleError, mapAppleError, parseAppleErrors, unexpectedResponse } from './errors';

function res(status: number, json: unknown, text = json === null ? '' : JSON.stringify(json)): HttpResponse {
  return { status, headers: new Headers(), json, text };
}

describe('Apple error mapping (store-adapter.md §3)', () => {
  const rows: [string, number, unknown, StoreErrorKind, string | undefined][] = [
    ['401 NOT_AUTHORIZED', 401, notAuthorized, 'auth', 'NOT_AUTHORIZED'],
    ['403 FORBIDDEN_ERROR', 403, forbidden, 'permission', 'FORBIDDEN_ERROR'],
    ['404 NOT_FOUND', 404, notFound, 'not_found', 'NOT_FOUND'],
    ['404 PATH_ERROR', 404, pathError, 'not_found', 'PATH_ERROR'],
    ['429 RATE_LIMIT_EXCEEDED', 429, rateLimit, 'rate_limited', 'RATE_LIMIT_EXCEEDED'],
    ['409 STATE_ERROR with associatedErrors', 409, stateAssociated, 'state_conflict', 'STATE_ERROR.ENTITY_STATE_INVALID'],
    ['409 STATE_ERROR (tester)', 409, stateTester, 'state_conflict', 'STATE_ERROR'],
    ['409 plain conflict', 409, conflict, 'state_conflict', 'CONFLICT'],
    ['409 ENTITY_ERROR (code beats status)', 409, entity, 'validation', 'ENTITY_ERROR.ATTRIBUTE.INVALID'],
    ['400 PARAMETER_ERROR', 400, parameter, 'validation', 'PARAMETER_ERROR.INVALID'],
    ['422 ENTITY_UNPROCESSABLE', 422, betaContract, 'validation', 'ENTITY_UNPROCESSABLE.BETA_CONTRACT_MISSING'],
  ];

  it.each(rows)('%s → kind', (_name, status, body, kind, code) => {
    const e = mapAppleError('someOp')(res(status, body));
    expect(e).toMatchObject({ kind, code, store: 'apple', op: 'someOp', httpStatus: status });
  });

  it('5xx and network-ish bodies → transient; other statuses → unknown', () => {
    expect(mapAppleError('x')(res(500, null, '<html>oops</html>'))).toMatchObject({
      kind: 'transient',
      details: [{ detail: '<html>oops</html>' }],
    });
    expect(mapAppleError('x')(res(503, null, ''))).toMatchObject({ kind: 'transient', details: [{ detail: 'HTTP 503' }] });
    expect(mapAppleError('x')(res(406, null, 'Not Acceptable')).kind).toBe('unknown');
    expect(mapAppleError('x')(res(415, null, '')).kind).toBe('unknown');
  });

  it('classification order: code prefix first, then status', () => {
    expect(classifyAppleError(422, 'STATE_ERROR.X')).toBe('state_conflict');
    expect(classifyAppleError(409, 'ENTITY_ERROR.RELATIONSHIP.INVALID')).toBe('validation');
    expect(classifyAppleError(422, undefined)).toBe('validation');
    expect(classifyAppleError(409, undefined)).toBe('state_conflict');
    expect(classifyAppleError(401, 'SOMETHING')).toBe('auth');
  });

  it('keeps every error verbatim, including meta.associatedErrors, with the source pointer', () => {
    const e = mapAppleError('submitForReview')(res(409, stateAssociated));
    expect(e.details).toHaveLength(2);
    expect(e.details[1]).toMatchObject({
      code: 'STATE_ERROR.CONCURRENT_REVIEW_SUBMISSION_LIMIT_EXCEEDED',
      detail: expect.stringContaining('maximum limit=5'),
    });
    expect(e.message).toBe("reviewSubmissions with id 'null' is not in valid state.");

    const v = mapAppleError('setWhatsNew')(res(409, entity));
    expect(v.details[0]).toEqual({
      code: 'ENTITY_ERROR.ATTRIBUTE.INVALID',
      title: 'An attribute value is invalid.',
      detail: "The attribute 'whatsNew' can not be edited at this time.",
      pointer: '/data/attributes/whatsNew',
    });
    expect(mapAppleError('x')(res(400, parameter)).details[0]?.pointer).toBe('filter[state]');
  });

  it('BETA_CONTRACT_MISSING adds the agreements hint', () => {
    const e = mapAppleError('submitBetaReview')(res(422, betaContract));
    expect(e.message).toBe(`Beta Contract is missing. ${BETA_CONTRACT_HINT}`);
    expect(e.details.at(-1)).toEqual({ title: 'Hint', detail: BETA_CONTRACT_HINT });
  });

  it('the internal-group tester refusal keeps Apple’s detail', () => {
    expect(mapAppleError('addTester')(res(409, stateTester)).message).toBe('Tester(s) cannot be assigned');
  });

  it('parseAppleErrors rejects non-envelopes; unexpectedResponse is kind unknown', () => {
    expect(parseAppleErrors({ data: [] })).toBeNull();
    expect(parseAppleErrors({ errors: [] })).toBeNull();
    expect(parseAppleErrors(null)).toBeNull();
    expect(unexpectedResponse('listApps', 'missing data')).toMatchObject({ kind: 'unknown', op: 'listApps' });
  });
});
