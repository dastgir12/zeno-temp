import type { XClient, XLead } from '@xeno/x-client';
import type { UnresolvedLeadInput } from '../store/index.js';
import type { DiscoverMode, LeadProviderName } from '../store/types.js';

export interface LeadProviderCapabilities {
  modes: readonly DiscoverMode[];
  verifiedOnly: boolean;
  maxPerRun: number;
  requiresCookies: boolean;
}

export interface DiscoverRequest {
  mode: DiscoverMode;
  target: string;
  maxLeads: number;
  verifiedOnly?: boolean;
  cursor?: string;
  /** External provider run id (e.g. Apify runId) to resume polling on retry. */
  resumeRunId?: string;
  /** Invoked immediately after an external paid run is created so it survives retries. */
  onRunStarted?: (provider: LeadProviderName, runId: string) => Promise<void>;
  /** Connected X client; provided only for explicit cookie-mode / opt-in fallback. */
  client?: XClient;
  /** Lazy X client resolver invoked only when cookie-based `x-client` actually runs. */
  resolveClient?: () => Promise<XClient | undefined>;
  timeoutMs?: number;
}

export interface DiscoverResult {
  provider: LeadProviderName;
  leads: XLead[];
  unresolved: UnresolvedLeadInput[];
  nextCursor: string | null;
  estimatedCostUsd: number;
  externalRunId?: string;
}

export type LeadProviderErrorCode =
  | 'UNSUPPORTED_MODE'
  | 'NOT_CONFIGURED'
  | 'BUDGET_EXCEEDED'
  | 'TIMEOUT'
  | 'UPSTREAM_ERROR'
  | 'AUTH_ERROR'
  | 'NO_COOKIELESS_PROVIDER';

export class LeadProviderError extends Error {
  constructor(
    public readonly code: LeadProviderErrorCode,
    message: string,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'LeadProviderError';
  }
}

export interface ExternalRunStatus {
  terminal: boolean;
  status: string;
  costUsd: number;
}

/**
 * Pluggable lead discovery port. Implementations wrap Definite API,
 * Apify (`altimis/scweet`), and `@xeno/x-client` behind one normalized contract.
 */
export interface LeadProvider {
  readonly name: LeadProviderName;
  isConfigured(): boolean;
  capabilities(): LeadProviderCapabilities;
  discover(req: DiscoverRequest): Promise<DiscoverResult>;
  /** Optional inspection for reconciling crashed/timed-out runs. */
  getRunStatus?(runId: string): Promise<ExternalRunStatus | null>;
  /** Best-effort abort for abandoned external runs. */
  abortRun?(runId: string): Promise<void>;
}
