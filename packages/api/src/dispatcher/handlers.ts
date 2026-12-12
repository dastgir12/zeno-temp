import { postTweet, XClientError, type XClient, type XLead, type XLeadPage } from '@xeno/x-client';
import { projectOutboundMessageToConversation, syncAccountInbox } from '../inbox/sync.js';
import { withOfficialToken } from '../x/official-token.js';
import { z } from 'zod';
import type { Config } from '../config.js';
import {
  apifyWorstCaseUsd,
  createDefaultLeadProviderChain,
  LeadProviderError,
  type LeadProviderChain,
} from '../leads/index.js';
import { resolveDiscoverLimits, StoreError, usageMonth } from '../store/index.js';
import type { Store } from '../store/index.js';
import type { AccountDoc, JobDoc, JobError, JobType, TenantDoc, WithId } from '../store/types.js';
import { planRetry } from './retry.js';
import { nextLocalMidnight, nextWindowOpen, resolveSchedule, type Schedule } from './window.js';

export interface HandlerLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface HandlerContext {
  store: Store;
  config: Config;
  log: HandlerLogger;
  job: WithId<JobDoc>;
  tenant: WithId<TenantDoc>;
  account: WithId<AccountDoc>;
  client: XClient;
  /** True when this is the first job for the account in this process. */
  firstJobForAccount: boolean;
  /** Optional pluggable discovery provider chain (overridable in tests). */
  leadProviders?: LeadProviderChain;
  /** Persist partial payload updates (such as `apifyRunId` or `discoverReserved`) during execution. */
  savePayloadPatch?: (patch: Record<string, unknown>) => Promise<void>;
  /** Lazily connect a cookie XClient for explicit fallback discovery on a tenant lane. */
  connectAccountClient?: (accountId: string) => Promise<{ client: XClient; account: WithId<AccountDoc> }>;
}

export type HandlerResult =
  | { kind: 'done'; result: Record<string, unknown> }
  | { kind: 'defer'; availableAt: number; reason: JobError };

export type JobHandler = (ctx: HandlerContext) => Promise<HandlerResult>;

// ---------- payload schemas (shared with the routes) ----------

const recipient = z.string().min(1).max(64).describe('X screen name (with or without @) or numeric user id');

export const dmSendPayload = z.object({
  recipient,
  text: z.string().min(1).max(10_000),
  mediaId: z.string().min(1).optional(),
});
export type DmSendPayload = z.infer<typeof dmSendPayload>;

export const followPayload = z.object({ target: recipient });
export type FollowPayload = z.infer<typeof followPayload>;

export const tweetPostPayload = z.object({
  text: z.string().min(1).max(25_000),
  replyToTweetId: z.string().regex(/^\d+$/).optional(),
  quoteTweetId: z.string().regex(/^\d+$/).optional(),
  mediaIds: z.array(z.string().min(1)).max(4).optional(),
});
export type TweetPostPayload = z.infer<typeof tweetPostPayload>;

export const scrapePayload = z.object({
  /** Screen name, search query, tweet id or community id depending on the job type. */
  target: z.string().min(1).max(512),
  maxLeads: z.number().int().min(1).max(5000).default(100),
  verifiedOnly: z.boolean().default(false),
  cursor: z.string().optional(),
});
export type ScrapePayload = z.infer<typeof scrapePayload>;

export const discoverPayload = z.object({
  mode: z.enum(['search', 'followers', 'following', 'repliers', 'community']),
  target: z.string().min(1).max(512),
  maxLeads: z.number().int().min(1).max(5000).default(100),
  verifiedOnly: z.boolean().default(false),
  cursor: z.string().optional(),
  provider: z.enum(['definite', 'apify', 'x-client']).optional(),
  allowCookieFallback: z.boolean().default(false),
  accountId: z.string().min(1).optional(),
  saveToCrm: z.boolean().default(false),
  apifyRunId: z.string().min(1).optional(),
  discoverReserved: z
    .object({
      rows: z.number().int().nonnegative(),
      usd: z.number().nonnegative(),
      month: z.string(),
      reconciled: z.boolean().optional(),
    })
    .optional(),
});
export type DiscoverPayload = z.infer<typeof discoverPayload>;

export const SCRAPE_TYPES: readonly JobType[] = [
  'scrape.followers',
  'scrape.following',
  'scrape.search',
  'scrape.repliers',
  'scrape.community',
];

// ---------- helpers ----------

function isNumericId(value: string): boolean {
  return /^\d+$/.test(value);
}

async function resolveUserId(client: XClient, ref: string): Promise<{ userId: string; canDm: boolean | null }> {
  const bare = ref.replace(/^@/, '').trim();
  if (isNumericId(bare)) return { userId: bare, canDm: null };
  const user = await client.lookupUserByScreenName(bare);
  return { userId: user.userId, canDm: user.canDm };
}

/** The account's effective time zone and window. Quotas and the send window both follow it. */
function scheduleOf(ctx: HandlerContext): Schedule {
  return resolveSchedule(ctx.account, { start: ctx.config.DM_DEFAULT_WINDOW_START, end: ctx.config.DM_DEFAULT_WINDOW_END });
}

function dmLimit(ctx: HandlerContext): number {
  return ctx.account.dmPerDay ?? ctx.tenant.limits.dmPerAccountPerDay;
}

function followLimit(ctx: HandlerContext): number {
  return ctx.account.followPerDay ?? ctx.tenant.limits.followPerAccountPerDay;
}

// ---------- handlers ----------

export const sendDmHandler: JobHandler = async (ctx) => {
  const payload = dmSendPayload.parse(ctx.job.payload);
  const at = Date.now();

  // The window is the account's own, in its own time zone.
  const schedule = scheduleOf(ctx);
  const opensAt = nextWindowOpen(at, schedule.window, schedule.timeZone);
  if (opensAt > at) {
    return {
      kind: 'defer',
      availableAt: opensAt,
      reason: {
        code: 'OUTSIDE_SEND_WINDOW',
        message: `DM window ${schedule.sendWindow.start}-${schedule.sendWindow.end} ${schedule.timeZone} opens at ${new Date(opensAt).toISOString()}`,
      },
    };
  }

  const reserved = await ctx.store.usage.reserve({
    tenantId: ctx.tenant.id,
    accountId: ctx.account.id,
    kind: 'dm',
    limit: dmLimit(ctx),
    timeZone: schedule.timeZone,
  });
  if (reserved === null) {
    return {
      kind: 'defer',
      availableAt: nextLocalMidnight(at, schedule.timeZone),
      reason: { code: 'DAILY_DM_LIMIT', message: `Daily DM limit of ${dmLimit(ctx)} reached; resets at midnight ${schedule.timeZone}` },
    };
  }

  // From here on the slot is only kept if X actually accepts the message;
  // a refused or failed send gives it back so the customer's daily cap
  // counts deliveries, not attempts.
  let target: { userId: string; canDm: boolean | null };
  let sent: { conversationId: string; messageId: string };
  try {
    target = await resolveUserId(ctx.client, payload.recipient);
    const optedOutInStore = ctx.store.optOuts ? await ctx.store.optOuts.isOptedOut(ctx.tenant.id, target.userId) : false;
    const optedOutInCrm = ctx.store.crmLeads
      ? Boolean((await ctx.store.crmLeads.get(ctx.tenant.id, target.userId))?.optedOut)
      : false;
    if (optedOutInStore || optedOutInCrm) {
      throw new StoreError('Lead has opted out', 'OPTED_OUT');
    }
    if (target.canDm === false) {
      throw new XClientError(`@${payload.recipient} does not accept DMs`, 'DMS_CLOSED');
    }

    if (ctx.firstJobForAccount) {
      // Look like a user opening the messages tab before composing.
      await ctx.client.performSessionWarmup();
    }

    sent = await ctx.client.sendDM({
      recipientId: target.userId,
      text: payload.text,
      ...(payload.mediaId ? { mediaId: payload.mediaId } : {}),
    });
  } catch (err) {
    await ctx.store.usage
      .release({ tenantId: ctx.tenant.id, accountId: ctx.account.id, kind: 'dm', timeZone: schedule.timeZone })
      .catch(() => undefined);
    throw err;
  }

  const sentAt = Date.now();
  try {
    await ctx.store.messages.record({
      tenantId: ctx.tenant.id,
      accountId: ctx.account.id,
      conversationId: sent.conversationId,
      xMessageId: sent.messageId,
      direction: 'outbound',
      counterpartyId: target.userId,
      text: payload.text,
      sentAt,
      jobId: ctx.job.id,
    });
  } catch (err) {
    ctx.log.warn(
      { jobId: ctx.job.id, recipientId: target.userId, messageId: sent.messageId, err: (err as Error).message },
      'sent DM but failed to persist outbound message record',
    );
  }

  if (ctx.store.crmLeads) {
    await ctx.store.crmLeads
      .markContactedByAccount(ctx.tenant.id, target.userId, ctx.account.id)
      .catch((err) => {
        ctx.log.warn(
          { jobId: ctx.job.id, recipientId: target.userId, err: (err as Error).message },
          'failed to update CRM contacted status after DM send',
        );
      });
  }

  if (ctx.store.conversations) {
    await projectOutboundMessageToConversation({
      store: ctx.store,
      account: ctx.account,
      conversationId: sent.conversationId,
      counterpartyId: target.userId,
      messageId: sent.messageId,
      text: payload.text,
      sentAt,
      mode: 'cookie',
    }).catch((err) => {
      ctx.log.warn(
        { jobId: ctx.job.id, recipientId: target.userId, err: (err as Error).message },
        'failed to project outbound DM onto conversations',
      );
    });
  }

  return {
    kind: 'done',
    result: { recipientId: target.userId, conversationId: sent.conversationId, messageId: sent.messageId, dmToday: reserved },
  };
};

export const followHandler: JobHandler = async (ctx) => {
  const payload = followPayload.parse(ctx.job.payload);
  const schedule = scheduleOf(ctx);
  const reserved = await ctx.store.usage.reserve({
    tenantId: ctx.tenant.id,
    accountId: ctx.account.id,
    kind: 'follow',
    limit: followLimit(ctx),
    timeZone: schedule.timeZone,
  });
  if (reserved === null) {
    return {
      kind: 'defer',
      availableAt: nextLocalMidnight(Date.now(), schedule.timeZone),
      reason: { code: 'DAILY_FOLLOW_LIMIT', message: `Daily follow limit of ${followLimit(ctx)} reached; resets at midnight ${schedule.timeZone}` },
    };
  }
  let followed: Awaited<ReturnType<XClient['followUser']>>;
  try {
    const target = await resolveUserId(ctx.client, payload.target);
    followed = await ctx.client.followUser({ userId: target.userId });
  } catch (err) {
    // The slot counts follows X accepted, not attempts.
    await ctx.store.usage
      .release({ tenantId: ctx.tenant.id, accountId: ctx.account.id, kind: 'follow', timeZone: schedule.timeZone })
      .catch(() => undefined);
    throw err;
  }
  return {
    kind: 'done',
    result: {
      userId: followed.userId,
      screenName: followed.screenName ?? null,
      following: followed.following ?? null,
      followRequestSent: followed.followRequestSent ?? null,
    },
  };
};

async function fetchScrapePage(
  client: XClient,
  type: JobType,
  payload: ScrapePayload,
  cursor: string | undefined,
): Promise<XLeadPage> {
  const common = { count: 100, ...(cursor ? { cursor } : {}) };
  switch (type) {
    case 'scrape.followers':
      return client.getFollowers({ username: payload.target, verifiedOnly: payload.verifiedOnly, ...common });
    case 'scrape.following':
      return client.getFollowing({ username: payload.target, ...common });
    case 'scrape.search':
      return client.searchUsers({ query: payload.target, ...common });
    case 'scrape.repliers':
      return client.searchRepliers({ tweetId: payload.target, ...common });
    case 'scrape.community':
      return client.getCommunityMembers({ communityId: payload.target, ...common });
    default:
      throw new Error(`not a scrape job: ${type}`);
  }
}

/**
 * Pages through X until `maxLeads` or the end, writing each page as it
 * lands so a job that dies mid-way still leaves its leads behind. The
 * daily scrape quota is checked per page.
 */
export const scrapeHandler: JobHandler = async (ctx) => {
  const payload = scrapePayload.parse(ctx.job.payload);
  const limit = ctx.tenant.limits.scrapePerAccountPerDay;
  const schedule = scheduleOf(ctx);
  let cursor = payload.cursor;
  let collected = 0;
  let pages = 0;
  const seen = new Set<string>();

  while (collected < payload.maxLeads) {
    const usedToday = (await ctx.store.usage.get(ctx.account.id, schedule.timeZone))?.scrape ?? 0;
    if (usedToday >= limit) {
      return {
        kind: 'defer',
        availableAt: nextLocalMidnight(Date.now(), schedule.timeZone),
        reason: { code: 'DAILY_SCRAPE_LIMIT', message: `Daily scrape limit of ${limit} reached after ${collected} leads` },
      };
    }

    const page = await fetchScrapePage(ctx.client, ctx.job.type, payload, cursor);
    pages += 1;
    const fresh: XLead[] = page.users.filter((u) => !seen.has(u.xUserId)).slice(0, payload.maxLeads - collected);
    for (const u of fresh) seen.add(u.xUserId);
    if (fresh.length > 0) {
      await ctx.store.leads.addMany({ tenantId: ctx.tenant.id, scrapeJobId: ctx.job.id, leads: fresh });
      if (ctx.store.crmLeads) {
        await ctx.store.crmLeads.upsertMany({
          tenantId: ctx.tenant.id,
          leads: fresh,
          source: ctx.job.type.replace('scrape.', ''),
          scrapeJobId: ctx.job.id,
        });
      }
      await ctx.store.usage.increment({ tenantId: ctx.tenant.id, accountId: ctx.account.id, kind: 'scrape', by: fresh.length, timeZone: schedule.timeZone });
      collected += fresh.length;
    }
    ctx.log.info({ jobId: ctx.job.id, type: ctx.job.type, pages, collected }, 'scrape page stored');

    if (!page.hasNextPage || !page.nextCursor || page.users.length === 0) {
      cursor = undefined;
      break;
    }
    cursor = page.nextCursor;
  }

  return { kind: 'done', result: { leadCount: collected, pages, nextCursor: cursor ?? null } };
};

/**
 * Posts a tweet through the official X API with the account's OAuth token.
 * No cookies, no proxy: this is a sanctioned endpoint. Refreshes an expired
 * token when a refresh token is on file; a token X has revoked fails the job
 * as OAUTH_REQUIRED so the owner re-authorizes.
 */
export const tweetPostHandler: JobHandler = async (ctx) => {
  const payload = tweetPostPayload.parse(ctx.job.payload);
  const posted = await withOfficialToken({ store: ctx.store, config: ctx.config, account: ctx.account }, (tokens) =>
    postTweet({
      accessToken: tokens.accessToken,
      text: payload.text,
      ...(payload.replyToTweetId ? { replyToTweetId: payload.replyToTweetId } : {}),
      ...(payload.quoteTweetId ? { quoteTweetId: payload.quoteTweetId } : {}),
      ...(payload.mediaIds ? { mediaIds: payload.mediaIds } : {}),
    }),
  );
  return {
    kind: 'done',
    result: { tweetId: posted.tweetId, url: `https://x.com/${ctx.account.screenName}/status/${posted.tweetId}` },
  };
};

/**
 * Cookie-less (or opt-in x-client) lead discovery via `LeadProviderChain`.
 * Persists quota + Apify USD reservations on the job payload so retries never
 * double-reserve, keeps reservations alive across retryable failures for run
 * resume, reconciles real Apify spend on completion/failure, and saves resolved
 * leads (`leads`, and optionally `crmLeads`) + `discoverUnresolved`.
 */
export const discoverHandler: JobHandler = async (ctx) => {
  const payload = discoverPayload.parse(ctx.job.payload);
  const limits = resolveDiscoverLimits(ctx.tenant);
  const clampedMax = Math.min(payload.maxLeads, limits.maxLeadsPerDiscover);
  const usageKey = `tenant:${ctx.tenant.id}`;
  const chain = ctx.leadProviders ?? createDefaultLeadProviderChain(ctx.config);

  const existingReservation = payload.discoverReserved && !payload.discoverReserved.reconciled
    ? payload.discoverReserved
    : null;

  let reservedRowsCount = existingReservation?.rows ?? 0;
  let reservedUsd = existingReservation?.usd ?? 0;
  const month = existingReservation?.month ?? usageMonth();
  const excludeProviders: ('definite' | 'apify' | 'x-client')[] = [];

  if (!existingReservation) {
    const reservedTotal = await ctx.store.usage.reserveAmount({
      tenantId: ctx.tenant.id,
      accountId: usageKey,
      kind: 'discover',
      amount: clampedMax,
      limit: limits.discoverLeadsPerDay,
      timeZone: 'UTC',
    });
    if (reservedTotal === null) {
      return {
        kind: 'defer',
        availableAt: nextLocalMidnight(Date.now(), 'UTC'),
        reason: {
          code: 'DAILY_DISCOVER_LIMIT',
          message: `Daily discovery limit of ${limits.discoverLeadsPerDay} leads reached; resets at UTC midnight`,
        },
      };
    }
    reservedRowsCount = clampedMax;

    const mayUseApify =
      !payload.apifyRunId &&
      payload.provider !== 'x-client' &&
      payload.provider !== 'definite' &&
      Boolean(ctx.config.APIFY_API_TOKEN);

    if (mayUseApify) {
      const worstCaseUsd = apifyWorstCaseUsd(clampedMax, ctx.config.APIFY_ESTIMATED_COST_PER_1K_USD);
      const budget = await ctx.store.providerUsage.reserveBudget({
        provider: 'apify',
        estimatedUsd: worstCaseUsd,
        monthlyBudgetUsd: ctx.config.APIFY_MONTHLY_BUDGET_USD,
        month,
      });
      if (budget.ok) {
        reservedUsd = worstCaseUsd;
      } else if (payload.provider === 'apify') {
        await ctx.store.usage.releaseAmount({
          tenantId: ctx.tenant.id,
          accountId: usageKey,
          kind: 'discover',
          amount: reservedRowsCount,
          timeZone: 'UTC',
        });
        reservedRowsCount = 0;
        throw new LeadProviderError(
          'BUDGET_EXCEEDED',
          `Monthly Apify discovery budget exhausted ($${budget.remainingUsd} remaining)`,
          false,
        );
      } else {
        excludeProviders.push('apify');
      }
    }

    if (ctx.savePayloadPatch) {
      await ctx.savePayloadPatch({
        discoverReserved: { rows: reservedRowsCount, usd: reservedUsd, month, reconciled: false },
      });
    }
  }

  // Helper to atomically reconcile providerUsage + job payload flag in a single transaction.
  let reconciledDone = false;
  const reconcileAtomically = async (actualUsd: number, leadsFetched: number): Promise<boolean> => {
    if (reconciledDone) return false;
    const updateUsage = reservedUsd > 0 || actualUsd > 0;
    if (ctx.job.leaseOwner) {
      const ok = await ctx.store.providerUsage.reconcileJobReservation({
        jobId: ctx.job.id,
        provider: 'apify',
        month,
        reservedUsd,
        actualUsd,
        leadsFetched,
        requireRunningOwner: ctx.job.leaseOwner,
        updateUsage,
      });
      reconciledDone = true;
      return ok;
    }
    if (updateUsage) {
      await ctx.store.providerUsage.reconcileBudget({
        provider: 'apify',
        month,
        reservedUsd,
        actualUsd,
        leadsFetched,
      });
    }
    reconciledDone = true;
    return true;
  };

  // Enforce per-account daily scrape quota; lazy for `allowCookieFallback` so Apify runs
  // never lock or block an X account unless fallback actually triggers.
  let cookieClient: XClient | undefined = !ctx.job.accountId.startsWith('tenant:') ? ctx.client : undefined;
  let cookieAccount: WithId<AccountDoc> | undefined = !ctx.job.accountId.startsWith('tenant:')
    ? ctx.account
    : undefined;
  let cookieAccountTz = cookieAccount
    ? resolveSchedule(cookieAccount, {
        start: ctx.config.DM_DEFAULT_WINDOW_START,
        end: ctx.config.DM_DEFAULT_WINDOW_END,
      }).timeZone
    : 'UTC';
  let reservedScrapeRows = 0;

  if (payload.provider === 'x-client' && cookieAccount) {
    const scrapeLimit = ctx.tenant.limits.scrapePerAccountPerDay;
    const reservedScrape = await ctx.store.usage.reserveAmount({
      tenantId: ctx.tenant.id,
      accountId: cookieAccount.id,
      kind: 'scrape',
      amount: clampedMax,
      limit: scrapeLimit,
      timeZone: cookieAccountTz,
    });
    if (reservedScrape === null) {
      const reconciled = await reconcileAtomically(0, 0);
      if (reconciled && reservedRowsCount > 0) {
        await ctx.store.usage.releaseAmount({
          tenantId: ctx.tenant.id,
          accountId: usageKey,
          kind: 'discover',
          amount: reservedRowsCount,
          timeZone: 'UTC',
        });
      }
      reservedRowsCount = 0;
      reservedUsd = 0;
      return {
        kind: 'defer',
        availableAt: nextLocalMidnight(Date.now(), cookieAccountTz),
        reason: {
          code: 'DAILY_SCRAPE_LIMIT',
          message: `Daily scrape limit of ${scrapeLimit} reached for account; resets at midnight ${cookieAccountTz}`,
        },
      };
    }
    reservedScrapeRows = clampedMax;
  }

  const resolveCookieClient = async (): Promise<XClient | undefined> => {
    if (cookieClient) return cookieClient;
    if (!payload.accountId || !ctx.connectAccountClient) return undefined;
    const connected = await ctx.connectAccountClient(payload.accountId);
    if (connected.account.tenantId !== ctx.job.tenantId) {
      throw new StoreError('Account not found', 'NOT_FOUND');
    }
    const tz = resolveSchedule(connected.account, {
      start: ctx.config.DM_DEFAULT_WINDOW_START,
      end: ctx.config.DM_DEFAULT_WINDOW_END,
    }).timeZone;
    const scrapeLimit = ctx.tenant.limits.scrapePerAccountPerDay;
    const reservedScrape = await ctx.store.usage.reserveAmount({
      tenantId: ctx.tenant.id,
      accountId: connected.account.id,
      kind: 'scrape',
      amount: clampedMax,
      limit: scrapeLimit,
      timeZone: tz,
    });
    if (reservedScrape === null) {
      throw new LeadProviderError(
        'UPSTREAM_ERROR',
        `Daily scrape limit of ${scrapeLimit} reached for fallback account`,
        false,
      );
    }
    cookieClient = connected.client;
    cookieAccount = connected.account;
    cookieAccountTz = tz;
    reservedScrapeRows = clampedMax;
    return cookieClient;
  };

  let activeApifyRunId = payload.apifyRunId;

  try {
    const result = await chain.discover({
      mode: payload.mode,
      target: payload.target,
      maxLeads: clampedMax,
      verifiedOnly: payload.verifiedOnly,
      ...(payload.cursor ? { cursor: payload.cursor } : {}),
      ...(payload.apifyRunId ? { resumeRunId: payload.apifyRunId } : {}),
      ...(payload.provider ? { preferredProvider: payload.provider } : {}),
      ...(excludeProviders.length > 0 ? { excludeProviders } : {}),
      allowCookieFallback: Boolean(payload.allowCookieFallback && (cookieClient || payload.accountId)),
      ...(cookieClient ? { client: cookieClient } : {}),
      ...(payload.allowCookieFallback && payload.accountId && !cookieClient
        ? { resolveClient: resolveCookieClient }
        : {}),
      timeoutMs: ctx.config.DISCOVER_PROVIDER_TIMEOUT_MS,
      onRunStarted: async (provider, runId) => {
        if (provider === 'apify') {
          activeApifyRunId = runId;
          if (ctx.savePayloadPatch) {
            await ctx.savePayloadPatch({ apifyRunId: runId });
          }
        }
      },
    });

    const totalFetched = result.leads.length + result.unresolved.length;
    const reconciled = await reconcileAtomically(
      result.provider === 'apify' ? result.estimatedCostUsd : 0,
      result.provider === 'apify' ? totalFetched : 0,
    );
    reservedUsd = 0;

    if (reconciled) {
      const unusedRows = Math.max(0, reservedRowsCount - totalFetched);
      if (unusedRows > 0) {
        await ctx.store.usage.releaseAmount({
          tenantId: ctx.tenant.id,
          accountId: usageKey,
          kind: 'discover',
          amount: unusedRows,
          timeZone: 'UTC',
        });
      }
    }
    reservedRowsCount = 0;

    if (reservedScrapeRows > 0 && cookieAccount) {
      const scrapeUsed = result.provider === 'x-client' ? totalFetched : 0;
      const unusedScrape = Math.max(0, reservedScrapeRows - scrapeUsed);
      if (unusedScrape > 0) {
        await ctx.store.usage.releaseAmount({
          tenantId: ctx.tenant.id,
          accountId: cookieAccount.id,
          kind: 'scrape',
          amount: unusedScrape,
          timeZone: cookieAccountTz,
        });
      }
      reservedScrapeRows = 0;
    }

    if (result.leads.length > 0) {
      await ctx.store.leads.addMany({
        tenantId: ctx.tenant.id,
        scrapeJobId: ctx.job.id,
        leads: result.leads,
      });
      if (payload.saveToCrm) {
        await ctx.store.crmLeads.upsertMany({
          tenantId: ctx.tenant.id,
          leads: result.leads,
          source: payload.mode,
          scrapeJobId: ctx.job.id,
        });
      }
    }

    if (result.unresolved.length > 0) {
      await ctx.store.discoverUnresolved.addMany({
        tenantId: ctx.tenant.id,
        jobId: ctx.job.id,
        provider: result.provider,
        leads: result.unresolved,
      });
    }

    return {
      kind: 'done',
      result: {
        provider: result.provider,
        leadCount: result.leads.length,
        unresolvedCount: result.unresolved.length,
        savedToCrm: payload.saveToCrm,
        estimatedCostUsd: result.estimatedCostUsd,
        nextCursor: result.nextCursor,
        externalRunId: result.externalRunId ?? null,
      },
    };
  } catch (err) {
    if (reservedScrapeRows > 0 && cookieAccount) {
      await ctx.store.usage
        .releaseAmount({
          tenantId: ctx.tenant.id,
          accountId: cookieAccount.id,
          kind: 'scrape',
          amount: reservedScrapeRows,
          timeZone: cookieAccountTz,
        })
        .catch(() => undefined);
      reservedScrapeRows = 0;
    }

    const retryPlan = planRetry(err, ctx.job);
    const willRetry =
      retryPlan.kind === 'defer' || (retryPlan.kind === 'retry' && ctx.job.attempts < ctx.job.maxAttempts);

    if (!willRetry) {
      let actualUsd = 0;
      let statusReachable = true;
      if (activeApifyRunId) {
        try {
          const status = await chain.getProviderRunStatus('apify', activeApifyRunId);
          if (status) {
            actualUsd = status.costUsd;
          }
        } catch {
          // Keep reservation alive if Apify API is unreachable so maintenance sweeper reconciles real spend.
          statusReachable = false;
        }
      }

      if (statusReachable && !reconciledDone) {
        const reconciled = await reconcileAtomically(actualUsd, 0).catch(() => false);
        if (reconciled && reservedRowsCount > 0) {
          await ctx.store.usage
            .releaseAmount({
              tenantId: ctx.tenant.id,
              accountId: usageKey,
              kind: 'discover',
              amount: reservedRowsCount,
              timeZone: 'UTC',
            })
            .catch(() => undefined);
        }
        reservedRowsCount = 0;
        reservedUsd = 0;
      }
    }
    throw err;
  }
};

/**
 * Background `inbox.sync` job: pulls one account's DMs (official API or cookie session),
 * records new messages and STOP opt-outs, and refreshes its unified inbox conversations.
 * Scheduled per account by `Dispatcher.scheduleDueInboxSyncs`; hidden from `GET /v1/jobs` by default.
 */
export const inboxSyncHandler: JobHandler = async (ctx) => {
  const result = await syncAccountInbox({
    store: ctx.store,
    config: ctx.config,
    account: ctx.account,
    client: ctx.client,
    log: ctx.log,
  });
  return { kind: 'done', result };
};

export const defaultHandlers: Record<JobType, JobHandler> = {
  'dm.send': sendDmHandler,
  follow: followHandler,
  'scrape.followers': scrapeHandler,
  'scrape.following': scrapeHandler,
  'scrape.search': scrapeHandler,
  'scrape.repliers': scrapeHandler,
  'scrape.community': scrapeHandler,
  'leads.discover': discoverHandler,
  'inbox.sync': inboxSyncHandler,
  'tweet.post': tweetPostHandler,
};
