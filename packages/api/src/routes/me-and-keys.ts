import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { assertLiveCustomerUser, requireLiveCustomerSession, requireScope } from '../auth.js';
import { ApiError } from '../errors.js';
import { ALL_SCOPES, type ApiScope } from '../store/types.js';
import type { RouteDeps } from './deps.js';
import { accountsHealthSummary, errorBody, keyView, summarizeAccountHealth, toKeyView } from './schemas.js';

export async function registerMeAndKeyRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get(
    '/v1/me',
    {
      schema: {
        tags: ['identity'],
        summary: 'Who am I: auth type, tenant, plan, key or user, account count',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            authType: z.enum(['api_key', 'user']),
            tenant: z.object({
              id: z.string(),
              name: z.string(),
              plan: z.string(),
              status: z.string(),
              limits: z.object({
                accounts: z.number(),
                dmPerAccountPerDay: z.number(),
                followPerAccountPerDay: z.number(),
                scrapePerAccountPerDay: z.number(),
              }),
            }),
            key: z.object({ id: z.string(), scopes: z.array(z.string()) }).nullable(),
            user: z.object({ id: z.string(), email: z.string(), name: z.string() }).nullable(),
            accounts: z.number(),
            accountsHealth: accountsHealthSummary,
          }),
          401: errorBody,
          403: errorBody,
        },
      },
    },
    async (req) => {
      if (req.caller.kind === 'admin') {
        throw new ApiError(403, 'FORBIDDEN', 'The admin key has no tenant profile');
      }
      const tenant = await deps.store.tenants.get(req.caller.tenantId);
      if (!tenant) throw new ApiError(401, 'UNAUTHENTICATED', 'Tenant no longer exists');

      let userView: { id: string; email: string; name: string } | null = null;
      if (req.caller.kind === 'customer') {
        const user = assertLiveCustomerUser(await deps.store.users.get(req.caller.userId), req.caller);
        userView = { id: user.id, email: user.email, name: user.name };
      }

      const accounts = await deps.store.accounts.list(tenant.id);
      return {
        authType: req.caller.kind === 'customer' ? ('user' as const) : ('api_key' as const),
        tenant: { id: tenant.id, name: tenant.name, plan: tenant.plan, status: tenant.status, limits: tenant.limits },
        key: req.caller.kind === 'apiKey' ? { id: req.caller.keyId, scopes: req.caller.scopes } : null,
        user: userView,
        accounts: accounts.length,
        accountsHealth: summarizeAccountHealth(accounts),
      };
    },
  );

  r.get(
    '/v1/keys',
    {
      preHandler: requireScope('keys'),
      schema: {
        tags: ['keys'],
        summary: 'List API keys (hashes only; the plaintext is never stored)',
        security: [{ bearerAuth: [] }],
        response: { 200: z.object({ keys: z.array(keyView) }) },
      },
    },
    async (req) => ({ keys: (await deps.store.apiKeys.list(req.caller.tenantId)).map(toKeyView) }),
  );

  r.post(
    '/v1/keys',
    {
      preHandler: [requireScope('keys'), requireLiveCustomerSession(deps.store)],
      schema: {
        tags: ['keys'],
        summary: 'Create an API key. The plaintext is returned once.',
        security: [{ bearerAuth: [] }],
        body: z.object({
          label: z.string().max(80).optional(),
          scopes: z.array(z.enum(ALL_SCOPES as [string, ...string[]])).min(1).optional(),
        }),
        response: { 201: z.object({ key: z.string(), record: keyView }), 401: errorBody, 403: errorBody },
      },
    },
    async (req, reply) => {
      const caller = req.caller;
      const requestedScopes = req.body.scopes as ApiScope[] | undefined;
      if (caller.kind === 'apiKey' && requestedScopes) {
        const allowed = new Set<ApiScope>(caller.scopes);
        const disallowed = requestedScopes.filter((s) => !allowed.has(s));
        if (disallowed.length > 0) {
          throw new ApiError(
            403,
            'FORBIDDEN',
            `API key cannot grant scopes it does not hold: ${disallowed.join(', ')}`,
          );
        }
      }
      const effectiveScopes =
        requestedScopes ?? (caller.kind === 'apiKey' ? [...caller.scopes] : undefined);
      const created = await deps.store.apiKeys.create({
        tenantId: caller.tenantId,
        ...(req.body.label !== undefined ? { label: req.body.label } : {}),
        ...(effectiveScopes ? { scopes: effectiveScopes } : {}),
      });
      return reply.code(201).send({ key: created.key, record: toKeyView(created.record) });
    },
  );

  r.delete(
    '/v1/keys/:id',
    {
      preHandler: [requireScope('keys'), requireLiveCustomerSession(deps.store)],
      schema: {
        tags: ['keys'],
        summary: 'Revoke an API key',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().min(1) }),
        response: { 204: z.null(), 404: errorBody },
      },
    },
    async (req, reply) => {
      await deps.store.apiKeys.revoke(req.caller.tenantId, req.params.id);
      return reply.code(204).send(null);
    },
  );
}
