import { describe, expect, it } from 'vitest';
import {
  classifyApiErrorsFromBody,
  classifyHttpStatusError,
  classifyNonOkResponse,
  isTransactionIdBootstrapProxyError,
  parseApiErrors,
  shouldRetryFollowersRequestError,
} from './classify.js';
import { XClientError } from './errors.js';

describe('parseApiErrors', () => {
  it('keeps only entries with a numeric code', () => {
    expect(parseApiErrors({ errors: [{ code: 88, message: 'x' }, { message: 'no code' }, 'junk' as never] })).toEqual([
      { code: 88, message: 'x' },
    ]);
    expect(parseApiErrors({})).toEqual([]);
  });
});

describe('classifyApiErrorsFromBody', () => {
  const cases: Array<[number, string]> = [
    [88, 'X_RATE_LIMITED'],
    [130, 'X_RATE_LIMITED'],
    [37, 'ACCOUNT_SUSPENDED'],
    [64, 'ACCOUNT_SUSPENDED'],
    [326, 'ACCOUNT_SUSPENDED'],
    [32, 'SESSION_EXPIRED'],
    [135, 'SESSION_EXPIRED'],
    [349, 'DMS_CLOSED'],
    [226, 'DMS_CLOSED'],
    [150, 'DMS_CLOSED'],
    [93, 'DMS_CLOSED'],
    [34, 'USER_NOT_FOUND'],
    [50, 'USER_NOT_FOUND'],
    [63, 'USER_NOT_FOUND'],
    [108, 'USER_NOT_FOUND'],
  ];

  it.each(cases)('maps X error code %i to %s', (code, expected) => {
    const err = classifyApiErrorsFromBody([{ code, message: '' }], 403);
    expect(err?.code).toBe(expected);
    expect(err?.httpStatus).toBe(403);
  });

  it('reads the rate-limit reset header into the error', () => {
    const err = classifyApiErrorsFromBody([{ code: 88, message: '' }], 429, new Headers({ 'x-rate-limit-reset': '100' }));
    expect(err?.rateLimitResetAt).toBe(100_000);
  });

  it("recognises X's unverified-sender refusal by message and names it", () => {
    const err = classifyApiErrorsFromBody([{ code: 999, message: 'Sender is not verified to send message requests' }], 403);
    expect(err?.code).toBe('SENDER_NOT_VERIFIED');
    expect(err?.message).toMatch(/follow this account first/);
  });

  it('detects stale query ids by message', () => {
    expect(classifyApiErrorsFromBody([{ code: 215, message: 'Unknown query id.' }], 404)?.code).toBe('QUERY_ID_STALE');
  });

  it('returns null for unknown codes and empty lists', () => {
    expect(classifyApiErrorsFromBody([{ code: 999, message: 'weird' }], 400)).toBeNull();
    expect(classifyApiErrorsFromBody([], 400)).toBeNull();
  });
});

describe('classifyHttpStatusError', () => {
  it('treats a 403 without an X error body as a proxy error, not session expiry', () => {
    const html = classifyHttpStatusError(403, '<html>Access denied</html>', undefined, new Headers({ 'content-type': 'text/html' }));
    expect(html.code).toBe('PROXY_ERROR');
    const empty = classifyHttpStatusError(401, '');
    expect(empty.code).toBe('PROXY_ERROR');
  });

  it('treats a JSON 401 without recognised codes as session expiry', () => {
    const err = classifyHttpStatusError(401, '{"reason":"nope"}', undefined, new Headers({ 'content-type': 'application/json' }));
    expect(err.code).toBe('SESSION_EXPIRED');
  });

  it('classifies a 404 on a GraphQL path as a stale query id', () => {
    const err = classifyHttpStatusError(404, '<html>404</html>', 'https://x.com/i/api/graphql/abc/Followers');
    expect(err.code).toBe('QUERY_ID_STALE');
  });

  it('classifies a 404 carrying code 50 as user not found even when the body did not parse', () => {
    const err = classifyHttpStatusError(404, '{"errors":[{"code":50,"message":"User not found"', 'https://x.com/i/api/graphql/abc/UserByScreenName');
    expect(err.code).toBe('USER_NOT_FOUND');
  });

  it('classifies a 404 off the GraphQL path as a proxy error', () => {
    expect(classifyHttpStatusError(404, 'gone', 'https://x.com/i/api/1.1/dm/new2.json').code).toBe('PROXY_ERROR');
  });

  it('classifies 429 with the reset header', () => {
    const err = classifyHttpStatusError(429, '', undefined, new Headers({ 'x-rate-limit-reset': '7' }));
    expect(err.code).toBe('X_RATE_LIMITED');
    expect(err.rateLimitResetAt).toBe(7_000);
  });

  it('falls back to API_ERROR with a body excerpt', () => {
    const err = classifyHttpStatusError(503, 'over capacity');
    expect(err.code).toBe('API_ERROR');
    expect(err.message).toContain('over capacity');
  });
});

describe('classifyNonOkResponse', () => {
  it('prefers body codes over the HTTP status', () => {
    const err = classifyNonOkResponse(403, '{"errors":[{"code":349,"message":"x"}]}', { errors: [{ code: 349, message: 'x' }] });
    expect(err.code).toBe('DMS_CLOSED');
  });

  it('reports unrecognised body errors as API_ERROR with the errors attached', () => {
    const err = classifyNonOkResponse(400, '', { errors: [{ code: 999, message: 'odd' }] });
    expect(err.code).toBe('API_ERROR');
    expect(err.apiErrors?.[0]?.code).toBe(999);
  });
});

describe('retry predicates', () => {
  it('retries upstream 5xx and transport-level proxy failures only', () => {
    expect(shouldRetryFollowersRequestError(new XClientError('503', 'API_ERROR', 503))).toBe(true);
    expect(shouldRetryFollowersRequestError(new XClientError('net', 'PROXY_ERROR'))).toBe(true);
    expect(shouldRetryFollowersRequestError(new XClientError('x', 'SESSION_EXPIRED', 401))).toBe(false);
    expect(shouldRetryFollowersRequestError(new XClientError('x', 'X_RATE_LIMITED', 429))).toBe(false);
    expect(shouldRetryFollowersRequestError(new XClientError('x', 'QUERY_ID_STALE', 404))).toBe(false);
    expect(shouldRetryFollowersRequestError(new Error('plain'))).toBe(false);
  });

  it('detects transaction-id bootstrap failures', () => {
    expect(
      isTransactionIdBootstrapProxyError(
        new XClientError('x-client-transaction-id generation failed after 3 attempts. Error: fetch failed', 'PROXY_ERROR'),
      ),
    ).toBe(true);
    expect(isTransactionIdBootstrapProxyError(new XClientError('Network error fetching followers', 'PROXY_ERROR'))).toBe(false);
  });
});

describe('XClientError', () => {
  it('marks account and recipient conditions as terminal', () => {
    for (const code of ['SESSION_EXPIRED', 'ACCOUNT_SUSPENDED', 'DMS_CLOSED', 'USER_NOT_FOUND'] as const) {
      expect(new XClientError('x', code).isTerminal).toBe(true);
    }
    for (const code of ['X_RATE_LIMITED', 'QUERY_ID_STALE', 'PROXY_ERROR', 'API_ERROR'] as const) {
      expect(new XClientError('x', code).isTerminal).toBe(false);
    }
  });
});
