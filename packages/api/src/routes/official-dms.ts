import { listDmEvents, XClientError } from '@xeno/x-client';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireScope } from '../auth.js';
import { isOptOut, OPT_OUT_LINE, withOptOut } from '../compliance/opt-out.js';
import { ApiError } from '../errors.js';
import { ingestOfficialDmEvents, sendOfficialReply } from '../inbox/sync.js';
import type { AccountDoc, MessageDoc, WithId } from '../store/types.js';
import { consumeOfficialDmReadBudget } from '../x/official-rate-limit.js';
import { hasScope, withOfficialToken } from '../x/official-token.js';
import type { RouteDeps } from './deps.js';
import { errorBody, idParam } from './schemas.js';

/**
 * Direct messages on the official X API, built for the inbound-marketing
 * loop and nothing else. Two routes:
 *
 *   GET  /v1/accounts/{id}/official-dms          read what arrived
 *   POST /v1/accounts/{id}/official-dms/replies  answer one inbound message
 *
 * The reply route is where X's policy becomes code. A reply is refused
 * unless the message it answers was seen arriving from the other party
 * (the consent record), each inbound message gets at most one reply, a
 * counterparty who ever said STOP is never messaged again, and every reply
 * carries an opt-out line whether the caller wrote one or not. There is no
 * way to message someone who has not written first.
 */

export { isOptOut, OPT_OUT_LINE, withOptOut };

const dmEventView = z.object({
  eventId: z.string(),
  conversationId: z.string(),
  senderId: z.string().nullable(),
  direction: z.enum(['inbound', 'outbound']),
  text: z.string().nullable(),
  createdAt: z.number().nullable(),
  mediaKeys: z.array(z.string()),
  /** True when this account may still answer this message: inbound, unanswered, sender not opted out. */
  replyable: z.boolean(),
  optOut: z.boolean(),
});

const replyView = z.object({
  eventId: z.string(),
  conversationId: z.string(),
  inReplyToEventId: z.string(),
  text: z.string(),
  sentAt: z.number(),
});

export async function registerOfficialDmRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { store, config } = deps;

  function requireOAuthConfigured(): void {
    if (!config.X_OAUTH_CLIENT_ID || !config.X_OAUTH_REDIRECT_URI) {
      throw new ApiError(503, 'OAUTH_NOT_CONFIGURED', 'The official X API is not configured on this server (set X_OAUTH_CLIENT_ID and X_OAUTH_REDIRECT_URI).');
    }
  }

  async function ownedActiveAccount(tenantId: string, accountId: string): Promise<WithId<AccountDoc>> {
    const account = await store.accounts.get(tenantId, accountId);
    if (!account) throw new ApiError(404, 'NOT_FOUND', 'Account not found');
    if (account.status !== 'active') throw new ApiError(409, 'ACCOUNT_NOT_ACTIVE', `Account is ${account.status}`);
    return account;
  }

  function mapXError(err: unknown): never {
    if (err instanceof XClientError) {
      if (err.code === 'OAUTH_REQUIRED' || err.code === 'OAUTH_INVALID') {
        throw new ApiError(409, 'OAUTH_REQUIRED', 'This account has not authorized the official X API, or the grant lapsed. Call /v1/oauth/x/authorize-url and approve again.');
      }
      if (err.code === 'X_RATE_LIMITED') throw new ApiError(429, 'X_RATE_LIMITED', err.message);
      throw new ApiError(502, 'X_REFUSED', err.message);
    }
    throw err;
  }

  /** Everything this account has recorded in one conversation, newest first. */
  async function history(accountId: string, conversationId: string): Promise<WithId<MessageDoc>[]> {
    return store.messages.listConversation(accountId, conversationId);
  }

  function counterpartyOptedOut(msgs: WithId<MessageDoc>[]): boolean {
    return msgs.some((m) => m.direction === 'inbound' && m.conversationId.includes('-') && isOptOut(m.text));
  }

  function alreadyAnswered(msgs: WithId<MessageDoc>[], inboundEventId: string): boolean {
    return msgs.some((m) => m.direction === 'outbound' && m.inReplyToXMessageId === inboundEventId);
  }

  // Read the official inbox. Every inbound message is recorded as it is
  // seen; that record is what later authorizes a reply.
  r.get(
    '/v1/accounts/:id/official-dms',
    {
      preHandler: requireScope('inbox'),
      schema: {
        tags: ['inbox'],
        summary: 'Read direct messages on the official X API (records inbound messages as consent)',
        description:
          'Lists recent message events, newest first, via GET /2/dm_events with the account\'s OAuth grant (needs dm.read). Inbound messages are recorded so they can be replied to. X allows 15 reads per 15 minutes per account, so poll sparingly. Pass paginationToken from a previous page for older history, or conversationId for one thread.',
        security: [{ bearerAuth: [] }],
        params: idParam,
        querystring: z.object({
          conversationId: z.string().min(1).optional(),
          paginationToken: z.string().min(1).optional(),
          maxResults: z.coerce.number().int().min(1).max(100).optional(),
        }),
        response: {
          200: z.object({ events: z.array(dmEventView), nextToken: z.string().nullable() }),
          404: errorBody,
          409: errorBody,
          429: errorBody,
          502: errorBody,
          503: errorBody,
        },
      },
    },
    async (req) => {
      requireOAuthConfigured();
      const account = await ownedActiveAccount(req.caller.tenantId, req.params.id);
      await consumeOfficialDmReadBudget(store, account.id).catch(mapXError);
      const page = await withOfficialToken({ store, config, account }, (tokens) => {
        if (!hasScope(tokens, 'dm.read')) {
          throw new XClientError('The grant on file lacks dm.read; the owner must authorize again.', 'OAUTH_REQUIRED');
        }
        return listDmEvents({
          accessToken: tokens.accessToken,
          ...(req.query.conversationId ? { conversationId: req.query.conversationId } : {}),
          ...(req.query.paginationToken ? { paginationToken: req.query.paginationToken } : {}),
          ...(req.query.maxResults ? { maxResults: req.query.maxResults } : {}),
        });
      }).catch(mapXError);

      // Record what we saw, track opt-outs, and update unified conversation projections.
      const messageEvents = page.events.filter((e) => e.eventType === 'MessageCreate' && e.senderId);
      await ingestOfficialDmEvents({ store, account, events: page.events, log: req.log });

      // Work out, per conversation and tenant opt-out state, what may still be answered.
      const byConversation = new Map<string, WithId<MessageDoc>[]>();
      const optedOutSenders = new Set<string>();
      const checkedSenders = new Set<string>();
      for (const e of messageEvents) {
        if (!byConversation.has(e.conversationId)) byConversation.set(e.conversationId, await history(account.id, e.conversationId));
        const senderId = e.senderId!;
        if (senderId !== account.xUserId && !checkedSenders.has(senderId)) {
          checkedSenders.add(senderId);
          const [inOptOuts, crmLead] = await Promise.all([
            store.optOuts.isOptedOut(account.tenantId, senderId),
            store.crmLeads.get(account.tenantId, senderId),
          ]);
          if (inOptOuts || crmLead?.optedOut) {
            optedOutSenders.add(senderId);
          }
        }
      }
      const events = page.events.map((e) => {
        const inbound = e.senderId !== null && e.senderId !== account.xUserId;
        const msgs = byConversation.get(e.conversationId) ?? [];
        const isGroup = !e.conversationId.includes('-');
        const optOut = inbound && !isGroup && isOptOut(e.text);
        const senderOptedOut = inbound && !!e.senderId && optedOutSenders.has(e.senderId);
        return {
          eventId: e.eventId,
          conversationId: e.conversationId,
          senderId: e.senderId,
          direction: inbound ? ('inbound' as const) : ('outbound' as const),
          text: e.text,
          createdAt: e.createdAt,
          mediaKeys: e.mediaKeys,
          optOut,
          replyable:
            inbound &&
            e.eventType === 'MessageCreate' &&
            !senderOptedOut &&
            !counterpartyOptedOut(msgs) &&
            !alreadyAnswered(msgs, e.eventId),
        };
      });
      return { events, nextToken: page.nextToken };
    },
  );

  // Reply to one inbound message. Synchronous on purpose for phase 1: a
  // person is driving it, and the answer (or the refusal) should come back
  // in the same call.
  r.post(
    '/v1/accounts/:id/official-dms/replies',
    {
      preHandler: requireScope('dm'),
      schema: {
        tags: ['dm'],
        summary: 'Reply to an inbound direct message on the official X API',
        description:
          'Sends one reply into the conversation an inbound message arrived in (POST /2/dm_conversations/{id}/messages, needs dm.write). Refused unless that inbound message was seen by GET /v1/accounts/{id}/official-dms (NO_CONSENT), if it was already answered (ALREADY_REPLIED), or if the other party ever opted out (OPTED_OUT). An opt-out line is appended when the text has none.',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: z.object({
          inReplyToEventId: z.string().regex(/^\d+$/),
          text: z.string().min(1).max(9_000),
          mediaId: z.string().min(1).optional(),
        }),
        response: { 201: replyView, 404: errorBody, 409: errorBody, 429: errorBody, 502: errorBody, 503: errorBody },
      },
    },
    async (req, reply) => {
      const account = await ownedActiveAccount(req.caller.tenantId, req.params.id);
      const sent = await sendOfficialReply({
        store,
        config,
        account,
        text: req.body.text,
        ...(req.body.mediaId ? { mediaId: req.body.mediaId } : {}),
        inReplyToEventId: req.body.inReplyToEventId,
        log: req.log,
      });
      req.log.info(
        { accountId: account.id, conversationId: sent.conversationId, inReplyTo: sent.inReplyToEventId },
        'official DM reply sent',
      );
      return reply.code(201).send(sent);
    },
  );
}
