import { describe, expect, it } from 'vitest';
import { XClientError } from '@xeno/x-client';
import { StoreError } from '../store/base.js';
import { planRetry } from './retry.js';

const at = 1_000_000;
const MINUTE = 60_000;

describe('planRetry', () => {
  it('fails terminally and flips the account for session and suspension errors', () => {
    expect(planRetry(new XClientError('x', 'SESSION_EXPIRED'), { attempts: 1 }, at)).toMatchObject({
      kind: 'fail',
      accountStatus: 'session_expired',
      error: { code: 'X_SESSION_EXPIRED' },
    });
    expect(planRetry(new XClientError('x', 'ACCOUNT_SUSPENDED'), { attempts: 1 }, at)).toMatchObject({
      kind: 'fail',
      accountStatus: 'suspended',
    });
  });

  it('fails the job only for closed DMs and missing users', () => {
    const plan = planRetry(new XClientError('x', 'DMS_CLOSED'), { attempts: 1 }, at);
    expect(plan.kind).toBe('fail');
    expect('accountStatus' in plan && plan.accountStatus).toBeFalsy();
    expect(planRetry(new XClientError('x', 'USER_NOT_FOUND'), { attempts: 1 }, at).kind).toBe('fail');
    // X's unverified-sender refusal is policy, not a hiccup: never retried, account stays active.
    const unverified = planRetry(new XClientError('x', 'SENDER_NOT_VERIFIED'), { attempts: 1 }, at);
    expect(unverified).toMatchObject({ kind: 'fail', error: { code: 'X_SENDER_NOT_VERIFIED' } });
    expect('accountStatus' in unverified && unverified.accountStatus).toBeFalsy();
  });

  it('waits for the reset header on a rate limit, with a floor of 15 minutes', () => {
    const withReset = planRetry(new XClientError('x', 'X_RATE_LIMITED', 429, undefined, at + 2 * MINUTE), { attempts: 1 }, at);
    expect(withReset).toMatchObject({ kind: 'retry', retryAt: at + 2 * MINUTE + 5_000 });
    const withoutReset = planRetry(new XClientError('x', 'X_RATE_LIMITED', 429), { attempts: 1 }, at);
    expect(withoutReset).toMatchObject({ kind: 'retry', retryAt: at + 15 * MINUTE + 5_000 });
  });

  it('retries proxy errors soon and flags the proxy', () => {
    expect(planRetry(new XClientError('x', 'PROXY_ERROR'), { attempts: 1 }, at)).toMatchObject({
      kind: 'retry',
      retryAt: at + 2 * MINUTE,
      proxyUnhealthy: true,
    });
  });

  it('backs off exponentially for API errors and unknown errors, capped at 30 minutes', () => {
    expect(planRetry(new XClientError('x', 'API_ERROR'), { attempts: 1 }, at)).toMatchObject({ retryAt: at + MINUTE });
    expect(planRetry(new XClientError('x', 'API_ERROR'), { attempts: 3 }, at)).toMatchObject({ retryAt: at + 4 * MINUTE });
    expect(planRetry(new Error('boom'), { attempts: 10 }, at)).toMatchObject({
      kind: 'retry',
      retryAt: at + 30 * MINUTE,
      error: { code: 'INTERNAL', message: 'boom' },
    });
  });

  it('defers without spending an attempt when no proxy is available', () => {
    expect(planRetry(new StoreError('none', 'NO_PROXY'), { attempts: 1 }, at)).toMatchObject({
      kind: 'defer',
      availableAt: at + 5 * MINUTE,
    });
    expect(planRetry(new StoreError('gone', 'NOT_FOUND'), { attempts: 1 }, at).kind).toBe('fail');
  });
});
