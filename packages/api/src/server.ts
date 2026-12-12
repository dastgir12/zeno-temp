import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { X_CLIENT_VERSION } from '@xeno/x-client';
import { authPlugin } from './auth.js';
import { registerConsole } from './console/routes.js';
import { ApiError, toApiError } from './errors.js';
import { registerRoutes, type RouteDeps } from './routes/index.js';

export const API_VERSION = '0.1.0';

export interface ServerDeps extends RouteDeps {
  /** Returns null when healthy, otherwise a short reason. */
  checkDatastore: () => Promise<string | null>;
  /** Test seam for the console's Google sign-in verification. */
  consoleVerifier?: { verify(idToken: string): Promise<import('./console/google-auth.js').ConsoleUser> };
  /** Proxy layer state for /health; absent in tests that run no pool. */
  proxyStats?: () => import('./proxies/pool.js').ProxyStats;
}

const healthSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  machineId: z.string(),
  version: z.string(),
  xClientVersion: z.string(),
  image: z.string().nullable(),
  datastore: z.object({ ok: z.boolean(), reason: z.string().nullable() }),
  dispatcher: z
    .object({
      running: z.boolean(),
      activeAccounts: z.number(),
      jobsCompleted: z.number(),
      jobsFailed: z.number(),
      jobsDeferred: z.number(),
      lastDrainAt: z.number().nullable(),
      lastMaintenanceAt: z.number().nullable(),
    })
    .nullable(),
  proxies: z
    .object({
      mode: z.enum(['list', 'residential', 'direct']),
      gatewayHealthy: z.boolean().nullable(),
      total: z.number(),
      healthy: z.number(),
      lastRefreshAt: z.number().nullable(),
    })
    .nullable(),
  timestamp: z.string(),
});

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: deps.config.LOG_LEVEL },
    bodyLimit: 1024 * 1024,
    trustProxy: deps.config.trustProxy,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Xeno API',
        description:
          'Headless X/Twitter automation: connect accounts by cookie import, then send DMs, read inboxes, follow, and scrape leads. Long-running operations are jobs you poll.',
        version: API_VERSION,
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            description: 'Customer access JWT or tenant API key (xeno_live_...)',
          },
        },
      },
      tags: [
        { name: 'system' },
        { name: 'auth' },
        { name: 'identity' },
        { name: 'keys' },
        { name: 'accounts' },
        { name: 'dms' },
        { name: 'follows' },
        { name: 'scrapes' },
        { name: 'leads' },
        { name: 'templates' },
        { name: 'posts' },
        { name: 'jobs' },
        { name: 'inbox' },
        { name: 'admin' },
      ],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.setErrorHandler((err, req, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      const detail = err.validation.map((v) => `${v.instancePath || 'body'} ${v.message}`).join('; ');
      return reply.code(400).send({ error: { code: 'VALIDATION', message: detail } });
    }
    const statusCode = (err as { statusCode?: number }).statusCode;
    if (statusCode === 413) {
      return reply.code(413).send({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' } });
    }
    // Fastify's own client errors (empty JSON body, unsupported media type,
    // malformed JSON) carry a 4xx status; keep it rather than reporting 500.
    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
      const code = (err as { code?: string }).code ?? 'BAD_REQUEST';
      return reply.code(statusCode).send({ error: { code, message: (err as Error).message } });
    }
    const apiError = err instanceof ApiError ? err : toApiError(err);
    if (apiError.status >= 500) {
      req.log.error({ err }, 'request failed');
    }
    return reply.code(apiError.status).send(apiError.toBody());
  });

  app.setNotFoundHandler((_req, reply) => {
    void reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
  });

  // Liveness answers even when downstream is broken.
  app.get('/live', { schema: { hide: true } }, async () => ({ status: 'ok' }));

  app.get(
    '/health',
    { schema: { tags: ['system'], summary: 'Service health', response: { 200: healthSchema } } },
    async () => {
      const reason = await deps.checkDatastore();
      const d = deps.dispatcherStats();
      return {
        status: reason === null ? ('ok' as const) : ('degraded' as const),
        machineId: deps.config.MACHINE_ID,
        version: API_VERSION,
        xClientVersion: X_CLIENT_VERSION,
        image: deps.config.XENO_IMAGE ?? null,
        datastore: { ok: reason === null, reason },
        dispatcher: d
          ? {
              running: d.running,
              activeAccounts: d.activeAccounts.length,
              jobsCompleted: d.jobsCompleted,
              jobsFailed: d.jobsFailed,
              jobsDeferred: d.jobsDeferred,
              lastDrainAt: d.lastDrainAt,
              lastMaintenanceAt: d.lastMaintenanceAt,
            }
          : null,
        proxies: deps.proxyStats ? deps.proxyStats() : null,
        timestamp: new Date().toISOString(),
      };
    },
  );

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin) return cb(null, false);
      return cb(null, deps.config.corsOrigins.includes(origin));
    },
    credentials: false,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    maxAge: 86_400,
  });

  await app.register(authPlugin, {
    store: deps.store,
    perMinute: deps.config.API_RATE_LIMIT_PER_MINUTE,
    customerIdentity: deps.customerIdentity ?? null,
    ...(deps.config.ADMIN_API_KEY ? { adminApiKey: deps.config.ADMIN_API_KEY } : {}),
  });
  await registerRoutes(app, deps);
  await registerConsole(app, { config: deps.config, store: deps.store, log: app.log, ...(deps.consoleVerifier ? { verifier: deps.consoleVerifier } : {}) });

  return app;
}
