import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { tweetPostHandler } from '../dispatcher/handlers.js';
import { createTestEnv, EMULATOR_HOST, silentLog, type TestEnv } from '../test-support.js';
import type { XOps } from './deps.js';

const OAUTH = {
  X_OAUTH_CLIENT_ID: 'test-client-id',
  X_OAUTH_CLIENT_SECRET: 'test-secret',
  X_OAUTH_REDIRECT_URI: 'https://xeno.test/oauth/x/callback',
};

describe.skipIf(!EMULATOR_HOST)('tweet posting (emulator)', () => {
  let env: TestEnv;
  let app: FastifyInstance;
  let tenantId: string;
  let key: string;
  const xops: XOps = {
    identifySession: vi.fn(),
    identifyLoginSession: vi.fn(),
    clientFor: vi.fn(),
    login: { start: vi.fn(), continue: vi.fn() },
  };

  beforeAll(async () => {
    env = createTestEnv({ API_RATE_LIMIT_PER_MINUTE: '1000', ...OAUTH });
    app = await buildServer({ config: env.config, store: env.store, xops, dispatcherStats: () => null, checkDatastore: async () => null });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await env.close();
  });
  beforeEach(async () => {
    await env.clear();
    const tenant = await env.store.tenants.create({ name: 'Acme', plan: 'pro' });
    tenantId = tenant.id;
    key = (await env.store.apiKeys.create({ tenantId, label: 'test', scopes: ['post', 'accounts'] })).key;
  });
  afterEach(() => vi.unstubAllGlobals());
  const auth = (k = key) => ({ authorization: `Bearer ${k}` });

  async function connectedAccount(): Promise<string> {
    const a = await env.store.accounts.create({ tenantId, xUserId: '555', screenName: 'poster' });
    return a.id;
  }

  it('starts the consent flow with a valid X authorize URL and stores the PKCE state', async () => {
    const id = await connectedAccount();
    const res = await app.inject({ method: 'POST', url: '/v1/oauth/x/authorize-url', headers: auth(), payload: { accountId: id } });
    expect(res.statusCode).toBe(200);
    const url = new URL(res.json().url);
    expect(url.origin + url.pathname).toBe('https://x.com/i/oauth2/authorize');
    expect(url.searchParams.get('client_id')).toBe('test-client-id');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const state = url.searchParams.get('state')!;
    // The state is consumable exactly once and carries the account.
    expect(await env.store.oauth.takeState(state)).toMatchObject({ tenantId, accountId: id });
  });

  it('refuses to queue a tweet before the account has authorized posting', async () => {
    const id = await connectedAccount();
    const res = await app.inject({ method: 'POST', url: `/v1/accounts/${id}/tweets`, headers: auth(), payload: { text: 'hello world' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('OAUTH_REQUIRED');
  });

  it('queues a tweet once a token is on file, honouring a schedule', async () => {
    const id = await connectedAccount();
    await env.store.oauth.saveTokens({ tenantId, accountId: id, xUserId: '555', tokens: { accessToken: 'AT', refreshToken: 'RT', expiresAt: Date.now() + 7200_000, scope: 'tweet.write' } });
    const when = Date.now() + 3_600_000;
    const res = await app.inject({ method: 'POST', url: `/v1/accounts/${id}/tweets`, headers: auth(), payload: { text: 'scheduled hi', scheduledAt: when } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ type: 'tweet.post', status: 'pending', availableAt: when });
  });

  it('the handler posts via the official API and refreshes an expired token first', async () => {
    const id = await connectedAccount();
    const account = (await env.store.accounts.getUnscoped(id))!;
    // Expired access token, valid refresh token.
    await env.store.oauth.saveTokens({ tenantId, accountId: id, xUserId: '555', tokens: { accessToken: 'OLD', refreshToken: 'RT', expiresAt: Date.now() - 1000, scope: 'tweet.write' } });

    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input);
      calls.push(u);
      if (u.endsWith('/oauth2/token')) {
        return new Response(JSON.stringify({ access_token: 'NEW', refresh_token: 'RT2', expires_in: 7200, scope: 'tweet.write' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.endsWith('/2/tweets')) {
        expect((init?.headers as Record<string, string>).authorization).toBe('Bearer NEW');
        return new Response(JSON.stringify({ data: { id: '1234567890', text: 'from a job' } }), { status: 201, headers: { 'content-type': 'application/json' } });
      }
      throw new Error('unexpected fetch ' + u);
    });

    const job = await env.store.jobs.enqueue({ tenantId, accountId: id, type: 'tweet.post', payload: { text: 'from a job' } });
    const tenant = (await env.store.tenants.get(tenantId))!;
    const out = await tweetPostHandler({
      store: env.store,
      config: env.config,
      log: silentLog,
      job,
      tenant,
      account,
      client: {} as never,
      firstJobForAccount: true,
    });
    expect(out.kind).toBe('done');
    expect(out.kind === 'done' && out.result).toMatchObject({ tweetId: '1234567890', url: 'https://x.com/poster/status/1234567890' });
    expect(calls.some((c) => c.endsWith('/oauth2/token'))).toBe(true);
    // The rotated token was persisted.
    expect((await env.store.oauth.loadTokens(id))?.accessToken).toBe('NEW');
    expect((await env.store.oauth.loadTokens(id))?.refreshToken).toBe('RT2');
  });

  it('the callback is reachable without an API key (it validates via state)', async () => {
    // No bearer, bad state: a browser-facing HTML error, not a 401.
    const res = await app.inject({ method: 'GET', url: '/oauth/x/callback?code=abc&state=nope' });
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('expired');
  });
});
