import { z } from 'zod';
import { CookieParseError, parseCookieInput, type XAuthCookies } from '@xeno/x-client';
import { ApiError } from '../errors.js';
import type { Config } from '../config.js';
import { resolveSchedule } from '../dispatcher/window.js';
import type {
  AccountDoc,
  ApiKeyDoc,
  CrmLeadDoc,
  DailyUsageDoc,
  DiscoverUnresolvedDoc,
  JobDoc,
  LeadNoteDoc,
  TemplateDoc,
  WithId,
} from '../store/types.js';

/**
 * Drops keys whose value is undefined. Zod's `.optional()` yields
 * `T | undefined`, which exactOptionalPropertyTypes will not pass to a
 * `key?: T` parameter; the repositories must never see an explicit undefined
 * either, because a spread would overwrite a stored value with it.
 */
export function compact<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined) out[k] = v;
  }
  return out as { [K in keyof T]: Exclude<T[K], undefined> };
}

export const errorBody = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

export const idParam = z.object({ id: z.string().min(1) });

const cookiePair = z.object({ name: z.string().min(1), value: z.string() });

const structuredCookies = z.object({
  authToken: z.string().min(10),
  ct0: z.string().min(10),
  twid: z.string().min(3).describe('The twid cookie, URL-encoded as the browser stores it (u%3D<id>)'),
  jar: cookiePair.array().max(80).optional().describe('The rest of the browser cookie jar, in order'),
});

/**
 * Cookies arrive in whatever form is easiest to copy: the raw `Cookie`
 * request header from DevTools, the Cookie-Editor JSON export (as text or
 * as the array itself), or the three cookies already split out. The server
 * picks out auth_token, ct0 and twid and keeps the rest of the jar, which X
 * expects to see on every request.
 */
export const cookiesInput = z.union([
  z
    .string()
    .min(20)
    .max(64_000)
    .describe('Raw Cookie header ("auth_token=…; ct0=…; …") or Cookie-Editor JSON export text'),
  z.array(z.record(z.string(), z.unknown())).max(200).describe('Cookie-Editor JSON export'),
  structuredCookies,
]);

/** The API's cookie input, whatever shape it came in, as a session. */
export function normalizeCookies(input: z.infer<typeof cookiesInput>): XAuthCookies {
  try {
    if (typeof input === 'string' || Array.isArray(input)) return parseCookieInput(input);
  } catch (err) {
    if (err instanceof CookieParseError) throw new ApiError(400, 'VALIDATION', err.message);
    throw err;
  }
  const { jar, ...rest } = input;
  return { ...rest, ...(jar ? { jar } : {}) };
}

/**
 * How long an active session may go unconfirmed by X before its health reads
 * "stale". A session that keeps completing jobs re-proves itself (the worker
 * calls touchVerified), so this only trips for accounts that have gone quiet.
 */
export const ACCOUNT_STALE_MS = 24 * 60 * 60 * 1000;

export type AccountHealthState = 'healthy' | 'stale' | 'needs_reauth' | 'suspended' | 'disabled';

export const accountHealth = z.object({
  /** Plain-language health, derived from status and how recently X confirmed the session. */
  state: z.enum(['healthy', 'stale', 'needs_reauth', 'suspended', 'disabled']),
  /** What the operator should do about it; null when healthy. */
  action: z.string().nullable(),
  /** The underlying reason (last recorded error), if any. */
  detail: z.string().nullable(),
  /** When X last confirmed the session: connect, verify, or a completed job. */
  lastVerifiedAt: z.number().nullable(),
});
export type AccountHealth = z.infer<typeof accountHealth>;

type HealthInput = Pick<AccountDoc, 'status' | 'lastError' | 'lastVerifiedAt'>;

/**
 * Turns the stored status and timestamps into an actionable health signal.
 * The honest part: a session we have not confirmed recently is reported as
 * "stale", not "healthy", and an expired one says plainly to reconnect rather
 * than leaving the operator to decode an error string.
 */
export function deriveAccountHealth(account: HealthInput, at: number = Date.now()): AccountHealth {
  const lastVerifiedAt = account.lastVerifiedAt;
  switch (account.status) {
    case 'suspended':
      return {
        state: 'suspended',
        action: 'X suspended, locked or restricted this account. Resolve it with X; reconnecting will not help.',
        detail: account.lastError,
        lastVerifiedAt,
      };
    case 'disabled':
      return {
        state: 'disabled',
        action: 'This account is disabled. Re-enable it to resume sending.',
        detail: account.lastError,
        lastVerifiedAt,
      };
    case 'session_expired':
      return {
        state: 'needs_reauth',
        action: 'Reconnect this account: its X session is no longer valid. Re-import its cookies or use the connector extension.',
        detail: account.lastError,
        lastVerifiedAt,
      };
    case 'active':
      if (at - (lastVerifiedAt ?? 0) > ACCOUNT_STALE_MS) {
        return {
          state: 'stale',
          action: 'Not confirmed with X recently. It is re-checked automatically on its next job, or verify it now.',
          detail: account.lastError,
          lastVerifiedAt,
        };
      }
      return { state: 'healthy', action: null, detail: null, lastVerifiedAt };
  }
}

export const accountsHealthSummary = z.object({
  total: z.number(),
  healthy: z.number(),
  stale: z.number(),
  needsReauth: z.number(),
  suspended: z.number(),
  disabled: z.number(),
});
export type AccountsHealthSummary = z.infer<typeof accountsHealthSummary>;

/** Counts a set of accounts by derived health state, for a fleet-level view. */
export function summarizeAccountHealth(accounts: readonly HealthInput[], at: number = Date.now()): AccountsHealthSummary {
  const summary = { total: accounts.length, healthy: 0, stale: 0, needsReauth: 0, suspended: 0, disabled: 0 };
  for (const account of accounts) {
    switch (deriveAccountHealth(account, at).state) {
      case 'healthy':
        summary.healthy += 1;
        break;
      case 'stale':
        summary.stale += 1;
        break;
      case 'needs_reauth':
        summary.needsReauth += 1;
        break;
      case 'suspended':
        summary.suspended += 1;
        break;
      case 'disabled':
        summary.disabled += 1;
        break;
    }
  }
  return summary;
}

export const accountView = z.object({
  id: z.string(),
  xUserId: z.string(),
  screenName: z.string(),
  displayName: z.string(),
  status: z.enum(['active', 'session_expired', 'suspended', 'disabled']),
  limits: z.object({ dmPerDay: z.number(), followPerDay: z.number() }),
  usageToday: z.object({ dm: z.number(), follow: z.number(), scrape: z.number(), lookup: z.number() }),
  /** Upper-case ISO country the account's proxy exits from; null for any. */
  country: z.string().nullable(),
  /** IANA zone the send window runs in: the account's own, else its country's default, else UTC. */
  timezone: z.string(),
  timezoneSource: z.enum(['account', 'country', 'default']),
  /** Daily DM window in that zone's local time. Equal start and end means always open. */
  sendWindow: z.object({ start: z.string(), end: z.string() }),
  sendWindowSource: z.enum(['account', 'default']),
  createdAt: z.number(),
  lastVerifiedAt: z.number().nullable(),
  lastError: z.string().nullable(),
  /** Actionable session health derived from status and lastVerifiedAt. */
  health: accountHealth,
  /** True when the account has an OAuth grant on file for official-API posting. */
  canPost: z.boolean(),
});
export type AccountView = z.infer<typeof accountView>;

export function toAccountView(
  account: WithId<AccountDoc>,
  usage: DailyUsageDoc | null,
  tenantLimits: { dmPerAccountPerDay: number; followPerAccountPerDay: number },
  defaults: WindowDefaults,
  canPost = false,
): AccountView {
  const schedule = resolveSchedule(account, defaults);
  return {
    id: account.id,
    xUserId: account.xUserId,
    screenName: account.screenName,
    displayName: account.displayName,
    status: account.status,
    limits: {
      dmPerDay: account.dmPerDay ?? tenantLimits.dmPerAccountPerDay,
      followPerDay: account.followPerDay ?? tenantLimits.followPerAccountPerDay,
    },
    usageToday: {
      dm: usage?.dm ?? 0,
      follow: usage?.follow ?? 0,
      scrape: usage?.scrape ?? 0,
      lookup: usage?.lookup ?? 0,
    },
    country: account.country ?? null,
    timezone: schedule.timeZone,
    timezoneSource: schedule.timeZoneSource,
    sendWindow: schedule.sendWindow,
    sendWindowSource: account.sendWindow ? 'account' : 'default',
    createdAt: account.createdAt,
    lastVerifiedAt: account.lastVerifiedAt,
    lastError: account.lastError,
    health: deriveAccountHealth(account),
    canPost,
  };
}

export interface WindowDefaults {
  start: string;
  end: string;
}

/** The service-wide default send window, from config. */
export function windowDefaults(config: Pick<Config, 'DM_DEFAULT_WINDOW_START' | 'DM_DEFAULT_WINDOW_END'>): WindowDefaults {
  return { start: config.DM_DEFAULT_WINDOW_START, end: config.DM_DEFAULT_WINDOW_END };
}

const hhmmInput = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM (24-hour)');

/** IANA time zone on connect and update requests; validated against the runtime's zone data. */
export const timezoneInput = z
  .string()
  .min(1)
  .max(64)
  .describe("IANA time zone, e.g. Australia/Sydney. Defaults to the country's main zone, else UTC.");

/** Local daily DM window on connect and update requests. */
export const sendWindowInput = z
  .object({ start: hhmmInput, end: hhmmInput })
  .describe("Daily DM send window in the account's local time. Equal start and end means always open. Omit for the service default.");

/** Optional two-letter country on connect and update requests. */
export const countryInput = z
  .string()
  .regex(/^[A-Za-z]{2}$/, 'expected a two-letter ISO country code')
  .describe('ISO 3166 country the account should appear from, e.g. AU. Defaults to the country X reports for the account.');

export const jobView = z.object({
  id: z.string(),
  type: z.string(),
  accountId: z.string(),
  status: z.enum(['pending', 'running', 'succeeded', 'failed']),
  priority: z.number(),
  createdAt: z.number(),
  availableAt: z.number(),
  attempts: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  result: z.record(z.string(), z.unknown()).nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});
export type JobView = z.infer<typeof jobView>;

export function toJobView(job: WithId<JobDoc>): JobView {
  return {
    id: job.id,
    type: job.type,
    accountId: job.accountId,
    status: job.status,
    priority: job.priority,
    createdAt: job.createdAt,
    availableAt: job.availableAt,
    attempts: job.attempts,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    result: job.result,
    error: job.error,
  };
}

export const keyView = z.object({
  id: z.string(),
  prefix: z.string(),
  label: z.string(),
  scopes: z.array(z.string()),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
  revokedAt: z.number().nullable(),
});

export function toKeyView(key: WithId<ApiKeyDoc>): z.infer<typeof keyView> {
  return {
    id: key.id,
    prefix: key.prefix,
    label: key.label,
    scopes: key.scopes,
    createdAt: key.createdAt,
    lastUsedAt: key.lastUsedAt,
    revokedAt: key.revokedAt,
  };
}

export const leadView = z.object({
  xUserId: z.string(),
  username: z.string(),
  displayName: z.string(),
  bio: z.string().nullable(),
  location: z.string().nullable(),
  followerCount: z.number(),
  followingCount: z.number(),
  isVerified: z.boolean(),
  canDm: z.boolean().nullable(),
  profileImageUrl: z.string().nullable(),
});

export const userView = z.object({
  userId: z.string(),
  screenName: z.string(),
  displayName: z.string().nullable(),
  canDm: z.boolean(),
  bio: z.string().nullable(),
  location: z.string().nullable(),
  followerCount: z.number().nullable(),
  followingCount: z.number().nullable(),
  isVerified: z.boolean().nullable(),
  profileImageUrl: z.string().nullable(),
  createdAt: z.string().nullable(),
});

export const messageView = z.object({
  id: z.string(),
  conversationId: z.string(),
  text: z.string(),
  senderId: z.string(),
  recipientId: z.string(),
  createdAt: z.number(),
  direction: z.enum(['inbound', 'outbound']),
});

export const leadStatusEnum = z.enum(['new', 'contacted', 'interested', 'not_interested']);

export const crmLeadView = z.object({
  id: z.string().describe('Numeric X user ID (canonical lead identifier within the tenant)'),
  xUserId: z.string(),
  username: z.string(),
  displayName: z.string(),
  bio: z.string().nullable(),
  location: z.string().nullable(),
  followerCount: z.number(),
  followingCount: z.number(),
  isVerified: z.boolean(),
  canDm: z.boolean().nullable(),
  profileImageUrl: z.string().nullable(),
  status: leadStatusEnum,
  statusUpdatedAt: z.number(),
  statusUpdatedBy: z.enum(['user', 'system']),
  tags: z.array(z.string()),
  optedOut: z.boolean(),
  optOutSource: z.enum(['stop_reply', 'manual']).nullable(),
  optedOutAt: z.number().nullable(),
  sources: z.array(z.string()),
  lastScrapeJobId: z.string().nullable(),
  seenCount: z.number(),
  firstSeenAt: z.number(),
  lastSeenAt: z.number(),
  contactedByAccountIds: z.array(z.string()),
  noteCount: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export type CrmLeadView = z.infer<typeof crmLeadView>;

export function toCrmLeadView(lead: WithId<CrmLeadDoc>): CrmLeadView {
  return {
    id: lead.xUserId,
    xUserId: lead.xUserId,
    username: lead.username,
    displayName: lead.displayName,
    bio: lead.bio,
    location: lead.location,
    followerCount: lead.followerCount,
    followingCount: lead.followingCount,
    isVerified: lead.isVerified,
    canDm: lead.canDm,
    profileImageUrl: lead.profileImageUrl,
    status: lead.status,
    statusUpdatedAt: lead.statusUpdatedAt,
    statusUpdatedBy: lead.statusUpdatedBy,
    tags: lead.tags,
    optedOut: lead.optedOut,
    optOutSource: lead.optOutSource,
    optedOutAt: lead.optedOutAt,
    sources: lead.sources,
    lastScrapeJobId: lead.lastScrapeJobId,
    seenCount: lead.seenCount,
    firstSeenAt: lead.firstSeenAt,
    lastSeenAt: lead.lastSeenAt,
    contactedByAccountIds: lead.contactedByAccountIds,
    noteCount: lead.noteCount,
    createdAt: lead.createdAt,
    updatedAt: lead.updatedAt,
  };
}

export const leadNoteView = z.object({
  id: z.string(),
  xUserId: z.string(),
  body: z.string(),
  authorId: z.string(),
  authorName: z.string(),
  createdAt: z.number(),
});

export function toLeadNoteView(note: WithId<LeadNoteDoc>): z.infer<typeof leadNoteView> {
  return {
    id: note.id,
    xUserId: note.xUserId,
    body: note.body,
    authorId: note.authorId,
    authorName: note.authorName,
    createdAt: note.createdAt,
  };
}

/** Public shape of a message template (`tenantId` is never exposed). */
export const templateView = z.object({
  id: z.string(),
  title: z.string(),
  category: z.string(),
  tone: z.string(),
  body: z.string(),
  variables: z.array(z.string()),
  uses: z.number(),
  lastUsedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

/** Maps a stored template to its public view. */
export function toTemplateView(template: WithId<TemplateDoc>): z.infer<typeof templateView> {
  return {
    id: template.id,
    title: template.title,
    category: template.category,
    tone: template.tone,
    body: template.body,
    variables: template.variables,
    uses: template.uses,
    lastUsedAt: template.lastUsedAt,
    createdAt: template.createdAt,
    updatedAt: template.updatedAt,
  };
}

export const unresolvedLeadView = z.object({
  id: z.string(),
  username: z.string(),
  displayName: z.string(),
  bio: z.string().nullable(),
  location: z.string().nullable(),
  followerCount: z.number(),
  followingCount: z.number(),
  isVerified: z.boolean(),
  canDm: z.boolean().nullable(),
  profileImageUrl: z.string().nullable(),
  provider: z.enum(['definite', 'apify', 'x-client']),
});

export function toUnresolvedLeadView(doc: WithId<DiscoverUnresolvedDoc>): z.infer<typeof unresolvedLeadView> {
  return {
    id: doc.id,
    username: doc.username,
    displayName: doc.displayName,
    bio: doc.bio,
    location: doc.location,
    followerCount: doc.followerCount,
    followingCount: doc.followingCount,
    isVerified: doc.isVerified,
    canDm: doc.canDm,
    profileImageUrl: doc.profileImageUrl,
    provider: doc.provider,
  };
}
