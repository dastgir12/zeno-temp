import type { Config } from '../config.js';
import { ApifyScweetLeadProvider } from './apify-scweet.js';
import { LeadProviderChain } from './chain.js';
import { DefiniteLeadProvider } from './definite.js';
import { XClientLeadProvider } from './x-client.js';

export {
  apifyWorstCaseUsd,
  ApifyScweetLeadProvider,
  normalizeApifyLeadItem,
  type ApifyScweetOptions,
} from './apify-scweet.js';
export { LeadProviderChain, type ChainDiscoverArgs, type ChainOptions } from './chain.js';
export { DefiniteLeadProvider, type DefiniteProviderOptions } from './definite.js';
export {
  LeadProviderError,
  type DiscoverRequest,
  type DiscoverResult,
  type ExternalRunStatus,
  type LeadProvider,
  type LeadProviderCapabilities,
  type LeadProviderErrorCode,
} from './provider.js';
export { XClientLeadProvider } from './x-client.js';

/** Build the default provider chain from runtime configuration. */
export function createDefaultLeadProviderChain(config: Config): LeadProviderChain {
  return new LeadProviderChain([
    new DefiniteLeadProvider({
      ...(config.DEFINITE_API_URL ? { apiUrl: config.DEFINITE_API_URL } : {}),
      ...(config.DEFINITE_API_KEY ? { apiKey: config.DEFINITE_API_KEY } : {}),
    }),
    new ApifyScweetLeadProvider({
      ...(config.APIFY_API_TOKEN ? { token: config.APIFY_API_TOKEN } : {}),
      actorId: config.APIFY_SCWEET_ACTOR_ID,
      estimatedCostPer1kUsd: config.APIFY_ESTIMATED_COST_PER_1K_USD,
    }),
    new XClientLeadProvider(),
  ]);
}
