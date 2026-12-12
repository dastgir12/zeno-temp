import { createHash } from 'node:crypto';
import { buildDmConversationId } from '@xeno/x-client';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireScope } from '../auth.js';
import { ApiError } from '../errors.js';
import { withOptOut } from '../compliance/opt-out.js';
import {
  ingestCookieInboxConversations,
  resolveAccountInboxMode,
  resolveReplyMode,
  sendOfficialReply,
  throwIfStoredStop,
  withReplyLock,
} from '../inbox/sync.js';
import { newId } from '../store/base.js';
import type { RouteDeps } from './deps.js';
import { errorBody, idParam, jobView, leadStatusEnum, messageView, toJobView } from './schemas.js';

const MEDIA_BODY_LIMIT = 40 * 1024 * 1024;
const MANUAL_REPLY_PRIORITY = 100;

export async function registerInboxAndMediaRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { store, config } = deps;

  async function ownedAccount(tenantId: string, accountId: string) {
    const account = await store.accounts.get(tenantId, accountId);
    if (!account) throw new ApiError(404, 'NOT_FOUND', 'Account not found');
    return account;
  }

  async function ownedActiveAccount(tenantId: string, accountId: string) {
    const account = await ownedAccount(tenantId, accountId);
    if (account.status !== 'active') {
      throw new ApiError(409, 'ACCOUNT_NOT_ACTIVE', `Account is ${account.status}`);
    }
    return account;
  }

  const unifiedConversationView = z.object({
    id: z.string(),
    accountId: z.string(),
    accountScreenName: z.string().nullable(),
    accountDisplayName: z.string().nullable(),
    conversationId: z.string(),
    counterpartyId: z.string(),
    counterpartyScreenName: z.string().nullable(),
    counterpartyDisplayName: z.string().nullable(),
    isGroup: z.boolean(),
    mode: z.enum(['cookie', 'official']),
    lastMessageId: z.string().nullable(),
    lastMessageText: z.string().nullable(),
    lastMessageDirection: z.enum(['inbound', 'outbound']).nullable(),
    lastMessageAt: z.number(),
    latestInboundMessageId: z.string().nullable(),
    latestInboundMessageAt: z.number().nullable(),
    unreadCount: z.number(),
    isUnread: z.boolean(),
    leadStatus: leadStatusEnum.nullable(),
    optedOut: z.boolean(),
    createdAt: z.number(),
    updatedAt: z.number(),
  });

  const conversationView = z.object({
    conversationId: z.string(),
    participants: z.array(z.object({ userId: z.string(), screenName: z.string().nullable(), name: z.string().nullable() })),
    isGroup: z.boolean(),
    unreadCount: z.number(),
    isUnread: z.boolean(),
    unreadCountTruncated: z.boolean(),
    latestInboundMessageAt: z.number().nullable(),
    lastMessage: messageView.omit({ conversationId: true, direction: true }).nullable(),
    messages: z.array(messageView),
  });

  r.get(
    '/v1/inbox',
    {
      preHandler: requireScope('inbox'),
      schema: {
        tags: ['inbox'],
        summary: 'List unified DM conversations across all connected tenant X accounts',
        description:
          'Returns normalized DM threads aggregated across cookie-auth and Official OAuth X accounts from the conversations projection, filterable by accountId, unread, and leadStatus.',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          accountId: z.string().min(1).optional(),
          unread: z.enum(['true', 'false']).optional(),
          leadStatus: leadStatusEnum.optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
          after: z.string().optional(),
        }),
        response: {
          200: z.object({ items: z.array(unifiedConversationView), nextCursor: z.string().nullable() }),
          400: errorBody,
        },
      },
    },
    async (req) => {
      const accounts = await store.accounts.list(req.caller.tenantId);
      const accountById = new Map(accounts.map((a) => [a.id, a]));
      if (req.query.accountId && !accountById.has(req.query.accountId)) {
        return { items: [], nextCursor: null };
      }

      const unread = req.query.unread === 'true' ? true : req.query.unread === 'false' ? false : undefined;
      const page = await store.conversations.list(req.caller.tenantId, {
        ...(req.query.accountId ? { accountId: req.query.accountId } : {}),
        ...(unread !== undefined ? { unread } : {}),
        ...(req.query.leadStatus ? { leadStatus: req.query.leadStatus } : {}),
        limit: req.query.limit,
        ...(req.query.after ? { after: req.query.after } : {}),
      });

      // Defence in depth: never surface threads of an account that has since been deleted.
      // The page may come back shorter than `limit`; callers already page on `nextCursor`.
      const liveConversations = page.conversations.filter((conversation) => accountById.has(conversation.accountId));

      return {
        items: liveConversations.map((c) => {
          const acct = accountById.get(c.accountId);
          return {
            id: c.id,
            accountId: c.accountId,
            accountScreenName: acct?.screenName ?? null,
            accountDisplayName: acct?.displayName ?? null,
            conversationId: c.conversationId,
            counterpartyId: c.counterpartyId,
            counterpartyScreenName: c.counterpartyScreenName,
            counterpartyDisplayName: c.counterpartyDisplayName,
            isGroup: c.isGroup,
            mode: c.mode,
            lastMessageId: c.lastMessageId,
            lastMessageText: c.lastMessageText,
            lastMessageDirection: c.lastMessageDirection,
            lastMessageAt: c.lastMessageAt,
            latestInboundMessageId: c.latestInboundMessageId,
            latestInboundMessageAt: c.latestInboundMessageAt,
            unreadCount: c.unreadCount,
            isUnread: c.isUnread,
            leadStatus: c.leadStatus,
            optedOut: c.optedOut,
            createdAt: c.createdAt,
            updatedAt: c.updatedAt,
          };
        }),
        nextCursor: page.nextCursor,
      };
    },
  );

  r.post(
    '/v1/inbox/:id/read',
    {
      preHandler: requireScope('inbox'),
      schema: {
        tags: ['inbox'],
        summary: 'Mark a unified inbox conversation read and advance lastReadEventId',
        security: [{ bearerAuth: [] }],
        params: idParam,
        response: {
          200: z.object({
            id: z.string(),
            isUnread: z.boolean(),
            unreadCount: z.number(),
            lastReadEventId: z.string().nullable(),
            updatedAt: z.number(),
          }),
          404: errorBody,
        },
      },
    },
    async (req) => {
      const updated = await store.conversations.markRead(req.caller.tenantId, req.params.id);
      if (!updated) {
        throw new ApiError(404, 'NOT_FOUND', 'Conversation not found');
      }
      return {
        id: updated.id,
        isUnread: updated.isUnread,
        unreadCount: updated.unreadCount,
        lastReadEventId: updated.lastReadEventId,
        updatedAt: updated.updatedAt,
      };
    },
  );

  r.post(
    '/v1/accounts/:id/inbox/:xUserId/reply',
    {
      preHandler: requireScope('dm'),
      schema: {
        tags: ['inbox', 'dm'],
        summary: 'Reply to an X user from the unified inbox (routes to official DM API or cookie dm.send)',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().min(1), xUserId: z.string().regex(/^\d+$/) }),
        body: z.object({
          text: z.string().min(1).max(9_000),
          mediaId: z.string().min(1).optional(),
          inReplyToEventId: z.string().regex(/^\d+$/).optional(),
          mode: z.enum(['cookie', 'official']).optional(),
        }),
        response: {
          201: z.object({
            mode: z.literal('official'),
            eventId: z.string(),
            conversationId: z.string(),
            inReplyToEventId: z.string(),
            text: z.string(),
            sentAt: z.number(),
          }),
          202: z.object({
            mode: z.literal('cookie'),
            job: jobView,
          }),
          404: errorBody,
          409: errorBody,
          429: errorBody,
          502: errorBody,
          503: errorBody,
        },
      },
    },
    async (req, reply) => {
      const account = await ownedActiveAccount(req.caller.tenantId, req.params.id);

      const optedOut =
        (await store.optOuts.isOptedOut(account.tenantId, req.params.xUserId)) ||
        Boolean((await store.crmLeads.get(account.tenantId, req.params.xUserId))?.optedOut);
      if (optedOut) {
        throw new ApiError(409, 'OPTED_OUT', 'This person asked not to be messaged. The opt-out is permanent.');
      }

      // The thread's own channel decides (body.mode still overrides): an account with both a
      // cookie session and an official grant must still answer cookie-only threads by cookie.
      const mode = req.body.mode ?? (await resolveReplyMode(store, config, account, req.params.xUserId));
      if (!mode) {
        throw new ApiError(
          409,
          'NO_CHANNEL',
          'Account has neither an active cookie session nor an official OAuth DM grant',
        );
      }

      if (mode === 'official') {
        const sent = await sendOfficialReply({
          store,
          config,
          account,
          text: req.body.text,
          ...(req.body.mediaId ? { mediaId: req.body.mediaId } : {}),
          ...(req.body.inReplyToEventId ? { inReplyToEventId: req.body.inReplyToEventId } : {}),
          counterpartyId: req.params.xUserId,
          log: req.log,
        });
        return reply.code(201).send({
          mode: 'official' as const,
          ...sent,
        });
      }

      if (!(await store.sessions.exists(account.id))) {
        throw new ApiError(409, 'NO_SESSION', 'This account has no cookie session connected');
      }

      const rawIdem = req.headers['idempotency-key'];
      const idempotencyKey = typeof rawIdem === 'string' && rawIdem.trim() ? rawIdem.trim() : undefined;
      // Same footer as official replies, so every reply tells the person how to stop.
      const text = withOptOut(req.body.text);

      // Idempotency first, outside the reply lock: a retry with the same key gets the job the
      // first request queued (202), instead of REPLY_IN_PROGRESS while that request holds the lock.
      const candidateJobId = newId();
      if (idempotencyKey) {
        const payloadHash = createHash('sha256')
          .update(JSON.stringify({ accountId: account.id, xUserId: req.params.xUserId, text: req.body.text, mediaId: req.body.mediaId ?? null, mode }), 'utf8')
          .digest('hex');
        const winnerJobId = await store.idempotency.claimOrGet(
          account.tenantId,
          'inbox.reply',
          idempotencyKey,
          candidateJobId,
          payloadHash,
        );
        if (winnerJobId !== candidateJobId) {
          for (let i = 0; i < 20; i += 1) {
            const existingJob = await store.jobs.get(account.tenantId, winnerJobId);
            if (existingJob) {
              return reply.code(202).send({ mode: 'cookie' as const, job: toJobView(existingJob) });
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          throw new ApiError(
            409,
            'IDEMPOTENCY_IN_PROGRESS',
            'Same Idempotency-Key is still being processed; retry shortly',
          );
        }
      }

      let job;
      try {
        // Same per-recipient reply lock as the official path, held around the STOP check and enqueue.
        job = await withReplyLock(store, account.id, req.params.xUserId, async () => {
          // A STOP stored by an earlier read but missed by a sync still blocks this reply.
          const conversationId = buildDmConversationId(account.xUserId, req.params.xUserId);
          const storedMessages = await store.messages.listConversation(account.id, conversationId, 200);
          await throwIfStoredStop({
            store,
            account,
            counterpartyId: req.params.xUserId,
            messages: storedMessages,
            log: req.log,
          });
          return store.jobs.enqueue({
            id: candidateJobId,
            tenantId: account.tenantId,
            accountId: account.id,
            type: 'dm.send',
            payload: {
              recipient: req.params.xUserId,
              text,
              ...(req.body.mediaId ? { mediaId: req.body.mediaId } : {}),
            },
            priority: MANUAL_REPLY_PRIORITY,
          });
        });
      } catch (err) {
        // Nothing was queued (lock busy, STOP found, or enqueue failed): free the key for a retry.
        if (idempotencyKey) {
          await store.idempotency
            .release(account.tenantId, 'inbox.reply', idempotencyKey, candidateJobId)
            .catch(() => undefined);
        }
        throw err;
      }

      return reply.code(202).send({
        mode: 'cookie' as const,
        job: toJobView(job),
      });
    },
  );

  r.get(
    '/v1/accounts/:id/inbox',
    {
      preHandler: requireScope('inbox'),
      schema: {
        tags: ['inbox'],
        summary: 'Read the DM inbox (trusted, or the message-request inbox with kind=untrusted)',
        security: [{ bearerAuth: [] }],
        params: idParam,
        querystring: z.object({
          kind: z.enum(['trusted', 'untrusted']).default('trusted'),
          count: z.coerce.number().int().min(1).max(200).default(50),
          unreadOnly: z.coerce.boolean().default(false),
        }),
        response: {
          200: z.object({ conversations: z.array(conversationView), nextCursor: z.string().nullable() }),
          404: errorBody,
          409: errorBody,
        },
      },
    },
    async (req) => {
      const account = await ownedActiveAccount(req.caller.tenantId, req.params.id);
      const mode = await resolveAccountInboxMode(store, config, account.id);
      const { client } = await deps.xops.clientFor(store, account.id);
      const inbox = await client.getInboxConversations({ kind: req.query.kind, count: req.query.count });
      if (mode !== 'official') {
        await ingestCookieInboxConversations({
          store,
          account,
          conversations: inbox.conversations,
          log: req.log,
        }).catch((err) => {
          req.log.warn(
            { accountId: account.id, err: err instanceof Error ? err.message : String(err) },
            'failed to project cookie inbox onto conversations',
          );
        });
      }
      const conversations = inbox.conversations
        .filter((c) => !req.query.unreadOnly || c.isUnread)
        .map((c) => ({
          conversationId: c.conversationId,
          participants: c.participants.map((p) => ({
            userId: p.userId,
            screenName: p.screenName ?? null,
            name: p.name ?? null,
          })),
          isGroup: c.isGroupConversation ?? false,
          unreadCount: c.unreadCount,
          isUnread: c.isUnread,
          unreadCountTruncated: c.unreadCountTruncated ?? false,
          latestInboundMessageAt: c.latestInboundMessageAt ?? null,
          lastMessage: c.lastMessage ?? null,
          messages: c.inboxMessages,
        }));
      return { conversations, nextCursor: inbox.nextCursor ?? null };
    },
  );

  r.get(
    '/v1/accounts/:id/conversations/:xUserId',
    {
      preHandler: requireScope('inbox'),
      schema: {
        tags: ['inbox'],
        summary: 'Read the one-to-one thread with an X user',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().min(1), xUserId: z.string().regex(/^\d+$/) }),
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(50).default(50),
          minEntryId: z.string().optional(),
        }),
        response: {
          200: z.object({
            conversationId: z.string(),
            messages: z.array(messageView),
            hasMore: z.boolean(),
          }),
          404: errorBody,
        },
      },
    },
    async (req) => {
      const account = await ownedAccount(req.caller.tenantId, req.params.id);
      const { client } = await deps.xops.clientFor(store, account.id);
      const conversationId = buildDmConversationId(client.getSenderUserId(), req.params.xUserId);
      const thread = await client.getConversationMessages({
        conversationId,
        limit: req.query.limit,
        ...(req.query.minEntryId ? { minEntryId: req.query.minEntryId } : {}),
      });
      if (!thread) throw new ApiError(404, 'NOT_FOUND', 'No conversation with that user');
      return { conversationId: thread.conversationId ?? conversationId, messages: thread.messages, hasMore: thread.hasMore };
    },
  );

  r.post(
    '/v1/accounts/:id/media',
    {
      preHandler: requireScope('dm'),
      bodyLimit: MEDIA_BODY_LIMIT,
      schema: {
        tags: ['dms'],
        summary: 'Upload an image, gif or video for a DM. Returns the mediaId to pass when queueing the DM.',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: z.object({
          data: z.string().min(1).describe('Base64 of the file, at most 25 MB raw'),
          mimeType: z.string().min(3).max(100),
          category: z.enum(['dm_image', 'dm_gif', 'dm_video']),
        }),
        response: {
          200: z.object({ mediaId: z.string(), size: z.number(), expiresAfterSecs: z.number().nullable() }),
          404: errorBody,
        },
      },
    },
    async (req) => {
      const account = await ownedAccount(req.caller.tenantId, req.params.id);
      const data = Buffer.from(req.body.data, 'base64');
      if (data.length === 0 || data.length > 25 * 1024 * 1024) {
        throw new ApiError(400, 'VALIDATION', 'Media must be between 1 byte and 25 MB');
      }
      const { client } = await deps.xops.clientFor(store, account.id);
      const uploaded = await client.uploadMedia({ data, mimeType: req.body.mimeType, category: req.body.category });
      return { mediaId: uploaded.mediaId, size: uploaded.size, expiresAfterSecs: uploaded.expiresAfterSecs ?? null };
    },
  );
}
