import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { createTestEnv, EMULATOR_HOST, type TestEnv } from '../test-support.js';
import { ConsoleAuthError, type ConsoleUser } from './google-auth.js';

/** Stand-in for Google: the token text says who you are. */
const verifier = {
  async verify(idToken: string): Promise<ConsoleUser> {
    if (idToken === 'ok-bjarne') {
      return { email: 'bjarne@outbound-group.com', name: 'Bjarne', picture: null, expiresAt: Date.now() + 60_000 };
    }
    if (idToken === 'gmail') throw new ConsoleAuthError('Only outbound-group.com accounts may use the console', 'WRONG_DOMAIN');
    throw new ConsoleAuthError('bad token', 'INVALID_TOKEN');
  },
};

describe.skipIf(!EMULATOR_HOST)('operator console (emulator)', () => {
  let env: TestEnv;
  let app: FastifyInstance;
  const asOperator = { authorization: 'Bearer ok-bjarne' };

  beforeAll(async () => {
    env = createTestEnv({ API_RATE_LIMIT_PER_MINUTE: '1000', GOOGLE_OAUTH_CLIENT_ID: 'client-1', CONSOLE_DEV_USER: 'dev@outbound-group.com' });
    app = await buildServer({
      config: env.config,
      store: env.store,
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
      dispatcherStats: () => null,
      checkDatastore: async () => null,
      consoleVerifier: verifier,
    });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await env.close();
  });
  beforeEach(async () => {
    await env.clear();
  });

  it('serves the static app and its public config', async () => {
    const page = await app.inject({ method: 'GET', url: '/console/' });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Xeno');
    expect((await app.inject({ method: 'GET', url: '/console' })).statusCode).toBe(302);
    const cfg = await app.inject({ method: 'GET', url: '/console/api/config' });
    expect(cfg.json()).toMatchObject({ configured: true, clientId: 'client-1', allowedDomain: 'outbound-group.com', devUser: 'dev@outbound-group.com' });
  });

  it('requires a sign-in and refuses other domains', async () => {
    expect((await app.inject({ method: 'GET', url: '/console/api/tenants' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/console/api/tenants', headers: { authorization: 'Bearer junk' } })).statusCode).toBe(401);
    const wrong = await app.inject({ method: 'GET', url: '/console/api/tenants', headers: { authorization: 'Bearer gmail' } });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json().error.code).toBe('WRONG_DOMAIN');
    const me = await app.inject({ method: 'GET', url: '/console/api/me', headers: asOperator });
    expect(me.json()).toMatchObject({ email: 'bjarne@outbound-group.com' });
    const dev = await app.inject({ method: 'GET', url: '/console/api/me', headers: { authorization: 'Bearer dev' } });
    expect(dev.json().email).toBe('dev@outbound-group.com');
  });

  it('creates tenants, issues, rotates and revokes keys, and each key works against /v1', async () => {
    const created = await app.inject({ method: 'POST', url: '/console/api/tenants', headers: asOperator, payload: { name: 'Demo Co', plan: 'pro' } });
    expect(created.statusCode).toBe(201);
    const tenantId = created.json().id as string;
    expect((await app.inject({ method: 'GET', url: '/console/api/tenants', headers: asOperator })).json().tenants).toHaveLength(1);

    const key1 = await app.inject({ method: 'POST', url: `/console/api/tenants/${tenantId}/keys`, headers: asOperator, payload: { label: 'first', scopes: ['dm', 'accounts'] } });
    expect(key1.statusCode).toBe(201);
    const k1 = key1.json();
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${k1.key}` } })).json().key.scopes).toEqual(['dm', 'accounts']);

    const rotated = await app.inject({ method: 'POST', url: `/console/api/tenants/${tenantId}/keys/${k1.record.id}/rotate`, headers: asOperator });
    expect(rotated.statusCode).toBe(201);
    const k2 = rotated.json();
    expect(k2.record.label).toBe('first');
    expect(k2.record.scopes).toEqual(['dm', 'accounts']);
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${k1.key}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${k2.key}` } })).statusCode).toBe(200);

    const list = await app.inject({ method: 'GET', url: `/console/api/tenants/${tenantId}/keys`, headers: asOperator });
    expect(list.json().keys.map((k: { revokedAt: number | null }) => k.revokedAt !== null)).toEqual([false, true]);

    expect((await app.inject({ method: 'DELETE', url: `/console/api/tenants/${tenantId}/keys/${k2.record.id}`, headers: asOperator })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${k2.key}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/console/api/tenants/${tenantId}/keys/${k2.record.id}/rotate`, headers: asOperator })).statusCode).toBe(409);

    const suspended = await app.inject({ method: 'PATCH', url: `/console/api/tenants/${tenantId}`, headers: asOperator, payload: { status: 'suspended', limits: { accounts: 2 } } });
    expect(suspended.json()).toMatchObject({ status: 'suspended', limits: { accounts: 2 } });
  });
});
