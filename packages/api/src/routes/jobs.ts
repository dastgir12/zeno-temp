import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireScope } from '../auth.js';
import { dmSendPayload, followPayload, scrapePayload } from '../dispatcher/handlers.js';
import { ApiError } from '../errors.js';
import { StoreError } from '../store/index.js';
import type { JobType } from '../store/types.js';
import type { RouteDeps } from './deps.js';
import { errorBody, idParam, jobView, leadView, toJobView } from './schemas.js';

const MANUAL_PRIORITY = 100;

export async function registerJobRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { store } = deps;

  async function ownedActiveAccount(tenantId: string, accountId: string) {
    const account = await store.accounts.get(tenantId, accountId);
    if (!account) throw new ApiError(404, 'NOT_FOUND', 'Account not found');
    if (account.status !== 'active') {
      throw new ApiError(409, 'ACCOUNT_NOT_ACTIVE', `Account is ${account.status}`);
    }
    return account;
  }

  r.post(
    '/v1/accounts/:id/dms',
    {
      preHandler: requireScope('dm'),
      schema: {
        tags: ['dms'],
        summary: 'Queue a direct message. Returns the job to poll.',
        description:
          'Sent inside the daily send window and the account\'s daily DM limit, paced per account. Poll GET /v1/jobs/{id}.',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: dmSendPayload.extend({
          priority: z.number().int().min(0).max(100).default(MANUAL_PRIORITY),
        }),
        response: { 202: jobView, 404: errorBody, 409: errorBody },
      },
    },
    async (req, reply) => {
      const account = await ownedActiveAccount(req.caller.tenantId, req.params.id);
      const { priority, ...payload } = req.body;
      const bareRecipient = payload.recipient.replace(/^@/, '').trim();
      if (/^\d+$/.test(bareRecipient)) {
        const optedOut =
          (await store.optOuts.isOptedOut(account.tenantId, bareRecipient)) ||
          Boolean((await store.crmLeads.get(account.tenantId, bareRecipient))?.optedOut);
        if (optedOut) {
          throw new StoreError('Lead has opted out', 'OPTED_OUT');
        }
      }
      const job = await store.jobs.enqueue({
        tenantId: account.tenantId,
        accountId: account.id,
        type: 'dm.send',
        payload,
        priority,
      });
      return reply.code(202).send(toJobView(job));
    },
  );

  r.post(
    '/v1/accounts/:id/follows',
    {
      preHandler: requireScope('follow'),
      schema: {
        tags: ['follows'],
        summary: 'Queue a follow. Returns the job to poll.',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: followPayload,
        response: { 202: jobView, 404: errorBody, 409: errorBody },
      },
    },
    async (req, reply) => {
      const account = await ownedActiveAccount(req.caller.tenantId, req.params.id);
      const job = await store.jobs.enqueue({
        tenantId: account.tenantId,
        accountId: account.id,
        type: 'follow',
        payload: req.body,
        priority: 50,
      });
      return reply.code(202).send(toJobView(job));
    },
  );

  r.post(
    '/v1/accounts/:id/scrapes',
    {
      preHandler: requireScope('scrape'),
      schema: {
        tags: ['scrapes'],
        summary: 'Queue a lead scrape. Leads arrive at GET /v1/scrapes/{jobId}/leads as pages complete.',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: scrapePayload.extend({
          kind: z.enum(['followers', 'following', 'search', 'repliers', 'community']),
        }),
        response: { 202: jobView, 404: errorBody, 409: errorBody },
      },
    },
    async (req, reply) => {
      const account = await ownedActiveAccount(req.caller.tenantId, req.params.id);
      const { kind, ...payload } = req.body;
      const job = await store.jobs.enqueue({
        tenantId: account.tenantId,
        accountId: account.id,
        type: `scrape.${kind}` as JobType,
        payload,
        priority: 0,
      });
      return reply.code(202).send(toJobView(job));
    },
  );

  r.get(
    '/v1/jobs',
    {
      schema: {
        tags: ['jobs'],
        summary: 'List jobs, newest first',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          accountId: z.string().optional(),
          status: z.enum(['pending', 'running', 'succeeded', 'failed']).optional(),
          type: z
            .enum([
              'dm.send',
              'follow',
              'scrape.followers',
              'scrape.following',
              'scrape.search',
              'scrape.repliers',
              'scrape.community',
              'leads.discover',
              'inbox.sync',
              'tweet.post',
            ])
            .optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: { 200: z.object({ jobs: z.array(jobView) }) },
      },
    },
    async (req) => ({
      jobs: (
        await store.jobs.list(req.caller.tenantId, {
          ...(req.query.accountId ? { accountId: req.query.accountId } : {}),
          ...(req.query.status ? { status: req.query.status } : {}),
          ...(req.query.type ? { type: req.query.type } : {}),
          limit: req.query.limit,
        })
      ).map(toJobView),
    }),
  );

  r.get(
    '/v1/jobs/:id',
    {
      schema: {
        tags: ['jobs'],
        summary: 'Get a job',
        security: [{ bearerAuth: [] }],
        params: idParam,
        response: { 200: jobView, 404: errorBody },
      },
    },
    async (req) => {
      const job = await store.jobs.get(req.caller.tenantId, req.params.id);
      if (!job) throw new ApiError(404, 'NOT_FOUND', 'Job not found');
      return toJobView(job);
    },
  );

  r.delete(
    '/v1/jobs/:id',
    {
      schema: {
        tags: ['jobs'],
        summary: 'Cancel a pending job',
        security: [{ bearerAuth: [] }],
        params: idParam,
        response: { 204: z.null(), 404: errorBody, 409: errorBody },
      },
    },
    async (req, reply) => {
      await store.jobs.cancel(req.caller.tenantId, req.params.id);
      return reply.code(204).send(null);
    },
  );

  r.get(
    '/v1/scrapes/:id/leads',
    {
      preHandler: requireScope('scrape'),
      schema: {
        tags: ['scrapes'],
        summary: 'Page through a scrape job\'s leads',
        security: [{ bearerAuth: [] }],
        params: idParam,
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(500).default(100),
          after: z.string().optional(),
        }),
        response: {
          200: z.object({ job: jobView, leads: z.array(leadView), nextCursor: z.string().nullable() }),
          404: errorBody,
        },
      },
    },
    async (req) => {
      const job = await store.jobs.get(req.caller.tenantId, req.params.id);
      if (!job || !job.type.startsWith('scrape.')) throw new ApiError(404, 'NOT_FOUND', 'Scrape job not found');
      const page = await store.leads.listForScrape(req.caller.tenantId, job.id, {
        limit: req.query.limit,
        ...(req.query.after ? { after: req.query.after } : {}),
      });
      return {
        job: toJobView(job),
        leads: page.leads.map((l) => ({
          xUserId: l.xUserId,
          username: l.username,
          displayName: l.displayName,
          bio: l.bio,
          location: l.location,
          followerCount: l.followerCount,
          followingCount: l.followingCount,
          isVerified: l.isVerified,
          canDm: l.canDm,
          profileImageUrl: l.profileImageUrl,
        })),
        nextCursor: page.nextCursor,
      };
    },
  );
}
