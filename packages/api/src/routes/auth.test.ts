import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Dispatcher } from '../dispatcher/dispatcher.js';
import type { JobHandler } from '../dispatcher/handlers.js';
import { buildServer } from '../server.js';
import { FIREBASE_PASSWORD_MARKER, createMemoryCustomerIdentity } from '../security/customer-identity.js';
import type { JobType } from '../store/types.js';
import { createTestEnv, EMULATOR_HOST, type TestEnv } from '../test-support.js';
import type { CustomerGoogleUser } from '../security/google-customer.js';
import type { XOps } from './deps.js';

describe.skipIf(!EMULATOR_HOST)('customer auth and CORS (emulator)', () => {
  let env: TestEnv;
  let app: FastifyInstance;
  const verifyGoogle = vi.fn<(idToken: string) => Promise<CustomerGoogleUser>>();
  const identity = createMemoryCustomerIdentity();
  const xops: XOps = {
    identifySession: vi.fn(),
    identifyLoginSession: vi.fn(),
    clientFor: vi.fn(),
    login: { start: vi.fn(), continue: vi.fn() },
  };

  beforeAll(async () => {
    env = createTestEnv({
      API_RATE_LIMIT_PER_MINUTE: '1000',
      AUTH_RATE_LIMIT_PER_MINUTE: '100',
      GOOGLE_CUSTOMER_CLIENT_ID: 'customer-google-client-id',
      CORS_ORIGINS: 'http://localhost:3000,chrome-extension://abcdefghijklmnopabcdefghijklmnop',
    });
    app = await buildServer({
      config: env.config,
      store: env.store,
      xops,
      dispatcherStats: () => null,
      checkDatastore: async () => null,
      customerGoogleVerifier: { verify: verifyGoogle },
      customerIdentity: identity,
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await env.close();
  });

  beforeEach(async () => {
    await env.clear();
    identity.clear();
    verifyGoogle.mockReset();
  });

  it('registers, normalizes email, blocks duplicates, and returns /v1/me for user vs api_key', async () => {
    const reg = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: ' Amna@Example.com ', password: 'StrongPassword123!', name: 'Amna' },
    });
    expect(reg.statusCode).toBe(201);
    const body = reg.json();
    expect(body.user).toEqual({ id: expect.any(String), email: 'amna@example.com', name: 'Amna' });
    expect(body.tenant).toMatchObject({ name: 'Amna', plan: 'starter', status: 'active' });
    expect(body.expiresIn).toBe(900);
    expect(body.refreshExpiresAt).toBeGreaterThan(Date.now());

    const dup = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'amna@example.com', password: 'StrongPassword123!' },
    });
    expect(dup.statusCode).toBe(409);

    const meJwt = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${body.accessToken}` },
    });
    expect(meJwt.statusCode).toBe(200);
    expect(meJwt.json()).toMatchObject({
      authType: 'user',
      key: null,
      user: { email: 'amna@example.com', name: 'Amna' },
      tenant: { id: body.tenant.id },
    });

    const createdKey = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { authorization: `Bearer ${body.accessToken}` },
      payload: { label: 'dashboard-test', scopes: ['inbox'] },
    });
    expect(createdKey.statusCode).toBe(201);

    const meKey = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${createdKey.json().key}` },
    });
    expect(meKey.statusCode).toBe(200);
    expect(meKey.json()).toMatchObject({
      authType: 'api_key',
      user: null,
      key: { scopes: ['inbox'] },
      tenant: { id: body.tenant.id },
    });

    // Scope escalation guard: limited key cannot mint a broader key.
    const escalated = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { authorization: `Bearer ${createdKey.json().key}` },
      payload: { scopes: ['keys', 'dm'] },
    });
    expect(escalated.statusCode).toBe(403);
  });

  it('logs in with identical error messages for unknown email vs bad password', async () => {
    await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'user@xeno.io', password: 'Password1234!' },
    });

    const badPass = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: 'user@xeno.io', password: 'WrongPassword!' },
    });
    const unknown = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: 'nobody@xeno.io', password: 'WrongPassword!' },
    });
    expect(badPass.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(badPass.json()).toEqual(unknown.json());
  });

  it('blocks Google OAuth pre-hijacking on password accounts and links Google accounts safely by sub', async () => {
    const providers = await app.inject({ method: 'GET', url: '/v1/auth/providers' });
    expect(providers.statusCode).toBe(200);
    expect(providers.json()).toEqual({
      google: { enabled: true, clientId: 'customer-google-client-id' },
    });

    // Pre-hijacking guard: an existing password account must NOT auto-link on Google Sign-In.
    const reg = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'victim@xeno.io', password: 'Password1234!', name: 'Victim' },
    });
    expect(reg.statusCode).toBe(201);

    verifyGoogle.mockResolvedValueOnce({
      sub: 'g-sub-victim',
      email: 'victim@xeno.io',
      name: 'Victim Google',
      expiresAt: Date.now() + 60_000,
    });
    const blockedLink = await app.inject({
      method: 'POST',
      url: '/v1/auth/google',
      payload: { idToken: 'valid-google-token' },
    });
    expect(blockedLink.statusCode).toBe(409);
    expect(blockedLink.json().error.code).toBe('CONFLICT');
    const victimDoc = await env.store.users.get(reg.json().user.id);
    expect(victimDoc?.googleSub).toBeNull();

    // Pure Google sign-up creates a user and allows subsequent sign-ins with matching sub.
    verifyGoogle.mockResolvedValueOnce({
      sub: 'g-sub-1',
      email: 'guser@xeno.io',
      name: 'Google User',
      expiresAt: Date.now() + 60_000,
    });
    const firstGoogle = await app.inject({
      method: 'POST',
      url: '/v1/auth/google',
      payload: { idToken: 'google-token-1' },
    });
    expect(firstGoogle.statusCode).toBe(200);

    verifyGoogle.mockResolvedValueOnce({
      sub: 'g-sub-1',
      email: 'guser@xeno.io',
      name: 'Google User Updated',
      expiresAt: Date.now() + 60_000,
    });
    const repeatGoogle = await app.inject({
      method: 'POST',
      url: '/v1/auth/google',
      payload: { idToken: 'google-token-2' },
    });
    expect(repeatGoogle.statusCode).toBe(200);
    expect(repeatGoogle.json().tenant.id).toBe(firstGoogle.json().tenant.id);
    expect(repeatGoogle.json().user.id).toBe(firstGoogle.json().user.id);

    // Different Google sub for the same email must be rejected.
    verifyGoogle.mockResolvedValueOnce({
      sub: 'g-sub-other',
      email: 'guser@xeno.io',
      name: 'Imposter',
      expiresAt: Date.now() + 60_000,
    });
    const mismatch = await app.inject({
      method: 'POST',
      url: '/v1/auth/google',
      payload: { idToken: 'other-google-token' },
    });
    expect(mismatch.statusCode).toBe(409);
  });

  it('rotates the Firebase refresh token and rejects the previous one', async () => {
    const reg = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'rotate@xeno.io', password: 'Password1234!' },
    });
    const rt1 = reg.json().refreshToken as string;

    const r1 = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: rt1 },
    });
    expect(r1.statusCode).toBe(200);
    const rt2 = r1.json().refreshToken as string;
    expect(rt2).not.toBe(rt1);

    const replay = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: rt1 },
    });
    expect(replay.statusCode).toBe(401);

    const r2 = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: rt2 },
    });
    expect(r2.statusCode).toBe(200);
  });

  it('enforces allSessions logout via tokenVersion on refresh and sensitive endpoints', async () => {
    const reg = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'logout@xeno.io', password: 'Password1234!' },
    });
    const { accessToken, refreshToken } = reg.json();

    // allSessions without valid access token is rejected.
    const unauthLogout = await app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      payload: { allSessions: true },
    });
    expect(unauthLogout.statusCode).toBe(401);

    const allLogout = await app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { allSessions: true },
    });
    expect(allLogout.statusCode).toBe(204);

    // Old access JWT immediately fails /v1/me and /v1/keys because tokenVersion bumped.
    const meAfterLogout = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(meAfterLogout.statusCode).toBe(401);
    expect(meAfterLogout.json().error.code).toBe('UNAUTHENTICATED');

    const createKey = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { label: 'should-fail' },
    });
    expect(createKey.statusCode).toBe(401);

    // Old refresh token is also revoked.
    const refreshAfter = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken },
    });
    expect(refreshAfter.statusCode).toBe(401);
  });

  it('applies CORS allowlist for browser and Chrome extension origins', async () => {
    const allowedPreflight = await app.inject({
      method: 'OPTIONS',
      url: '/v1/auth/login',
      headers: {
        origin: 'http://localhost:3000',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'Authorization, Content-Type',
      },
    });
    expect(allowedPreflight.statusCode).toBe(204);
    expect(allowedPreflight.headers['access-control-allow-origin']).toBe('http://localhost:3000');

    const extRequest = await app.inject({
      method: 'GET',
      url: '/v1/auth/providers',
      headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' },
    });
    expect(extRequest.statusCode).toBe(200);
    expect(extRequest.headers['access-control-allow-origin']).toBe(
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
    );

    const evilRequest = await app.inject({
      method: 'GET',
      url: '/v1/auth/providers',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(evilRequest.statusCode).toBe(200);
    expect(evilRequest.headers['access-control-allow-origin']).toBeUndefined();

    const evilPreflight = await app.inject({
      method: 'OPTIONS',
      url: '/v1/auth/login',
      headers: {
        origin: 'https://evil.example.com',
        'access-control-request-method': 'POST',
      },
    });
    expect(evilPreflight.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('rate-limits repeated login attempts per IP/email', async () => {
    const strictEnv = createTestEnv({ AUTH_RATE_LIMIT_PER_MINUTE: '2' });
    const strictApp = await buildServer({
      config: strictEnv.config,
      store: strictEnv.store,
      xops,
      dispatcherStats: () => null,
      checkDatastore: async () => null,
      customerIdentity: createMemoryCustomerIdentity(),
    });
    await strictApp.ready();
    try {
      for (let i = 0; i < 2; i += 1) {
        const res = await strictApp.inject({
          method: 'POST',
          url: '/v1/auth/login',
          payload: { email: 'rate@xeno.io', password: 'WrongPassword1!' },
        });
        expect(res.statusCode).toBe(401);
      }
      const limited = await strictApp.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { email: 'rate@xeno.io', password: 'WrongPassword1!' },
      });
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['retry-after']).toBeDefined();
    } finally {
      await strictApp.close();
      await strictEnv.close();
    }
  });

  it('enforces cross-tenant isolation, token confusion guard, and omits escalation on default scopes', async () => {
    const userA = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'alice@xeno.io', password: 'Password1234!' },
    });
    const userB = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'bob@xeno.io', password: 'Password1234!' },
    });
    expect(userA.statusCode).toBe(201);
    expect(userB.statusCode).toBe(201);

    // Alice creates a limited key with ['keys', 'inbox'] only.
    const limitedKeyRes = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { authorization: `Bearer ${userA.json().accessToken}` },
      payload: { label: 'alice-limited', scopes: ['keys', 'inbox'] },
    });
    expect(limitedKeyRes.statusCode).toBe(201);
    const limitedKey = limitedKeyRes.json().key as string;
    const limitedKeyId = limitedKeyRes.json().record.id as string;

    // Defaulting scopes from a limited API key must inherit only ['keys', 'inbox'], not ALL_SCOPES.
    const subKeyRes = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { authorization: `Bearer ${limitedKey}` },
      payload: { label: 'sub-key' },
    });
    expect(subKeyRes.statusCode).toBe(201);
    expect(subKeyRes.json().record.scopes).toEqual(['keys', 'inbox']);

    // Bob cannot see or revoke Alice's key.
    const bobKeys = await app.inject({
      method: 'GET',
      url: '/v1/keys',
      headers: { authorization: `Bearer ${userB.json().accessToken}` },
    });
    expect(bobKeys.statusCode).toBe(200);
    expect(bobKeys.json().keys).toEqual([]);

    const bobDeleteAlice = await app.inject({
      method: 'DELETE',
      url: `/v1/keys/${limitedKeyId}`,
      headers: { authorization: `Bearer ${userB.json().accessToken}` },
    });
    expect(bobDeleteAlice.statusCode).toBe(404);

    // Sending an opaque refreshToken as Bearer access token or a wrong-type JWT must fail 401.
    const refreshAsBearer = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${userA.json().refreshToken}` },
    });
    expect(refreshAsBearer.statusCode).toBe(401);

    const { SignJWT } = await import('jose');
    const wrongTypeJwt = await new SignJWT({
      tid: userA.json().tenant.id,
      tv: 1,
      type: 'password_reset',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userA.json().user.id)
      .setIssuer('xeno-api')
      .setAudience('xeno-dashboard')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(env.config.jwtSecret));

    const wrongTypeRes = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: `Bearer ${wrongTypeJwt}` },
    });
    expect(wrongTypeRes.statusCode).toBe(401);
  });

  it('handles Google-only password login safely, unconfigured 503, and OpenAPI schema generation', async () => {
    // Google-only user attempting password login gets standard 401 (no crash on null passwordHash).
    verifyGoogle.mockResolvedValueOnce({
      sub: 'g-only-sub',
      email: 'gonly@xeno.io',
      name: 'Google Only',
      expiresAt: Date.now() + 60_000,
    });
    const gReg = await app.inject({
      method: 'POST',
      url: '/v1/auth/google',
      payload: { idToken: 'google-only-token' },
    });
    expect(gReg.statusCode).toBe(200);

    const passTry = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: 'gonly@xeno.io', password: 'SomePassword123!' },
    });
    expect(passTry.statusCode).toBe(401);
    expect(passTry.json()).toEqual({
      error: { code: 'UNAUTHENTICATED', message: 'Invalid email or password' },
    });

    // Disabled Google user cannot log in or refresh, and lastLoginAt is preserved.
    const beforeDisabledGoogle = await env.store.users.get(gReg.json().user.id);
    await env.db.collection('users').doc(gReg.json().user.id).update({ status: 'disabled' });
    verifyGoogle.mockResolvedValueOnce({
      sub: 'g-only-sub',
      email: 'gonly@xeno.io',
      name: 'Google Only',
      expiresAt: Date.now() + 60_000,
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/auth/google',
          payload: { idToken: 'google-only-token-2' },
        })
      ).statusCode,
    ).toBe(403);
    const afterDisabledGoogle = await env.store.users.get(gReg.json().user.id);
    expect(afterDisabledGoogle?.lastLoginAt).toBe(beforeDisabledGoogle?.lastLoginAt);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/auth/refresh',
          payload: { refreshToken: gReg.json().refreshToken },
        })
      ).statusCode,
    ).toBe(401);

    // OpenAPI document includes all new auth routes and updated /v1/me schema.
    const openapi = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(openapi.statusCode).toBe(200);
    const spec = openapi.json();
    expect(spec.paths['/v1/auth/register']).toBeDefined();
    expect(spec.paths['/v1/auth/login']).toBeDefined();
    expect(spec.paths['/v1/auth/google']).toBeDefined();
    expect(spec.paths['/v1/auth/refresh']).toBeDefined();
    expect(spec.paths['/v1/auth/logout']).toBeDefined();
    expect(spec.paths['/v1/auth/providers']).toBeDefined();

    // Unconfigured Google server returns enabled: false and 503 on /v1/auth/google.
    const noGoogleEnv = createTestEnv({ GOOGLE_CUSTOMER_CLIENT_ID: '', GOOGLE_OAUTH_CLIENT_ID: '' });
    const noGoogleApp = await buildServer({
      config: noGoogleEnv.config,
      store: noGoogleEnv.store,
      xops,
      dispatcherStats: () => null,
      checkDatastore: async () => null,
    });
    await noGoogleApp.ready();
    try {
      const p = await noGoogleApp.inject({ method: 'GET', url: '/v1/auth/providers' });
      expect(p.statusCode).toBe(200);
      expect(p.json()).toEqual({ google: { enabled: false, clientId: null } });

      const g = await noGoogleApp.inject({
        method: 'POST',
        url: '/v1/auth/google',
        payload: { idToken: 'some-id-token-12345' },
      });
      expect(g.statusCode).toBe(503);
    } finally {
      await noGoogleApp.close();
      await noGoogleEnv.close();
    }
  });

  it('allows single-session logout with expired Bearer, blocks suspended tenant key creation, and preserves disabled lastLoginAt', async () => {
    const reg = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'review@xeno.io', password: 'Password1234!' },
    });
    expect(reg.statusCode).toBe(201);
    const { accessToken, refreshToken, user, tenant } = reg.json();

    // Suspended tenant blocks sensitive /v1/keys even with a valid customer JWT.
    await env.store.tenants.setStatus(tenant.id, 'suspended');
    const suspendedKeyAttempt = await app.inject({
      method: 'POST',
      url: '/v1/keys',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { label: 'blocked-suspended' },
    });
    expect(suspendedKeyAttempt.statusCode).toBe(403);
    await env.store.tenants.setStatus(tenant.id, 'active');

    // Single-session logout with an expired/invalid Bearer header still revokes refreshToken.
    const expiredLogout = await app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { authorization: 'Bearer expired.invalid.jwt' },
      payload: { refreshToken },
    });
    expect(expiredLogout.statusCode).toBe(204);

    const refreshAfterLogout = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken },
    });
    expect(refreshAfterLogout.statusCode).toBe(401);

    // allSessions: true with expired/invalid Bearer must still fail 401.
    const allSessionsExpired = await app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { authorization: 'Bearer expired.invalid.jwt' },
      payload: { allSessions: true },
    });
    expect(allSessionsExpired.statusCode).toBe(401);

    // Disabled password user attempting Google sign-in gets 409 CONFLICT without auto-link or lastLoginAt change.
    const beforeDoc = await env.store.users.get(user.id);
    await env.db.collection('users').doc(user.id).update({ status: 'disabled' });
    verifyGoogle.mockResolvedValueOnce({
      sub: 'g-review-sub',
      email: 'review@xeno.io',
      name: 'Review User',
      expiresAt: Date.now() + 60_000,
    });
    const disabledGoogle = await app.inject({
      method: 'POST',
      url: '/v1/auth/google',
      payload: { idToken: 'disabled-google-token' },
    });
    expect(disabledGoogle.statusCode).toBe(409);
    const afterDoc = await env.store.users.get(user.id);
    expect(afterDoc?.lastLoginAt).toBe(beforeDoc?.lastLoginAt);
    expect(afterDoc?.googleSub).toBeNull();
  });

  it('keeps passwords in Firebase Auth, blocks suspended tenants on google/refresh, and purges expired refresh tokens', async () => {
    const reg = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'rehash@xeno.io', password: 'Password1234!' },
    });
    expect(reg.statusCode).toBe(201);
    const userId = reg.json().user.id as string;
    const registered = await env.store.users.get(userId);
    expect(registered?.passwordHash).toBe(FIREBASE_PASSWORD_MARKER);
    expect(registered?.firebaseUid).toBeTruthy();

    const loginRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: 'rehash@xeno.io', password: 'Password1234!' },
    });
    expect(loginRes.statusCode).toBe(200);
    const afterLogin = await env.store.users.get(userId);
    expect(afterLogin?.passwordHash).toBe(FIREBASE_PASSWORD_MARKER);

    // Suspended tenant blocks both /v1/auth/google (403) and /v1/auth/refresh (401).
    verifyGoogle.mockResolvedValueOnce({
      sub: 'g-suspended-sub',
      email: 'gsuspended@xeno.io',
      name: 'Google Suspended',
      expiresAt: Date.now() + 60_000,
    });
    const gUser = await app.inject({
      method: 'POST',
      url: '/v1/auth/google',
      payload: { idToken: 'google-suspended-init' },
    });
    expect(gUser.statusCode).toBe(200);
    const gTenantId = gUser.json().tenant.id as string;
    const gRefresh = gUser.json().refreshToken as string;

    await env.store.tenants.setStatus(gTenantId, 'suspended');
    verifyGoogle.mockResolvedValueOnce({
      sub: 'g-suspended-sub',
      email: 'gsuspended@xeno.io',
      name: 'Google Suspended',
      expiresAt: Date.now() + 60_000,
    });
    const suspendedGoogle = await app.inject({
      method: 'POST',
      url: '/v1/auth/google',
      payload: { idToken: 'google-suspended-blocked' },
    });
    expect(suspendedGoogle.statusCode).toBe(403);

    const suspendedRefresh = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: gRefresh },
    });
    expect(suspendedRefresh.statusCode).toBe(401);

    // RefreshTokenRepo.purgeExpired (invoked by Dispatcher.maintenance) removes expired tokens while keeping active ones.
    const { hashRefreshToken } = await import('../store/refresh-tokens.js');
    const expiredIssued = await env.store.refreshTokens.issue({
      userId,
      tenantId: reg.json().tenant.id as string,
      tokenVersion: 1,
      ttlDays: 30,
    });
    const activeIssued = await env.store.refreshTokens.issue({
      userId,
      tenantId: reg.json().tenant.id as string,
      tokenVersion: 1,
      ttlDays: 30,
    });
    await env.db
      .collection('refreshTokens')
      .doc(hashRefreshToken(expiredIssued.token))
      .update({ expiresAt: Date.now() - 10_000 });

    const dispatcher = new Dispatcher({
      store: env.store,
      config: env.config,
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      handlers: {} as Record<JobType, JobHandler>,
      clientFactory: async () => {
        throw new Error('unused');
      },
    });
    await dispatcher.maintenance();

    const expiredAfter = await env.db
      .collection('refreshTokens')
      .doc(hashRefreshToken(expiredIssued.token))
      .get();
    const activeAfter = await env.db
      .collection('refreshTokens')
      .doc(hashRefreshToken(activeIssued.token))
      .get();
    expect(expiredAfter.exists).toBe(false);
    expect(activeAfter.exists).toBe(true);
    expect(await env.store.refreshTokens.purgeExpired()).toBe(0);

    // Disabled password user cannot rotate refresh tokens on /v1/auth/refresh.
    await env.db.collection('users').doc(userId).update({ status: 'disabled' });
    const disabledRefresh = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: loginRes.json().refreshToken },
    });
    expect(disabledRefresh.statusCode).toBe(401);
  });
});
