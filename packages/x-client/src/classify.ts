/**
 * Error classification for X responses. This table is the hard-won part of
 * the original worker: it maps X's numeric API error codes and HTTP statuses
 * to actionable client error codes, and it distinguishes proxy and CDN
 * failures from real session expiry so a healthy account is not burned when
 * a residential proxy hiccups.
 */
import { XClientError, type XApiError } from './errors.js';
import { getXClientLogger } from './logger.js';

interface ApiErrorEntry {
  code?: number;
  message?: string;
}

export interface ApiResponseBase {
  errors?: ApiErrorEntry[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function parseApiErrors(response: ApiResponseBase): XApiError[] {
  if (!Array.isArray(response.errors)) return [];
  return response.errors
    .filter((e): e is ApiErrorEntry & { code: number } => isRecord(e) && typeof e.code === 'number')
    .map((e) => ({ code: e.code, message: typeof e.message === 'string' ? e.message : '' }));
}

function rateLimitResetFromHeaders(headers?: Headers): number | undefined {
  const resetHeader = headers?.get('x-rate-limit-reset');
  return resetHeader ? parseInt(resetHeader, 10) * 1000 : undefined;
}

/**
 * Maps X API error codes from a structured response body. Returns an
 * XClientError if a known code is found, otherwise null. Called BEFORE
 * falling back to HTTP-status classification so that body errors take
 * precedence (a 400/403 body may carry DMS_CLOSED or USER_NOT_FOUND rather
 * than SESSION_EXPIRED).
 */
export function classifyApiErrorsFromBody(
  apiErrors: XApiError[],
  httpStatus: number,
  responseHeaders?: Headers,
): XClientError | null {
  const first = apiErrors[0];
  if (!first) return null;

  if (first.code === 88 || first.code === 130) {
    return new XClientError(
      'X API rate limit exceeded',
      'X_RATE_LIMITED',
      httpStatus,
      apiErrors,
      rateLimitResetFromHeaders(responseHeaders),
    );
  }
  // Codes 37/64/326 are account-level suspension or lock states. Kept apart
  // from expired cookies so callers do not ask for a re-import of a working
  // session.
  if (first.code === 37 || first.code === 64 || first.code === 326) {
    return new XClientError(
      'X account is suspended, locked, or restricted',
      'ACCOUNT_SUSPENDED',
      httpStatus,
      apiErrors,
    );
  }
  if (first.code === 32 || first.code === 135) {
    return new XClientError('X session expired or unauthorized', 'SESSION_EXPIRED', httpStatus, apiErrors);
  }
  if (first.code === 349 || first.code === 226 || first.code === 150 || first.code === 93) {
    return new XClientError(
      'User cannot receive DMs (DMs closed or restricted)',
      'DMS_CLOSED',
      httpStatus,
      apiErrors,
    );
  }
  if (first.code === 34 || first.code === 50 || first.code === 63 || first.code === 108) {
    return new XClientError('User not found or suspended', 'USER_NOT_FOUND', httpStatus, apiErrors);
  }
  // X's DM policy since 2023: only verified (Premium) senders may message
  // someone who does not follow them. X reports it by message text.
  if (/not verified to send message requests/i.test(first.message)) {
    return new XClientError(
      'X only lets verified (Premium) accounts message people who do not follow them. Have the recipient follow this account first, or upgrade the sending account.',
      'SENDER_NOT_VERIFIED',
      httpStatus,
      apiErrors,
    );
  }
  if (first.message.toLowerCase().includes('query') && first.message.toLowerCase().includes('id')) {
    return new XClientError('GraphQL query ID is stale', 'QUERY_ID_STALE', httpStatus, apiErrors);
  }
  return null;
}

/**
 * Fallback classification based purely on HTTP status when the body has no
 * recognised X error codes. Also detects QUERY_ID_STALE from body text when
 * the response is not valid JSON.
 *
 * @param requestUrl When provided, a 404 on a GraphQL endpoint path
 *   (/i/api/graphql/) is classified as QUERY_ID_STALE rather than
 *   PROXY_ERROR, because a proxy-level 404 would manifest as a connection
 *   error, not a 404 with a body.
 */
export function classifyHttpStatusError(
  status: number,
  rawBody: string,
  requestUrl?: string,
  responseHeaders?: Headers,
): XClientError {
  const log = getXClientLogger();
  if (status === 429) {
    return new XClientError(
      'X API rate limit exceeded (HTTP 429)',
      'X_RATE_LIMITED',
      status,
      undefined,
      rateLimitResetFromHeaders(responseHeaders),
    );
  }
  if (status === 401 || status === 403) {
    // Real x.com auth-failure responses always include a JSON body with
    // errors[].code 32/64/135/326, handled earlier by classifyApiErrorsFromBody.
    // Reaching here with 401/403 means the body had no recognised X API
    // errors, which strongly suggests a proxy or CDN response. Treating those
    // as SESSION_EXPIRED prematurely burned accounts when proxies hiccupped.
    const trimmedBody = rawBody.trim();
    const lowerBody = trimmedBody.toLowerCase();
    const contentType = (responseHeaders?.get('content-type') || '').toLowerCase();
    const looksLikeHtml =
      trimmedBody.startsWith('<') || lowerBody.includes('<html') || contentType.includes('html');
    const looksLikeJson =
      contentType.includes('json') || trimmedBody.startsWith('{') || trimmedBody.startsWith('[');
    const isEmptyBody = trimmedBody.length === 0;
    const looksLikeProxyResponse =
      looksLikeHtml ||
      isEmptyBody ||
      !looksLikeJson ||
      lowerBody.includes('proxy') ||
      lowerBody.includes('cloudflare') ||
      lowerBody.includes('access denied');

    if (looksLikeProxyResponse) {
      const bodySummary = trimmedBody ? `: ${trimmedBody.slice(0, 200)}` : ' (empty body)';
      log.warn(
        { status, requestUrl, bodyLength: rawBody.length, contentType },
        'HTTP 401/403 without X API error body; classifying as PROXY_ERROR (account session likely still valid)',
      );
      return new XClientError(
        `Proxy or upstream returned HTTP ${status}${bodySummary} (account session likely still valid)`,
        'PROXY_ERROR',
        status,
      );
    }

    return new XClientError(`X session expired or unauthorized (HTTP ${status})`, 'SESSION_EXPIRED', status);
  }
  if (status === 400 && (rawBody.includes('query-id') || rawBody.includes('queryId'))) {
    return new XClientError('GraphQL query ID is stale or invalid (HTTP 400)', 'QUERY_ID_STALE', status);
  }
  if (status === 404) {
    // A real stale-query-ID 404 has a JSON body with errors[].code=215 and is
    // caught earlier. A deleted-account lookup also returns 404 with code 50.
    // If JSON parsing failed upstream the body classifier never ran, so sniff
    // for code 50 here rather than spend a discovery cycle on a deleted user.
    if (rawBody.includes('"code":50') || rawBody.includes('"User not found"')) {
      return new XClientError('User not found (HTTP 404)', 'USER_NOT_FOUND', status);
    }
    const bodyLower = rawBody.toLowerCase();
    const isGraphqlEndpoint = requestUrl !== undefined && requestUrl.includes('/i/api/graphql/');

    if (
      isGraphqlEndpoint ||
      bodyLower.includes('unknown query') ||
      bodyLower.includes('query-id') ||
      bodyLower.includes('queryid')
    ) {
      log.warn(
        { status, requestUrl, bodySummary: rawBody.slice(0, 1000), bodyLength: rawBody.length },
        'HTTP 404 on GraphQL endpoint; classifying as QUERY_ID_STALE (may also indicate stale x-client-transaction-id)',
      );
      return new XClientError(
        'GraphQL endpoint returned HTTP 404; the query ID for this operation is likely outdated.',
        'QUERY_ID_STALE',
        status,
      );
    }
    const bodySummary = rawBody ? `: ${rawBody.slice(0, 200)}` : '';
    return new XClientError(
      `Proxy or upstream returned HTTP 404 (not a stale query ID)${bodySummary}`,
      'PROXY_ERROR',
      status,
    );
  }
  const bodySummary = rawBody ? `: ${rawBody.slice(0, 300)}` : '';
  return new XClientError(`X API request failed with HTTP ${status}${bodySummary}`, 'API_ERROR', status);
}

/**
 * Classify an error from a non-OK HTTP response. Body-based parsing first,
 * then HTTP status classification.
 */
export function classifyNonOkResponse(
  status: number,
  rawBody: string,
  parsed: unknown,
  requestUrl?: string,
  responseHeaders?: Headers,
): XClientError {
  if (isRecord(parsed)) {
    const apiErrors = parseApiErrors(parsed as ApiResponseBase);
    const bodyError = classifyApiErrorsFromBody(apiErrors, status, responseHeaders);
    if (bodyError) return bodyError;

    const first = apiErrors[0];
    if (first) {
      return new XClientError(
        `X API error: ${first.message || JSON.stringify(first)}`,
        'API_ERROR',
        status,
        apiErrors,
      );
    }
  }
  return classifyHttpStatusError(status, rawBody, requestUrl, responseHeaders);
}

export function shouldRetryFollowersRequestError(error: unknown): boolean {
  if (!(error instanceof XClientError)) {
    return false;
  }
  if (error.code === 'SESSION_EXPIRED' || error.code === 'X_RATE_LIMITED' || error.code === 'QUERY_ID_STALE') {
    return false;
  }
  if (error.code === 'PROXY_ERROR') {
    return true;
  }
  return typeof error.httpStatus === 'number' && error.httpStatus >= 500 && error.httpStatus < 600;
}

export function isTransactionIdBootstrapProxyError(error: unknown): error is XClientError {
  return (
    error instanceof XClientError &&
    error.code === 'PROXY_ERROR' &&
    error.message.includes('x-client-transaction-id generation failed')
  );
}
