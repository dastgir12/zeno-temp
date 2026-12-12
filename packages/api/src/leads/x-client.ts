import type { XClient, XLead, XLeadPage } from '@xeno/x-client';
import type { DiscoverMode } from '../store/types.js';
import {
  LeadProviderError,
  type DiscoverRequest,
  type DiscoverResult,
  type LeadProvider,
  type LeadProviderCapabilities,
} from './provider.js';

const ALL_MODES: readonly DiscoverMode[] = ['search', 'followers', 'following', 'repliers', 'community'];

function fetchPage(
  client: XClient,
  mode: DiscoverMode,
  target: string,
  verifiedOnly: boolean,
  cursor: string | undefined,
): Promise<XLeadPage> {
  const common = { count: 100, ...(cursor ? { cursor } : {}) };
  switch (mode) {
    case 'followers':
      return client.getFollowers({ username: target, verifiedOnly, ...common });
    case 'following':
      return client.getFollowing({ username: target, ...common });
    case 'search':
      return client.searchUsers({ query: target, ...common });
    case 'repliers':
      return client.searchRepliers({ tweetId: target, ...common });
    case 'community':
      return client.getCommunityMembers({ communityId: target, ...common });
  }
}

/**
 * Cookie-authenticated discovery adapter backed by `@xeno/x-client`.
 * Never invoked silently — requires explicit `provider: 'x-client'` or
 * `allowCookieFallback: true` with a connected account session.
 */
export class XClientLeadProvider implements LeadProvider {
  readonly name = 'x-client' as const;

  isConfigured(): boolean {
    return true;
  }

  capabilities(): LeadProviderCapabilities {
    return {
      modes: ALL_MODES,
      verifiedOnly: true,
      maxPerRun: 5000,
      requiresCookies: true,
    };
  }

  async discover(req: DiscoverRequest): Promise<DiscoverResult> {
    if (!req.client) {
      throw new LeadProviderError(
        'NOT_CONFIGURED',
        'Connected X account client is required for x-client discovery',
        false,
      );
    }

    const leads: XLead[] = [];
    const seen = new Set<string>();
    let cursor = req.cursor;

    while (leads.length < req.maxLeads) {
      const page = await fetchPage(req.client, req.mode, req.target, req.verifiedOnly ?? false, cursor);
      for (const user of page.users) {
        if (seen.has(user.xUserId)) continue;
        if (req.verifiedOnly && !user.isVerified) continue;
        seen.add(user.xUserId);
        leads.push(user);
        if (leads.length >= req.maxLeads) break;
      }
      if (!page.hasNextPage || !page.nextCursor || page.users.length === 0) {
        cursor = undefined;
        break;
      }
      cursor = page.nextCursor;
    }

    return {
      provider: this.name,
      leads,
      unresolved: [],
      nextCursor: cursor ?? null,
      estimatedCostUsd: 0,
    };
  }
}
