import type { LeadProviderName } from '../store/types.js';
import {
  LeadProviderError,
  type DiscoverRequest,
  type DiscoverResult,
  type ExternalRunStatus,
  type LeadProvider,
} from './provider.js';

interface BreakerState {
  failures: number;
  openUntil: number;
}

export interface ChainOptions {
  /** Consecutive failures before tripping a provider's circuit breaker. Default 3. */
  failureThreshold?: number;
  /** Cooldown period in ms while the breaker stays open. Default 5 minutes. */
  cooldownMs?: number;
  now?: () => number;
}

export interface ChainDiscoverArgs extends DiscoverRequest {
  /** Explicit provider selection; bypasses automatic chain when set. */
  preferredProvider?: LeadProviderName;
  /** Must be true (along with `client`) before falling back to cookie-based x-client. */
  allowCookieFallback?: boolean;
  /** Providers excluded for this run (e.g., Apify excluded when monthly budget is exhausted). */
  excludeProviders?: readonly LeadProviderName[];
}

/**
 * Orchestrates pluggable `LeadProvider` adapters with:
 * - explicit capability checks (`400 UNSUPPORTED_MODE`)
 * - no silent cookie fallback (`x-client` requires explicit opt-in)
 * - 1 retry on transient failures before falling back to the next provider
 * - per-provider circuit breaker
 */
export class LeadProviderChain {
  private readonly breakers = new Map<LeadProviderName, BreakerState>();
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(
    private readonly providers: readonly LeadProvider[],
    opts: ChainOptions = {},
  ) {
    this.failureThreshold = opts.failureThreshold ?? 3;
    this.cooldownMs = opts.cooldownMs ?? 5 * 60_000;
    this.now = opts.now ?? (() => Date.now());
  }

  private getProvider(name: LeadProviderName): LeadProvider | undefined {
    return this.providers.find((p) => p.name === name);
  }

  /** Expose registered providers for route inspection and capability checks. */
  listProviders(): readonly LeadProvider[] {
    return this.providers;
  }

  private isBreakerOpen(name: LeadProviderName): boolean {
    const state = this.breakers.get(name);
    if (!state || state.openUntil === 0) return false;
    if (state.openUntil > this.now()) return true;
    this.breakers.delete(name);
    return false;
  }

  private recordSuccess(name: LeadProviderName): void {
    this.breakers.delete(name);
  }

  private recordFailure(name: LeadProviderName): void {
    const prev = this.breakers.get(name) ?? { failures: 0, openUntil: 0 };
    const failures = prev.failures + 1;
    const openUntil = failures >= this.failureThreshold ? this.now() + this.cooldownMs : 0;
    this.breakers.set(name, { failures, openUntil });
  }

  breakerStatus(name: LeadProviderName): { open: boolean; failures: number } {
    const open = this.isBreakerOpen(name);
    const state = this.breakers.get(name);
    return { open, failures: state?.failures ?? 0 };
  }

  private shouldTripBreaker(err: unknown): boolean {
    if (!(err instanceof LeadProviderError)) return false;
    return err.code === 'TIMEOUT' || err.code === 'AUTH_ERROR' || (err.code === 'UPSTREAM_ERROR' && err.retryable);
  }

  private async runWithRetry(provider: LeadProvider, req: DiscoverRequest): Promise<DiscoverResult> {
    const maxAttempts = req.resumeRunId ? 1 : 2;
    let startedRunId = req.resumeRunId;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const attemptReq: DiscoverRequest = {
        ...req,
        ...(startedRunId ? { resumeRunId: startedRunId } : {}),
        onRunStarted: async (startedProvider, runId) => {
          startedRunId = runId;
          await req.onRunStarted?.(startedProvider, runId);
        },
      };
      try {
        const result = await provider.discover(attemptReq);
        this.recordSuccess(provider.name);
        return result;
      } catch (err) {
        lastError = err;
        const retryable = err instanceof LeadProviderError ? err.retryable : false;
        if (this.shouldTripBreaker(err) && (!retryable || attempt >= maxAttempts)) {
          this.recordFailure(provider.name);
        }
        if (!retryable || attempt >= maxAttempts) {
          throw err;
        }
      }
    }
    throw lastError;
  }

  async getProviderRunStatus(name: LeadProviderName, runId: string): Promise<ExternalRunStatus | null> {
    const provider = this.getProvider(name);
    if (!provider || !provider.isConfigured() || !provider.getRunStatus) return null;
    return provider.getRunStatus(runId);
  }

  async abortProviderRun(name: LeadProviderName, runId: string): Promise<void> {
    const provider = this.getProvider(name);
    if (!provider || !provider.isConfigured() || !provider.abortRun) return;
    await provider.abortRun(runId);
  }

  async discover(args: ChainDiscoverArgs): Promise<DiscoverResult> {
    if (args.preferredProvider) {
      const chosen = this.getProvider(args.preferredProvider);
      if (!chosen || !chosen.isConfigured()) {
        throw new LeadProviderError(
          'NOT_CONFIGURED',
          `Discovery provider '${args.preferredProvider}' is not configured`,
          false,
        );
      }
      if (!chosen.capabilities().modes.includes(args.mode)) {
        throw new LeadProviderError(
          'UNSUPPORTED_MODE',
          `Provider '${chosen.name}' does not support discovery mode '${args.mode}'`,
          false,
        );
      }
      if (this.isBreakerOpen(chosen.name)) {
        throw new LeadProviderError(
          'UPSTREAM_ERROR',
          `Provider '${chosen.name}' is temporarily paused after repeated failures`,
          true,
        );
      }
      let request = args;
      if (chosen.name === 'x-client' && !args.client && args.resolveClient) {
        const resolved = await args.resolveClient();
        request = { ...args, ...(resolved ? { client: resolved } : {}) };
      }
      return this.runWithRetry(chosen, request);
    }

    const excluded = new Set(args.excludeProviders ?? []);
    const allCookieless = this.providers.filter(
      (p) => !p.capabilities().requiresCookies && p.isConfigured(),
    );
    const cookielessCandidates = allCookieless.filter((p) => !excluded.has(p.name));
    const supportingCookieless = cookielessCandidates.filter((p) => p.capabilities().modes.includes(args.mode));

    if (cookielessCandidates.length > 0 && supportingCookieless.length === 0 && !args.allowCookieFallback) {
      throw new LeadProviderError(
        'UNSUPPORTED_MODE',
        `No configured cookie-less provider supports mode '${args.mode}'`,
        false,
      );
    }

    let lastFailure: unknown = null;
    let lastRetryable: LeadProviderError | null = null;
    let sawNonRetryable = false;
    for (const provider of supportingCookieless) {
      if (this.isBreakerOpen(provider.name)) {
        const breakerErr = new LeadProviderError(
          'UPSTREAM_ERROR',
          `Provider '${provider.name}' circuit breaker is open`,
          true,
        );
        lastFailure = breakerErr;
        lastRetryable = breakerErr;
        continue;
      }
      try {
        return await this.runWithRetry(provider, args);
      } catch (err) {
        lastFailure = err;
        if (err instanceof LeadProviderError && err.retryable) {
          lastRetryable = err;
        } else {
          sawNonRetryable = true;
        }
      }
    }

    const xClient = this.getProvider('x-client');
    if (
      args.allowCookieFallback &&
      (args.client || args.resolveClient) &&
      xClient &&
      xClient.capabilities().modes.includes(args.mode)
    ) {
      const fallbackClient = args.client ?? (await args.resolveClient?.());
      if (fallbackClient) {
        return this.runWithRetry(xClient, { ...args, client: fallbackClient });
      }
    }

    if (allCookieless.length > 0 && cookielessCandidates.length === 0 && excluded.has('apify')) {
      throw new LeadProviderError(
        'BUDGET_EXCEEDED',
        'Monthly discovery provider budget is exhausted and no alternative cookie-less provider is available',
        false,
      );
    }

    if (lastFailure instanceof LeadProviderError && lastFailure.code === 'BUDGET_EXCEEDED') {
      throw lastFailure;
    }

    if (lastRetryable && !sawNonRetryable) {
      throw lastRetryable;
    }

    const detail = lastFailure instanceof Error ? ` (${lastFailure.message})` : '';
    throw new LeadProviderError(
      'NO_COOKIELESS_PROVIDER',
      `Cookie-less discovery providers unavailable${detail}. Opt in with provider: 'x-client' or allowCookieFallback: true and an accountId to use a connected X account.`,
      false,
    );
  }
}
