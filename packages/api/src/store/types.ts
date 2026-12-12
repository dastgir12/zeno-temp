import type { Timestamp } from 'firebase-admin/firestore';

/** All timestamps are epoch milliseconds unless the field is a Firestore TTL. */
export type Millis = number;

export type TenantPlan = 'internal' | 'starter' | 'pro';

export interface TenantLimits {
  /** Connected X accounts. */
  accounts: number;
  dmPerAccountPerDay: number;
  followPerAccountPerDay: number;
  scrapePerAccountPerDay: number;
  /** Daily discovered leads across all providers for this tenant. */
  discoverLeadsPerDay?: number;
  /** Maximum leads allowed per single discovery request. */
  maxLeadsPerDiscover?: number;
}

export interface TenantDoc {
  name: string;
  plan: TenantPlan;
  status: 'active' | 'suspended';
  limits: TenantLimits;
  createdAt: Millis;
  updatedAt: Millis;
}

/** A human customer login identity belonging to one Tenant. */
export interface UserDoc {
  tenantId: string;
  /** Trimmed, lowercased email address. */
  email: string;
  name: string;
  /** Firebase Auth uid. Null until the first successful sign-in links the profile. */
  firebaseUid: string | null;
  /**
   * `'firebase'` when the password lives in Firebase Auth.
   * Null for Google-only users. The raw hash is not stored.
   */
  passwordHash: string | null;
  /** Stable Google `sub` claim when linked to Google Sign-In. */
  googleSub: string | null;
  /** Monotonic version incremented on `allSessions` logout. */
  tokenVersion: number;
  status: 'active' | 'disabled';
  createdAt: Millis;
  updatedAt: Millis;
  lastLoginAt: Millis | null;
}

/** Opaque refresh token record, keyed by SHA-256 hex of the token plaintext. */
export interface RefreshTokenDoc {
  userId: string;
  tenantId: string;
  familyId: string;
  /** User `tokenVersion` at issuance; mismatches invalidate the token on refresh. */
  tokenVersion: number;
  createdAt: Millis;
  expiresAt: Millis;
  replacedAt: Millis | null;
  replacedByHash: string | null;
  revokedAt: Millis | null;
}

export type ApiScope = 'accounts' | 'dm' | 'inbox' | 'follow' | 'scrape' | 'leads' | 'post' | 'keys' | 'templates';
export const ALL_SCOPES: readonly ApiScope[] = [
  'accounts',
  'dm',
  'inbox',
  'follow',
  'scrape',
  'leads',
  'post',
  'keys',
  'templates',
];

/** Keyed by the SHA-256 hex of the plaintext key. */
export interface ApiKeyDoc {
  tenantId: string;
  /** First characters of the key, shown in listings. */
  prefix: string;
  label: string;
  scopes: ApiScope[];
  createdAt: Millis;
  lastUsedAt: Millis | null;
  revokedAt: Millis | null;
}

export type AccountStatus = 'active' | 'session_expired' | 'suspended' | 'disabled';

export interface AccountDoc {
  tenantId: string;
  xUserId: string;
  screenName: string;
  displayName: string;
  status: AccountStatus;
  /** Per-account overrides; null means the tenant limit applies. */
  dmPerDay: number | null;
  followPerDay: number | null;
  /**
   * Upper-case ISO 3166 country the account's proxy exit should be in. Set
   * by the caller or from X's own account settings after login; null means
   * any country.
   */
  country: string | null;
  /** IANA time zone the send window is evaluated in; null means the country's default, else UTC. */
  timezone: string | null;
  /** Daily DM window in local HH:MM; null means the service default. Equal start and end means always open. */
  sendWindow: { start: string; end: string } | null;
  createdAt: Millis;
  updatedAt: Millis;
  lastVerifiedAt: Millis | null;
  lastError: string | null;
  /** Epoch ms of last successful inbox sync for this account, if ever synced. */
  lastInboxSyncAt?: Millis | null;
  /**
   * Official-API DM sync progress. `highWaterAt` is the newest event time below which every
   * event is known to be ingested; `resume` holds the next page of an unfinished backlog walk.
   */
  officialDmSync?: OfficialDmSyncState | null;
  /** Cookie inbox sync progress, one walk per inbox kind (same idea as `officialDmSync`). */
  cookieInboxSync?: Partial<Record<CookieInboxKind, CookieInboxSyncState | null>> | null;
}

/** The two cookie DM inboxes: followed threads, and message requests from people who do not follow back. */
export type CookieInboxKind = 'trusted' | 'untrusted';

/** Progress marker for walking one cookie DM inbox (newest conversations first) without gaps. */
export interface CookieInboxSyncState {
  /** Every conversation active at or before this epoch ms has been ingested; null before the first full walk. */
  highWaterAt: Millis | null;
  /** Set while a walk stopped at the page cap and must continue from this cursor. */
  resume: {
    cursor: string;
    /** Newest conversation time seen by the walk this cursor belongs to; becomes `highWaterAt` once it completes. */
    newestAt: Millis | null;
    savedAt: Millis;
  } | null;
}

/** Progress marker for walking the official `GET /2/dm_events` feed (newest first) without gaps. */
export interface OfficialDmSyncState {
  /** Every event created at or before this epoch ms has been ingested; null before the first full walk. */
  highWaterAt: Millis | null;
  /** Set while a walk stopped early (page cap, rate limit, error) and must continue from this page. */
  resume: {
    paginationToken: string;
    /** Newest event time seen by the walk this token belongs to; becomes `highWaterAt` once it completes. */
    newestAt: Millis | null;
    savedAt: Millis;
  } | null;
}

/** Keyed by accountId. Cookies are ciphertext; see crypto.ts. */
export interface SessionDoc {
  tenantId: string;
  accountId: string;
  cookiesEnc: string;
  rotations: number;
  createdAt: Millis;
  updatedAt: Millis;
}

export type JobType =
  | 'dm.send'
  | 'follow'
  | 'scrape.followers'
  | 'scrape.following'
  | 'scrape.search'
  | 'scrape.repliers'
  | 'scrape.community'
  | 'leads.discover'
  | 'inbox.sync'
  | 'tweet.post';

/** Job types that use the official OAuth API and need no cookie session or proxy. */
export const OFFICIAL_API_JOB_TYPES: readonly JobType[] = ['tweet.post'];

/** Job types that run through pluggable discovery providers rather than mandatory X cookies. */
export const DISCOVER_JOB_TYPES: readonly JobType[] = ['leads.discover'];

/**
 * Who a job type is for. `Record<JobType, …>` makes the compiler reject a new
 * job type until someone decides whether customers should see it in `GET /v1/jobs`.
 */
const JOB_TYPE_AUDIENCE: Record<JobType, 'customer' | 'internal'> = {
  'dm.send': 'customer',
  follow: 'customer',
  'scrape.followers': 'customer',
  'scrape.following': 'customer',
  'scrape.search': 'customer',
  'scrape.repliers': 'customer',
  'scrape.community': 'customer',
  'leads.discover': 'customer',
  'inbox.sync': 'internal',
  'tweet.post': 'customer',
};

/** Job types listed by default in `GET /v1/jobs`; background housekeeping types are left out. */
export const CUSTOMER_JOB_TYPES: readonly JobType[] = (Object.keys(JOB_TYPE_AUDIENCE) as JobType[]).filter(
  (jobType) => JOB_TYPE_AUDIENCE[jobType] === 'customer',
);

/** OAuth 2.0 user tokens for the official API, keyed by accountId. Ciphertext. */
export interface OAuthTokenDoc {
  tenantId: string;
  accountId: string;
  xUserId: string;
  tokensEnc: string;
  scope: string;
  createdAt: Millis;
  updatedAt: Millis;
}

/** A pending authorization, keyed by the OAuth `state`. Short-lived. */
export interface OAuthStateDoc {
  tenantId: string;
  codeVerifierEnc: string;
  /** Account to attach the token to, or null to find/create by the token's user. */
  accountId: string | null;
  createdAt: Millis;
  expiresAt: Millis;
}

export type JobStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export interface JobError {
  code: string;
  message: string;
}

export interface JobDoc {
  tenantId: string;
  accountId: string;
  /** Lock key used by the dispatcher (defaults to `accountId`, or `tenant:{tenantId}` when cookie-less). */
  lockKey?: string;
  type: JobType;
  payload: Record<string, unknown>;
  status: JobStatus;
  /** Higher runs first. Manual sends are 100, background work is 0. */
  priority: number;
  createdAt: Millis;
  updatedAt: Millis;
  /** Not claimable before this time (retry backoff, send window). */
  availableAt: Millis;
  attempts: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: Millis | null;
  startedAt: Millis | null;
  finishedAt: Millis | null;
  result: Record<string, unknown> | null;
  error: JobError | null;
  /** Firestore TTL: finished jobs are deleted after this. */
  expiresAt: Timestamp | null;
}

export interface AccountLockDoc {
  owner: string;
  expiresAt: Millis;
  acquiredAt: Millis;
}

export type UsageKind = 'dm' | 'follow' | 'scrape' | 'lookup' | 'discover';

/** Keyed by `${accountId}_${yyyymmdd}` in UTC. */
export interface DailyUsageDoc {
  tenantId: string;
  accountId: string;
  day: string;
  dm: number;
  follow: number;
  scrape: number;
  lookup: number;
  discover?: number;
  updatedAt: Millis;
}

export type ProxyProvider = 'webshare' | 'static';

export interface ProxyDoc {
  provider: ProxyProvider;
  address: string;
  port: number;
  /** Ciphertext of `{ username, password }`, or null for unauthenticated proxies. */
  credentialsEnc: string | null;
  country: string | null;
  healthy: boolean;
  bannedUntil: Millis | null;
  failureCount: number;
  assignedCount: number;
  lastCheckedAt: Millis | null;
  createdAt: Millis;
  updatedAt: Millis;
}

/**
 * Keyed by accountId. `proxyId` is either a `proxies/{id}` document (list
 * mode) or a residential session key `gw:{country|-}:{session}` that maps
 * to a sticky session on the gateway (residential mode).
 */
export interface ProxyAssignmentDoc {
  tenantId: string;
  proxyId: string;
  assignedAt: Millis;
}

export interface MessageDoc {
  tenantId: string;
  accountId: string;
  conversationId: string;
  xMessageId: string;
  direction: 'inbound' | 'outbound';
  counterpartyId: string;
  text: string;
  sentAt: Millis;
  jobId: string | null;
  /**
   * For an outbound reply on the official API: the inbound X message it
   * answers. This is the consent link, and it makes "one reply per inbound
   * message" checkable.
   */
  inReplyToXMessageId?: string;
  /** `official` when it travelled over the X API v2; absent for the cookie path. */
  channel?: 'official';
  createdAt: Millis;
}

export interface LeadDoc {
  tenantId: string;
  scrapeJobId: string;
  xUserId: string;
  username: string;
  displayName: string;
  bio: string | null;
  location: string | null;
  followerCount: number;
  followingCount: number;
  isVerified: boolean;
  canDm: boolean | null;
  profileImageUrl: string | null;
  createdAt: Millis;
}

export type LeadStatus = 'new' | 'contacted' | 'interested' | 'not_interested';
export type OptOutSource = 'stop_reply' | 'manual';
export type InboxMode = 'cookie' | 'official';

/**
 * Projected unified inbox thread (`conversations/{accountId}_{conversationId}`),
 * maintained by dual-mode inbox sync and live DM send/reply operations.
 */
export interface ConversationDoc {
  tenantId: string;
  accountId: string;
  conversationId: string;
  counterpartyId: string;
  counterpartyScreenName: string | null;
  counterpartyDisplayName: string | null;
  isGroup: boolean;
  mode: InboxMode;
  lastMessageId: string | null;
  lastMessageText: string | null;
  lastMessageDirection: 'inbound' | 'outbound' | null;
  lastMessageAt: Millis;
  latestInboundMessageId: string | null;
  latestInboundMessageAt: Millis | null;
  lastReadEventId: string | null;
  unreadCount: number;
  isUnread: boolean;
  leadStatus: LeadStatus | null;
  optedOut: boolean;
  createdAt: Millis;
  updatedAt: Millis;
}

/** Tenant-scoped permanent DM opt-out record, keyed by `${tenantId}_${xUserId}`. */
export interface OptOutDoc {
  tenantId: string;
  xUserId: string;
  source: OptOutSource;
  accountId: string | null;
  messageId: string | null;
  createdAt: Millis;
  /** Set when a `manual` row was upgraded to `stop_reply` because the person later sent STOP. */
  upgradedAt?: Millis;
}
export type LeadProviderName = 'definite' | 'apify' | 'x-client';
export type DiscoverMode = 'search' | 'followers' | 'following' | 'repliers' | 'community';

/**
 * Deduplicated tenant CRM lead, keyed by `${tenantId}_${xUserId}`.
 * Never stores raw usernames as primary IDs; preserves CRM fields across scrapes.
 */
export interface CrmLeadDoc {
  tenantId: string;
  /** Numeric X user ID. */
  xUserId: string;
  username: string;
  usernameLower: string;
  displayName: string;
  bio: string | null;
  location: string | null;
  followerCount: number;
  followingCount: number;
  isVerified: boolean;
  canDm: boolean | null;
  profileImageUrl: string | null;
  status: LeadStatus;
  statusUpdatedAt: Millis;
  statusUpdatedBy: 'user' | 'system';
  tags: string[];
  /** Sticky opt-out flag; never cleared by automated discovery or scrapes. */
  optedOut: boolean;
  optOutSource: OptOutSource | null;
  optedOutAt: Millis | null;
  /** Bounded provenance list of discovery/import sources (e.g. search, followers, import). */
  sources: string[];
  lastScrapeJobId: string | null;
  seenCount: number;
  firstSeenAt: Millis;
  lastSeenAt: Millis;
  /** X account IDs that have sent DMs to this lead. */
  contactedByAccountIds: string[];
  noteCount: number;
  createdAt: Millis;
  updatedAt: Millis;
}

/** Subcollection note under `crmLeads/{docId}/notes/{noteId}`. */
export interface LeadNoteDoc {
  tenantId: string;
  xUserId: string;
  body: string;
  authorId: string;
  authorName: string;
  createdAt: Millis;
}

/** Discovered lead missing a numeric `xUserId`, stored separately from CRM. */
export interface DiscoverUnresolvedDoc {
  tenantId: string;
  jobId: string;
  username: string;
  displayName: string;
  bio: string | null;
  location: string | null;
  followerCount: number;
  followingCount: number;
  isVerified: boolean;
  canDm: boolean | null;
  profileImageUrl: string | null;
  provider: LeadProviderName;
  createdAt: Millis;
}

/** Global monthly spend/budget tracking for paid discovery providers (`{provider}_{yyyymm}`). */
export interface ProviderMonthlyUsageDoc {
  provider: LeadProviderName;
  month: string;
  reservedUsd: number;
  spentUsd: number;
  leadsFetched: number;
  runs: number;
  updatedAt: Millis;
}

/** Request idempotency record preventing double-click duplicate discovery jobs. */
export interface IdempotencyKeyDoc {
  tenantId: string;
  scope: string;
  jobId: string;
  payloadHash?: string;
  createdAt: Millis;
  expiresAt: Timestamp;
}

/** Reusable tenant-scoped DM/post template (`templates/{id}`) with `{{variable}}` placeholders. */
export interface TemplateDoc {
  tenantId: string;
  title: string;
  category: string;
  tone: string;
  body: string;
  /** Unique `{{variable}}` names found in `body`, derived on every write. */
  variables: string[];
  /** How many times a campaign or send has used this template. */
  uses: number;
  lastUsedAt: Millis | null;
  createdAt: Millis;
  updatedAt: Millis;
}

/**
 * Per-tenant template count (`templateCounters/{tenantId}`), read and written in
 * the same transaction as each template create/delete so the cap cannot be raced.
 */
export interface TemplateCounterDoc {
  tenantId: string;
  count: number;
  updatedAt: Millis;
}

/** A document with its id, the shape every repository returns. */
export type WithId<T> = T & { id: string };
