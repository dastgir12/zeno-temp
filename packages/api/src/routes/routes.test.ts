import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { XClientError } from '@xeno/x-client';
import { buildServer } from '../server.js';
import { createTestEnv, EMULATOR_HOST, fakeClient, type TestEnv } from '../test-support.js';
import type { XOps } from './deps.js';

describe.skipIf(!EMULATOR_HOST)('routes (emulator)', () => {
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
    env = createTestEnv({ API_RATE_LIMIT_PER_MINUTE: '1000' });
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
    vi.mocked(xops.identifySession).mockReset();
    vi.mocked(xops.clientFor).mockReset();
    const tenant = await env.store.tenants.create({ name: 'Acme', plan: 'pro' });
    tenantId = tenant.id;
    key = (await env.store.apiKeys.create({ tenantId, label: 'test' })).key;
  });

  const auth = (k = key) => ({ authorization: `Bearer ${k}` });

  async function connectAccount(): Promise<string> {
    vi.mocked(xops.identifySession).mockResolvedValueOnce({
      xUserId: '42',
      screenName: 'fortytwo',
      displayName: 'Forty Two',
      canDm: true,
      cookies: { authToken: 'a'.repeat(20), ct0: 'c'.repeat(20), twid: 'u%3D42' },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/accounts',
      headers: auth(),
      payload: { cookies: { authToken: 'a'.repeat(20), ct0: 'c'.repeat(20), twid: 'u%3D42' } },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  describe('auth', () => {
    it('rejects missing, malformed and revoked keys', async () => {
      expect((await app.inject({ method: 'GET', url: '/v1/me' })).statusCode).toBe(401);
      expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
      const created = await env.store.apiKeys.create({ tenantId });
      await env.store.apiKeys.revoke(tenantId, created.record.id);
      const res = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(created.key) });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: { code: 'UNAUTHENTICATED', message: 'Invalid or revoked API key' } });
    });

    it('enforces scopes', async () => {
      const limited = (await env.store.apiKeys.create({ tenantId, scopes: ['inbox'] })).key;
      const res = await app.inject({ method: 'GET', url: '/v1/keys', headers: auth(limited) });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    });

    it('answers /v1/me and manages keys', async () => {
      const me = await app.inject({ method: 'GET', url: '/v1/me', headers: auth() });
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({ tenant: { id: tenantId, plan: 'pro' }, accounts: 0 });

      const created = await app.inject({ method: 'POST', url: '/v1/keys', headers: auth(), payload: { label: 'second', scopes: ['dm'] } });
      expect(created.statusCode).toBe(201);
      expect(created.json().key).toMatch(/^xeno_live_/);
      const list = await app.inject({ method: 'GET', url: '/v1/keys', headers: auth() });
      expect(list.json().keys).toHaveLength(2);
      const del = await app.inject({ method: 'DELETE', url: `/v1/keys/${created.json().record.id}`, headers: auth() });
      expect(del.statusCode).toBe(204);
      expect((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(created.json().key) })).statusCode).toBe(401);
    });
  });

  describe('accounts', () => {
    it('connects an account from cookies, stores the session encrypted and lists it', async () => {
      const id = await connectAccount();
      expect(await env.store.sessions.load(id)).toEqual({ authToken: 'a'.repeat(20), ct0: 'c'.repeat(20), twid: 'u%3D42' });
      const list = await app.inject({ method: 'GET', url: '/v1/accounts', headers: auth() });
      expect(list.json().accounts).toEqual([
        expect.objectContaining({ id, screenName: 'fortytwo', status: 'active', limits: { dmPerDay: 40, followPerDay: 30 } }),
      ]);
    });

    it('reports session health per account and rolls it up for the fleet', async () => {
      const id = await connectAccount();
      // Freshly connected: healthy, nothing to do.
      const fresh = await app.inject({ method: 'GET', url: `/v1/accounts/${id}`, headers: auth() });
      expect(fresh.json().health).toMatchObject({ state: 'healthy', action: null });

      // Once a job classified the session as expired, health says reconnect and why.
      await env.store.accounts.setStatus(id, 'session_expired', 'X session expired or unauthorized');
      const expired = await app.inject({ method: 'GET', url: `/v1/accounts/${id}`, headers: auth() });
      expect(expired.json().health).toMatchObject({ state: 'needs_reauth', detail: 'X session expired or unauthorized' });
      expect(expired.json().health.action).toMatch(/reconnect/i);

      // The list and /v1/me both roll the states up.
      const list = await app.inject({ method: 'GET', url: '/v1/accounts', headers: auth() });
      expect(list.json().summary).toMatchObject({ total: 1, needsReauth: 1, healthy: 0 });
      const me = await app.inject({ method: 'GET', url: '/v1/me', headers: auth() });
      expect(me.json().accountsHealth).toMatchObject({ total: 1, needsReauth: 1 });

      // Recovery: markVerified (used by /verify and reconnect) restores it to healthy.
      await env.store.accounts.markVerified(id);
      const recovered = await app.inject({ method: 'GET', url: `/v1/accounts/${id}`, headers: auth() });
      expect(recovered.json().health.state).toBe('healthy');
      expect(recovered.json().lastError).toBeNull();

      // touchVerified (the worker's success refresh) clears a transient error on an active account.
      await env.store.accounts.setStatus(id, 'active', 'a transient blip');
      await env.store.accounts.touchVerified(id);
      const touched = await app.inject({ method: 'GET', url: `/v1/accounts/${id}`, headers: auth() });
      expect(touched.json().health.state).toBe('healthy');
      expect(touched.json().lastError).toBeNull();
    });

    it('re-syncs a fresh session into an existing account when the X user matches', async () => {
      const id = await connectAccount();
      vi.mocked(xops.identifySession).mockResolvedValueOnce({
        xUserId: '42',
        screenName: 'fortytwo',
        displayName: 'Forty Two',
        canDm: true,
        cookies: { authToken: 'b'.repeat(20), ct0: 'd'.repeat(20), twid: 'u%3D42' },
      });
      const res = await app.inject({
        method: 'PUT',
        url: `/v1/accounts/${id}/session`,
        headers: auth(),
        payload: { cookies: { authToken: 'b'.repeat(20), ct0: 'd'.repeat(20), twid: 'u%3D42' } },
      });
      expect(res.statusCode).toBe(200);
      expect(await env.store.sessions.load(id)).toEqual({ authToken: 'b'.repeat(20), ct0: 'd'.repeat(20), twid: 'u%3D42' });
    });

    it('refuses a re-sync whose cookies belong to a different X user', async () => {
      const id = await connectAccount();
      vi.mocked(xops.identifySession).mockResolvedValueOnce({
        xUserId: '99',
        screenName: 'someoneelse',
        displayName: 'Someone Else',
        canDm: true,
        cookies: { authToken: 'b'.repeat(20), ct0: 'd'.repeat(20), twid: 'u%3D99' },
      });
      const res = await app.inject({
        method: 'PUT',
        url: `/v1/accounts/${id}/session`,
        headers: auth(),
        payload: { cookies: { authToken: 'b'.repeat(20), ct0: 'd'.repeat(20), twid: 'u%3D99' } },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('ACCOUNT_MISMATCH');
      // The original session is untouched.
      expect(await env.store.sessions.load(id)).toEqual({ authToken: 'a'.repeat(20), ct0: 'c'.repeat(20), twid: 'u%3D42' });
    });

    it('surfaces X errors from cookie verification with the right status', async () => {
      vi.mocked(xops.identifySession).mockRejectedValueOnce(new XClientError('expired', 'SESSION_EXPIRED'));
      const res = await app.inject({
        method: 'POST',
        url: '/v1/accounts',
        headers: auth(),
        payload: { cookies: { authToken: 'a'.repeat(20), ct0: 'c'.repeat(20), twid: 'u%3D42' } },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('X_SESSION_EXPIRED');
    });

    it('validates input', async () => {
      const res = await app.inject({ method: 'POST', url: '/v1/accounts', headers: auth(), payload: { cookies: { authToken: 'x' } } });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION');
    });

    it('scopes accounts to the tenant and deletes with the session', async () => {
      const id = await connectAccount();
      const other = await env.store.tenants.create({ name: 'Other' });
      const otherKey = (await env.store.apiKeys.create({ tenantId: other.id })).key;
      expect((await app.inject({ method: 'GET', url: `/v1/accounts/${id}`, headers: auth(otherKey) })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url: `/v1/accounts/${id}`, headers: auth(otherKey) })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url: `/v1/accounts/${id}`, headers: auth() })).statusCode).toBe(204);
      expect(await env.store.sessions.load(id)).toBeNull();
    });

    it('takes the raw Cookie header or a Cookie-Editor export and picks the session out itself', async () => {
      const A = 'a'.repeat(40);
      const C = 'c'.repeat(64);
      const identified = (id: string) => ({
        xUserId: id,
        screenName: `u${id}`,
        displayName: `u${id}`,
        canDm: true,
        cookies: { authToken: A, ct0: C, twid: `u%3D${id}` },
      });

      vi.mocked(xops.identifySession).mockResolvedValueOnce(identified('91'));
      const header = await app.inject({
        method: 'POST',
        url: '/v1/accounts',
        headers: auth(),
        payload: { cookies: `Cookie: guest_id=v1%3A1; auth_token=${A}; ct0=${C}; twid=u%3D91; cf_clearance=x; lang=en` },
      });
      expect(header.statusCode).toBe(201);
      const seen = vi.mocked(xops.identifySession).mock.calls.at(-1)?.[1];
      expect(seen).toMatchObject({ authToken: A, ct0: C, twid: 'u%3D91' });
      expect(seen?.jar?.map((c) => c.name)).toEqual(['guest_id', 'auth_token', 'ct0', 'twid', 'cf_clearance', 'lang']);

      vi.mocked(xops.identifySession).mockResolvedValueOnce(identified('92'));
      const exported = await app.inject({
        method: 'POST',
        url: '/v1/accounts',
        headers: auth(),
        payload: {
          cookies: [
            { name: 'auth_token', value: A, domain: '.x.com' },
            { name: 'ct0', value: C, domain: '.x.com' },
            { name: 'twid', value: 'u%3D92', domain: '.x.com' },
            { name: 'other', value: 'z', domain: '.google.com' },
          ],
        },
      });
      expect(exported.statusCode).toBe(201);
      expect(vi.mocked(xops.identifySession).mock.calls.at(-1)?.[1].jar?.map((c) => c.name)).toEqual(['auth_token', 'ct0', 'twid']);

      const missing = await app.inject({ method: 'POST', url: '/v1/accounts', headers: auth(), payload: { cookies: `ct0=${C}; lang=en; guest_id=1` } });
      expect(missing.statusCode).toBe(400);
      expect(missing.json().error.message).toMatch(/Missing auth_token, twid/);
    });

    it('accepts a country on import, updates it with PATCH, and rejects junk', async () => {
      vi.mocked(xops.identifySession).mockResolvedValueOnce({
        xUserId: '43',
        screenName: 'fortythree',
        displayName: 'Forty Three',
        canDm: true,
        cookies: { authToken: 'a'.repeat(20), ct0: 'c'.repeat(20), twid: 'u%3D43' },
      });
      const created = await app.inject({
        method: 'POST',
        url: '/v1/accounts',
        headers: auth(),
        payload: { cookies: { authToken: 'a'.repeat(20), ct0: 'c'.repeat(20), twid: 'u%3D43' }, country: 'au' },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().country).toBe('AU');
      const id = created.json().id as string;

      const patched = await app.inject({ method: 'PATCH', url: `/v1/accounts/${id}`, headers: auth(), payload: { country: 'US', dmPerDay: 3 } });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({ country: 'US', limits: { dmPerDay: 3 } });

      const cleared = await app.inject({ method: 'PATCH', url: `/v1/accounts/${id}`, headers: auth(), payload: { country: null, dmPerDay: null } });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json()).toMatchObject({ country: null, limits: { dmPerDay: 40 } });

      expect((await app.inject({ method: 'PATCH', url: `/v1/accounts/${id}`, headers: auth(), payload: { country: 'Australia' } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'PATCH', url: `/v1/accounts/${id}`, headers: auth(), payload: {} })).statusCode).toBe(400);
    });

    it('gives every account its own send window in its own time zone', async () => {
      const id = await connectAccount();
      // No country, nothing set: UTC and the service default.
      const bare = (await app.inject({ method: 'GET', url: `/v1/accounts/${id}`, headers: auth() })).json();
      expect(bare).toMatchObject({ timezone: 'UTC', timezoneSource: 'default', sendWindowSource: 'default', sendWindow: { start: '00:00', end: '00:00' } });

      // A country brings its main zone.
      const au = (await app.inject({ method: 'PATCH', url: `/v1/accounts/${id}`, headers: auth(), payload: { country: 'AU' } })).json();
      expect(au).toMatchObject({ timezone: 'Australia/Sydney', timezoneSource: 'country' });

      // An explicit zone and window win.
      const set = await app.inject({
        method: 'PATCH',
        url: `/v1/accounts/${id}`,
        headers: auth(),
        payload: { timezone: 'Australia/Perth', sendWindow: { start: '09:00', end: '17:30' } },
      });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({
        timezone: 'Australia/Perth',
        timezoneSource: 'account',
        sendWindow: { start: '09:00', end: '17:30' },
        sendWindowSource: 'account',
      });

      // Clearing them falls back again.
      const cleared = (await app.inject({ method: 'PATCH', url: `/v1/accounts/${id}`, headers: auth(), payload: { timezone: null, sendWindow: null } })).json();
      expect(cleared).toMatchObject({ timezone: 'Australia/Sydney', timezoneSource: 'country', sendWindowSource: 'default' });

      // Junk is named.
      const badZone = await app.inject({ method: 'PATCH', url: `/v1/accounts/${id}`, headers: auth(), payload: { timezone: 'Mars/Olympus' } });
      expect(badZone.statusCode).toBe(400);
      expect(badZone.json().error.message).toMatch(/Unknown time zone/);
      expect((await app.inject({ method: 'PATCH', url: `/v1/accounts/${id}`, headers: auth(), payload: { sendWindow: { start: '9am', end: '17:00' } } })).statusCode).toBe(400);
    });

    it('verify flips the account to session_expired when X rejects the cookies', async () => {
      const id = await connectAccount();
      vi.mocked(xops.identifySession).mockRejectedValueOnce(new XClientError('expired', 'SESSION_EXPIRED'));
      const res = await app.inject({ method: 'POST', url: `/v1/accounts/${id}/verify`, headers: auth() });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: 'session_expired', lastError: 'expired' });
    });

    it('looks up a user through the account and counts it', async () => {
      const id = await connectAccount();
      vi.mocked(xops.clientFor).mockResolvedValueOnce({
        client: fakeClient({ lookupUserByScreenName: async () => ({ userId: '9', screenName: 'nine', canDm: true, followerCount: 3 }) }),
        account: (await env.store.accounts.getUnscoped(id))!,
        proxyId: 'p',
      });
      const res = await app.inject({ method: 'GET', url: `/v1/accounts/${id}/users/nine`, headers: auth() });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ userId: '9', canDm: true, followerCount: 3, bio: null });
      expect((await env.store.usage.get(id))?.lookup).toBe(1);
    });
  });

  describe('jobs', () => {
    it('queues a DM as a manual-priority job and exposes it', async () => {
      const id = await connectAccount();
      const res = await app.inject({
        method: 'POST',
        url: `/v1/accounts/${id}/dms`,
        headers: auth(),
        payload: { recipient: '@someone', text: 'hello there' },
      });
      expect(res.statusCode).toBe(202);
      const job = res.json();
      expect(job).toMatchObject({ type: 'dm.send', status: 'pending', priority: 100, accountId: id, attempts: 0 });

      const fetched = await app.inject({ method: 'GET', url: `/v1/jobs/${job.id}`, headers: auth() });
      expect(fetched.json()).toEqual(job);
      const list = await app.inject({ method: 'GET', url: `/v1/jobs?accountId=${id}`, headers: auth() });
      expect(list.json().jobs).toHaveLength(1);
      expect((await env.store.jobs.getUnscoped(job.id))?.payload).toEqual({ recipient: '@someone', text: 'hello there' });
    });

    it('refuses jobs for inactive accounts and cancels pending ones', async () => {
      const id = await connectAccount();
      const queued = await app.inject({ method: 'POST', url: `/v1/accounts/${id}/follows`, headers: auth(), payload: { target: 'x' } });
      expect(queued.statusCode).toBe(202);
      expect((await app.inject({ method: 'DELETE', url: `/v1/jobs/${queued.json().id}`, headers: auth() })).statusCode).toBe(204);
      expect((await app.inject({ method: 'GET', url: `/v1/jobs/${queued.json().id}`, headers: auth() })).json().status).toBe('failed');

      await env.store.accounts.setStatus(id, 'session_expired');
      const refused = await app.inject({ method: 'POST', url: `/v1/accounts/${id}/dms`, headers: auth(), payload: { recipient: 'a', text: 'b' } });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.code).toBe('ACCOUNT_NOT_ACTIVE');
    });

    it('queues a scrape and pages its leads', async () => {
      const id = await connectAccount();
      const res = await app.inject({
        method: 'POST',
        url: `/v1/accounts/${id}/scrapes`,
        headers: auth(),
        payload: { kind: 'followers', target: 'someone', maxLeads: 300 },
      });
      expect(res.statusCode).toBe(202);
      expect(res.json().type).toBe('scrape.followers');
      const jobId = res.json().id as string;
      await env.store.leads.addMany({
        tenantId,
        scrapeJobId: jobId,
        leads: ['1', '2', '3'].map((x) => ({ xUserId: x, username: `u${x}`, displayName: x, followerCount: 0, followingCount: 0, isVerified: false })),
      });
      const first = await app.inject({ method: 'GET', url: `/v1/scrapes/${jobId}/leads?limit=2`, headers: auth() });
      expect(first.statusCode).toBe(200);
      expect(first.json().leads).toHaveLength(2);
      expect(first.json().nextCursor).not.toBeNull();
      const second = await app.inject({ method: 'GET', url: `/v1/scrapes/${jobId}/leads?limit=2&after=${first.json().nextCursor}`, headers: auth() });
      expect(second.json().leads).toHaveLength(1);
      expect(second.json().nextCursor).toBeNull();
    });
  });

  describe('inbox', () => {
    it('reads the inbox through the account client', async () => {
      const id = await connectAccount();
      vi.mocked(xops.clientFor).mockResolvedValueOnce({
        client: fakeClient({
          getInboxConversations: async () => ({
            conversations: [
              {
                conversationId: '42-9',
                participantIds: ['42', '9'],
                participants: [{ userId: '9', screenName: 'nine' }],
                unreadCount: 1,
                isUnread: true,
                inboxMessages: [],
                messagesSinceReadEvent: [],
                requiresConversationFetch: false,
              },
            ],
            hasNextPage: false,
          }),
        }),
        account: (await env.store.accounts.getUnscoped(id))!,
        proxyId: 'p',
      });
      const res = await app.inject({ method: 'GET', url: `/v1/accounts/${id}/inbox?unreadOnly=true`, headers: auth() });
      expect(res.statusCode).toBe(200);
      expect(res.json().conversations).toEqual([
        expect.objectContaining({ conversationId: '42-9', isGroup: false, participants: [{ userId: '9', screenName: 'nine', name: null }] }),
      ]);
    });
  });

  describe('thread', () => {
    it("asks X for the conversation by its hyphenated id, including a conversation with yourself", async () => {
      const id = await connectAccount(); // xUserId 42
      const asked: string[] = [];
      const client = fakeClient({
        getSenderUserId: () => '42',
        getConversationMessages: async (args: { conversationId: string }) => {
          asked.push(args.conversationId);
          return { conversationId: args.conversationId, messages: [], nextCursor: null, hasMore: false };
        },
      });
      const account = (await env.store.accounts.getUnscoped(id))!;
      vi.mocked(xops.clientFor).mockResolvedValue({ client, account, proxyId: 'p' });

      const self = await app.inject({ method: 'GET', url: `/v1/accounts/${id}/conversations/42`, headers: auth() });
      expect(self.statusCode).toBe(200);
      expect(self.json().conversationId).toBe('42-42');

      const other = await app.inject({ method: 'GET', url: `/v1/accounts/${id}/conversations/7`, headers: auth() });
      expect(other.statusCode).toBe(200);
      const bigger = await app.inject({ method: 'GET', url: `/v1/accounts/${id}/conversations/1000`, headers: auth() });
      expect(bigger.statusCode).toBe(200);
      // Smaller id first, hyphen separated: the form X itself uses.
      expect(asked).toEqual(['42-42', '7-42', '42-1000']);
      vi.mocked(xops.clientFor).mockReset();
    });
  });

  it('publishes every /v1 route in the OpenAPI document with bearer security', async () => {
    const res = await app.inject({ method: 'GET', url: '/openapi.json' });
    const doc = res.json();
    const paths = Object.keys(doc.paths).filter((p) => p.startsWith('/v1/'));
    expect(paths).toEqual(
      expect.arrayContaining([
        '/v1/me',
        '/v1/keys',
        '/v1/accounts',
        '/v1/accounts/{id}/dms',
        '/v1/accounts/{id}/scrapes',
        '/v1/jobs/{id}',
        '/v1/scrapes/{id}/leads',
        '/v1/accounts/{id}/inbox',
        '/v1/accounts/{id}/media',
      ]),
    );
    expect(doc.paths['/v1/me'].get.security).toEqual([{ bearerAuth: [] }]);
  });
});
