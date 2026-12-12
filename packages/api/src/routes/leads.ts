import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireScope } from '../auth.js';
import { clearManualOptOut, recordOptOut, restoreOptOutMirrorsIfStillOptedOut } from '../compliance/opt-out.js';
import { ApiError } from '../errors.js';
import { createDefaultLeadProviderChain } from '../leads/index.js';
import { newId } from '../store/base.js';
import type { BulkPatchItemResult } from '../store/crm-leads.js';
import { MAX_TAGS_PER_LEAD, MAX_TAG_LENGTH, resolveDiscoverLimits, StoreError } from '../store/index.js';
import type { DiscoverMode, LeadProviderName, LeadStatus } from '../store/types.js';
import type { RouteDeps } from './deps.js';
import {
  crmLeadView,
  errorBody,
  idParam,
  jobView,
  leadNoteView,
  leadStatusEnum,
  leadView,
  toCrmLeadView,
  toJobView,
  toLeadNoteView,
  toUnresolvedLeadView,
  unresolvedLeadView,
} from './schemas.js';

const VALID_STATUSES = new Set<LeadStatus>(['new', 'contacted', 'interested', 'not_interested']);

function parseStatusesParam(raw: string | undefined): LeadStatus[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  for (const p of parts) {
    if (!VALID_STATUSES.has(p as LeadStatus)) {
      throw new ApiError(400, 'VALIDATION', `Invalid lead status filter: ${p}`);
    }
  }
  return [...new Set(parts)] as LeadStatus[];
}

function parseBoolParam(raw: 'true' | 'false' | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  return raw === 'true';
}

const tagString = z.string().trim().min(1).max(MAX_TAG_LENGTH);

const singlePatchBody = z
  .object({
    status: leadStatusEnum.optional(),
    tags: z.array(tagString).max(MAX_TAGS_PER_LEAD).optional(),
    addTags: z.array(tagString).max(MAX_TAGS_PER_LEAD).optional(),
    removeTags: z.array(tagString).max(MAX_TAGS_PER_LEAD).optional(),
    optedOut: z.boolean().optional(),
  })
  .strict();

const bulkPatchBody = z
  .object({
    ids: z.array(z.string().min(1)).min(1).max(100),
    status: leadStatusEnum.optional(),
    addTags: z.array(tagString).max(MAX_TAGS_PER_LEAD).optional(),
    removeTags: z.array(tagString).max(MAX_TAGS_PER_LEAD).optional(),
    optedOut: z.boolean().optional(),
  })
  .strict();

const discoverBody = z
  .object({
    mode: z.enum(['search', 'followers', 'following', 'repliers', 'community']),
    target: z.string().trim().min(1).max(512),
    maxLeads: z.number().int().min(1).max(5000).default(100),
    verifiedOnly: z.boolean().default(false),
    cursor: z.string().min(1).optional(),
    provider: z.enum(['definite', 'apify', 'x-client']).optional(),
    allowCookieFallback: z.boolean().default(false),
    accountId: z.string().min(1).optional(),
    saveToCrm: z.boolean().default(false),
  })
  .strict();

const bulkResultItem = z.union([
  z.object({ id: z.string(), ok: z.literal(true) }),
  z.object({
    id: z.string(),
    ok: z.literal(false),
    error: z.enum(['not_found', 'forbidden', 'validation']),
    message: z.string(),
  }),
]);

/**
 * Lead CRM & cookie-less discovery routes.
 * Enforces `leads` scope, tenant isolation from `req.caller.tenantId`,
 * sticky `stop_reply` opt-out guards, and no-silent-cookie fallback.
 */
export async function registerLeadRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { store, config } = deps;

  const chain = deps.leadProviders ?? createDefaultLeadProviderChain(config);
  const providerList = chain.listProviders();

  async function requireActiveAccount(tenantId: string, accountId: string): Promise<void> {
    const acct = await store.accounts.get(tenantId, accountId);
    if (!acct) throw new ApiError(404, 'NOT_FOUND', 'Account not found');
    if (acct.status !== 'active') throw new ApiError(409, 'ACCOUNT_NOT_ACTIVE', `Account is ${acct.status}`);
  }

  r.get(
    '/v1/leads',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'List deduplicated CRM leads for the tenant',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          status: z.string().optional().describe('Comma-separated statuses: new,contacted,interested,not_interested'),
          canDm: z.enum(['true', 'false']).optional(),
          optedOut: z.enum(['true', 'false']).optional(),
          tag: z.string().optional(),
          source: z.string().optional(),
          q: z.string().optional().describe('Username prefix search (case-insensitive)'),
          limit: z.coerce.number().int().min(1).max(200).default(50),
          after: z.string().optional(),
        }),
        response: {
          200: z.object({ items: z.array(crmLeadView), nextCursor: z.string().nullable() }),
          400: errorBody,
        },
      },
    },
    async (req) => {
      const statuses = parseStatusesParam(req.query.status);
      const canDm = parseBoolParam(req.query.canDm);
      const optedOut = parseBoolParam(req.query.optedOut);
      const page = await store.crmLeads.list(req.caller.tenantId, {
        ...(statuses ? { statuses } : {}),
        ...(canDm !== undefined ? { canDm } : {}),
        ...(optedOut !== undefined ? { optedOut } : {}),
        ...(req.query.tag ? { tag: req.query.tag } : {}),
        ...(req.query.source ? { source: req.query.source } : {}),
        ...(req.query.q ? { q: req.query.q } : {}),
        limit: req.query.limit,
        ...(req.query.after ? { after: req.query.after } : {}),
      });
      return { items: page.leads.map(toCrmLeadView), nextCursor: page.nextCursor };
    },
  );

  r.get(
    '/v1/leads/summary',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'Aggregate CRM lead counts by status, opt-out, and DM availability',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            total: z.number(),
            byStatus: z.object({
              new: z.number(),
              contacted: z.number(),
              interested: z.number(),
              not_interested: z.number(),
            }),
            optedOut: z.number(),
            canDm: z.number(),
          }),
        },
      },
    },
    async (req) => store.crmLeads.summary(req.caller.tenantId),
  );

  r.get(
    '/v1/leads/providers',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'List discovery providers and their capabilities',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            providers: z.array(
              z.object({
                name: z.enum(['definite', 'apify', 'x-client']),
                configured: z.boolean(),
                modes: z.array(z.string()),
                verifiedOnly: z.boolean(),
                maxPerRun: z.number(),
                requiresCookies: z.boolean(),
                circuitOpen: z.boolean(),
              }),
            ),
          }),
        },
      },
    },
    async () => ({
      providers: providerList.map((p) => {
        const cap = p.capabilities();
        return {
          name: p.name,
          configured: p.isConfigured(),
          modes: [...cap.modes],
          verifiedOnly: cap.verifiedOnly,
          maxPerRun: cap.maxPerRun,
          requiresCookies: cap.requiresCookies,
          circuitOpen: chain.breakerStatus(p.name).open,
        };
      }),
    }),
  );

  r.post(
    '/v1/leads/discover',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'Queue an async lead discovery job (cookie-less by default; x-client opt-in)',
        security: [{ bearerAuth: [] }],
        headers: z
          .object({
            'idempotency-key': z.string().trim().min(1).max(128).optional(),
          })
          .optional(),
        body: discoverBody,
        response: {
          202: z.object({ job: jobView }),
          400: errorBody,
          404: errorBody,
          409: errorBody,
          424: errorBody,
          503: errorBody,
        },
      },
    },
    async (req, reply) => {
      const tenant = await store.tenants.get(req.caller.tenantId);
      if (!tenant) throw new ApiError(401, 'UNAUTHENTICATED', 'Tenant not found');
      if (tenant.status !== 'active') throw new ApiError(403, 'FORBIDDEN', 'Tenant is suspended');

      const body = req.body;
      if (body.provider === 'x-client' && !body.accountId) {
        throw new ApiError(400, 'VALIDATION', "accountId is required when provider is 'x-client'");
      }
      if (body.allowCookieFallback && !body.accountId) {
        throw new ApiError(400, 'VALIDATION', 'accountId is required when allowCookieFallback is true');
      }
      if (body.accountId) {
        await requireActiveAccount(tenant.id, body.accountId);
      }

      const mode: DiscoverMode = body.mode;

      if (body.provider && body.provider !== 'x-client') {
        const targetProvider = providerList.find((p) => p.name === body.provider);
        if (!targetProvider || !targetProvider.isConfigured()) {
          throw new ApiError(503, 'NOT_CONFIGURED', `Discovery provider '${body.provider}' is not configured`);
        }
        if (!targetProvider.capabilities().modes.includes(mode)) {
          throw new ApiError(400, 'UNSUPPORTED_MODE', `Provider '${body.provider}' does not support mode '${mode}'`);
        }
      } else if (!body.provider) {
        const cookieless = providerList.filter((p) => !p.capabilities().requiresCookies && p.isConfigured());
        const supporting = cookieless.filter((p) => p.capabilities().modes.includes(mode));
        if (cookieless.length > 0 && supporting.length === 0 && !(body.allowCookieFallback && body.accountId)) {
          throw new ApiError(400, 'UNSUPPORTED_MODE', `No configured cookie-less provider supports mode '${mode}'`);
        }
        if (cookieless.length === 0 && !(body.allowCookieFallback && body.accountId)) {
          throw new ApiError(
            424,
            'NO_COOKIELESS_PROVIDER',
            "No cookie-less discovery providers are configured; pass provider: 'x-client' or allowCookieFallback: true with an accountId to opt in.",
          );
        }
      }

      const payloadHash = createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
      const rawIdem = req.headers['idempotency-key'];
      const idempotencyKey = typeof rawIdem === 'string' && rawIdem.trim() ? rawIdem.trim() : undefined;
      const candidateJobId = newId();
      if (idempotencyKey) {
        const winnerJobId = await store.idempotency.claimOrGet(
          tenant.id,
          'leads.discover',
          idempotencyKey,
          candidateJobId,
          payloadHash,
        );
        if (winnerJobId !== candidateJobId) {
          for (let i = 0; i < 20; i += 1) {
            const existingJob = await store.jobs.get(tenant.id, winnerJobId);
            if (existingJob) {
              return reply.code(202).send({ job: toJobView(existingJob) });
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

      const limits = resolveDiscoverLimits(tenant);
      const clampedMax = Math.min(body.maxLeads, limits.maxLeadsPerDiscover);
      const useAccountId =
        body.provider === 'x-client' || (body.allowCookieFallback && body.accountId)
          ? body.accountId
          : undefined;
      // Only explicit `provider: 'x-client'` takes the X account lock lane;
      // `allowCookieFallback` stays on the tenant lane so Apify runs never block DMs.
      const laneKey = body.provider === 'x-client' && body.accountId ? body.accountId : `tenant:${tenant.id}`;

      let job;
      try {
        job = await store.jobs.enqueue({
          id: candidateJobId,
          tenantId: tenant.id,
          accountId: laneKey,
          lockKey: laneKey,
          type: 'leads.discover',
          payload: {
            mode: body.mode,
            target: body.target,
            maxLeads: clampedMax,
            verifiedOnly: body.verifiedOnly,
            ...(body.cursor ? { cursor: body.cursor } : {}),
            ...(body.provider ? { provider: body.provider as LeadProviderName } : {}),
            allowCookieFallback: body.allowCookieFallback,
            ...(useAccountId ? { accountId: useAccountId } : {}),
            saveToCrm: body.saveToCrm,
          },
          priority: 20,
        });
      } catch (err) {
        if (idempotencyKey) {
          await store.idempotency
            .release(tenant.id, 'leads.discover', idempotencyKey, candidateJobId)
            .catch(() => undefined);
        }
        throw err;
      }

      return reply.code(202).send({ job: toJobView(job) });
    },
  );

  r.get(
    '/v1/leads/discover/:id',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'Get discovery job status and paginated results',
        security: [{ bearerAuth: [] }],
        params: idParam,
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(500).default(100),
          after: z.string().optional(),
          unresolvedLimit: z.coerce.number().int().min(1).max(500).default(100),
          unresolvedAfter: z.string().optional(),
        }),
        response: {
          200: z.object({
            job: jobView,
            leads: z.array(leadView),
            nextCursor: z.string().nullable(),
            unresolved: z.array(unresolvedLeadView),
            unresolvedNextCursor: z.string().nullable(),
          }),
          404: errorBody,
        },
      },
    },
    async (req) => {
      const job = await store.jobs.get(req.caller.tenantId, req.params.id);
      if (!job || job.type !== 'leads.discover') {
        throw new ApiError(404, 'NOT_FOUND', 'Discovery job not found');
      }
      const [resolvedPage, unresolvedPage] = await Promise.all([
        store.leads.listForScrape(req.caller.tenantId, job.id, {
          limit: req.query.limit,
          ...(req.query.after ? { after: req.query.after } : {}),
        }),
        store.discoverUnresolved.listForJob(req.caller.tenantId, job.id, {
          limit: req.query.unresolvedLimit,
          ...(req.query.unresolvedAfter ? { after: req.query.unresolvedAfter } : {}),
        }),
      ]);

      return {
        job: toJobView(job),
        leads: resolvedPage.leads.map((l) => ({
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
        nextCursor: resolvedPage.nextCursor,
        unresolved: unresolvedPage.leads.map(toUnresolvedLeadView),
        unresolvedNextCursor: unresolvedPage.nextCursor,
      };
    },
  );

  r.post(
    '/v1/leads/discover/:id/save',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'Idempotently save resolved leads from a discovery job into the tenant CRM',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: z
          .object({
            xUserIds: z.array(z.string().min(1)).max(500).optional(),
          })
          .nullish(),
        response: {
          200: z.object({ saved: z.number(), created: z.number(), updated: z.number() }),
          404: errorBody,
          409: errorBody,
        },
      },
    },
    async (req) => {
      const job = await store.jobs.get(req.caller.tenantId, req.params.id);
      if (!job || job.type !== 'leads.discover') {
        throw new ApiError(404, 'NOT_FOUND', 'Discovery job not found');
      }
      if (job.status !== 'succeeded') {
        throw new ApiError(409, 'JOB_NOT_FINISHED', `Discovery job is ${job.status}; save is allowed once succeeded`);
      }

      const filterSet = req.body?.xUserIds?.length ? new Set(req.body.xUserIds) : null;
      const source = typeof job.payload.mode === 'string' ? job.payload.mode : 'discover';
      let after: string | undefined;
      let created = 0;
      let updated = 0;

      for (; ;) {
        const page = await store.leads.listForScrape(req.caller.tenantId, job.id, {
          limit: 500,
          ...(after ? { after } : {}),
        });
        const toSave = filterSet ? page.leads.filter((l) => filterSet.has(l.xUserId)) : page.leads;
        if (toSave.length > 0) {
          const res = await store.crmLeads.upsertMany({
            tenantId: req.caller.tenantId,
            source,
            scrapeJobId: job.id,
            leads: toSave.map((l) => ({
              xUserId: l.xUserId,
              username: l.username,
              displayName: l.displayName,
              ...(l.bio !== null ? { bio: l.bio } : {}),
              ...(l.location !== null ? { location: l.location } : {}),
              followerCount: l.followerCount,
              followingCount: l.followingCount,
              isVerified: l.isVerified,
              ...(l.canDm !== null ? { canDm: l.canDm } : {}),
              ...(l.profileImageUrl !== null ? { profileImageUrl: l.profileImageUrl } : {}),
            })),
          });
          created += res.created;
          updated += res.updated;
        }
        if (!page.nextCursor) break;
        after = page.nextCursor;
      }

      return { saved: created + updated, created, updated };
    },
  );

  r.get(
    '/v1/leads/:id',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'Get one CRM lead and its workspace notes',
        security: [{ bearerAuth: [] }],
        params: idParam,
        response: {
          200: z.object({ lead: crmLeadView, notes: z.array(leadNoteView) }),
          404: errorBody,
        },
      },
    },
    async (req) => {
      const lead = await store.crmLeads.get(req.caller.tenantId, req.params.id);
      if (!lead) throw new ApiError(404, 'NOT_FOUND', 'Lead not found');
      const notes = await store.crmLeads.listNotes(req.caller.tenantId, req.params.id);
      return { lead: toCrmLeadView(lead), notes: notes.map(toLeadNoteView) };
    },
  );

  r.patch(
    '/v1/leads/:id',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'Update status, tags, or manual opt-out on one CRM lead',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: singlePatchBody,
        response: {
          200: z.object({ lead: crmLeadView }),
          400: errorBody,
          403: errorBody,
          404: errorBody,
        },
      },
    },
    async (req) => {
      const b = req.body;
      if (
        b.status === undefined &&
        b.tags === undefined &&
        b.addTags === undefined &&
        b.removeTags === undefined &&
        b.optedOut === undefined
      ) {
        throw new ApiError(400, 'VALIDATION', 'At least one field must be provided');
      }
      if (b.tags !== undefined && (b.addTags !== undefined || b.removeTags !== undefined)) {
        throw new ApiError(400, 'VALIDATION', 'Cannot combine tags replacement with addTags/removeTags');
      }
      if (b.optedOut === false) {
        // Canonical row first: removeManual refuses STOP replies (403) before any mirror changes,
        // and the CRM flag below is only cleared once the block itself is gone.
        if (!(await store.crmLeads.get(req.caller.tenantId, req.params.id))) {
          throw new ApiError(404, 'NOT_FOUND', 'Lead not found');
        }
        await store.optOuts.removeManual(req.caller.tenantId, req.params.id);
      }
      let updated = await store.crmLeads.patchOne(req.caller.tenantId, req.params.id, {
        ...(b.status !== undefined ? { status: b.status } : {}),
        ...(b.tags !== undefined ? { tags: b.tags } : {}),
        ...(b.addTags !== undefined ? { addTags: b.addTags } : {}),
        ...(b.removeTags !== undefined ? { removeTags: b.removeTags } : {}),
        ...(b.optedOut !== undefined ? { optedOut: b.optedOut } : {}),
        actor: 'user',
      });
      if (b.optedOut === true) {
        await recordOptOut({
          store,
          tenantId: req.caller.tenantId,
          xUserId: updated.xUserId,
          source: 'manual',
          log: req.log,
        });
      }
      if (b.status !== undefined || b.optedOut !== undefined) {
        await store.conversations
          .updateCounterpartyLeadState(req.caller.tenantId, updated.xUserId, {
            ...(b.status !== undefined ? { leadStatus: updated.status } : {}),
            ...(b.optedOut !== undefined ? { optedOut: updated.optedOut } : {}),
          })
          .catch(() => undefined);
      }
      if (b.optedOut === false) {
        // A STOP may have been recorded while we cleared: if so the mirrors go back to true.
        const stillOptedOut = await restoreOptOutMirrorsIfStillOptedOut({
          store,
          tenantId: req.caller.tenantId,
          xUserId: updated.xUserId,
          log: req.log,
        });
        if (stillOptedOut) {
          updated = (await store.crmLeads.get(req.caller.tenantId, updated.xUserId)) ?? updated;
        }
      }
      return { lead: toCrmLeadView(updated) };
    },
  );

  r.patch(
    '/v1/leads',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'Bulk update up to 100 CRM leads with per-ID results',
        security: [{ bearerAuth: [] }],
        body: bulkPatchBody,
        response: {
          200: z.object({ updated: z.number(), results: z.array(bulkResultItem) }),
          400: errorBody,
        },
      },
    },
    async (req) => {
      const b = req.body;
      if (
        b.status === undefined &&
        b.addTags === undefined &&
        b.removeTags === undefined &&
        b.optedOut === undefined
      ) {
        throw new ApiError(400, 'VALIDATION', 'At least one update field must be provided');
      }
      // Clearing opt-outs: delete each canonical optOuts row before any CRM flag changes.
      // People whose block is a STOP reply (FORBIDDEN) are left out of the CRM patch entirely.
      const forbidden = new Map<string, string>();
      if (b.optedOut === false) {
        for (const id of new Set(b.ids)) {
          if (!(await store.crmLeads.get(req.caller.tenantId, id))) continue;
          try {
            await store.optOuts.removeManual(req.caller.tenantId, id);
          } catch (err) {
            if (err instanceof StoreError && err.code === 'FORBIDDEN') {
              forbidden.set(id, err.message);
            } else {
              throw err;
            }
          }
        }
      }
      const patchIds = b.ids.filter((id) => !forbidden.has(id));
      const patched =
        patchIds.length > 0
          ? await store.crmLeads.patchMany(req.caller.tenantId, patchIds, {
              ...(b.status !== undefined ? { status: b.status } : {}),
              ...(b.addTags !== undefined ? { addTags: b.addTags } : {}),
              ...(b.removeTags !== undefined ? { removeTags: b.removeTags } : {}),
              ...(b.optedOut !== undefined ? { optedOut: b.optedOut } : {}),
              actor: 'user',
            })
          : { updated: 0, results: [] };
      // Keep one result per requested id, in request order, like a single patchMany call.
      const patchedById = new Map(patched.results.map((item) => [item.id, item]));
      const bulkOut = {
        updated: patched.updated,
        results: [...new Set(b.ids)].flatMap((id): BulkPatchItemResult[] => {
          const forbiddenMessage = forbidden.get(id);
          if (forbiddenMessage !== undefined) return [{ id, ok: false, error: 'forbidden', message: forbiddenMessage }];
          const item = patchedById.get(id);
          return item ? [item] : [];
        }),
      };
      if (b.optedOut === true) {
        for (const item of bulkOut.results) {
          if (!item.ok) continue;
          await recordOptOut({
            store,
            tenantId: req.caller.tenantId,
            xUserId: item.id,
            source: 'manual',
            log: req.log,
          });
        }
      }
      if (b.status !== undefined || b.optedOut !== undefined) {
        await Promise.all(
          bulkOut.results
            .filter((item) => item.ok)
            .map((item) =>
              store.conversations
                .updateCounterpartyLeadState(req.caller.tenantId, item.id, {
                  ...(b.status !== undefined ? { leadStatus: b.status } : {}),
                  ...(b.optedOut !== undefined ? { optedOut: b.optedOut } : {}),
                })
                .catch(() => undefined),
            ),
        );
      }
      if (b.optedOut === false) {
        for (const item of bulkOut.results) {
          if (!item.ok) continue;
          await restoreOptOutMirrorsIfStillOptedOut({ store, tenantId: req.caller.tenantId, xUserId: item.id, log: req.log });
        }
      }
      return bulkOut;
    },
  );

  r.post(
    '/v1/leads/:id/notes',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'Add a workspace note to a CRM lead',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: z.object({ body: z.string().trim().min(1).max(5000) }).strict(),
        response: { 201: z.object({ note: leadNoteView }), 400: errorBody, 404: errorBody },
      },
    },
    async (req, reply) => {
      let authorId = 'workspace';
      let authorName = 'Workspace';
      if (req.caller.kind === 'customer') {
        const user = await store.users.get(req.caller.userId);
        authorId = req.caller.userId;
        authorName = user?.name || user?.email || 'Customer';
      } else if (req.caller.kind === 'apiKey') {
        authorId = req.caller.keyId;
        authorName = 'API Key';
      }
      const note = await store.crmLeads.addNote(req.caller.tenantId, req.params.id, {
        body: req.body.body,
        authorId,
        authorName,
      });
      return reply.code(201).send({ note: toLeadNoteView(note) });
    },
  );

  r.delete(
    '/v1/leads/:id',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'Permanently delete a CRM lead and its notes',
        security: [{ bearerAuth: [] }],
        params: idParam,
        response: { 204: z.null(), 404: errorBody },
      },
    },
    async (req, reply) => {
      await store.crmLeads.delete(req.caller.tenantId, req.params.id);
      return reply.code(204).send(null);
    },
  );

  r.delete(
    '/v1/leads/:id/notes/:noteId',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'Delete a workspace note from a CRM lead',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().min(1), noteId: z.string().min(1) }),
        response: { 204: z.null(), 404: errorBody },
      },
    },
    async (req, reply) => {
      await store.crmLeads.deleteNote(req.caller.tenantId, req.params.id, req.params.noteId);
      return reply.code(204).send(null);
    },
  );

  const numericXUserId = z.string().regex(/^\d+$/, 'xUserId must be a numeric X user id');

  r.post(
    '/v1/opt-outs',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'Manually opt out an X user tenant-wide without requiring a CRM lead',
        security: [{ bearerAuth: [] }],
        body: z.object({ xUserId: numericXUserId }).strict(),
        response: {
          200: z.object({ optedOut: z.boolean(), created: z.boolean(), source: z.enum(['stop_reply', 'manual']) }),
          201: z.object({ optedOut: z.boolean(), created: z.boolean(), source: z.enum(['stop_reply', 'manual']) }),
          400: errorBody,
        },
      },
    },
    async (req, reply) => {
      const created = await recordOptOut({
        store,
        tenantId: req.caller.tenantId,
        xUserId: req.body.xUserId,
        source: 'manual',
        log: req.log,
      });
      const existing = await store.optOuts.get(req.caller.tenantId, req.body.xUserId);
      const source = existing?.source ?? 'manual';
      return reply.code(created ? 201 : 200).send({ optedOut: true, created, source });
    },
  );

  r.delete(
    '/v1/opt-outs/:xUserId',
    {
      preHandler: requireScope('leads'),
      schema: {
        tags: ['leads'],
        summary: 'Clear a manual tenant-wide opt-out (rejects permanent STOP reply opt-outs)',
        security: [{ bearerAuth: [] }],
        params: z.object({ xUserId: numericXUserId }),
        response: {
          200: z.object({ optedOut: z.boolean(), removed: z.boolean() }),
          400: errorBody,
          403: errorBody,
        },
      },
    },
    async (req) => {
      const { removed, optedOut } = await clearManualOptOut({
        store,
        tenantId: req.caller.tenantId,
        xUserId: req.params.xUserId,
        log: req.log,
      });
      return { optedOut, removed };
    },
  );
}
