import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import { ApiError } from '../errors.js';
import { ALL_SCOPES, type ApiScope } from '../store/types.js';
import type { RouteDeps } from './deps.js';
import { compact, errorBody, keyView, toKeyView } from './schemas.js';

const limitsView = z.object({
  accounts: z.number(),
  dmPerAccountPerDay: z.number(),
  followPerAccountPerDay: z.number(),
  scrapePerAccountPerDay: z.number(),
});

const tenantView = z.object({
  id: z.string(),
  name: z.string(),
  plan: z.string(),
  status: z.string(),
  limits: limitsView,
  createdAt: z.number(),
});

/**
 * Provisioning, authenticated with the operator's ADMIN_API_KEY rather than
 * a tenant key. This is how a tenant and its first key come into being over
 * HTTP; the CLI does the same thing locally.
 */
export async function registerAdminRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { store } = deps;

  r.post(
    '/v1/admin/tenants',
    {
      preHandler: requireAdmin,
      schema: {
        tags: ['admin'],
        summary: 'Create a tenant',
        security: [{ bearerAuth: [] }],
        body: z.object({
          name: z.string().min(1).max(120),
          plan: z.enum(['internal', 'starter', 'pro']).optional(),
          limits: limitsView.partial().optional(),
        }),
        response: { 201: tenantView, 403: errorBody },
      },
    },
    async (req, reply) => {
      const tenant = await store.tenants.create({
        name: req.body.name,
        ...(req.body.plan ? { plan: req.body.plan } : {}),
        ...(req.body.limits ? { limits: compact(req.body.limits) } : {}),
      });
      return reply.code(201).send({ id: tenant.id, name: tenant.name, plan: tenant.plan, status: tenant.status, limits: tenant.limits, createdAt: tenant.createdAt });
    },
  );

  r.get(
    '/v1/admin/tenants/:id',
    {
      preHandler: requireAdmin,
      schema: {
        tags: ['admin'],
        summary: 'Get a tenant',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().min(1) }),
        response: { 200: tenantView, 404: errorBody },
      },
    },
    async (req) => {
      const tenant = await store.tenants.get(req.params.id);
      if (!tenant) throw new ApiError(404, 'NOT_FOUND', 'Tenant not found');
      return { id: tenant.id, name: tenant.name, plan: tenant.plan, status: tenant.status, limits: tenant.limits, createdAt: tenant.createdAt };
    },
  );

  r.patch(
    '/v1/admin/tenants/:id',
    {
      preHandler: requireAdmin,
      schema: {
        tags: ['admin'],
        summary: 'Change a tenant\'s limits or status',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().min(1) }),
        body: z.object({
          status: z.enum(['active', 'suspended']).optional(),
          limits: limitsView.partial().optional(),
        }),
        response: { 200: tenantView, 404: errorBody },
      },
    },
    async (req) => {
      if (!(await store.tenants.get(req.params.id))) throw new ApiError(404, 'NOT_FOUND', 'Tenant not found');
      if (req.body.limits) await store.tenants.updateLimits(req.params.id, compact(req.body.limits));
      if (req.body.status) await store.tenants.setStatus(req.params.id, req.body.status);
      const tenant = await store.tenants.get(req.params.id);
      if (!tenant) throw new ApiError(404, 'NOT_FOUND', 'Tenant not found');
      return { id: tenant.id, name: tenant.name, plan: tenant.plan, status: tenant.status, limits: tenant.limits, createdAt: tenant.createdAt };
    },
  );

  r.post(
    '/v1/admin/tenants/:id/keys',
    {
      preHandler: requireAdmin,
      schema: {
        tags: ['admin'],
        summary: 'Create an API key for a tenant. The plaintext is returned once.',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().min(1) }),
        body: z.object({
          label: z.string().max(80).optional(),
          scopes: z.array(z.enum(ALL_SCOPES as [string, ...string[]])).min(1).optional(),
        }),
        response: { 201: z.object({ key: z.string(), record: keyView }), 404: errorBody },
      },
    },
    async (req, reply) => {
      if (!(await store.tenants.get(req.params.id))) throw new ApiError(404, 'NOT_FOUND', 'Tenant not found');
      const created = await store.apiKeys.create({
        tenantId: req.params.id,
        ...(req.body.label !== undefined ? { label: req.body.label } : {}),
        ...(req.body.scopes ? { scopes: req.body.scopes as ApiScope[] } : {}),
      });
      return reply.code(201).send({ key: created.key, record: toKeyView(created.record) });
    },
  );

  r.get(
    '/v1/admin/tenants/:id/keys',
    {
      preHandler: requireAdmin,
      schema: {
        tags: ['admin'],
        summary: 'List a tenant\'s keys',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().min(1) }),
        response: { 200: z.object({ keys: z.array(keyView) }) },
      },
    },
    async (req) => ({ keys: (await store.apiKeys.list(req.params.id)).map(toKeyView) }),
  );

  r.delete(
    '/v1/admin/tenants/:id/keys/:keyId',
    {
      preHandler: requireAdmin,
      schema: {
        tags: ['admin'],
        summary: 'Revoke a tenant\'s key',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().min(1), keyId: z.string().min(1) }),
        response: { 204: z.null(), 404: errorBody },
      },
    },
    async (req, reply) => {
      await store.apiKeys.revoke(req.params.id, req.params.keyId);
      return reply.code(204).send(null);
    },
  );
}
