import { XClientError } from '@xeno/x-client';
import { StoreError } from './store/base.js';

/** The one error shape every route returns. */
export interface ErrorBody {
  error: { code: string; message: string };
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  toBody(): ErrorBody {
    return { error: { code: this.code, message: this.message } };
  }
}

const STORE_STATUS: Record<StoreError['code'], number> = {
  NOT_FOUND: 404,
  CONFLICT: 409,
  FORBIDDEN: 403,
  OPTED_OUT: 409,
  LIMIT_EXCEEDED: 429,
  INVALID_STATE: 409,
  NO_PROXY: 503,
  ACCOUNT_BUSY: 409,
  VALIDATION: 400,
};

const X_STATUS: Record<XClientError['code'], number> = {
  SESSION_EXPIRED: 401,
  ACCOUNT_SUSPENDED: 403,
  X_RATE_LIMITED: 429,
  DMS_CLOSED: 422,
  SENDER_NOT_VERIFIED: 403,
  USER_NOT_FOUND: 404,
  PROXY_ERROR: 503,
  API_ERROR: 502,
  QUERY_ID_STALE: 502,
  LOGIN_FAILED: 401,
  LOGIN_CHALLENGE: 422,
  OAUTH_INVALID: 401,
  OAUTH_REQUIRED: 409,
};

/** Normalise anything thrown inside a route into an ApiError. */
export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof StoreError) return new ApiError(STORE_STATUS[err.code], err.code, err.message);
  if (err instanceof XClientError) return new ApiError(X_STATUS[err.code], `X_${err.code}`, err.message);
  return new ApiError(500, 'INTERNAL', 'Internal error');
}
