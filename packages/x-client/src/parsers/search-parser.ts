import { isRecord } from '../classify.js';
import type { XLead, XLeadPage } from '../types.js';
import { extractRelationshipCounts, type RelationshipCountsSource } from './relationship-counts.js';

interface TimelineCursorEntry {
  content?: {
    __typename?: string;
    cursorType?: string;
    value?: string;
  };
}

interface TimelineUserResult {
  __typename?: string;
  rest_id?: string;
  is_blue_verified?: boolean;
  avatar?: { image_url?: string };
  core?: { created_at?: string; name?: string; screen_name?: string };
  dm_permissions?: { can_dm?: boolean };
  legacy?: {
    created_at?: string;
    description?: string;
    followers_count?: number;
    friends_count?: number;
    can_dm?: boolean;
  };
  relationship_counts?: RelationshipCountsSource['relationship_counts'];
  location?: { location?: string };
  profile_bio?: { description?: string };
  verification?: { verified?: boolean };
}

interface TimelineUserEntry {
  content?: {
    __typename?: string;
    itemContent?: {
      __typename?: string;
      user_results?: { result?: TimelineUserResult };
    };
  };
}

interface TimelineTweetResult {
  __typename?: string;
  core?: { user_results?: { result?: TimelineUserResult } };
  tweet?: { core?: { user_results?: { result?: TimelineUserResult } } };
}

interface TimelineTweetEntry {
  content?: {
    __typename?: string;
    itemContent?: {
      __typename?: string;
      tweet_results?: { result?: TimelineTweetResult };
    };
    items?: Array<{
      item?: {
        itemContent?: {
          __typename?: string;
          tweet_results?: { result?: TimelineTweetResult };
        };
      };
    }>;
  };
}

type SearchEntry = TimelineUserEntry | TimelineTweetEntry | TimelineCursorEntry;

interface SearchTimelineResponse {
  data?: {
    search_by_raw_query?: {
      search_timeline?: {
        timeline?: {
          instructions?: Array<{
            type?: string;
            entries?: SearchEntry[];
            entry?: SearchEntry;
          }>;
        };
      };
    };
  };
  errors?: Array<{ code?: number; message?: string }>;
}

function normalizeUser(result: TimelineUserResult): XLead | null {
  const xUserId = result.rest_id?.trim();
  const username = result.core?.screen_name?.trim();
  if (!xUserId || !username) return null;

  const dmPermsFlag = result.dm_permissions?.can_dm;
  const legacyFlag = result.legacy?.can_dm;
  const canDm = dmPermsFlag !== undefined ? dmPermsFlag : legacyFlag;

  const counts = extractRelationshipCounts(result);
  return {
    xUserId,
    username,
    displayName: result.core?.name?.trim() || username,
    profileImageUrl: result.avatar?.image_url,
    bio: result.profile_bio?.description ?? result.legacy?.description,
    location: result.location?.location || undefined,
    followerCount: counts.followerCount ?? 0,
    followingCount: counts.followingCount ?? 0,
    isVerified: result.is_blue_verified === true || result.verification?.verified === true,
    canDm,
    createdAt: result.core?.created_at ?? result.legacy?.created_at,
  };
}

function getAllEntries(response: SearchTimelineResponse): SearchEntry[] {
  const instructions = response.data?.search_by_raw_query?.search_timeline?.timeline?.instructions ?? [];
  const entries: SearchEntry[] = [];
  for (const instruction of instructions) {
    if (Array.isArray(instruction.entries)) {
      entries.push(...instruction.entries);
    }
    if (instruction.entry) {
      entries.push(instruction.entry);
    }
  }
  return entries;
}

function bottomCursor(entry: SearchEntry): string | undefined {
  const content = (entry as TimelineCursorEntry).content;
  if (
    content?.__typename === 'TimelineTimelineCursor' &&
    content.cursorType === 'Bottom' &&
    typeof content.value === 'string' &&
    content.value.trim().length > 0
  ) {
    return content.value;
  }
  return undefined;
}

function authorOf(tweetResult: TimelineTweetResult | undefined): TimelineUserResult | undefined {
  return tweetResult?.core?.user_results?.result ?? tweetResult?.tweet?.core?.user_results?.result;
}

/** People search: user entries, plus authors of any module tweet items. */
export function parseSearchUsersResponse(payload: unknown): XLeadPage {
  if (!isRecord(payload)) return { users: [], hasNextPage: false };

  const entries = getAllEntries(payload as SearchTimelineResponse);
  const users: XLead[] = [];
  const seen = new Set<string>();
  let nextCursor: string | undefined;

  const push = (result: TimelineUserResult | undefined) => {
    if (!result || result.__typename !== 'User') return;
    const lead = normalizeUser(result);
    if (lead && !seen.has(lead.xUserId)) {
      seen.add(lead.xUserId);
      users.push(lead);
    }
  };

  for (const entry of entries) {
    const cursor = bottomCursor(entry);
    if (cursor) {
      nextCursor = cursor;
      continue;
    }

    const userResult = (entry as TimelineUserEntry).content?.itemContent?.user_results?.result;
    if (userResult && userResult.__typename === 'User') {
      push(userResult);
      continue;
    }

    const items = (entry as TimelineTweetEntry).content?.items;
    if (Array.isArray(items)) {
      for (const item of items) {
        push(authorOf(item?.item?.itemContent?.tweet_results?.result));
      }
    }
  }

  return { users, nextCursor, hasNextPage: Boolean(nextCursor) };
}

/** Latest search on `conversation_id:<tweetId>`: authors of every reply. */
export function parseSearchRepliersResponse(payload: unknown): XLeadPage {
  if (!isRecord(payload)) return { users: [], hasNextPage: false };

  const entries = getAllEntries(payload as SearchTimelineResponse);
  const users: XLead[] = [];
  const seen = new Set<string>();
  let nextCursor: string | undefined;

  const push = (result: TimelineUserResult | undefined) => {
    if (!result || result.__typename !== 'User') return;
    const lead = normalizeUser(result);
    if (lead && !seen.has(lead.xUserId)) {
      seen.add(lead.xUserId);
      users.push(lead);
    }
  };

  for (const entry of entries) {
    const cursor = bottomCursor(entry);
    if (cursor) {
      nextCursor = cursor;
      continue;
    }

    const tweetResult = (entry as TimelineTweetEntry).content?.itemContent?.tweet_results?.result;
    if (tweetResult) {
      push(authorOf(tweetResult));
      continue;
    }

    const items = (entry as TimelineTweetEntry).content?.items;
    if (Array.isArray(items)) {
      for (const item of items) {
        push(authorOf(item?.item?.itemContent?.tweet_results?.result));
      }
    }
  }

  return { users, nextCursor, hasNextPage: Boolean(nextCursor) };
}
