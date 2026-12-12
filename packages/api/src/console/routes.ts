import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Config } from '../config.js';
import { ApiError } from '../errors.js';
import { compact, errorBody, keyView, toKeyView } from '../routes/schemas.js';
import type { Store } from '../store/index.js';
import { ALL_SCOPES, type ApiScope } from '../store/types.js';
import { ConsoleAuthError, GoogleVerifier, type ConsoleUser } from './google-auth.js';

export interface ConsoleLogger {
  info(obj: Record<string, unknown>, msg: string): void;
}

export interface ConsoleDeps {
  config: Config;
  store: Store;
  log: ConsoleLogger;
  /** Override for tests; defaults to Google tokeninfo verification. */
  verifier?: { verify(idToken: string): Promise<ConsoleUser> };
}

declare module 'fastify' {
  interface FastifyRequest {
    consoleUser: ConsoleUser;
  }
}

const tenantView = z.object({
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
  createdAt: z.number(),
});

const idParam = z.object({ id: z.string().min(1) });
const keyParam = z.object({ id: z.string().min(1), keyId: z.string().min(1) });

/**
 * The operator console: a static single-page app at /console and a small
 * JSON API under /console/api that a Google Workspace sign-in unlocks.
 * Everything here is an operator action, so each one is logged with the
 * operator's email.
 */
export async function registerConsole(app: FastifyInstance, deps: ConsoleDeps): Promise<void> {
  const { config, store, log } = deps;
  const r = app.withTypeProvider<ZodTypeProvider>();
  const devUser = config.NODE_ENV !== 'production' ? (config.CONSOLE_DEV_USER ?? null) : null;
  const verifier =
    deps.verifier ??
    (config.GOOGLE_OAUTH_CLIENT_ID
      ? new GoogleVerifier({ clientId: config.GOOGLE_OAUTH_CLIENT_ID, allowedDomain: config.CONSOLE_ALLOWED_DOMAIN })
      : null);

  await app.register(fastifyStatic, {
    root: fileURLToPath(new URL('../../console', import.meta.url)),
    prefix: '/console/',
    decorateReply: false,
    index: ['index.html'],
  });
  app.get('/console', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/console/'));

  app.decorateRequest('consoleUser', null as never);

  async function requireOperator(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const header = req.headers.authorization ?? '';
    const [scheme, token] = header.split(' ', 2);
    if (scheme?.toLowerCase() !== 'bearer' || !token) {
      throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in first');
    }
    if (devUser && token === 'dev') {
      req.consoleUser = { email: devUser, name: `${devUser} (dev)`, picture: null, expiresAt: Date.now() + 3_600_000 };
      return;
    }
    if (!verifier) {
      throw new ApiError(503, 'CONSOLE_NOT_CONFIGURED', 'GOOGLE_OAUTH_CLIENT_ID is not set');
    }
    try {
      req.consoleUser = await verifier.verify(token);
    } catch (err) {
      if (err instanceof ConsoleAuthError) {
        throw new ApiError(err.code === 'WRONG_DOMAIN' ? 403 : 401, err.code, err.message);
      }
      throw err;
    }
  }

  function audit(req: FastifyRequest, action: string, detail: Record<string, unknown> = {}): void {
    log.info({ operator: req.consoleUser.email, action, ...detail }, 'console action');
  }

  r.get(
    '/console/api/config',
    { schema: { hide: true } },
    async () => ({
      configured: Boolean(config.GOOGLE_OAUTH_CLIENT_ID),
      clientId: config.GOOGLE_OAUTH_CLIENT_ID ?? null,
      allowedDomain: config.CONSOLE_ALLOWED_DOMAIN,
      devUser,
      apiBase: '/v1',
      // Optional Chrome Web Store URL for the connector. When set, the console
      // shows an "Add to Chrome" button instead of the load-unpacked steps.
      extensionInstallUrl: process.env.CONSOLE_EXTENSION_URL || null,
    }),
  );

  r.get('/console/api/me', { preHandler: requireOperator, schema: { hide: true } }, async (req) => ({
    email: req.consoleUser.email,
    name: req.consoleUser.name,
    picture: req.consoleUser.picture,
  }));

  r.get(
    '/console/api/tenants',
    { preHandler: requireOperator, schema: { hide: true, response: { 200: z.object({ tenants: z.array(tenantView) }) } } },
    async () => ({ tenants: await store.tenants.list() }),
  );

  r.post(
    '/console/api/tenants',
    {
      preHandler: requireOperator,
      schema: {
        hide: true,
        body: z.object({ name: z.string().min(1).max(120), plan: z.enum(['internal', 'starter', 'pro']).default('starter') }),
        response: { 201: tenantView },
      },
    },
    async (req, reply) => {
      const tenant = await store.tenants.create({ name: req.body.name, plan: req.body.plan });
      audit(req, 'tenant.create', { tenantId: tenant.id, name: tenant.name, plan: tenant.plan });
      return reply.code(201).send(tenant);
    },
  );

  r.patch(
    '/console/api/tenants/:id',
    {
      preHandler: requireOperator,
      schema: {
        hide: true,
        params: idParam,
        body: z.object({
          status: z.enum(['active', 'suspended']).optional(),
          limits: tenantView.shape.limits.partial().optional(),
        }),
        response: { 200: tenantView, 404: errorBody },
      },
    },
    async (req) => {
      if (!(await store.tenants.get(req.params.id))) throw new ApiError(404, 'NOT_FOUND', 'Tenant not found');
      if (req.body.limits) await store.tenants.updateLimits(req.params.id, compact(req.body.limits));
      if (req.body.status) await store.tenants.setStatus(req.params.id, req.body.status);
      audit(req, 'tenant.update', { tenantId: req.params.id, ...compact(req.body) });
      const tenant = await store.tenants.get(req.params.id);
      if (!tenant) throw new ApiError(404, 'NOT_FOUND', 'Tenant not found');
      return tenant;
    },
  );

  r.get(
    '/console/api/tenants/:id/keys',
    { preHandler: requireOperator, schema: { hide: true, params: idParam, response: { 200: z.object({ keys: z.array(keyView) }) } } },
    async (req) => ({
      keys: (await store.apiKeys.list(req.params.id)).sort((a, b) => b.createdAt - a.createdAt).map(toKeyView),
    }),
  );

  r.post(
    '/console/api/tenants/:id/keys',
    {
      preHandler: requireOperator,
      schema: {
        hide: true,
        params: idParam,
        body: z.object({
          label: z.string().max(80).default(''),
          scopes: z.array(z.enum(ALL_SCOPES as [string, ...string[]])).min(1).default([...ALL_SCOPES]),
        }),
        response: { 201: z.object({ key: z.string(), record: keyView }), 404: errorBody },
      },
    },
    async (req, reply) => {
      if (!(await store.tenants.get(req.params.id))) throw new ApiError(404, 'NOT_FOUND', 'Tenant not found');
      const created = await store.apiKeys.create({
        tenantId: req.params.id,
        label: req.body.label,
        scopes: req.body.scopes as ApiScope[],
      });
      audit(req, 'key.create', { tenantId: req.params.id, keyId: created.record.id, label: req.body.label });
      return reply.code(201).send({ key: created.key, record: toKeyView(created.record) });
    },
  );

  r.post(
    '/console/api/tenants/:id/keys/:keyId/rotate',
    {
      preHandler: requireOperator,
      schema: { hide: true, params: keyParam, response: { 201: z.object({ key: z.string(), record: keyView }), 404: errorBody, 409: errorBody } },
    },
    async (req, reply) => {
      const rotated = await store.apiKeys.rotate(req.params.id, req.params.keyId);
      audit(req, 'key.rotate', { tenantId: req.params.id, oldKeyId: req.params.keyId, newKeyId: rotated.record.id });
      return reply.code(201).send({ key: rotated.key, record: toKeyView(rotated.record) });
    },
  );

  r.delete(
    '/console/api/tenants/:id/keys/:keyId',
    { preHandler: requireOperator, schema: { hide: true, params: keyParam, response: { 204: z.null(), 404: errorBody } } },
    async (req, reply) => {
      await store.apiKeys.revoke(req.params.id, req.params.keyId);
      audit(req, 'key.revoke', { tenantId: req.params.id, keyId: req.params.keyId });
      return reply.code(204).send(null);
    },
  );

  r.get(
    '/console/api/tenants/:id/accounts',
    { preHandler: requireOperator, schema: { hide: true, params: idParam } },
    async (req) => ({
      accounts: (await store.accounts.list(req.params.id)).map((a) => ({
        id: a.id,
        screenName: a.screenName,
        status: a.status,
        createdAt: a.createdAt,
      })),
    }),
  );
}
