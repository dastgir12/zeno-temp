import { buildDmConversationId, listDmEvents, sendDmReply, XClientError, type DmEvent, type XClient, type XDMInboxConversation } from '@xeno/x-client';
import { isOptOut, recordOptOut, withOptOut } from '../compliance/opt-out.js';
import type { Config } from '../config.js';
import { ApiError } from '../errors.js';
import { newId } from '../store/base.js';
import { type Store } from '../store/index.js';
import type { AccountDoc, CookieInboxKind, InboxMode, MessageDoc, WithId } from '../store/types.js';
import { consumeOfficialDmReadBudget, OFFICIAL_DM_READ_LIMIT } from '../x/official-rate-limit.js';
import { hasScope, withOfficialToken } from '../x/official-token.js';

/**
 * Pages one background official sync may read. With the default 300 s interval this is at most
 * 9 reads per 15 minutes, well under the background share of the budget below.
 */
const MAX_OFFICIAL_SYNC_PAGES = 3;
/**
 * Reads of X's 15-per-15-minutes official DM budget that background sync never touches, so a
 * live `GET /v1/accounts/:id/official-dms` from an operator still works during a backlog.
 */
export const OFFICIAL_READS_RESERVED_FOR_LIVE = 3;
/** A saved official-API pagination token older than this is discarded and the walk restarts. */
const OFFICIAL_RESUME_MAX_AGE_MS = 60 * 60 * 1000;
/** Pages of each cookie inbox (trusted, untrusted) one background sync may read. */
const MAX_COOKIE_SYNC_PAGES = 3;
const COOKIE_SYNC_PAGE_SIZE = 50;
/** A saved cookie inbox cursor older than this is discarded and the walk restarts from the top. */
const COOKIE_RESUME_MAX_AGE_MS = 60 * 60 * 1000;
const REPLY_LOCK_TTL_MS = 30_000;
const REPLY_LOCK_RENEW_INTERVAL_MS = 10_000;
const WRITE_RETRY_ATTEMPTS = 3;
/** Idempotency scope that marks one inbound official event as answered before X is called. */
const OFFICIAL_REPLY_CLAIM_SCOPE = 'official.reply';

/** Minimal logger interface for inbox sync operations. */
export interface InboxSyncLogger {
  info?(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

/** Resolve counterparty ID for 1-to-1 conversations (`lowId-highId`) or return opaque group ID. */
export function counterpartyFromConversation(conversationId: string, selfId: string): string {
  const parts = conversationId.split('-');
  if (parts.length === 2) return parts[0] === selfId ? parts[1]! : parts[0]!;
  return conversationId;
}

/**
 * Determine an account's active inbox/reply mode.
 * Prefers `official` when OAuth is configured with `dm.read` + `dm.write`;
 * falls back to `cookie` when a session exists, else read-only `official` (`dm.read`).
 */
export async function resolveAccountInboxMode(
  store: Pick<Store, 'oauth' | 'sessions'>,
  config: Pick<Config, 'X_OAUTH_CLIENT_ID' | 'X_OAUTH_REDIRECT_URI'>,
  accountId: string,
): Promise<InboxMode | null> {
  const [tokens, hasSession] = await Promise.all([
    store.oauth.loadTokens(accountId),
    store.sessions.exists(accountId),
  ]);
  const oauthConfigured = Boolean(config.X_OAUTH_CLIENT_ID && config.X_OAUTH_REDIRECT_URI);

  if (oauthConfigured && tokens && hasScope(tokens, 'dm.read') && hasScope(tokens, 'dm.write')) {
    return 'official';
  }
  if (hasSession) {
    return 'cookie';
  }
  if (oauthConfigured && tokens && hasScope(tokens, 'dm.read')) {
    return 'official';
  }
  return null;
}

/**
 * Choose the reply channel for one thread: the mode stored on its conversation (the channel the
 * thread was last seen on), else the account's preferred mode. Routing by account alone broke
 * cookie-only threads on accounts that also have an official grant.
 */
export async function resolveReplyMode(
  store: Pick<Store, 'oauth' | 'sessions' | 'conversations'>,
  config: Pick<Config, 'X_OAUTH_CLIENT_ID' | 'X_OAUTH_REDIRECT_URI'>,
  account: WithId<AccountDoc>,
  counterpartyId: string,
): Promise<InboxMode | null> {
  const conversation = await store.conversations.get(
    account.tenantId,
    account.id,
    buildDmConversationId(account.xUserId, counterpartyId),
  );
  if (conversation) return conversation.mode;
  return resolveAccountInboxMode(store, config, account.id);
}

/**
 * True when a STOP seen in a sync must go through `recordOptOut`: the message is new, or the
 * person's opt-out row is missing or still `manual` (so it gets upgraded to `stop_reply`).
 */
async function stopNeedsRecording(
  store: Pick<Store, 'optOuts'>,
  tenantId: string,
  senderId: string,
  alreadyStored: boolean,
): Promise<boolean> {
  if (!alreadyStored) return true;
  const row = await store.optOuts.get(tenantId, senderId);
  return row?.source !== 'stop_reply';
}

/** Retry a Firestore write a few times; rethrows the last error. */
async function retryWrite<T>(write: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= WRITE_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await write();
    } catch (err) {
      lastError = err;
      if (attempt < WRITE_RETRY_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
  throw lastError;
}

/**
 * Run `fn` while holding the per-recipient reply lock (`reply:{accountId}:{xUserId}`), renewing
 * it while `fn` runs. Both official replies and cookie reply enqueues take this lock so two
 * operators cannot answer the same person at the same time.
 */
export async function withReplyLock<T>(
  store: Pick<Store, 'locks'>,
  accountId: string,
  counterpartyId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const replyLockKey = `reply:${accountId}:${counterpartyId}`;
  const replyLockOwner = newId();
  const acquired = await store.locks.acquire(replyLockKey, replyLockOwner, REPLY_LOCK_TTL_MS);
  if (!acquired) {
    throw new ApiError(409, 'REPLY_IN_PROGRESS', 'A reply to this recipient is already in progress; retry shortly.');
  }
  const renewTimer = setInterval(() => {
    void store.locks.renew(replyLockKey, replyLockOwner, REPLY_LOCK_TTL_MS).catch(() => undefined);
  }, REPLY_LOCK_RENEW_INTERVAL_MS);
  renewTimer.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(renewTimer);
    await store.locks.release(replyLockKey, replyLockOwner).catch(() => undefined);
  }
}

/**
 * Last line of defence before a reply: scan the stored thread for an inbound STOP that a sync
 * missed (for example one that sat outside the pages a sync read). Records it and throws
 * 409 OPTED_OUT when found.
 */
export async function throwIfStoredStop(args: {
  store: Pick<Store, 'optOuts' | 'crmLeads' | 'conversations'>;
  account: WithId<AccountDoc>;
  counterpartyId: string;
  messages: readonly WithId<MessageDoc>[];
  log?: InboxSyncLogger;
}): Promise<void> {
  const stopMessage = args.messages.find(
    (message) => message.direction === 'inbound' && message.conversationId.includes('-') && isOptOut(message.text),
  );
  if (!stopMessage) return;
  await recordOptOut({
    store: args.store,
    tenantId: args.account.tenantId,
    xUserId: args.counterpartyId,
    source: 'stop_reply',
    accountId: args.account.id,
    messageId: stopMessage.xMessageId,
    ...(args.log ? { log: args.log } : {}),
  });
  throw new ApiError(409, 'OPTED_OUT', 'This person asked not to be messaged. The opt-out is permanent.');
}

/** Compute unread inbound count on official conversations since last outbound or read marker. */
function computeOfficialUnread(
  msgs: readonly WithId<MessageDoc>[],
  lastReadEventId: string | null,
): { unreadCount: number; isUnread: boolean } {
  let unreadCount = 0;
  for (const message of msgs) {
    if (message.direction === 'outbound') break;
    if (lastReadEventId && message.xMessageId === lastReadEventId) break;
    unreadCount += 1;
  }
  return { unreadCount, isUnread: unreadCount > 0 };
}

/**
 * Refresh one conversation projection from stored `messages` after official-API events arrive.
 */
export async function projectOfficialConversation(
  store: Pick<Store, 'messages' | 'conversations' | 'crmLeads' | 'optOuts'>,
  account: WithId<AccountDoc>,
  conversationId: string,
): Promise<void> {
  const msgs = await store.messages.listConversation(account.id, conversationId, 50);
  if (msgs.length === 0) return;

  const newest = msgs[0]!;
  const counterpartyId = newest.counterpartyId || counterpartyFromConversation(conversationId, account.xUserId);
  const latestInbound = msgs.find((message) => message.direction === 'inbound') ?? null;

  const [existingConv, crmLead] = await Promise.all([
    store.conversations.get(account.tenantId, account.id, conversationId),
    store.crmLeads.get(account.tenantId, counterpartyId),
  ]);

  const lastReadEventId = existingConv?.lastReadEventId ?? null;
  const unread = computeOfficialUnread(msgs, lastReadEventId);

  await store.conversations.upsert({
    tenantId: account.tenantId,
    accountId: account.id,
    conversationId,
    counterpartyId,
    counterpartyScreenName: crmLead?.username ?? null,
    counterpartyDisplayName: crmLead?.displayName ?? null,
    isGroup: !conversationId.includes('-'),
    mode: 'official',
    lastMessageId: newest.xMessageId || newest.id,
    lastMessageText: newest.text,
    lastMessageDirection: newest.direction,
    lastMessageAt: newest.sentAt,
    latestInboundMessageId: latestInbound ? latestInbound.xMessageId || latestInbound.id : null,
    latestInboundMessageAt: latestInbound?.sentAt ?? null,
    lastReadEventId,
    unreadCount: unread.unreadCount,
    isUnread: unread.isUnread,
    leadStatus: crmLead?.status ?? null,
  });
}

/**
 * Record unseen official DM events into `messages`, trigger `recordOptOut` before
 * recording STOP replies (healing any prior gap or missing `official` channel),
 * and project updated threads into `conversations`.
 *
 * Messages and opt-outs are the source of truth and their errors propagate. Projection
 * errors do not: a failed `conversations` refresh is logged and counted in
 * `projectionFailures`, so a successful X read (which spent rate-limit budget) is never
 * turned into a 500. Callers that must guarantee the projection can retry on that count.
 */
export async function ingestOfficialDmEvents(args: {
  store: Pick<Store, 'messages' | 'conversations' | 'crmLeads' | 'optOuts'>;
  account: WithId<AccountDoc>;
  events: readonly DmEvent[];
  log?: InboxSyncLogger;
}): Promise<{ recorded: number; conversationsUpdated: number; projectionFailures: number }> {
  const { store, account, events, log } = args;
  const messageEvents = events.filter((event) => event.eventType === 'MessageCreate' && event.senderId);
  const touchedConversations = new Set<string>();
  let recorded = 0;

  for (const event of messageEvents) {
    touchedConversations.add(event.conversationId);
    const senderId = event.senderId!;
    const inbound = senderId !== account.xUserId;
    const isGroup = !event.conversationId.includes('-');
    const existing = await store.messages.get(account.id, event.eventId);

    if (inbound && !isGroup && isOptOut(event.text)) {
      const needsOptOut = await stopNeedsRecording(store, account.tenantId, senderId, Boolean(existing));
      if (needsOptOut) {
        await recordOptOut({
          store,
          tenantId: account.tenantId,
          xUserId: senderId,
          source: 'stop_reply',
          accountId: account.id,
          messageId: event.eventId,
          ...(log ? { log } : {}),
        });
      }
    }

    if (existing) {
      if (existing.channel !== 'official') {
        await store.messages.markOfficialChannel(account.id, event.eventId);
      }
      continue;
    }

    await store.messages.record({
      tenantId: account.tenantId,
      accountId: account.id,
      conversationId: event.conversationId,
      xMessageId: event.eventId,
      direction: inbound ? 'inbound' : 'outbound',
      counterpartyId: inbound ? senderId : counterpartyFromConversation(event.conversationId, account.xUserId),
      text: event.text ?? '',
      sentAt: event.createdAt ?? Date.now(),
      jobId: null,
      channel: 'official',
    });
    recorded += 1;
  }

  const conversationIds = [...touchedConversations];
  const projections = await Promise.allSettled(
    conversationIds.map((conversationId) => projectOfficialConversation(store, account, conversationId)),
  );
  let projectionFailures = 0;
  projections.forEach((outcome, index) => {
    if (outcome.status === 'fulfilled') return;
    projectionFailures += 1;
    log?.warn(
      {
        accountId: account.id,
        conversationId: conversationIds[index],
        err: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
      },
      'recorded official DM events but failed to update conversation projection',
    );
  });

  return { recorded, conversationsUpdated: conversationIds.length - projectionFailures, projectionFailures };
}

/**
 * Record unseen cookie-auth inbox messages into `messages`, record inbound STOP opt-outs
 * before inserting message markers, and project threads into `conversations` in parallel.
 */
export async function ingestCookieInboxConversations(args: {
  store: Pick<Store, 'messages' | 'conversations' | 'crmLeads' | 'optOuts'>;
  account: WithId<AccountDoc>;
  conversations: readonly XDMInboxConversation[];
  log?: InboxSyncLogger;
}): Promise<{ recorded: number; conversationsUpdated: number }> {
  const { store, account, conversations, log } = args;
  let recorded = 0;
  let conversationsUpdated = 0;

  await Promise.all(
    conversations.map(async (conversation) => {
      const existingMessages = await Promise.all(
        conversation.inboxMessages.map((inboxMessage) => store.messages.get(account.id, inboxMessage.id)),
      );

      for (let i = 0; i < conversation.inboxMessages.length; i += 1) {
        const message = conversation.inboxMessages[i]!;
        const existing = existingMessages[i];

        if (!conversation.isGroupConversation && message.direction === 'inbound' && isOptOut(message.text) && message.senderId) {
          const needsOptOut = await stopNeedsRecording(store, account.tenantId, message.senderId, Boolean(existing));
          if (needsOptOut) {
            await recordOptOut({
              store,
              tenantId: account.tenantId,
              xUserId: message.senderId,
              source: 'stop_reply',
              accountId: account.id,
              messageId: message.id,
              ...(log ? { log } : {}),
            });
          }
        }

        if (!existing) {
          const counterpartyId = message.direction === 'inbound' ? message.senderId : message.recipientId;
          await store.messages.record({
            tenantId: account.tenantId,
            accountId: account.id,
            conversationId: conversation.conversationId,
            xMessageId: message.id,
            direction: message.direction,
            counterpartyId: counterpartyId || counterpartyFromConversation(conversation.conversationId, account.xUserId),
            text: message.text,
            sentAt: message.createdAt,
            jobId: null,
          });
          recorded += 1;
        }
      }

      const lastMessageAt = conversation.lastMessage?.createdAt ?? conversation.latestInboundMessageAt ?? 0;
      if (lastMessageAt <= 0) return;

      const other = conversation.participants.find((participant) => participant.userId !== account.xUserId) ?? conversation.participants[0];
      const counterpartyId =
        other?.userId ??
        conversation.participantIds.find((participantId) => participantId && participantId !== account.xUserId) ??
        counterpartyFromConversation(conversation.conversationId, account.xUserId);

      const crmLead = await store.crmLeads.get(account.tenantId, counterpartyId);

      const latestInbound = conversation.inboxMessages.find((inboxMessage) => inboxMessage.direction === 'inbound') ?? null;
      const lastMessageDirection: 'inbound' | 'outbound' | null = conversation.lastMessage
        ? conversation.lastMessage.senderId === account.xUserId
          ? 'outbound'
          : 'inbound'
        : null;

      await store.conversations.upsert({
        tenantId: account.tenantId,
        accountId: account.id,
        conversationId: conversation.conversationId,
        counterpartyId,
        counterpartyScreenName: other?.screenName ?? crmLead?.username ?? null,
        counterpartyDisplayName: other?.name ?? crmLead?.displayName ?? null,
        isGroup: conversation.isGroupConversation ?? false,
        mode: 'cookie',
        lastMessageId: conversation.lastMessage?.id ?? null,
        lastMessageText: conversation.lastMessage?.text ?? null,
        lastMessageDirection,
        lastMessageAt,
        latestInboundMessageId: latestInbound?.id ?? null,
        latestInboundMessageAt: conversation.latestInboundMessageAt ?? latestInbound?.createdAt ?? null,
        lastReadEventId: conversation.lastReadEventId ?? null,
        unreadCount: conversation.unreadCount,
        isUnread: conversation.isUnread,
        leadStatus: crmLead?.status ?? null,
      });
      conversationsUpdated += 1;
    }),
  );

  return { recorded, conversationsUpdated };
}

/**
 * Update the `conversations` projection immediately after an outbound DM or reply is sent.
 */
export async function projectOutboundMessageToConversation(args: {
  store: Pick<Store, 'conversations' | 'crmLeads' | 'optOuts'>;
  account: WithId<AccountDoc>;
  conversationId: string;
  counterpartyId: string;
  messageId: string;
  text: string;
  sentAt: number;
  mode: InboxMode;
  lastReadEventId?: string | null;
}): Promise<void> {
  const { store, account, conversationId, counterpartyId, messageId, text, sentAt, mode, lastReadEventId } = args;
  const crmLead = await store.crmLeads.get(account.tenantId, counterpartyId);

  await store.conversations.upsert({
    tenantId: account.tenantId,
    accountId: account.id,
    conversationId,
    counterpartyId,
    counterpartyScreenName: crmLead?.username ?? null,
    counterpartyDisplayName: crmLead?.displayName ?? null,
    isGroup: !conversationId.includes('-'),
    mode,
    lastMessageId: messageId,
    lastMessageText: text,
    lastMessageDirection: 'outbound',
    lastMessageAt: sentAt,
    ...(lastReadEventId !== undefined ? { lastReadEventId } : {}),
    unreadCount: 0,
    isUnread: false,
    leadStatus: crmLead?.status ?? null,
  });
}

/** Newest `createdAt` among events, or `current` when none is newer. */
function newestEventAt(events: readonly DmEvent[], current: number | null): number | null {
  let newest = current;
  for (const event of events) {
    if (event.createdAt !== null && (newest === null || event.createdAt > newest)) newest = event.createdAt;
  }
  return newest;
}

/**
 * Walk the official DM feed (newest first) until it reaches events that a previous complete
 * walk already covered, without ever leaving a gap.
 *
 * The old rule "stop at the first page containing a known event" lost events: when the newest
 * page had already been stored by `GET /official-dms`, older unseen events behind it (including
 * STOP replies) were never read. Instead:
 * - `highWaterAt` marks the time below which everything is ingested. A walk only counts as
 *   complete when it reaches that time or the end of the feed, and only then advances it.
 * - A walk cut short (page cap, rate limit, error) saves the next page token in `resume`, and the
 *   next sync continues from there. New events above the old mark are caught by the walk after that.
 */
async function syncOfficialDmFeed(args: {
  store: Store;
  config: Config;
  account: WithId<AccountDoc>;
  log?: InboxSyncLogger;
}): Promise<{ recorded: number; conversationsUpdated: number }> {
  const { store, config, account, log } = args;
  const saved = account.officialDmSync ?? null;
  const highWaterAt = saved?.highWaterAt ?? null;
  const resume =
    saved?.resume && Date.now() - saved.resume.savedAt <= OFFICIAL_RESUME_MAX_AGE_MS ? saved.resume : null;

  let paginationToken: string | undefined = resume?.paginationToken;
  let newestAt: number | null = resume?.newestAt ?? null;
  let recorded = 0;
  let conversationsUpdated = 0;
  let projectionFailures = 0;
  let complete = false;

  for (let pageNum = 0; pageNum < MAX_OFFICIAL_SYNC_PAGES; pageNum += 1) {
    try {
      // Background sync may only use the budget down to the reserved live reads.
      await consumeOfficialDmReadBudget(store, account.id, {
        limit: OFFICIAL_DM_READ_LIMIT - OFFICIAL_READS_RESERVED_FOR_LIVE,
      });
    } catch (err) {
      if (err instanceof XClientError && err.code === 'X_RATE_LIMITED') {
        // Out of background budget: stop here. The resume token (if any) is already saved and
        // highWaterAt stays put, so the next pass continues without skipping anything.
        log?.info?.({ accountId: account.id, pageNum }, 'background official DM read budget used up; resuming next pass');
        break;
      }
      throw err;
    }
    const requestToken = paginationToken;
    const page = await withOfficialToken({ store, config, account }, (tokens) => {
      if (!hasScope(tokens, 'dm.read')) {
        throw new XClientError('Official OAuth grant lacks dm.read', 'OAUTH_REQUIRED');
      }
      return listDmEvents({
        accessToken: tokens.accessToken,
        maxResults: 100,
        ...(requestToken ? { paginationToken: requestToken } : {}),
      });
    }).catch(async (err: unknown) => {
      // X rejects a saved token that went stale. Drop it so the next pass restarts from the top
      // (the high-water mark is untouched, so nothing is skipped). Rate limits keep the token.
      const rateLimited = err instanceof XClientError && err.code === 'X_RATE_LIMITED';
      if (pageNum === 0 && resume && !rateLimited) {
        await store.accounts.setOfficialDmSyncState(account.id, { highWaterAt, resume: null });
      }
      throw err;
    });

    const out = await ingestOfficialDmEvents({ store, account, events: page.events, ...(log ? { log } : {}) });
    recorded += out.recorded;
    conversationsUpdated += out.conversationsUpdated;
    projectionFailures += out.projectionFailures;
    newestAt = newestEventAt(page.events, newestAt);

    // Events without a createdAt cannot prove we reached the mark, so they never end the walk
    // early: an unknown time is treated as "maybe newer" and the walk keeps reading.
    const reachedHighWater =
      highWaterAt !== null &&
      page.events.some((event) => event.createdAt !== null && event.createdAt <= highWaterAt);
    // Only a missing next token marks the end of the feed. An empty page that still has a next
    // token (X can return those) is not the end: older pages may hold unseen events, even a STOP.
    if (reachedHighWater || !page.nextToken) {
      complete = true;
      break;
    }
    paginationToken = page.nextToken;
    // Checkpoint after every page so a rate limit or crash on the next request resumes here.
    await store.accounts.setOfficialDmSyncState(account.id, {
      highWaterAt,
      resume: { paginationToken, newestAt, savedAt: Date.now() },
    });
  }

  if (projectionFailures > 0) {
    // Messages are stored but some conversations were not projected. Restart the next walk from
    // the top (keeping the old mark) so those pages are read and projected again, then fail the
    // job so the dispatcher retries it.
    await store.accounts.setOfficialDmSyncState(account.id, { highWaterAt, resume: null });
    throw new Error(`Official inbox sync could not update ${projectionFailures} conversation projection(s)`);
  }
  if (complete) {
    const nextHighWater = newestAt === null ? highWaterAt : Math.max(highWaterAt ?? newestAt, newestAt);
    await store.accounts.setOfficialDmSyncState(account.id, { highWaterAt: nextHighWater, resume: null });
  }
  return { recorded, conversationsUpdated };
}

/**
 * Execute one dual-mode inbox sync pass for a single X account (`official` or `cookie`).
 */
export async function syncAccountInbox(args: {
  store: Store;
  config: Config;
  account: WithId<AccountDoc>;
  client?: XClient;
  log?: InboxSyncLogger;
}): Promise<{ mode: InboxMode | 'none'; recorded: number; conversationsUpdated: number }> {
  const { store, config, account, client, log } = args;
  const mode = await resolveAccountInboxMode(store, config, account.id);
  if (!mode) {
    return { mode: 'none', recorded: 0, conversationsUpdated: 0 };
  }

  if (mode === 'official') {
    const out = await syncOfficialDmFeed({ store, config, account, ...(log ? { log } : {}) });
    await store.accounts.touchInboxSynced(account.id);
    return { mode: 'official', ...out };
  }

  if (!client) {
    throw new Error('Cookie XClient is required for cookie inbox sync');
  }
  const trusted = await syncCookieInboxKind({ store, account, client, kind: 'trusted', ...(log ? { log } : {}) });

  // The message-request inbox is where replies from people who do not follow back land, so a
  // failure there must not count as "synced". Its walk state is left as it was (the next pass
  // retries the same pages) and the job fails after the trusted results are saved.
  let untrusted = { recorded: 0, conversationsUpdated: 0 };
  let untrustedError: unknown = null;
  try {
    untrusted = await syncCookieInboxKind({ store, account, client, kind: 'untrusted', ...(log ? { log } : {}) });
  } catch (err) {
    untrustedError = err;
    log?.warn(
      { accountId: account.id, err: err instanceof Error ? err.message : String(err) },
      'failed to sync untrusted cookie inbox; it will be retried',
    );
  }
  if (untrustedError) throw untrustedError;

  await store.accounts.touchInboxSynced(account.id);
  return {
    mode: 'cookie',
    recorded: trusted.recorded + untrusted.recorded,
    conversationsUpdated: trusted.conversationsUpdated + untrusted.conversationsUpdated,
  };
}

/** Latest activity time of a cookie inbox conversation (0 when unknown). */
function cookieConversationAt(conversation: XDMInboxConversation): number {
  return conversation.lastMessage?.createdAt ?? conversation.latestInboundMessageAt ?? 0;
}

/**
 * Walk one cookie inbox (`trusted` or `untrusted`, newest conversations first) with its cursor,
 * the same way the official feed is walked, so a STOP in a thread past the first page is still read.
 * - `highWaterAt`: every conversation active at or before this time was already ingested.
 *   A walk is complete when a page reaches it or the inbox has no further cursor.
 * - A walk cut short by the page cap saves its cursor in `resume`; the next sync continues there.
 */
async function syncCookieInboxKind(args: {
  store: Store;
  account: WithId<AccountDoc>;
  client: XClient;
  kind: CookieInboxKind;
  log?: InboxSyncLogger;
}): Promise<{ recorded: number; conversationsUpdated: number }> {
  const { store, account, client, kind, log } = args;
  const saved = account.cookieInboxSync?.[kind] ?? null;
  const highWaterAt = saved?.highWaterAt ?? null;
  const resume =
    saved?.resume && Date.now() - saved.resume.savedAt <= COOKIE_RESUME_MAX_AGE_MS ? saved.resume : null;

  let cursor: string | undefined = resume?.cursor;
  let newestAt: number | null = resume?.newestAt ?? null;
  let recorded = 0;
  let conversationsUpdated = 0;
  let complete = false;
  const seenCursors = new Set<string>(cursor ? [cursor] : []);

  for (let pageNum = 0; pageNum < MAX_COOKIE_SYNC_PAGES; pageNum += 1) {
    const page = await client.getInboxConversations({
      kind,
      count: COOKIE_SYNC_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    const out = await ingestCookieInboxConversations({
      store,
      account,
      conversations: page.conversations,
      ...(log ? { log } : {}),
    });
    recorded += out.recorded;
    conversationsUpdated += out.conversationsUpdated;

    const times = page.conversations.map(cookieConversationAt).filter((at) => at > 0);
    for (const at of times) {
      if (newestAt === null || at > newestAt) newestAt = at;
    }
    const reachedHighWater = highWaterAt !== null && times.some((at) => at <= highWaterAt);
    const nextCursor = page.nextCursor ?? null;
    // A repeated cursor would loop forever, so it also ends the walk.
    if (reachedHighWater || !nextCursor || seenCursors.has(nextCursor)) {
      complete = true;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
    await store.accounts.setCookieInboxSyncState(account.id, kind, {
      highWaterAt,
      resume: { cursor, newestAt, savedAt: Date.now() },
    });
  }

  if (complete) {
    const nextHighWater = newestAt === null ? highWaterAt : Math.max(highWaterAt ?? newestAt, newestAt);
    await store.accounts.setCookieInboxSyncState(account.id, kind, { highWaterAt: nextHighWater, resume: null });
  }
  return { recorded, conversationsUpdated };
}

function mapOfficialXError(err: unknown): never {
  if (err instanceof XClientError) {
    if (err.code === 'OAUTH_REQUIRED' || err.code === 'OAUTH_INVALID') {
      throw new ApiError(
        409,
        'OAUTH_REQUIRED',
        'This account has not authorized the official X API, or the grant lapsed. Call /v1/oauth/x/authorize-url and approve again.',
      );
    }
    if (err.code === 'X_RATE_LIMITED') throw new ApiError(429, 'X_RATE_LIMITED', err.message);
    throw new ApiError(502, 'X_REFUSED', err.message);
  }
  throw err;
}

/** Input for sending an official-API DM reply after verifying consent and opt-out rules. */
export interface SendOfficialReplyArgs {
  store: Store;
  config: Config;
  account: WithId<AccountDoc>;
  text: string;
  mediaId?: string;
  inReplyToEventId?: string;
  /** Counterparty X user ID when `inReplyToEventId` is omitted or scoped to one user. */
  counterpartyId?: string;
  log?: InboxSyncLogger;
}

/** Result returned after dispatching and persisting an official DM reply. */
export interface SendOfficialReplyResult {
  eventId: string;
  conversationId: string;
  inReplyToEventId: string;
  text: string;
  sentAt: number;
}

/**
 * Shared synchronous official-API reply path used by both `/official-dms/replies`
 * and `/accounts/:id/inbox/:xUserId/reply`. Enforces inbound consent, one-reply-per-event,
 * tenant-wide opt-outs (including manual CRM opt-outs + message-scan heal), and STOP footer.
 */
export async function sendOfficialReply(args: SendOfficialReplyArgs): Promise<SendOfficialReplyResult> {
  const { store, config, account, mediaId, inReplyToEventId, counterpartyId, log } = args;
  if (!config.X_OAUTH_CLIENT_ID || !config.X_OAUTH_REDIRECT_URI) {
    throw new ApiError(
      503,
      'OAUTH_NOT_CONFIGURED',
      'The official X API is not configured on this server (set X_OAUTH_CLIENT_ID and X_OAUTH_REDIRECT_URI).',
    );
  }

  let inbound = inReplyToEventId ? await store.messages.get(account.id, inReplyToEventId) : null;
  if (inReplyToEventId) {
    if (
      !inbound ||
      inbound.direction !== 'inbound' ||
      inbound.channel !== 'official' ||
      (counterpartyId && inbound.counterpartyId !== counterpartyId)
    ) {
      throw new ApiError(
        409,
        'NO_CONSENT',
        'Replies go only to messages this account received on the official API. Read GET /v1/accounts/{id}/official-dms first; the message must appear there as inbound.',
      );
    }
  }

  const targetId = inbound?.counterpartyId ?? counterpartyId;
  if (!targetId) {
    throw new ApiError(409, 'NO_CONSENT', 'Unable to determine recipient for official reply.');
  }

  const optedOut =
    (await store.optOuts.isOptedOut(account.tenantId, targetId)) ||
    Boolean((await store.crmLeads.get(account.tenantId, targetId))?.optedOut);
  if (optedOut) {
    throw new ApiError(409, 'OPTED_OUT', 'This person asked not to be messaged. The opt-out is permanent.');
  }

  const convoId = inbound?.conversationId ?? buildDmConversationId(account.xUserId, targetId);
  return withReplyLock(store, account.id, targetId, async () => {
    const msgs = await store.messages.listConversation(account.id, convoId, 200);
    await throwIfStoredStop({ store, account, counterpartyId: targetId, messages: msgs, ...(log ? { log } : {}) });

    const answeredIds = new Set(
      msgs
        .filter((message) => message.direction === 'outbound' && message.inReplyToXMessageId)
        .map((message) => message.inReplyToXMessageId!),
    );

    if (inbound) {
      if (answeredIds.has(inbound.xMessageId)) {
        throw new ApiError(
          409,
          'ALREADY_REPLIED',
          'That message has already been answered. Wait for them to write again.',
        );
      }
    } else {
      const officialInbound = msgs.filter((message) => message.direction === 'inbound' && message.channel === 'official');
      inbound = officialInbound.find((message) => !answeredIds.has(message.xMessageId)) ?? null;
      if (!inbound) {
        if (officialInbound.length > 0) {
          throw new ApiError(
            409,
            'ALREADY_REPLIED',
            'Every inbound official message in this conversation has already been answered.',
          );
        }
        throw new ApiError(
          409,
          'NO_CONSENT',
          'Replies go only to messages this account received on the official API. Read GET /v1/accounts/{id}/official-dms first.',
        );
      }
    }

    const targetInbound = inbound;

    // Claim "this inbound event is being answered" BEFORE calling X. If the outbound message row
    // cannot be written after X accepts the DM, this claim still blocks a retry from sending a
    // second DM (ALREADY_REPLIED alone only works once that row exists).
    const claimKey = `${account.id}:${targetInbound.xMessageId}`;
    const claimId = newId();
    const winner = await store.idempotency.claimOrGet(account.tenantId, OFFICIAL_REPLY_CLAIM_SCOPE, claimKey, claimId);
    if (winner !== claimId) {
      throw new ApiError(409, 'ALREADY_REPLIED', 'That message has already been answered. Wait for them to write again.');
    }

    const text = withOptOut(args.text);
    let sent: Awaited<ReturnType<typeof sendDmReply>>;
    try {
      sent = await withOfficialToken({ store, config, account }, (tokens) => {
        if (!hasScope(tokens, 'dm.write')) {
          throw new XClientError('The grant on file lacks dm.write; the owner must authorize again.', 'OAUTH_REQUIRED');
        }
        return sendDmReply({
          accessToken: tokens.accessToken,
          conversationId: targetInbound.conversationId,
          text,
          ...(mediaId ? { mediaId } : {}),
        });
      }).catch(mapOfficialXError);
    } catch (err) {
      // X did not take the DM, so nothing was sent: free the claim so the operator can retry.
      await store.idempotency
        .release(account.tenantId, OFFICIAL_REPLY_CLAIM_SCOPE, claimKey, claimId)
        .catch(() => undefined);
      throw err;
    }

    const sentAt = Date.now();
    try {
      await retryWrite(() =>
        store.messages.record({
          tenantId: account.tenantId,
          accountId: account.id,
          conversationId: sent.conversationId,
          xMessageId: sent.eventId,
          direction: 'outbound',
          counterpartyId: targetId,
          text,
          sentAt,
          jobId: null,
          inReplyToXMessageId: targetInbound.xMessageId,
          channel: 'official',
        }),
      );
    } catch (err) {
      // The DM is out, so the caller still gets 201. The claim above keeps this inbound event
      // marked as answered, so a retry returns ALREADY_REPLIED instead of a second DM.
      log?.warn(
        {
          accountId: account.id,
          eventId: sent.eventId,
          err: err instanceof Error ? err.message : String(err),
        },
        'sent official DM reply but failed to persist message record; reply claim still blocks a duplicate',
      );
    }

    try {
      await projectOutboundMessageToConversation({
        store,
        account,
        conversationId: sent.conversationId,
        counterpartyId: targetId,
        messageId: sent.eventId,
        text,
        sentAt,
        mode: 'official',
        lastReadEventId: targetInbound.xMessageId,
      });
    } catch (err) {
      log?.warn(
        {
          accountId: account.id,
          eventId: sent.eventId,
          err: err instanceof Error ? err.message : String(err),
        },
        'sent official DM reply but failed to update conversation projection',
      );
    }

    return {
      eventId: sent.eventId,
      conversationId: sent.conversationId,
      inReplyToEventId: targetInbound.xMessageId,
      text,
      sentAt,
    };
  });
}
