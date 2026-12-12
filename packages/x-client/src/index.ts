/**
 * @xeno/x-client
 *
 * Cookie-auth X/Twitter client with Chrome TLS impersonation, extracted from
 * DMpro's automation worker. This package stays free of any datastore, HTTP
 * framework or process-global configuration: the caller supplies cookies, a
 * proxy URL, pacing and an optional logger, and gets back typed results or a
 * typed XClientError.
 */

export const X_CLIENT_VERSION = '0.1.0';

export { XClient, lookupUserByRestId, mergeLeadProfile, parseUserIdFromTwid } from './client.js';
export {
  buildCommunityMembersVariables,
  buildFollowersVariables,
  buildUserByRestIdVariables,
  buildUserByScreenNameVariables,
} from './client.js';
export { XClientError, type XClientErrorCode, type XApiError } from './errors.js';
export {
  buildAuthorizeUrl,
  createOAuthState,
  createPkcePair,
  exchangeCodeForTokens,
  listDmEvents,
  postTweet,
  refreshTokens,
  sendDmReply,
  whoAmI,
  X_INBOUND_SCOPES,
  X_POST_SCOPES,
  type DmEvent,
  type DmEventPage,
  type OAuthTokens,
  type PkcePair,
  type PostedTweet,
  type SentDm,
  type XIdentity,
} from './official.js';
export { CookieParseError, parseCookieExport, parseCookieHeader, parseCookieInput, sessionFromCookies } from './cookies.js';
export {
  classifyApiErrorsFromBody,
  classifyHttpStatusError,
  classifyNonOkResponse,
  isTransactionIdBootstrapProxyError,
  parseApiErrors,
  shouldRetryFollowersRequestError,
} from './classify.js';
export {
  buildDmConversationId,
  deriveDmInboxConversationState,
  parseDmConversationMessages,
} from './dm-inbox.js';
export { getXClientLogger, setXClientLogger } from './logger.js';
export {
  continueLogin,
  startLogin,
  totpCode,
  XLoginError,
  type ContinueLoginInput,
  type LoginChallengeKind,
  type LoginFailureReason,
  type LoginFlowState,
  type LoginOutcome,
  type StartLoginArgs,
} from './login.js';
export {
  CHROME_120_USER_AGENT,
  disposeHttpClient,
  fetchImpersonated,
  promoteSoftRateLimit,
  type ImpersonatedFetchOptions,
  type ImpersonatedResponse,
} from './http-client.js';
export { DEFAULT_QUERY_IDS, DEFAULT_X_BEARER_TOKEN, type XQueryIds } from './query-ids.js';
export {
  discoverManifest,
  getFeatureFlags,
  getQueryId,
  invalidateManifestCache,
  type Manifest,
  type ManifestEntry,
  type OperationName,
} from './query-id-discovery.js';
export {
  configureRateLimits,
  DEFAULT_RATE_LIMITS,
  resetRateLimiter,
  TokenBucket,
  type BucketSpec,
  type LimiterOperation,
} from './token-bucket.js';
export { getClientTransactionProxies, invalidateClientTransaction, setClientTransactionProxy } from './transaction-id.js';
export { parseCommunityMembersTimelineResponse } from './parsers/community-parser.js';
export { parseFollowersTimelineResponse } from './parsers/follower-parser.js';
export { parseSearchRepliersResponse, parseSearchUsersResponse } from './parsers/search-parser.js';
export type {
  XAuthCookies,
  XCookie,
  XClientLogger,
  XClientOptions,
  XDMConversationMessage,
  XDMConversationMessagesResult,
  XDMInboxConversation,
  XDMInboxResult,
  XDMMediaCategory,
  XDMParticipant,
  XDMSendResult,
  XFollowUserResult,
  XLead,
  XLeadPage,
  XMediaUploadResult,
  XUnreadDMInboxResult,
  XUserLookupResult,
} from './types.js';
