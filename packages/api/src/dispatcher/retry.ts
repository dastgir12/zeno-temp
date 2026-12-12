import { XClientError } from '@xeno/x-client';
import { LeadProviderError } from '../leads/provider.js';
import { StoreError } from '../store/base.js';
import type { AccountStatus, JobDoc, JobError } from '../store/types.js';

export type RetryPlan =
  | { kind: 'fail'; error: JobError; accountStatus?: AccountStatus }
  | { kind: 'retry'; error: JobError; retryAt: number; proxyUnhealthy?: boolean }
  | { kind: 'defer'; error: JobError; availableAt: number };

const MINUTE = 60_000;

function backoffMs(attempts: number): number {
  return Math.min(30 * MINUTE, MINUTE * 2 ** Math.max(0, attempts - 1));
}

/**
 * Decides what happens to a job after its handler threw. The rules mirror
 * what the DMpro worker learned in production:
 *   - session and account states are terminal AND change the account;
 *   - closed DMs and missing users are terminal for that job only;
 *   - X rate limits wait for the reset header;
 *   - proxy failures retry soon and mark the proxy so the account moves;
 *   - everything else backs off exponentially until attempts run out.
 */
export function planRetry(err: unknown, job: Pick<JobDoc, 'attempts'>, at = Date.now()): RetryPlan {
  if (err instanceof XClientError) {
    const error: JobError = { code: `X_${err.code}`, message: err.message };
    switch (err.code) {
      case 'SESSION_EXPIRED':
        return { kind: 'fail', error, accountStatus: 'session_expired' };
      case 'ACCOUNT_SUSPENDED':
        return { kind: 'fail', error, accountStatus: 'suspended' };
      case 'DMS_CLOSED':
      case 'USER_NOT_FOUND':
      case 'SENDER_NOT_VERIFIED':
      case 'LOGIN_FAILED':
      case 'LOGIN_CHALLENGE':
      case 'OAUTH_REQUIRED':
        // Terminal: the account must re-authorize; retrying cannot help.
        return { kind: 'fail', error };
      case 'OAUTH_INVALID':
        return { kind: 'retry', error, retryAt: at + backoffMs(job.attempts) };
      case 'X_RATE_LIMITED': {
        const reset = err.rateLimitResetAt && err.rateLimitResetAt > at ? err.rateLimitResetAt : at + 15 * MINUTE;
        return { kind: 'retry', error, retryAt: reset + 5_000 };
      }
      case 'PROXY_ERROR':
        return { kind: 'retry', error, retryAt: at + 2 * MINUTE, proxyUnhealthy: true };
      case 'QUERY_ID_STALE':
      case 'API_ERROR':
        return { kind: 'retry', error, retryAt: at + backoffMs(job.attempts) };
    }
  }
  if (err instanceof LeadProviderError) {
    const error: JobError = { code: err.code, message: err.message };
    if (!err.retryable) return { kind: 'fail', error };
    return { kind: 'retry', error, retryAt: at + backoffMs(job.attempts) };
  }
  if (err instanceof StoreError) {
    const error: JobError = { code: err.code, message: err.message };
    if (err.code === 'NO_PROXY') return { kind: 'defer', error, availableAt: at + 5 * MINUTE };
    if (err.code === 'ACCOUNT_BUSY') return { kind: 'defer', error, availableAt: at + MINUTE };
    if (err.code === 'NOT_FOUND' || err.code === 'FORBIDDEN' || err.code === 'OPTED_OUT') return { kind: 'fail', error };
    return { kind: 'retry', error, retryAt: at + backoffMs(job.attempts) };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { kind: 'retry', error: { code: 'INTERNAL', message }, retryAt: at + backoffMs(job.attempts) };
}
