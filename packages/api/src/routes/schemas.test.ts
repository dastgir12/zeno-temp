import { describe, expect, it } from 'vitest';
import { ACCOUNT_STALE_MS, deriveAccountHealth, summarizeAccountHealth } from './schemas.js';
import type { AccountDoc } from '../store/types.js';

type HealthInput = Pick<AccountDoc, 'status' | 'lastError' | 'lastVerifiedAt'>;

const NOW = 1_700_000_000_000;

function account(over: Partial<HealthInput>): HealthInput {
  return { status: 'active', lastError: null, lastVerifiedAt: NOW, ...over };
}

describe('deriveAccountHealth', () => {
  it('an active, recently confirmed session is healthy with nothing to do', () => {
    const h = deriveAccountHealth(account({ lastVerifiedAt: NOW - 1000 }), NOW);
    expect(h).toEqual({ state: 'healthy', action: null, detail: null, lastVerifiedAt: NOW - 1000 });
  });

  it('an active session unconfirmed past the stale window reads stale, not healthy', () => {
    const lastVerifiedAt = NOW - ACCOUNT_STALE_MS - 1;
    const h = deriveAccountHealth(account({ lastVerifiedAt }), NOW);
    expect(h.state).toBe('stale');
    expect(h.action).toMatch(/verify/i);
    expect(h.lastVerifiedAt).toBe(lastVerifiedAt);
  });

  it('a never-confirmed active session (null lastVerifiedAt) reads stale', () => {
    expect(deriveAccountHealth(account({ lastVerifiedAt: null }), NOW).state).toBe('stale');
  });

  it('an expired session says to reconnect and surfaces the reason', () => {
    const h = deriveAccountHealth(account({ status: 'session_expired', lastError: 'X session expired or unauthorized' }), NOW);
    expect(h.state).toBe('needs_reauth');
    expect(h.action).toMatch(/reconnect/i);
    expect(h.detail).toBe('X session expired or unauthorized');
  });

  it('a suspended account says reconnecting will not help', () => {
    const h = deriveAccountHealth(account({ status: 'suspended', lastError: 'locked' }), NOW);
    expect(h.state).toBe('suspended');
    expect(h.action).toMatch(/will not help/i);
    expect(h.detail).toBe('locked');
  });

  it('a disabled account reports disabled', () => {
    expect(deriveAccountHealth(account({ status: 'disabled' }), NOW).state).toBe('disabled');
  });
});

describe('summarizeAccountHealth', () => {
  it('counts a mixed fleet by derived state', () => {
    const accounts: HealthInput[] = [
      account({ lastVerifiedAt: NOW - 1000 }), // healthy
      account({ lastVerifiedAt: NOW - 1000 }), // healthy
      account({ lastVerifiedAt: NOW - ACCOUNT_STALE_MS - 1 }), // stale
      account({ status: 'session_expired' }), // needs_reauth
      account({ status: 'suspended' }), // suspended
      account({ status: 'disabled' }), // disabled
    ];
    expect(summarizeAccountHealth(accounts, NOW)).toEqual({
      total: 6,
      healthy: 2,
      stale: 1,
      needsReauth: 1,
      suspended: 1,
      disabled: 1,
    });
  });

  it('an empty fleet is all zeros', () => {
    expect(summarizeAccountHealth([], NOW)).toEqual({ total: 0, healthy: 0, stale: 0, needsReauth: 0, suspended: 0, disabled: 0 });
  });
});
