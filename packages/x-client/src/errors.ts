/**
 * Error codes the client raises. The mapping from X's HTTP statuses and
 * numeric API error codes to these values lives in classify.ts and is ported
 * verbatim from DMpro's production worker.
 */
export type XClientErrorCode =
  | 'SESSION_EXPIRED'
  | 'ACCOUNT_SUSPENDED'
  | 'X_RATE_LIMITED'
  | 'DMS_CLOSED'
  | 'USER_NOT_FOUND'
  | 'PROXY_ERROR'
  | 'API_ERROR'
  | 'QUERY_ID_STALE'
  /** Wrong credentials, wrong code, or X denied the login outright. */
  | 'LOGIN_FAILED'
  /** X asked for something we cannot answer over the API (captcha, phone add). */
  | 'LOGIN_CHALLENGE'
  /** The OAuth token for the official API is expired, revoked or rejected. */
  | 'OAUTH_INVALID'
  /** The account has no OAuth token for the official API; it must be authorized. */
  | 'OAUTH_REQUIRED'
  /**
   * X only lets verified (Premium) accounts message people who do not follow
   * them; such a message would be a "message request". Terminal for the job,
   * the account itself is fine.
   */
  | 'SENDER_NOT_VERIFIED';

export interface XApiError {
  code: number;
  message: string;
}

export class XClientError extends Error {
  constructor(
    message: string,
    public readonly code: XClientErrorCode,
    public readonly httpStatus?: number,
    public readonly apiErrors?: XApiError[],
    /** Unix timestamp (ms) when this rate limit resets. Only set for X_RATE_LIMITED. */
    public readonly rateLimitResetAt?: number,
  ) {
    super(message);
    this.name = 'XClientError';
  }

  /** Codes where retrying the same request cannot succeed. */
  get isTerminal(): boolean {
    return (
      this.code === 'SESSION_EXPIRED' ||
      this.code === 'ACCOUNT_SUSPENDED' ||
      this.code === 'DMS_CLOSED' ||
      this.code === 'USER_NOT_FOUND' ||
      this.code === 'LOGIN_FAILED' ||
      this.code === 'LOGIN_CHALLENGE'
    );
  }
}
