import {
  LeadProviderError,
  type DiscoverRequest,
  type DiscoverResult,
  type LeadProvider,
  type LeadProviderCapabilities,
} from './provider.js';

export interface DefiniteProviderOptions {
  apiUrl?: string;
  apiKey?: string;
}

/**
 * Placeholder adapter for the internal Definite API.
 * Intentionally reports `isConfigured() === false` until the base URL, auth
 * header scheme, supported modes, and sample response schema are confirmed
 * so no guessed payload shape can silently corrupt CRM leads.
 */
export class DefiniteLeadProvider implements LeadProvider {
  readonly name = 'definite' as const;

  constructor(private readonly opts: DefiniteProviderOptions = {}) {}

  isConfigured(): boolean {
    // Definite's endpoint contract is awaiting confirmation; keep disabled until wired.
    void this.opts;
    return false;
  }

  capabilities(): LeadProviderCapabilities {
    return {
      modes: ['search', 'followers', 'following'],
      verifiedOnly: false,
      maxPerRun: 1000,
      requiresCookies: false,
    };
  }

  async discover(_req: DiscoverRequest): Promise<DiscoverResult> {
    throw new LeadProviderError(
      'NOT_CONFIGURED',
      'Definite API adapter is awaiting base URL, auth header, and response schema confirmation',
      false,
    );
  }
}
