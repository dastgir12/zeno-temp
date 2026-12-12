import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from './config.js';
import { buildServer } from './server.js';
import type { Store } from './store/index.js';

/**
 * The parts of the server that need no datastore: liveness, health, the
 * OpenAPI document, and the unauthenticated rejection. Route behaviour is
 * covered by routes.test.ts against the emulator.
 */
describe('server', () => {
  let app: FastifyInstance;
  let datastoreReason: string | null = null;
  const store = {
    apiKeys: { verify: async () => null },
  } as unknown as Store;

  beforeAll(async () => {
    app = await buildServer({
      config: loadConfig({ NODE_ENV: 'test', LOG_LEVEL: 'fatal', MACHINE_ID: 'test-1' }),
      store,
      xops: {
        identifySession: async () => {
          throw new Error('not used');
        },
        identifyLoginSession: async () => {
          throw new Error('not used');
        },
        clientFor: async () => {
          throw new Error('not used');
        },
        login: {
          start: async () => {
            throw new Error('not used');
          },
          continue: async () => {
            throw new Error('not used');
          },
        },
      },
      dispatcherStats: () => ({
        machineId: 'test-1',
        running: true,
        activeAccounts: ['a'],
        jobsCompleted: 3,
        jobsFailed: 1,
        jobsDeferred: 0,
        lastDrainAt: 5,
        lastMaintenanceAt: null,
      }),
      checkDatastore: async () => datastoreReason,
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers liveness without touching the datastore', async () => {
    const res = await app.inject({ method: 'GET', url: '/live' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('reports ok health with dispatcher stats when the datastore responds', async () => {
    datastoreReason = null;
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(body.machineId).toBe('test-1');
    expect(body.datastore).toEqual({ ok: true, reason: null });
    expect(body.dispatcher).toMatchObject({ running: true, activeAccounts: 1, jobsCompleted: 3 });
  });

  it('reports degraded health when the datastore fails', async () => {
    datastoreReason = 'firestore unreachable';
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('degraded');
    expect(res.json().datastore.reason).toBe('firestore unreachable');
  });

  it('rejects /v1 routes without a key and unknown routes with the error shape', async () => {
    const unauth = await app.inject({ method: 'GET', url: '/v1/me' });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json()).toEqual({ error: { code: 'UNAUTHENTICATED', message: 'Missing bearer API key' } });
    const missing = await app.inject({ method: 'GET', url: '/nope' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('NOT_FOUND');
  });

  it('serves an OpenAPI document that lists /health and the v1 routes but not /live', async () => {
    const res = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(res.statusCode).toBe(200);
    const doc = res.json();
    expect(doc.info.title).toBe('Xeno API');
    expect(Object.keys(doc.paths)).toContain('/health');
    expect(Object.keys(doc.paths)).toContain('/v1/accounts/{id}/dms');
    expect(Object.keys(doc.paths)).not.toContain('/live');
  });
});
