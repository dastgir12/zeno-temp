/**
 * Cookie-auth X client: user lookup, DM send, inbox and thread reads, follow,
 * media upload, and lead scraping (followers, following, search, community).
 *
 * Every x.com request goes through the Chrome-impersonating HTTP client and,
 * where the endpoint requires it, carries an `x-client-transaction-id`.
 * Every operation is paced by the per-account token bucket, and every
 * response passes through the classifier so callers get typed XClientError
 * codes rather than raw HTTP statuses.
 */
import { ProxyAgent, fetch as undiciFetch, FormData as UndiciFormData } from 'undici';
import {
  classifyApiErrorsFromBody,
  classifyNonOkResponse,
  isRecord,
  isTransactionIdBootstrapProxyError,
  parseApiErrors,
  shouldRetryFollowersRequestError,
  tryParseJson,
  type ApiResponseBase,
} from './classify.js';
import {
  FOLLOWERS_FEATURES,
  SEARCH_TIMELINE_FEATURES,
  TIMELINE_FIELD_TOGGLES,
  USER_BY_SCREEN_NAME_FEATURES,
  USER_BY_SCREEN_NAME_FIELD_TOGGLES,
  USER_FEATURES,
} from './constants.js';
import {
  buildDmConversationId,
  deriveDmInboxConversationState,
  extractDmMessage,
  isOneToOneInboxConversation,
  parseDmConversationMessages,
  type DmConversationTimelineRaw,
  type DmInboxStateRaw,
} from './dm-inbox.js';
import { XClientError } from './errors.js';
import {
  applySetCookieRotation,
  buildCommonHeaders,
  buildCookieHeader,
  buildGraphqlHeaders,
  type GraphqlHeaderOptions,
} from './headers.js';
import { CHROME_120_USER_AGENT, fetchImpersonated, type ImpersonatedFetchOptions } from './http-client.js';
import { getXClientLogger } from './logger.js';
import { parseCommunityMembersTimelineResponse } from './parsers/community-parser.js';
import { parseFollowersTimelineResponse } from './parsers/follower-parser.js';
import { parseSearchRepliersResponse, parseSearchUsersResponse } from './parsers/search-parser.js';
import {
  discoverFollowerQueryIds,
  getQueryId,
  invalidateManifestCache,
  setQueryIdDiscoveryCookie,
  type OperationName,
} from './query-id-discovery.js';
import { DEFAULT_QUERY_IDS, DEFAULT_X_BEARER_TOKEN, type XQueryIds } from './query-ids.js';
import { acquireLimiter, reportRateLimited, type LimiterOperation } from './token-bucket.js';
import { extractRelationshipCounts, type RelationshipCountsSource } from './parsers/relationship-counts.js';
import { invalidateClientTransaction } from './transaction-id.js';
import type {
  XAuthCookies,
  XClientOptions,
  XDMConversationMessage,
  XDMConversationMessagesResult,
  XDMInboxResult,
  XDMMediaCategory,
  XDMSendResult,
  XFollowUserResult,
  XLead,
  XLeadPage,
  XMediaUploadResult,
  XUnreadDMInboxResult,
  XUserLookupResult,
} from './types.js';

// ============== Response shapes ==============

interface UserLegacyRaw {
  screen_name?: string;
  can_dm?: boolean;
  created_at?: string;
  description?: string;
  followers_count?: number;
  friends_count?: number;
}

interface UserResultRaw {
  __typename?: string;
  rest_id?: string;
  id_str?: string;
  /** Base64 GraphQL global id ("User:{numericId}"); fallback if rest_id absent. */
  id?: string;
  legacy?: UserLegacyRaw;
  relationship_counts?: RelationshipCountsSource['relationship_counts'];
  dm_permissions?: { can_dm?: boolean };
  core?: { name?: string; screen_name?: string; created_at?: string };
  avatar?: { image_url?: string };
  profile_bio?: { description?: string };
  location?: { location?: string };
  verification?: { verified?: boolean };
  is_blue_verified?: boolean;
}

interface UserResponseRaw extends ApiResponseBase {
  data?: { user?: { result?: UserResultRaw } };
}

interface DmInboxResponseRaw extends ApiResponseBase {
  inbox_initial_state?: DmInboxStateRaw;
  inbox_timeline?: DmInboxStateRaw;
}

interface DmConversationResponseRaw extends ApiResponseBase {
  conversation_timeline?: DmConversationTimelineRaw;
}

// ============== Pure helpers ==============

/**
 * Walks a parsed JSON body and returns the first value whose key matches.
 * Mirrors twikit's `find_dict(..., find_one=True)` used to pull
 * `message_data` out of the nested `dm/new2.json` response.
 */
function findFirstByKey(node: unknown, key: string): unknown {
  if (node === null || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findFirstByKey(item, key);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const obj = node as Record<string, unknown>;
  if (key in obj) return obj[key];
  for (const value of Object.values(obj)) {
    const found = findFirstByKey(value, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** Decode the numeric user id from a base64 GraphQL global id ("User:123"). */
function decodeGlobalUserId(id: string | undefined): string | undefined {
  if (!id) return undefined;
  const decoded = Buffer.from(id, 'base64').toString('utf8');
  const match = decoded.match(/^User:(\d+)$/);
  return match?.[1];
}

/**
 * Decode the numeric user id in the `twid` cookie (`u%3D<id>`). Returns null
 * when the cookie is missing or malformed.
 */
export function parseUserIdFromTwid(twid: string | undefined): string | null {
  if (!twid) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(twid);
  } catch {
    return null;
  }
  const match = decoded.match(/^u=(\d+)$/);
  return match?.[1] ?? null;
}

export function mergeLeadProfile(lead: XLead, lookup: XUserLookupResult): XLead {
  return {
    ...lead,
    displayName: lookup.displayName || lead.displayName,
    profileImageUrl: lookup.profileImageUrl || lead.profileImageUrl,
    bio: lookup.bio || lead.bio,
    location: lookup.location || lead.location,
    followerCount: lookup.followerCount ?? lead.followerCount,
    followingCount: lookup.followingCount ?? lead.followingCount,
    isVerified: lookup.isVerified ?? lead.isVerified,
    canDm: lookup.canDm ?? lead.canDm,
    createdAt: lookup.createdAt || lead.createdAt,
  };
}

export function buildUserByScreenNameVariables(screenName: string): {
  screen_name: string;
  withGrokTranslatedBio: false;
} {
  return { screen_name: screenName.replace(/^@/, ''), withGrokTranslatedBio: false };
}

export function buildUserByRestIdVariables(userId: string): {
  userId: string;
  withSafetyModeUserFields: true;
} {
  return { userId: userId.trim(), withSafetyModeUserFields: true };
}

export function buildFollowersVariables(args: { userId: string; count?: number; cursor?: string }): {
  userId: string;
  count: number;
  includePromotedContent: false;
  withGrokTranslatedBio: false;
  cursor?: string;
} {
  return {
    userId: args.userId,
    count: args.count ?? 100,
    includePromotedContent: false,
    withGrokTranslatedBio: false,
    ...(args.cursor ? { cursor: args.cursor } : {}),
  };
}

export function buildCommunityMembersVariables(args: { communityId: string; count?: number; cursor?: string }): {
  communityId: string;
  count: number;
  cursor?: string;
} {
  return {
    communityId: args.communityId.trim(),
    count: args.count ?? 100,
    ...(args.cursor ? { cursor: args.cursor } : {}),
  };
}

/**
 * Turns a `UserByScreenName` / `UserByRestId` body into a lookup result or a
 * typed error. `subject` is what the caller asked for, used in messages and
 * as the screen-name fallback when X omits it.
 */
function parseUserLookup(
  parsed: unknown,
  responseStatus: number,
  responseHeaders: Headers | undefined,
  subject: { label: string; fallbackScreenName?: string; fallbackUserId?: string },
): XUserLookupResult {
  if (!isRecord(parsed)) {
    throw new XClientError(`Failed to parse user lookup response for ${subject.label}`, 'API_ERROR', responseStatus);
  }
  const response = parsed as UserResponseRaw;
  const apiErrors = parseApiErrors(response);
  const userResult = response.data?.user?.result;

  if (!userResult) {
    const bodyError = classifyApiErrorsFromBody(apiErrors, responseStatus, responseHeaders);
    if (bodyError) throw bodyError;
    const first = apiErrors[0];
    if (first) {
      throw new XClientError(
        `User ${subject.label} not found or unavailable: ${first.message}`,
        'USER_NOT_FOUND',
        responseStatus,
        apiErrors,
      );
    }
    throw new XClientError(`User ${subject.label} not found or unavailable`, 'USER_NOT_FOUND', responseStatus);
  }

  if (userResult.__typename === 'UserUnavailable') {
    throw new XClientError(`User ${subject.label} is unavailable`, 'USER_NOT_FOUND', responseStatus);
  }

  const userId =
    userResult.rest_id || userResult.id_str || decodeGlobalUserId(userResult.id) || subject.fallbackUserId || '';
  if (!userId) {
    throw new XClientError(`Could not extract user ID for ${subject.label}`, 'API_ERROR', responseStatus);
  }

  const screenName = userResult.core?.screen_name ?? userResult.legacy?.screen_name ?? subject.fallbackScreenName ?? '';
  if (!screenName) {
    throw new XClientError(`User lookup returned no screen_name for ${subject.label}`, 'API_ERROR', responseStatus);
  }

  // dm_permissions.can_dm is the current field; legacy.can_dm is a fallback.
  const dmPermsFlag = userResult.dm_permissions?.can_dm;
  const legacyFlag = userResult.legacy?.can_dm;
  const canDm = (dmPermsFlag !== undefined ? dmPermsFlag : legacyFlag) !== false;

  const counts = extractRelationshipCounts(userResult);
  if (counts.followerCount === undefined && counts.followingCount === undefined) {
    getXClientLogger().warn(
      {
        label: subject.label,
        keys: Object.keys(userResult),
        relationshipCounts: userResult.relationship_counts ?? null,
        legacyKeys: userResult.legacy ? Object.keys(userResult.legacy) : null,
      },
      'user lookup payload did not include follower or following counts',
    );
  }

  return {
    userId,
    screenName,
    canDm,
    displayName: userResult.core?.name?.trim() || screenName,
    profileImageUrl: userResult.avatar?.image_url,
    bio: userResult.profile_bio?.description ?? userResult.legacy?.description,
    location: userResult.location?.location || undefined,
    followerCount: counts.followerCount,
    followingCount: counts.followingCount,
    isVerified: userResult.is_blue_verified === true || userResult.verification?.verified === true,
    createdAt: userResult.core?.created_at ?? userResult.legacy?.created_at,
  };
}

interface JsonRequestResult {
  status: number;
  headers: Headers;
  text: string;
  parsed: unknown;
}

/** Gaussian delay between min and max (inclusive). */
function gaussianDelayMs(min: number, max: number): number {
  const mean = (min + max) / 2;
  const std = (max - min) / 6;
  const u = 1 - Math.random();
  const v = Math.random();
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  return Math.min(max, Math.max(min, Math.round(mean + z * std)));
}

/**
 * Looks up a user by numeric id with `UserByRestId`, without a client
 * instance. Used to verify which X user a freshly imported cookie jar
 * belongs to before an account record exists.
 */
export async function lookupUserByRestId(args: {
  auth: XAuthCookies;
  userId: string;
  proxyUrl?: string;
  userAgent?: string;
  bearerToken?: string;
  queryId?: string;
}): Promise<XUserLookupResult> {
  const bearerToken = args.bearerToken ?? DEFAULT_X_BEARER_TOKEN;
  const userAgent = args.userAgent ?? CHROME_120_USER_AGENT;

  const attempt = async (queryId: string): Promise<XUserLookupResult> => {
    const url = new URL(`https://x.com/i/api/graphql/${queryId}/UserByRestId`);
    url.searchParams.set('variables', JSON.stringify(buildUserByRestIdVariables(args.userId)));
    // Match twikit: UserByRestId uses USER_FEATURES only, no fieldToggles.
    url.searchParams.set('features', USER_FEATURES);

    // The transaction id is bootstrapped through the SAME proxy that issues
    // this request. If that bootstrap fails, continue without the header;
    // the caller's retry loop swaps proxies before a user sees an error.
    const headers = await buildGraphqlHeaders(args.auth, bearerToken, userAgent, url.toString(), {
      referer: 'https://x.com/home',
      proxyUrl: args.proxyUrl,
      requireTransactionId: false,
    });

    let status = 0;
    let responseHeaders: Headers | undefined;
    let text = '';
    let parsed: unknown = null;
    try {
      const response = await fetchImpersonated(url.toString(), { method: 'GET', headers, proxyUrl: args.proxyUrl });
      status = response.status;
      responseHeaders = response.headers;
      applySetCookieRotation(args.auth, response.headers);
      text = await response.text();
      parsed = tryParseJson(text);
      if (!response.ok) {
        throw classifyNonOkResponse(status, text, parsed, url.toString(), response.headers);
      }
    } catch (err) {
      if (err instanceof XClientError) throw err;
      throw new XClientError(
        `Network error looking up user by ID ${args.userId}: ${(err as Error).message}`,
        'PROXY_ERROR',
      );
    }
    return parseUserLookup(parsed, status, responseHeaders, {
      label: `id ${args.userId}`,
      fallbackUserId: args.userId,
    });
  };

  // Try the bundled default first; only scrape the bundle when X has rotated
  // the id, since the bundle-fetch path is the less reliable one from
  // datacenter egress.
  const defaultQueryId = args.queryId ?? DEFAULT_QUERY_IDS.userByRestId;
  try {
    return await attempt(defaultQueryId);
  } catch (err) {
    if (err instanceof XClientError && err.code === 'QUERY_ID_STALE') {
      invalidateManifestCache();
      const discoveredId = await getQueryId('UserByRestId');
      if (discoveredId && discoveredId !== defaultQueryId) {
        getXClientLogger().info({ from: defaultQueryId, to: discoveredId }, 'UserByRestId query id updated');
        return await attempt(discoveredId);
      }
    }
    throw err;
  }
}

// ============== Client ==============

export class XClient {
  private readonly auth: XAuthCookies;
  private readonly proxyUrl: string | undefined;
  private readonly userAgent: string;
  private readonly bearerToken: string;
  private readonly onAuthCookiesChanged: XClientOptions['onAuthCookiesChanged'];
  private queryIds: XQueryIds;
  private cachedSenderUserId: string | null = null;
  /** Limiter bucket key. When undefined the proactive limiter is a no-op. */
  public accountId: string | undefined;

  constructor(options: XClientOptions) {
    this.auth = options.auth;
    this.proxyUrl = options.proxyUrl;
    this.userAgent = options.userAgent ?? CHROME_120_USER_AGENT;
    this.bearerToken = options.bearerToken ?? DEFAULT_X_BEARER_TOKEN;
    this.onAuthCookiesChanged = options.onAuthCookiesChanged;
    this.accountId = options.accountId;
    this.queryIds = { ...DEFAULT_QUERY_IDS, ...(options.queryIds ?? {}) };
  }

  // ---------- pacing, cookies, query ids ----------

  /**
   * Pre-flight `acquireLimiter` so we pace instead of bursting into 429s,
   * plus a reporter that halves this bucket's capacity for 1h if X still
   * rate-limits us. Mirrors Scweet's TokenBucketLimiter + reactive throttle.
   */
  private async withLimiter<T>(operation: LimiterOperation, fn: () => Promise<T>): Promise<T> {
    await acquireLimiter(this.accountId, operation);
    try {
      return await fn();
    } catch (err) {
      if (err instanceof XClientError && err.code === 'X_RATE_LIMITED') {
        reportRateLimited(this.accountId, operation);
      }
      throw err;
    }
  }

  private async handleSetCookieRotation(headers: Headers): Promise<void> {
    const changed = applySetCookieRotation(this.auth, headers);
    if (!changed || !this.onAuthCookiesChanged) return;
    await this.onAuthCookiesChanged({
      authToken: this.auth.authToken,
      ct0: this.auth.ct0,
      ...(this.auth.twid ? { twid: this.auth.twid } : {}),
    });
  }

  private commonHeaders(referer: string): Record<string, string> {
    return buildCommonHeaders(this.auth, this.bearerToken, this.userAgent, { referer });
  }

  private graphqlHeaders(requestUrl: string, options: GraphqlHeaderOptions): Promise<Record<string, string>> {
    return buildGraphqlHeaders(this.auth, this.bearerToken, this.userAgent, requestUrl, {
      proxyUrl: this.proxyUrl,
      ...options,
    });
  }

  /**
   * One x.com request: send, rotate cookies, buffer the body, parse JSON,
   * classify a non-2xx. Transport failures become PROXY_ERROR with `what`
   * in the message.
   */
  private async requestJson(
    url: string,
    init: Omit<ImpersonatedFetchOptions, 'proxyUrl'>,
    what: string,
    options: { classifyUrl?: string; nullOn404?: boolean } = {},
  ): Promise<JsonRequestResult | null> {
    try {
      const response = await fetchImpersonated(url, { ...init, proxyUrl: this.proxyUrl });
      await this.handleSetCookieRotation(response.headers);
      const text = await response.text();
      const parsed = tryParseJson(text);
      if (options.nullOn404 && response.status === 404) {
        return null;
      }
      if (!response.ok) {
        throw classifyNonOkResponse(response.status, text, parsed, options.classifyUrl, response.headers);
      }
      return { status: response.status, headers: response.headers, text, parsed };
    } catch (err) {
      if (err instanceof XClientError) throw err;
      throw new XClientError(`Network error ${what}: ${(err as Error).message}`, 'PROXY_ERROR');
    }
  }

  /** Throws when a 2xx body carries `errors[]`; returns the parsed body otherwise. */
  private rejectBodyErrors(result: JsonRequestResult, what: string): unknown {
    const apiErrors = parseApiErrors(result.parsed as ApiResponseBase);
    const bodyError = classifyApiErrorsFromBody(apiErrors, result.status, result.headers);
    if (bodyError) throw bodyError;
    const first = apiErrors[0];
    if (first) {
      throw new XClientError(
        `${what} failed: ${first.message || JSON.stringify(first)}`,
        'API_ERROR',
        result.status,
        apiErrors,
      );
    }
    return result.parsed;
  }

  private async preferDiscoveredQueryId(opKey: keyof XQueryIds, opName: OperationName): Promise<string> {
    setQueryIdDiscoveryCookie?.(buildCookieHeader(this.auth));
    const discoveredId = await getQueryId(opName);
    if (discoveredId && discoveredId !== this.queryIds[opKey]) {
      getXClientLogger().info(
        { op: opName, from: this.queryIds[opKey], to: discoveredId },
        'query id preloaded from manifest',
      );
      this.queryIds = { ...this.queryIds, [opKey]: discoveredId };
    }
    return this.queryIds[opKey];
  }

  /**
   * Runs `operation(queryId)` with the current id for `opKey`. On
   * QUERY_ID_STALE, re-discovers the id from x.com's bundle, updates the
   * in-memory table and retries once. If discovery returns the same id the
   * operation is retried once anyway in case the failure was transient.
   */
  private async withQueryIdAutoRefresh<T>(
    opKey: keyof XQueryIds,
    opName: OperationName,
    operation: (queryId: string) => Promise<T>,
  ): Promise<T> {
    const log = getXClientLogger();
    const initialQueryId = await this.preferDiscoveredQueryId(opKey, opName);
    try {
      return await operation(initialQueryId);
    } catch (err) {
      if (err instanceof XClientError && err.code === 'QUERY_ID_STALE') {
        log.info({ op: opName }, 'query id is stale; attempting auto-discovery');
        invalidateManifestCache();
        invalidateClientTransaction(this.proxyUrl);
        const newId = await getQueryId(opName);
        if (newId && newId !== this.queryIds[opKey]) {
          log.info({ op: opName, from: this.queryIds[opKey], to: newId }, 'query id updated');
          this.queryIds = { ...this.queryIds, [opKey]: newId };
          return await operation(newId);
        }
        log.info({ op: opName }, 'auto-discovery returned the same query id; retrying once');
        return await operation(this.queryIds[opKey]);
      }
      throw err;
    }
  }

  private async preferDiscoveredFollowerQueryIds(): Promise<void> {
    const discovered = await discoverFollowerQueryIds();
    const updates: Partial<XQueryIds> = {};
    if (discovered.followers && discovered.followers !== this.queryIds.followers) {
      updates.followers = discovered.followers;
    }
    if (discovered.following && discovered.following !== this.queryIds.following) {
      updates.following = discovered.following;
    }
    if (discovered.blueVerifiedFollowers && discovered.blueVerifiedFollowers !== this.queryIds.blueVerifiedFollowers) {
      updates.blueVerifiedFollowers = discovered.blueVerifiedFollowers;
    }
    if (Object.keys(updates).length === 0) return;
    getXClientLogger().info({ updates }, 'follower query ids preloaded from manifest');
    this.queryIds = { ...this.queryIds, ...updates };
  }

  /**
   * Follower variant of the auto-refresh: both Followers and
   * BlueVerifiedFollowers ids are refreshed together, and transient
   * transport or 5xx failures get one retry after a short backoff.
   */
  private async withFollowersAutoRefreshRetry<T>(
    verifiedOnly: boolean,
    operation: (followersId: string, blueVerifiedId: string) => Promise<T>,
  ): Promise<T> {
    const log = getXClientLogger();
    const activeOp = verifiedOnly ? 'BlueVerifiedFollowers' : 'Followers';
    await this.preferDiscoveredFollowerQueryIds();
    try {
      return await operation(this.queryIds.followers, this.queryIds.blueVerifiedFollowers);
    } catch (err) {
      if (err instanceof XClientError && err.code === 'QUERY_ID_STALE') {
        log.info({ op: activeOp }, 'query id is stale; attempting auto-discovery');
        invalidateManifestCache();
        invalidateClientTransaction(this.proxyUrl);
        setQueryIdDiscoveryCookie?.(buildCookieHeader(this.auth));
        const discovered = await discoverFollowerQueryIds();
        const newFollowers = discovered.followers ?? this.queryIds.followers;
        const newFollowing = discovered.following ?? this.queryIds.following;
        const newBlueVerified = discovered.blueVerifiedFollowers ?? this.queryIds.blueVerifiedFollowers;
        const currentActive = verifiedOnly ? this.queryIds.blueVerifiedFollowers : this.queryIds.followers;
        const newActive = verifiedOnly ? newBlueVerified : newFollowers;

        if (newActive && newActive !== currentActive) {
          log.info({ op: activeOp, from: currentActive, to: newActive }, 'query id updated');
          this.queryIds = {
            ...this.queryIds,
            followers: newFollowers,
            following: newFollowing,
            blueVerifiedFollowers: newBlueVerified,
          };
          return await operation(newFollowers, newBlueVerified);
        }
        log.info({ op: activeOp }, 'auto-discovery returned the same query id; retrying once');
        return await operation(this.queryIds.followers, this.queryIds.blueVerifiedFollowers);
      }
      if (shouldRetryFollowersRequestError(err)) {
        const e = err as XClientError;
        log.warn(
          { op: activeOp, httpStatus: e.httpStatus, code: e.code },
          'request failed transiently; retrying once after short backoff',
        );
        await new Promise((resolve) => setTimeout(resolve, 750));
        return await operation(this.queryIds.followers, this.queryIds.blueVerifiedFollowers);
      }
      throw err;
    }
  }

  // ---------- identity ----------

  /**
   * The X user id of the authenticated account, read from the `twid` cookie
   * with no API call.
   */
  getSenderUserId(): string {
    if (this.cachedSenderUserId) return this.cachedSenderUserId;
    const fromTwid = parseUserIdFromTwid(this.auth.twid);
    if (fromTwid) {
      this.cachedSenderUserId = fromTwid;
      return fromTwid;
    }
    throw new XClientError(
      'Cannot determine sender user ID: twid cookie is missing or malformed. Ensure the session includes the twid cookie.',
      'API_ERROR',
    );
  }

  // ---------- user lookup ----------

  async lookupUserByScreenName(screenName: string): Promise<XUserLookupResult> {
    return this.withLimiter('lookupUserByScreenName', () =>
      this.withQueryIdAutoRefresh('userByScreenName', 'UserByScreenName', (queryId) =>
        this.lookupUserByScreenNameWithQueryId(screenName, queryId),
      ),
    );
  }

  private async lookupUserByScreenNameWithQueryId(screenName: string, queryId: string): Promise<XUserLookupResult> {
    const bare = screenName.replace(/^@/, '');
    const url = new URL(`https://x.com/i/api/graphql/${queryId}/UserByScreenName`);
    url.searchParams.set('variables', JSON.stringify(buildUserByScreenNameVariables(screenName)));
    url.searchParams.set('features', USER_BY_SCREEN_NAME_FEATURES);
    url.searchParams.set('fieldToggles', USER_BY_SCREEN_NAME_FIELD_TOGGLES);

    const headers = await this.graphqlHeaders(url.toString(), { referer: `https://x.com/${bare}` });
    const result = await this.requestJson(url.toString(), { method: 'GET', headers }, `looking up user @${bare}`, {
      classifyUrl: url.toString(),
    });
    // requestJson only returns null with nullOn404, which is not set here.
    if (!result) throw new XClientError(`User @${bare} not found`, 'USER_NOT_FOUND', 404);
    return parseUserLookup(result.parsed, result.status, result.headers, {
      label: `@${bare}`,
      fallbackScreenName: bare,
    });
  }

  // ---------- DM inbox ----------

  private buildDmInboxParams(count: number, cursor?: string, options: { requireMaxId?: boolean } = {}): URLSearchParams {
    const params = new URLSearchParams();
    params.set('nsfw_filtering_enabled', 'false');
    params.set('filter_low_quality', 'true');
    params.set('include_quality', 'all');
    params.set('include_ext_profile_image_shape', '1');
    params.set('dm_secret_conversations_enabled', 'false');
    params.set('krs_registration_enabled', 'false');
    params.set('include_ext_limited_action_results', 'true');
    params.set('dm_users', 'true');
    params.set('include_groups', 'true');
    params.set('include_inbox_timelines', 'true');
    params.set('supports_reactions', 'true');
    params.set('supports_edit', 'true');
    params.set('include_ext_edit_control', 'true');
    params.set('include_ext_business_affiliations_label', 'true');
    params.set('include_ext_parody_commentary_fan_label', 'true');
    params.set(
      'ext',
      'mediaColor,altText,mediaStats,highlightedLabel,parodyCommentaryFanLabel,voiceInfo,birdwatchPivot,superFollowMetadata,unmentionInfo,editControl,article',
    );
    params.set('count', String(Math.min(Math.max(count, 1), 200)));
    if (cursor) {
      params.set('max_id', cursor);
    } else if (options.requireMaxId) {
      // X rejects the untrusted timeline when max_id is omitted entirely.
      params.set('max_id', '0');
    }
    return params;
  }

  private async fetchDmInboxState(count = 100, cursor?: string): Promise<DmInboxStateRaw> {
    const params = this.buildDmInboxParams(count, cursor);
    const url = `https://x.com/i/api/1.1/dm/inbox_initial_state.json?${params.toString()}`;
    const headers = await this.graphqlHeaders(url, { referer: 'https://x.com/messages' });
    const result = await this.requestJson(url, { method: 'GET', headers }, 'fetching DM inbox');
    const inbox = (result?.parsed as DmInboxResponseRaw | null)?.inbox_initial_state;
    if (!inbox) {
      throw new XClientError('Failed to parse DM inbox response', 'API_ERROR', result?.status);
    }
    return inbox;
  }

  /**
   * The message-request (untrusted) inbox: twikit's
   * `dm_inbox_timeline('untrusted')`. Replies from leads who do not follow
   * back land here and never appear in `inbox_initial_state`.
   */
  private async fetchUntrustedInboxTimeline(count = 100, cursor?: string): Promise<DmInboxStateRaw> {
    const params = this.buildDmInboxParams(count, cursor, { requireMaxId: true });
    const url = `https://x.com/i/api/1.1/dm/inbox_timeline/untrusted.json?${params.toString()}`;
    const headers = await this.graphqlHeaders(url, { referer: 'https://x.com/messages/requests' });
    const result = await this.requestJson(url, { method: 'GET', headers }, 'fetching untrusted DM inbox');
    const inbox = (result?.parsed as DmInboxResponseRaw | null)?.inbox_timeline;
    if (!inbox) {
      throw new XClientError('Failed to parse untrusted DM inbox response', 'API_ERROR', result?.status);
    }
    return inbox;
  }

  private async fetchDmConversationPage(
    conversationId: string,
    cursor?: { maxId?: string; minId?: string },
  ): Promise<DmConversationTimelineRaw | null> {
    const params = new URLSearchParams();
    params.set('context', 'FETCH_DM_CONVERSATION_HISTORY');
    params.set('include_ext_profile_image_shape', '1');
    params.set('dm_secret_conversations_enabled', 'false');
    params.set('krs_registration_enabled', 'false');
    params.set('include_ext_limited_action_results', 'true');
    params.set('dm_users', 'true');
    params.set('include_groups', 'true');
    params.set('include_inbox_timelines', 'true');
    params.set('supports_reactions', 'true');
    params.set('supports_edit', 'true');
    params.set('include_conversation_info', 'true');
    params.set(
      'ext',
      'mediaColor,altText,mediaStats,highlightedLabel,parodyCommentaryFanLabel,voiceInfo,birdwatchPivot,superFollowMetadata,unmentionInfo,editControl,article',
    );
    if (cursor?.maxId) params.set('max_id', cursor.maxId);
    if (cursor?.minId) params.set('min_id', cursor.minId);

    const url = `https://x.com/i/api/1.1/dm/conversation/${conversationId}.json?${params.toString()}`;
    const headers = await this.graphqlHeaders(url, { referer: `https://x.com/i/chat/${conversationId}` });
    const result = await this.requestJson(
      url,
      { method: 'GET', headers },
      `fetching DM conversation ${conversationId}`,
      { nullOn404: true },
    );
    if (!result) return null;
    return (result.parsed as DmConversationResponseRaw | null)?.conversation_timeline ?? null;
  }

  async getInboxConversations(
    args: { count?: number; cursor?: string; kind?: 'trusted' | 'untrusted' } = {},
  ): Promise<XDMInboxResult> {
    return this.withLimiter('getInboxConversations', () => this.getInboxConversationsImpl(args));
  }

  private async getInboxConversationsImpl(
    args: { count?: number; cursor?: string; kind?: 'trusted' | 'untrusted' } = {},
  ): Promise<XDMInboxResult> {
    const inbox =
      args.kind === 'untrusted'
        ? await this.fetchUntrustedInboxTimeline(args.count ?? 100, args.cursor)
        : await this.fetchDmInboxState(args.count ?? 100, args.cursor);
    const users = inbox.users ?? {};
    const senderUserId = this.getSenderUserId();

    const conversations = Object.values(inbox.conversations ?? {})
      .map((conversation) => {
        const participantIds = (conversation.participants ?? [])
          .map((participant) => participant.user_id ?? '')
          .filter(Boolean);
        const nonSelfParticipantIds = participantIds.filter((userId) => userId !== senderUserId);
        const participants = nonSelfParticipantIds.map((userId) => ({
          userId,
          screenName: users[userId]?.screen_name,
          name: users[userId]?.name,
        }));
        const conversationEntries = (inbox.entries ?? []).filter((entry) => {
          const message = extractDmMessage(entry);
          return message?.conversation_id === conversation.conversation_id;
        });
        const unreadState = deriveDmInboxConversationState({
          conversation,
          entries: conversationEntries,
          senderUserId,
        });
        return {
          conversationId: conversation.conversation_id ?? '',
          participantIds,
          participants,
          isGroupConversation: nonSelfParticipantIds.length > 1,
          ...unreadState,
        };
      })
      .filter((conversation) => conversation.conversationId.length > 0);

    return { conversations, nextCursor: inbox.cursor, hasNextPage: false };
  }

  async getUnreadInboxConversations(
    args: {
      count?: number;
      cursor?: string;
      kind?: 'trusted' | 'untrusted';
      sortBy?: 'latest_inbound' | 'latest_message';
    } = {},
  ): Promise<XUnreadDMInboxResult> {
    const inbox = await this.getInboxConversations({ count: args.count, cursor: args.cursor, kind: args.kind });
    const unreadConversations = inbox.conversations
      .filter((conversation) => conversation.isUnread)
      .sort((left, right) => {
        if (args.sortBy === 'latest_message') {
          return (right.lastMessage?.createdAt ?? 0) - (left.lastMessage?.createdAt ?? 0);
        }
        return (
          (right.latestInboundMessageAt ?? right.lastMessage?.createdAt ?? 0) -
          (left.latestInboundMessageAt ?? left.lastMessage?.createdAt ?? 0)
        );
      });
    return { ...inbox, unreadConversations };
  }

  async getConversationMessages(args: {
    conversationId: string;
    limit?: number;
    beforeSentAt?: number;
    /**
     * When set, fetches only messages newer than this entry id (incremental
     * sync via X's `min_id`). Skips backfill pagination.
     */
    minEntryId?: string;
  }): Promise<XDMConversationMessagesResult | null> {
    return this.withLimiter('getConversationMessages', () => this.getConversationMessagesImpl(args));
  }

  private async getConversationMessagesImpl(args: {
    conversationId: string;
    limit?: number;
    beforeSentAt?: number;
    minEntryId?: string;
  }): Promise<XDMConversationMessagesResult | null> {
    const maxMessages = Math.min(args.limit ?? 50, 50);
    const senderUserId = this.getSenderUserId();
    const collected: XDMConversationMessage[] = [];
    let cursor: { maxId?: string; minId?: string } | undefined = args.minEntryId
      ? { minId: args.minEntryId }
      : undefined;
    let exhausted = false;
    const incrementalMode = Boolean(args.minEntryId);

    for (let iteration = 0; iteration < 10 && collected.length < maxMessages + 1; iteration++) {
      const page = await this.fetchDmConversationPage(args.conversationId, cursor);
      if (!page) return null;

      const pageMessages = parseDmConversationMessages(page.entries ?? [], senderUserId)
        .sort((left, right) => right.createdAt - left.createdAt)
        .filter((message) => (args.beforeSentAt === undefined ? true : message.createdAt < args.beforeSentAt));
      collected.push(...pageMessages);

      if (incrementalMode) {
        exhausted = true;
        break;
      }
      exhausted = page.status === 'AT_END' || !page.min_entry_id;
      if (exhausted) break;
      cursor = { maxId: page.min_entry_id };
    }

    const pageMessages = collected.sort((left, right) => right.createdAt - left.createdAt).slice(0, maxMessages);
    const oldest = pageMessages[pageMessages.length - 1];
    return {
      conversationId: args.conversationId,
      messages: pageMessages.reverse(),
      nextCursor: pageMessages.length === maxMessages ? (oldest?.createdAt ?? null) : null,
      hasMore: collected.length > maxMessages || !exhausted,
    };
  }

  /**
   * Resolves a one-to-one thread by screen name: direct conversation ids
   * first, then the trusted inbox, then the message-request inbox. Group DMs
   * containing the user are never returned.
   */
  async getConversationMessagesByScreenName(args: {
    screenName: string;
    limit?: number;
    beforeSentAt?: number;
    minEntryId?: string;
  }): Promise<{
    user: XUserLookupResult;
    conversationId: string | null;
    messages: XDMConversationMessage[];
    nextCursor: number | null;
    hasMore: boolean;
  }> {
    const user = await this.lookupUserByScreenName(args.screenName);
    const senderUserId = this.getSenderUserId();
    // The canonical (sorted) id first; X tolerates the other order too.
    const candidateIds = Array.from(
      new Set([
        buildDmConversationId(senderUserId, user.userId),
        `${senderUserId}-${user.userId}`,
        `${user.userId}-${senderUserId}`,
      ]),
    );

    for (const conversationId of candidateIds) {
      const result = await this.getConversationMessages({
        conversationId,
        limit: args.limit,
        beforeSentAt: args.beforeSentAt,
        minEntryId: args.minEntryId,
      });
      if (result) {
        return {
          user,
          conversationId: result.conversationId,
          messages: result.messages,
          nextCursor: result.nextCursor,
          hasMore: result.hasMore,
        };
      }
    }

    const inboxes = [await this.getInboxConversations({ count: 200 })];
    try {
      inboxes.push(await this.getInboxConversations({ count: 200, kind: 'untrusted' }));
    } catch (err) {
      // Message-request inbox access is best-effort; some accounts lack it.
      getXClientLogger().warn(
        { screenName: args.screenName, err: err instanceof Error ? err.message : String(err) },
        'failed to search untrusted DM inbox',
      );
    }

    const conversation = inboxes
      .flatMap((inbox) => inbox.conversations)
      .find((entry) => isOneToOneInboxConversation(entry, senderUserId, user.userId));

    if (!conversation) {
      return { user, conversationId: null, messages: [], nextCursor: null, hasMore: false };
    }

    const result = await this.getConversationMessages({
      conversationId: conversation.conversationId,
      limit: args.limit,
      beforeSentAt: args.beforeSentAt,
      minEntryId: args.minEntryId,
    });
    return {
      user,
      conversationId: conversation.conversationId,
      messages: result?.messages ?? [],
      nextCursor: result?.nextCursor ?? null,
      hasMore: result?.hasMore ?? false,
    };
  }

  // ---------- lead scraping ----------

  private async fetchTimelineJson(url: URL, referer: string, what: string): Promise<unknown> {
    const headers = await this.graphqlHeaders(url.toString(), { referer });
    const result = await this.requestJson(url.toString(), { method: 'GET', headers }, what, {
      classifyUrl: url.toString(),
    });
    if (!result) throw new XClientError(`${what}: unexpected empty result`, 'API_ERROR');
    return this.rejectBodyErrors(result, what);
  }

  async getFollowers(args: {
    username: string;
    cursor?: string;
    count?: number;
    verifiedOnly?: boolean;
  }): Promise<XLeadPage> {
    return this.withLimiter('getFollowers', () => this.getFollowersImpl(args));
  }

  private async getFollowersImpl(args: {
    username: string;
    cursor?: string;
    count?: number;
    verifiedOnly?: boolean;
  }): Promise<XLeadPage> {
    const screenName = args.username.replace(/^@/, '').trim();
    return this.withFollowersAutoRefreshRetry(args.verifiedOnly ?? false, async (followersId, blueVerifiedId) => {
      const lookup = await this.lookupForScrape(screenName, 'followers');
      const endpointName = args.verifiedOnly ? 'BlueVerifiedFollowers' : 'Followers';
      const queryId = args.verifiedOnly ? blueVerifiedId : followersId;
      const url = new URL(`https://x.com/i/api/graphql/${queryId}/${endpointName}`);
      url.searchParams.set(
        'variables',
        JSON.stringify(buildFollowersVariables({ userId: lookup.userId, count: args.count, cursor: args.cursor })),
      );
      url.searchParams.set('features', FOLLOWERS_FEATURES);
      url.searchParams.set('fieldToggles', TIMELINE_FIELD_TOGGLES);
      const refererSuffix = args.verifiedOnly ? 'verified_followers' : 'followers';
      const parsed = await this.fetchTimelineJson(
        url,
        `https://x.com/${screenName}/${refererSuffix}`,
        `fetching followers for @${screenName}`,
      );
      return parseFollowersTimelineResponse(parsed, { forceVerified: args.verifiedOnly });
    });
  }

  private async lookupForScrape(screenName: string, what: string): Promise<XUserLookupResult> {
    try {
      return await this.lookupUserByScreenName(screenName);
    } catch (err) {
      if (err instanceof XClientError) {
        throw new XClientError(
          `User lookup for @${screenName} failed before fetching ${what}: ${err.message}`,
          err.code,
          err.httpStatus,
          err.apiErrors,
        );
      }
      throw err;
    }
  }

  /** Accounts a user follows. Same envelope as Followers, its own query id. */
  async getFollowing(args: { username: string; cursor?: string; count?: number }): Promise<XLeadPage> {
    return this.withLimiter('getFollowing', () => this.getFollowingImpl(args));
  }

  private async getFollowingImpl(args: { username: string; cursor?: string; count?: number }): Promise<XLeadPage> {
    const screenName = args.username.replace(/^@/, '').trim();
    const lookup = await this.lookupForScrape(screenName, 'following');
    return this.withQueryIdAutoRefresh('following', 'Following', async (followingQueryId) => {
      const url = new URL(`https://x.com/i/api/graphql/${followingQueryId}/Following`);
      url.searchParams.set(
        'variables',
        JSON.stringify(buildFollowersVariables({ userId: lookup.userId, count: args.count, cursor: args.cursor })),
      );
      url.searchParams.set('features', FOLLOWERS_FEATURES);
      url.searchParams.set('fieldToggles', TIMELINE_FIELD_TOGGLES);
      const parsed = await this.fetchTimelineJson(
        url,
        `https://x.com/${screenName}/following`,
        `fetching following for @${screenName}`,
      );
      return parseFollowersTimelineResponse(parsed, { forceVerified: false });
    });
  }

  async getCommunityMembers(args: { communityId: string; count?: number; cursor?: string }): Promise<XLeadPage> {
    return this.withLimiter('getCommunityMembers', () =>
      this.withQueryIdAutoRefresh('communityMembers', 'membersSliceTimeline_Query', (queryId) =>
        this.getCommunityMembersWithQueryId(args, queryId),
      ),
    );
  }

  private async getCommunityMembersWithQueryId(
    args: { communityId: string; count?: number; cursor?: string },
    queryId: string,
  ): Promise<XLeadPage> {
    const communityId = args.communityId.trim();
    const url = new URL(`https://x.com/i/api/graphql/${queryId}/membersSliceTimeline_Query`);
    url.searchParams.set(
      'variables',
      JSON.stringify(buildCommunityMembersVariables({ communityId, count: args.count, cursor: args.cursor })),
    );
    url.searchParams.set('features', FOLLOWERS_FEATURES);
    url.searchParams.set('fieldToggles', TIMELINE_FIELD_TOGGLES);
    const referer = `https://x.com/i/communities/${communityId}/members`;

    let headers: Record<string, string>;
    try {
      headers = await this.graphqlHeaders(url.toString(), { referer });
    } catch (error) {
      if (!isTransactionIdBootstrapProxyError(error)) throw error;
      getXClientLogger().warn(
        { communityId, err: error.message },
        'retrying community members request without x-client-transaction-id after bootstrap failure',
      );
      headers = this.commonHeaders(referer);
    }
    const what = `fetching community members for ${communityId}`;
    const result = await this.requestJson(url.toString(), { method: 'GET', headers }, what, {
      classifyUrl: url.toString(),
    });
    if (!result) throw new XClientError(`${what}: unexpected empty result`, 'API_ERROR');
    const parsed = this.rejectBodyErrors(result, what);
    const page = parseCommunityMembersTimelineResponse(parsed);

    // Community slices ship lean user objects; most members come back with
    // zero counts. Backfill via per-member lookup, but CAP how many per page:
    // enriching every one of ~100 members fired ~100 lookups per page and
    // drained the per-account lookup budget mid-scrape.
    const MAX_ENRICH_PER_PAGE = 20;
    const usersNeedingEnrichment = page.users
      .filter((user) => user.followerCount === 0 && user.followingCount === 0)
      .slice(0, MAX_ENRICH_PER_PAGE);
    if (usersNeedingEnrichment.length === 0) return page;

    const enrichments = await Promise.allSettled(
      usersNeedingEnrichment.map(async (user) => ({
        username: user.username,
        lookup: await this.lookupUserByScreenName(user.username),
      })),
    );
    const lookupByUsername = new Map<string, XUserLookupResult>();
    for (const enrichment of enrichments) {
      if (enrichment.status === 'fulfilled') {
        lookupByUsername.set(enrichment.value.username, enrichment.value.lookup);
      }
    }
    return {
      ...page,
      users: page.users.map((user) => {
        const lookup = lookupByUsername.get(user.username);
        return lookup ? mergeLeadProfile(user, lookup) : user;
      }),
    };
  }

  async searchUsers(args: { query: string; cursor?: string; count?: number }): Promise<XLeadPage> {
    return this.withLimiter('searchUsers', () =>
      this.withQueryIdAutoRefresh('searchTimeline', 'SearchTimeline', async (queryId) => {
        const variables: Record<string, unknown> = {
          rawQuery: args.query,
          count: args.count ?? 100,
          querySource: 'typed_query',
          product: 'People',
        };
        if (args.cursor) variables.cursor = args.cursor;
        const url = new URL(`https://x.com/i/api/graphql/${queryId}/SearchTimeline`);
        url.searchParams.set('variables', JSON.stringify(variables));
        url.searchParams.set('features', SEARCH_TIMELINE_FEATURES);
        url.searchParams.set('fieldToggles', TIMELINE_FIELD_TOGGLES);
        const parsed = await this.fetchTimelineJson(
          url,
          `https://x.com/search?q=${encodeURIComponent(args.query)}&src=typed_query&f=user`,
          `during user search for "${args.query}"`,
        );
        return parseSearchUsersResponse(parsed);
      }),
    );
  }

  async searchRepliers(args: { tweetId: string; cursor?: string; count?: number }): Promise<XLeadPage> {
    return this.withLimiter('searchRepliers', () =>
      this.withQueryIdAutoRefresh('searchTimeline', 'SearchTimeline', async (queryId) => {
        const variables: Record<string, unknown> = {
          rawQuery: `conversation_id:${args.tweetId}`,
          count: args.count ?? 100,
          querySource: 'tweet_detail',
          product: 'Latest',
        };
        if (args.cursor) variables.cursor = args.cursor;
        const url = new URL(`https://x.com/i/api/graphql/${queryId}/SearchTimeline`);
        url.searchParams.set('variables', JSON.stringify(variables));
        url.searchParams.set('features', SEARCH_TIMELINE_FEATURES);
        url.searchParams.set('fieldToggles', TIMELINE_FIELD_TOGGLES);
        const parsed = await this.fetchTimelineJson(
          url,
          `https://x.com/i/status/${args.tweetId}`,
          `fetching repliers for tweet ${args.tweetId}`,
        );
        return parseSearchRepliersResponse(parsed);
      }),
    );
  }

  // ---------- media ----------

  /**
   * Chunked upload to `upload.twitter.com`: INIT, APPEND, FINALIZE, then
   * STATUS polling for async-processed gif/video. Uses plain undici through
   * the account's proxy: the binary multipart payload is awkward to pass
   * through the Go sidecar and upload.twitter.com is far less aggressive
   * about TLS fingerprinting than x.com.
   */
  async uploadMedia(args: {
    data: Buffer;
    mimeType: string;
    category: XDMMediaCategory;
    /** Chunk size, default 4 MB, capped at 8 MB per X's limits. */
    chunkSize?: number;
    /** Poll timeout for async-processed media. Default 60s. */
    processingTimeoutMs?: number;
  }): Promise<XMediaUploadResult> {
    return this.withLimiter('sendDM', () => this.uploadMediaImpl(args));
  }

  private async uploadMediaImpl(args: {
    data: Buffer;
    mimeType: string;
    category: XDMMediaCategory;
    chunkSize?: number;
    processingTimeoutMs?: number;
  }): Promise<XMediaUploadResult> {
    const totalBytes = args.data.length;
    if (totalBytes === 0) {
      throw new XClientError('Cannot upload empty media payload', 'API_ERROR');
    }
    const chunkSize = Math.min(args.chunkSize ?? 4 * 1024 * 1024, 8 * 1024 * 1024);
    const baseUrl = 'https://upload.twitter.com/i/media/upload.json';
    const baseHeaders = this.commonHeaders('https://x.com/messages');
    // The upload endpoint expects x-www-form-urlencoded (INIT/FINALIZE/STATUS)
    // or multipart/form-data (APPEND); the shared JSON content-type would 400.
    delete baseHeaders['content-type'];
    const dispatcher = this.proxyUrl ? new ProxyAgent(this.proxyUrl) : undefined;

    const sendUploadRequest = async (
      method: 'GET' | 'POST',
      params: URLSearchParams,
      body?: { contentType: string; payload: Buffer | UndiciFormData },
    ) => {
      const url = `${baseUrl}?${params.toString()}`;
      const headers: Record<string, string> = { ...baseHeaders };
      if (body?.contentType) headers['content-type'] = body.contentType;
      // FormData supplies its own boundary; never pre-set content-type.
      if (body && body.payload instanceof UndiciFormData) delete headers['content-type'];

      const response = await undiciFetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : body.payload,
        dispatcher,
      });
      await this.handleSetCookieRotation(response.headers as unknown as Headers);
      const responseText = await response.text();
      const parsed = tryParseJson(responseText);
      if (!response.ok) {
        throw classifyNonOkResponse(response.status, responseText, parsed, url, response.headers as unknown as Headers);
      }
      return { parsed, responseText, status: response.status };
    };

    // ---- INIT ----
    const initResponse = await sendUploadRequest(
      'POST',
      new URLSearchParams({
        command: 'INIT',
        total_bytes: String(totalBytes),
        media_type: args.mimeType,
        media_category: args.category,
      }),
    );
    if (!isRecord(initResponse.parsed)) {
      throw new XClientError('Media upload INIT returned no body', 'API_ERROR');
    }
    const mediaIdString =
      (initResponse.parsed['media_id_string'] as string | undefined) ??
      (initResponse.parsed['media_id'] != null ? String(initResponse.parsed['media_id']) : undefined);
    if (!mediaIdString) {
      throw new XClientError('Media upload INIT missing media_id_string', 'API_ERROR');
    }
    const expiresAfterSecs = initResponse.parsed['expires_after_secs'] as number | undefined;

    // ---- APPEND ----
    for (let segmentIndex = 0, offset = 0; offset < totalBytes; segmentIndex++) {
      const end = Math.min(offset + chunkSize, totalBytes);
      const chunk = args.data.subarray(offset, end);
      const form = new UndiciFormData();
      // Copy into a fresh ArrayBuffer so the Blob types line up.
      const chunkCopy = new Uint8Array(chunk.byteLength);
      chunkCopy.set(chunk);
      form.append('media', new Blob([chunkCopy], { type: 'application/octet-stream' }), 'blob');
      await sendUploadRequest(
        'POST',
        new URLSearchParams({ command: 'APPEND', media_id: mediaIdString, segment_index: String(segmentIndex) }),
        { contentType: '', payload: form },
      );
      offset = end;
    }

    // ---- FINALIZE ----
    const finalizeResponse = await sendUploadRequest(
      'POST',
      new URLSearchParams({ command: 'FINALIZE', media_id: mediaIdString }),
    );

    // ---- STATUS (only when X reports async processing) ----
    type ProcessingInfo = { state?: string; check_after_secs?: number; error?: { message?: string } };
    const processingInfo = isRecord(finalizeResponse.parsed)
      ? (finalizeResponse.parsed['processing_info'] as ProcessingInfo | undefined)
      : undefined;
    if (processingInfo && processingInfo.state && processingInfo.state !== 'succeeded') {
      const deadline = Date.now() + (args.processingTimeoutMs ?? 60_000);
      let info = processingInfo;
      while (Date.now() < deadline) {
        if (info.error?.message) {
          throw new XClientError(`Media processing failed: ${info.error.message}`, 'API_ERROR');
        }
        if (info.state === 'succeeded') break;
        if (info.state === 'failed') {
          throw new XClientError('Media processing failed', 'API_ERROR');
        }
        const waitSecs = Math.max(1, Math.min(info.check_after_secs ?? 1, 10));
        await new Promise((resolve) => setTimeout(resolve, waitSecs * 1000));
        const statusResponse = await sendUploadRequest(
          'GET',
          new URLSearchParams({ command: 'STATUS', media_id: mediaIdString }),
        );
        const next = isRecord(statusResponse.parsed)
          ? (statusResponse.parsed['processing_info'] as ProcessingInfo | undefined)
          : undefined;
        if (!next) break;
        info = next;
      }
      if (info.state !== 'succeeded') {
        throw new XClientError(
          `Media processing did not complete in time (state=${info.state ?? 'unknown'})`,
          'API_ERROR',
        );
      }
    }

    return { mediaId: mediaIdString, size: totalBytes, expiresAfterSecs, category: args.category };
  }

  // ---------- DM send ----------

  /**
   * Sends a DM via `POST /1.1/dm/new2.json`, mirroring twikit's payload:
   * the conversation is addressed by `conversation_id = "{recipient}-{sender}"`
   * with the companion fields the web client sends. The inbox-style response
   * is walked for the first `message_data` entry.
   */
  async sendDM(args: {
    recipientId: string;
    text: string;
    mediaId?: string;
    replyToDmId?: string;
  }): Promise<XDMSendResult> {
    return this.withLimiter('sendDM', () => this.sendDMImpl(args));
  }

  private async sendDMImpl(args: {
    recipientId: string;
    text: string;
    mediaId?: string;
    replyToDmId?: string;
  }): Promise<XDMSendResult> {
    const senderId = this.getSenderUserId();
    const conversationId = `${args.recipientId}-${senderId}`;
    const url = 'https://x.com/i/api/1.1/dm/new2.json';

    const payload: Record<string, unknown> = {
      cards_platform: 'Web-12',
      conversation_id: conversationId,
      dm_users: false,
      include_cards: 1,
      include_quote_count: true,
      recipient_ids: false,
      text: args.text,
    };
    if (args.mediaId) payload.media_id = args.mediaId;
    if (args.replyToDmId) payload.reply_to_dm_id = args.replyToDmId;

    // Keep the transaction header when it can be generated, but never block
    // a DM on a bootstrap that x.com's homepage may no longer support.
    const headers = await this.graphqlHeaders(url, { method: 'POST', requireTransactionId: false });
    const what = 'sending DM';
    const result = await this.requestJson(url, { method: 'POST', headers, body: JSON.stringify(payload) }, what);
    if (!result) throw new XClientError(`${what}: unexpected empty result`, 'API_ERROR');
    const parsed = this.rejectBodyErrors(result, 'DM send');

    const messageData = findFirstByKey(parsed, 'message_data') as Record<string, unknown> | undefined;
    const resultMessageId = (messageData?.['id'] as string | undefined) ?? '';
    const resultConversationId = (messageData?.['conversation_id'] as string | undefined) ?? conversationId;
    return { conversationId: resultConversationId, messageId: resultMessageId };
  }

  // ---------- follow ----------

  /**
   * Follows a user via `POST /i/api/1.1/friendships/create.json`, the same
   * v1.1 endpoint twikit's `follow_user` uses (there is no GraphQL mutation
   * for follow). The form flags make X return a full user object with
   * `following` / `follow_request_sent` state.
   */
  async followUser(args: { userId: string }): Promise<XFollowUserResult> {
    return this.withLimiter('followUser', () => this.followUserImpl(args));
  }

  private async followUserImpl(args: { userId: string }): Promise<XFollowUserResult> {
    const userId = args.userId.trim();
    if (!userId) {
      throw new XClientError('Cannot follow user: userId is required', 'API_ERROR');
    }
    const url = 'https://x.com/i/api/1.1/friendships/create.json';
    const form = new URLSearchParams({
      include_profile_interstitial_type: '1',
      include_blocking: '1',
      include_blocked_by: '1',
      include_followed_by: '1',
      include_want_retweets: '1',
      include_mute_edge: '1',
      include_can_dm: '1',
      include_can_media_tag: '1',
      include_ext_is_blue_verified: '1',
      include_ext_verified_type: '1',
      include_ext_profile_image_shape: '1',
      skip_status: '1',
      user_id: userId,
    });

    const headers = await this.graphqlHeaders(url, { method: 'POST', referer: `https://x.com/i/user/${userId}` });
    headers['content-type'] = 'application/x-www-form-urlencoded';

    const what = `following user ${userId}`;
    const result = await this.requestJson(url, { method: 'POST', headers, body: form.toString() }, what);
    if (!result) throw new XClientError(`${what}: unexpected empty result`, 'API_ERROR');
    if (!isRecord(result.parsed)) {
      throw new XClientError(`Failed to parse follow response for user ${userId}`, 'API_ERROR', result.status);
    }
    const parsed = this.rejectBodyErrors(result, 'Follow') as Record<string, unknown>;
    return {
      userId: stringValue(parsed.id_str) ?? stringValue(parsed.id) ?? userId,
      screenName: stringValue(parsed.screen_name),
      following: booleanValue(parsed.following),
      followRequestSent: booleanValue(parsed.follow_request_sent),
      followedBy: booleanValue(parsed.followed_by),
    };
  }

  // ---------- warmup / noise ----------

  /**
   * A lightweight read of the DM inbox updates endpoint, which the real web
   * client polls continuously while the messages tab is open. Used as a
   * session warmup before the first DM and as noise between DMs so the
   * request pattern is not a rigid lookup-then-send sequence. Errors are
   * swallowed: this must never interrupt the main flow.
   */
  async fetchInboxUpdates(): Promise<void> {
    const url =
      'https://x.com/i/api/1.1/dm/inbox_initial_state.json' +
      '?filter_low_quality=true&include_quality=all&include_blocked_by=true' +
      '&include_followed_by=true&skip_status=true&dm_secret_conversations_enabled=false' +
      '&krs_registration_enabled=true&cards_platform=Web-12&include_cards=1' +
      '&include_ext_alt_text=true&include_reply_count=1&tweet_mode=extended' +
      '&include_groups=true&include_inbox_timelines=true&include_ext_media_color=true' +
      '&supports_reactions=true&count=20';
    const headers = this.commonHeaders('https://x.com/messages');
    try {
      const response = await fetchImpersonated(url, { method: 'GET', headers, proxyUrl: this.proxyUrl });
      await this.handleSetCookieRotation(response.headers);
    } catch {
      // best-effort only
    }
  }

  /**
   * Short session warmup before the first DM of a new session: a passive
   * inbox read followed by a 1.5 to 4 second Gaussian pause, like a user
   * opening the messages tab before composing.
   */
  async performSessionWarmup(): Promise<void> {
    await this.fetchInboxUpdates();
    await new Promise((resolve) => setTimeout(resolve, gaussianDelayMs(1500, 4000)));
  }
}
