import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { XLoginError, type LoginFlowState, type LoginOutcome } from '@xeno/x-client';
import { buildServer } from '../server.js';
import { createTestEnv, EMULATOR_HOST, type TestEnv } from '../test-support.js';
import type { XOps } from './deps.js';

const ADMIN_KEY = 'admin-test-key-0123456789abcdef';

function flowState(pending: LoginFlowState['pending'] = 'two_factor'): LoginFlowState {
  return {
    version: 1,
    flowToken: 'ft',
    guestToken: 'gt',
    jar: { att: 'a' },
    username: 'someone',
    password: null,
    email: null,
    proxyUrl: 'http://u:p@10.0.0.1:8000',
    userAgent: 'ua',
    bearerToken: 'b',
    pending,
    startedAt: Date.now(),
  };
}

const successOutcome: LoginOutcome = {
  kind: 'success',
  cookies: { authToken: 'A'.repeat(20), ct0: 'C'.repeat(20), twid: 'u%3D77' },
  screenName: 'someone',
  countryCode: 'AU',
};

describe.skipIf(!EMULATOR_HOST)('login and admin routes (emulator)', () => {
  let env: TestEnv;
  let app: FastifyInstance;
  let key: string;
  let tenantId: string;
  const xops: XOps = {
    identifySession: vi.fn(),
    identifyLoginSession: vi.fn(),
    clientFor: vi.fn(),
    login: { start: vi.fn(), continue: vi.fn() },
  };

  beforeAll(async () => {
    env = createTestEnv({ API_RATE_LIMIT_PER_MINUTE: '1000', ADMIN_API_KEY: ADMIN_KEY });
    app = await buildServer({
      config: env.config,
      store: env.store,
      xops,
      dispatcherStats: () => null,
      checkDatastore: async () => null,
    });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await env.close();
  });
  beforeEach(async () => {
    await env.clear();
    vi.mocked(xops.identifyLoginSession).mockReset();
    vi.mocked(xops.login.start).mockReset();
    vi.mocked(xops.login.continue).mockReset();
    const tenant = await env.store.tenants.create({ name: 'Acme', plan: 'pro' });
    tenantId = tenant.id;
    key = (await env.store.apiKeys.create({ tenantId, label: 'test' })).key;
    await env.store.proxies.upsertPool([{ provider: 'static', address: '10.0.0.1', port: 8000, username: 'u', password: 'p' }]);
    vi.mocked(xops.identifyLoginSession).mockImplementation(async (_store, cookies) => ({
      xUserId: '77',
      screenName: 'someone',
      displayName: 'Some One',
      canDm: true,
      cookies,
    }));
  });

  const auth = (k = key) => ({ authorization: `Bearer ${k}` });

  describe('login', () => {
    it('completes a login in one step and pins the account to the login proxy', async () => {
      vi.mocked(xops.login.start).mockResolvedValueOnce(successOutcome);
      const res = await app.inject({
        method: 'POST',
        url: '/v1/accounts/login',
        headers: auth(),
        payload: { username: 'someone', password: 'pw', totpSecret: 'JBSWY3DPEHPK3PXP', dmPerDay: 5 },
      });
      expect(res.statusCode).toBe(201);
      // The route is deprecated: every answer says so, and points at cookie import.
      expect(res.headers.deprecation).toBe('true');
      expect(res.headers.link).toContain('/v1/accounts');
      // No country in the request: the one X reports for the account is kept.
      expect(res.json()).toMatchObject({ screenName: 'someone', status: 'active', limits: { dmPerDay: 5 }, country: 'AU' });
      const started = vi.mocked(xops.login.start).mock.calls[0]?.[0];
      expect(started).toMatchObject({ username: 'someone', password: 'pw', totpSecret: 'JBSWY3DPEHPK3PXP', proxyUrl: 'http://u:p@10.0.0.1:8000' });
      const accountId = res.json().id as string;
      expect(await env.store.sessions.load(accountId)).toEqual(successOutcome.cookies);
      const proxies = await env.store.proxies.list();
      expect(proxies[0]?.assignedCount).toBe(1);
      expect((await env.store.proxies.assign(tenantId, accountId)).url).toBe('http://u:p@10.0.0.1:8000');
    });

    it('returns 202 with a challenge, then completes on the second call and cleans up', async () => {
      vi.mocked(xops.login.start).mockResolvedValueOnce({
        kind: 'challenge',
        challenge: 'two_factor',
        prompt: 'Enter your code',
        state: flowState(),
      });
      const first = await app.inject({ method: 'POST', url: '/v1/accounts/login', headers: auth(), payload: { username: 'someone', password: 'pw' } });
      expect(first.statusCode).toBe(202);
      expect(first.json()).toMatchObject({ state: 'two_factor', prompt: 'Enter your code', expects: 'code' });
      const loginId = first.json().loginId as string;
      expect(first.json().expiresAt).toBeGreaterThan(Date.now());

      // The pending login is stored encrypted; the flow token never appears in clear.
      const raw = (await env.db.collection('logins').doc(loginId).get()).data();
      expect(JSON.stringify(raw)).not.toContain('"ft"');

      vi.mocked(xops.login.continue).mockResolvedValueOnce(successOutcome);
      const second = await app.inject({ method: 'POST', url: `/v1/accounts/login/${loginId}`, headers: auth(), payload: { code: '123456' } });
      expect(second.statusCode).toBe(201);
      expect(second.json().screenName).toBe('someone');
      const continued = vi.mocked(xops.login.continue).mock.calls[0];
      expect(continued?.[0]).toMatchObject({ flowToken: 'ft', pending: 'two_factor' });
      expect(continued?.[1]).toEqual({ code: '123456' });
      expect((await env.db.collection('logins').doc(loginId).get()).exists).toBe(false);
    });

    it('chains challenges, scopes pending logins by tenant, and keeps a wrong code retryable', async () => {
      vi.mocked(xops.login.start).mockResolvedValueOnce({
        kind: 'challenge',
        challenge: 'alternate_identifier',
        prompt: 'Which email?',
        state: flowState('alternate_identifier'),
      });
      const first = await app.inject({ method: 'POST', url: '/v1/accounts/login', headers: auth(), payload: { username: 'me@x.com', password: 'pw' } });
      expect(first.json()).toMatchObject({ state: 'alternate_identifier', expects: 'identifier' });
      const loginId = first.json().loginId as string;

      const other = await env.store.tenants.create({ name: 'Other' });
      const otherKey = (await env.store.apiKeys.create({ tenantId: other.id })).key;
      expect((await app.inject({ method: 'POST', url: `/v1/accounts/login/${loginId}`, headers: auth(otherKey), payload: { identifier: 'x' } })).statusCode).toBe(404);

      vi.mocked(xops.login.continue).mockResolvedValueOnce({
        kind: 'challenge',
        challenge: 'email_code',
        prompt: 'Check your email',
        state: flowState('email_code'),
      });
      const second = await app.inject({ method: 'POST', url: `/v1/accounts/login/${loginId}`, headers: auth(), payload: { identifier: 'me@x.com' } });
      expect(second.statusCode).toBe(202);
      expect(second.json()).toMatchObject({ loginId, state: 'email_code', expects: 'code' });

      vi.mocked(xops.login.continue).mockRejectedValueOnce(new XLoginError('The code is invalid', 'bad_code'));
      const wrong = await app.inject({ method: 'POST', url: `/v1/accounts/login/${loginId}`, headers: auth(), payload: { code: '000000' } });
      expect(wrong.statusCode).toBe(401);
      expect(wrong.json().error.code).toBe('LOGIN_BAD_CODE');
      expect((await env.db.collection('logins').doc(loginId).get()).exists).toBe(true);

      const empty = await app.inject({ method: 'POST', url: `/v1/accounts/login/${loginId}`, headers: auth(), payload: {} });
      expect(empty.statusCode).toBe(400);
    });

    it('maps login failures to statuses and drops the pending login on a terminal failure', async () => {
      vi.mocked(xops.login.start).mockRejectedValueOnce(new XLoginError('Wrong password', 'bad_credentials'));
      const bad = await app.inject({ method: 'POST', url: '/v1/accounts/login', headers: auth(), payload: { username: 'u', password: 'x' } });
      expect(bad.statusCode).toBe(401);
      expect(bad.json().error.code).toBe('LOGIN_BAD_CREDENTIALS');

      vi.mocked(xops.login.start).mockRejectedValueOnce(new XLoginError('Sign in with Google', 'password_not_set'));
      const sso = await app.inject({ method: 'POST', url: '/v1/accounts/login', headers: auth(), payload: { username: 'u', password: 'x' } });
      expect(sso.statusCode).toBe(422);
      expect(sso.json().error.code).toBe('LOGIN_PASSWORD_NOT_SET');

      vi.mocked(xops.login.start).mockResolvedValueOnce({ kind: 'challenge', challenge: 'two_factor', prompt: 'p', state: flowState() });
      const pending = await app.inject({ method: 'POST', url: '/v1/accounts/login', headers: auth(), payload: { username: 'u', password: 'x' } });
      const loginId = pending.json().loginId as string;
      vi.mocked(xops.login.continue).mockRejectedValueOnce(new XLoginError('denied', 'denied'));
      const denied = await app.inject({ method: 'POST', url: `/v1/accounts/login/${loginId}`, headers: auth(), payload: { code: '111111' } });
      expect(denied.statusCode).toBe(401);
      expect((await env.db.collection('logins').doc(loginId).get()).exists).toBe(false);
      expect((await app.inject({ method: 'POST', url: `/v1/accounts/login/${loginId}`, headers: auth(), payload: { code: '111111' } })).statusCode).toBe(404);
    });

    it('refuses to start a login when no proxy has a free slot', async () => {
      await env.store.proxies.upsertPool([]);
      const res = await app.inject({ method: 'POST', url: '/v1/accounts/login', headers: auth(), payload: { username: 'u', password: 'x' } });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('NO_PROXY');
      expect(xops.login.start).not.toHaveBeenCalled();
    });

    it('in residential mode runs the login on a sticky session in the requested country and keeps it', async () => {
      env.store.proxies.setGateway({ provider: 'webshare', host: 'p.example', port: 80, username: 'gwuser', password: 'gwpass' });
      try {
        vi.mocked(xops.login.start).mockResolvedValueOnce({
          kind: 'challenge',
          challenge: 'two_factor',
          prompt: 'Enter your code',
          state: flowState(),
        });
        const first = await app.inject({
          method: 'POST',
          url: '/v1/accounts/login',
          headers: auth(),
          payload: { username: 'someone', password: 'pw', country: 'gb' },
        });
        expect(first.statusCode).toBe(202);
        const started = vi.mocked(xops.login.start).mock.calls[0]?.[0];
        expect(started?.proxyUrl).toMatch(/^http:\/\/gwuser-gb-\d+:gwpass@p\.example:80$/);

        vi.mocked(xops.login.continue).mockResolvedValueOnce(successOutcome);
        const second = await app.inject({ method: 'POST', url: `/v1/accounts/login/${first.json().loginId}`, headers: auth(), payload: { code: '123456' } });
        expect(second.statusCode).toBe(201);
        // The caller's country beats the one X reported (AU).
        expect(second.json().country).toBe('GB');
        // The second step reused the same session, and the account keeps it.
        const identifyUrl = vi.mocked(xops.identifyLoginSession).mock.calls.at(-1)?.[3];
        expect(identifyUrl).toBe(started?.proxyUrl);
        const assigned = await env.store.proxies.assign(tenantId, second.json().id as string, { country: 'GB' });
        expect(assigned.url).toBe(started?.proxyUrl);
        expect((await env.store.proxies.list()).every((p) => p.assignedCount === 0)).toBe(true);
      } finally {
        env.store.proxies.setGateway(null);
      }
    });
  });

  describe('admin', () => {
    const admin = () => ({ authorization: `Bearer ${ADMIN_KEY}` });

    it('provisions a tenant and its first key over HTTP', async () => {
      const created = await app.inject({ method: 'POST', url: '/v1/admin/tenants', headers: admin(), payload: { name: 'New Co', plan: 'starter', limits: { accounts: 3 } } });
      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({ name: 'New Co', plan: 'starter', limits: { accounts: 3, dmPerAccountPerDay: 20 } });
      const id = created.json().id as string;

      const keyRes = await app.inject({ method: 'POST', url: `/v1/admin/tenants/${id}/keys`, headers: admin(), payload: { label: 'first', scopes: ['dm', 'accounts'] } });
      expect(keyRes.statusCode).toBe(201);
      const tenantKey = keyRes.json().key as string;
      const me = await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${tenantKey}` } });
      expect(me.json()).toMatchObject({ tenant: { id, name: 'New Co' }, key: { scopes: ['dm', 'accounts'] } });

      const patched = await app.inject({ method: 'PATCH', url: `/v1/admin/tenants/${id}`, headers: admin(), payload: { status: 'suspended', limits: { dmPerAccountPerDay: 1 } } });
      expect(patched.json()).toMatchObject({ status: 'suspended', limits: { accounts: 3, dmPerAccountPerDay: 1 } });

      expect((await app.inject({ method: 'GET', url: `/v1/admin/tenants/${id}/keys`, headers: admin() })).json().keys).toHaveLength(1);
      expect((await app.inject({ method: 'DELETE', url: `/v1/admin/tenants/${id}/keys/${keyRes.json().record.id}`, headers: admin() })).statusCode).toBe(204);
    });

    it('keeps tenant keys out of admin and the admin key out of tenant routes', async () => {
      expect((await app.inject({ method: 'POST', url: '/v1/admin/tenants', headers: auth(), payload: { name: 'x' } })).statusCode).toBe(403);
      const asTenant = await app.inject({ method: 'GET', url: '/v1/accounts', headers: admin() });
      expect(asTenant.statusCode).toBe(403);
      expect(asTenant.json().error.message).toContain('admin key');
      expect((await app.inject({ method: 'GET', url: '/v1/admin/tenants/nope', headers: admin() })).statusCode).toBe(404);
    });
  });
});
