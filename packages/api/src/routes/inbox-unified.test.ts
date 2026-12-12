import type { FastifyInstance } from 'fastify';
import { FieldValue } from 'firebase-admin/firestore';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { optOutHooks, OPT_OUT_LINE, recordOptOut, type OptOutEvent } from '../compliance/opt-out.js';
import { Dispatcher } from '../dispatcher/dispatcher.js';
import { defaultHandlers, sendDmHandler } from '../dispatcher/handlers.js';
import { ingestCookieInboxConversations, ingestOfficialDmEvents, syncAccountInbox } from '../inbox/sync.js';
import { buildServer } from '../server.js';
import { consumeOfficialDmReadBudget } from '../x/official-rate-limit.js';
import { createTestEnv, EMULATOR_HOST, fakeClient, silentLog, type TestEnv } from '../test-support.js';
import type { XOps } from './deps.js';

const OAUTH = {
  X_OAUTH_CLIENT_ID: 'test-client-id',
  X_OAUTH_CLIENT_SECRET: 'test-secret',
  X_OAUTH_REDIRECT_URI: 'https://xeno.test/oauth/x/callback',
};

describe.skipIf(!EMULATOR_HOST)('Unified cross-account inbox & live reply (emulator)', () => {
  let env: TestEnv;
  let app: FastifyInstance;
  let tenantAId: string;
  let tenantBId: string;
  let keyA: string;
  let keyB: string;

  const mockGetInbox = vi.fn();
  const mockLookupUser = vi.fn();
  const mockSendDM = vi.fn();
  const mockWarmup = vi.fn();

  const xops: XOps = {
    identifySession: vi.fn(),
    identifyLoginSession: vi.fn(),
    clientFor: vi.fn(async (store, accountId) => {
      const acct = (await store.accounts.getUnscoped(accountId))!;
      return {
        client: fakeClient({
          getSenderUserId: () => acct.xUserId,
          getInboxConversations: mockGetInbox,
          lookupUserByScreenName: mockLookupUser,
          sendDM: mockSendDM,
          performSessionWarmup: mockWarmup,
        }),
        account: acct,
        proxyId: 'proxy-1',
      };
    }),
    login: { start: vi.fn(), continue: vi.fn() },
  };

  beforeAll(async () => {
    env = createTestEnv({ API_RATE_LIMIT_PER_MINUTE: '1000', ...OAUTH });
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
    mockGetInbox.mockReset();
    mockLookupUser.mockReset();
    mockSendDM.mockReset();
    mockWarmup.mockReset();
    mockWarmup.mockResolvedValue(undefined);
    mockLookupUser.mockImplementation(async (screenName: string) => ({
      userId: '70001',
      screenName,
      canDm: true,
    }));
    mockSendDM.mockResolvedValue({ conversationId: '70001-101', messageId: 'cookie-sent-1' });

    const tenantA = await env.store.tenants.create({ name: 'Tenant A', plan: 'pro' });
    const tenantB = await env.store.tenants.create({ name: 'Tenant B', plan: 'pro' });
    tenantAId = tenantA.id;
    tenantBId = tenantB.id;
    keyA = (
      await env.store.apiKeys.create({
        tenantId: tenantAId,
        label: 'key-a',
        scopes: ['accounts', 'inbox', 'dm', 'leads'],
      })
    ).key;
    keyB = (
      await env.store.apiKeys.create({
        tenantId: tenantBId,
        label: 'key-b',
        scopes: ['accounts', 'inbox', 'dm', 'leads'],
      })
    ).key;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const auth = (token = keyA) => ({ authorization: `Bearer ${token}` });

  async function createCookieAccount(tenantId: string, xUserId: string, screenName: string) {
    const acct = await env.store.accounts.create({ tenantId, xUserId, screenName });
    await env.store.sessions.save({
      tenantId,
      accountId: acct.id,
      cookies: { authToken: 'auth_token_123456', ct0: 'ct0_token_123456', twid: `u%3D${xUserId}` },
    });
    return acct;
  }

  async function createOfficialAccount(tenantId: string, xUserId: string, screenName: string) {
    const acct = await env.store.accounts.create({ tenantId, xUserId, screenName });
    await env.store.oauth.saveTokens({
      tenantId,
      accountId: acct.id,
      xUserId,
      tokens: {
        accessToken: `AT_${xUserId}`,
        refreshToken: `RT_${xUserId}`,
        expiresAt: Date.now() + 3_600_000,
        scope: 'tweet.read tweet.write users.read dm.read dm.write offline.access',
      },
    });
    return acct;
  }

  function stubOfficialX(events: { id: string; sender_id: string; dm_conversation_id: string; text: string; created_at: string }[]) {
    const sentReplies: { url: string; text: string }[] = [];
    let seq = 9500;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://api.x.com/2/dm_events')) {
        return new Response(
          JSON.stringify({
            data: events.map((e) => ({ event_type: 'MessageCreate', ...e })),
            meta: { result_count: events.length },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (/\/2\/dm_conversations\/([^/]+)\/messages$/.test(url) && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { text: string };
        const convoId = decodeURIComponent(url.split('/dm_conversations/')[1]!.split('/messages')[0]!);
        sentReplies.push({ url, text: body.text });
        return new Response(
          JSON.stringify({ data: { dm_conversation_id: convoId, dm_event_id: String(seq++) } }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    return sentReplies;
  }

  it('aggregates cookie and official conversations into GET /v1/inbox with filters, pagination, and tenant isolation', async () => {
    const cookieAcct = await createCookieAccount(tenantAId, '101', 'cookie_sender');
    const officialAcct = await createOfficialAccount(tenantAId, '102', 'official_sender');
    const foreignAcct = await createOfficialAccount(tenantBId, '202', 'foreign_sender');

    await env.store.crmLeads.upsertMany({
      tenantId: tenantAId,
      source: 'search',
      leads: [
        { xUserId: '70001', username: 'alice_cookie', displayName: 'Alice', followerCount: 50, followingCount: 5, isVerified: false },
        { xUserId: '70002', username: 'bob_official', displayName: 'Bob', followerCount: 80, followingCount: 8, isVerified: true },
      ],
    });
    await env.store.crmLeads.patchOne(tenantAId, '70002', { status: 'interested', actor: 'user' });

    mockGetInbox.mockResolvedValueOnce({
      conversations: [
        {
          conversationId: '70001-101',
          participantIds: ['101', '70001'],
          participants: [{ userId: '70001', screenName: 'alice_cookie', name: 'Alice' }],
          isGroupConversation: false,
          unreadCount: 2,
          isUnread: true,
          lastReadEventId: '10',
          unreadCountTruncated: false,
          latestInboundMessageAt: 1_700_000_002_000,
          inboxMessages: [
            { id: '12', conversationId: '70001-101', text: 'Interested in demo', senderId: '70001', recipientId: '101', createdAt: 1_700_000_002_000, direction: 'inbound' },
          ],
          messagesSinceReadEvent: [],
          requiresConversationFetch: false,
          lastMessage: { id: '12', text: 'Interested in demo', createdAt: 1_700_000_002_000, senderId: '70001', recipientId: '101' },
        },
      ],
      hasNextPage: false,
    });

    stubOfficialX([
      { id: '201', sender_id: '70002', dm_conversation_id: '70002-102', text: 'Hi from official', created_at: '2023-11-14T22:13:25.000Z' },
      { id: '202', sender_id: '102', dm_conversation_id: '70002-102', text: 'Replied already', created_at: '2023-11-14T22:13:26.000Z' },
    ]);

    // Sync both accounts via existing routes (which project onto `conversations`).
    expect((await app.inject({ method: 'GET', url: `/v1/accounts/${cookieAcct.id}/inbox`, headers: auth() })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/v1/accounts/${officialAcct.id}/official-dms`, headers: auth() })).statusCode).toBe(200);

    // Unified GET /v1/inbox returns both modes sorted newest-first.
    const allRes = await app.inject({ method: 'GET', url: '/v1/inbox', headers: auth() });
    expect(allRes.statusCode).toBe(200);
    expect(allRes.json().items).toHaveLength(2);
    expect(allRes.json().items[0]).toMatchObject({
      accountId: officialAcct.id,
      accountScreenName: 'official_sender',
      counterpartyId: '70002',
      counterpartyScreenName: 'bob_official',
      mode: 'official',
      isUnread: false,
      unreadCount: 0,
      leadStatus: 'interested',
    });
    expect(allRes.json().items[1]).toMatchObject({
      accountId: cookieAcct.id,
      accountScreenName: 'cookie_sender',
      counterpartyId: '70001',
      counterpartyScreenName: 'alice_cookie',
      mode: 'cookie',
      isUnread: true,
      unreadCount: 2,
      leadStatus: 'new',
    });

    // Cursor pagination (`limit=1`).
    const p1 = await app.inject({ method: 'GET', url: '/v1/inbox?limit=1', headers: auth() });
    expect(p1.json().items).toHaveLength(1);
    expect(p1.json().nextCursor).toBeTruthy();
    const p2 = await app.inject({ method: 'GET', url: `/v1/inbox?limit=1&after=${encodeURIComponent(p1.json().nextCursor)}`, headers: auth() });
    expect(p2.json().items).toHaveLength(1);
    expect(p2.json().items[0].id).toBe(allRes.json().items[1].id);
    expect(p2.json().nextCursor).toBeNull();

    // Filters: unread=true, accountId, and leadStatus.
    const unreadRes = await app.inject({ method: 'GET', url: '/v1/inbox?unread=true', headers: auth() });
    expect(unreadRes.json().items).toHaveLength(1);
    expect(unreadRes.json().items[0].mode).toBe('cookie');

    const statusRes = await app.inject({
      method: 'GET',
      url: `/v1/inbox?accountId=${officialAcct.id}&unread=false&leadStatus=interested`,
      headers: auth(),
    });
    expect(statusRes.json().items).toHaveLength(1);
    expect(statusRes.json().items[0].counterpartyId).toBe('70002');

    // CRM PATCH updates `leadStatus` on conversations too.
    await app.inject({
      method: 'PATCH',
      url: '/v1/leads/70001',
      headers: auth(),
      payload: { status: 'interested' },
    });
    const refreshedStatus = await app.inject({ method: 'GET', url: '/v1/inbox?leadStatus=interested', headers: auth() });
    expect(refreshedStatus.json().items).toHaveLength(2);

    // Tenant isolation: Tenant B cannot list Tenant A's inbox or filter by Tenant A's accountId.
    const foreignInbox = await app.inject({ method: 'GET', url: `/v1/inbox?accountId=${cookieAcct.id}`, headers: auth(keyB) });
    expect(foreignInbox.statusCode).toBe(200);
    expect(foreignInbox.json().items).toEqual([]);

    const tenantBAll = await app.inject({ method: 'GET', url: '/v1/inbox', headers: auth(keyB) });
    expect(tenantBAll.json().items).toEqual([]);
    expect(foreignAcct.id).toBeTruthy();
  });

  it('routes unified live replies by mode (201 official, 202 cookie job), prefers official when dual-configured, and blocks STOP opt-outs', async () => {
    const cookieAcct = await createCookieAccount(tenantAId, '101', 'cookie_only');
    const dualAcct = await createCookieAccount(tenantAId, '103', 'dual_acct');
    await env.store.oauth.saveTokens({
      tenantId: tenantAId,
      accountId: dualAcct.id,
      xUserId: '103',
      tokens: {
        accessToken: 'AT_103',
        refreshToken: 'RT_103',
        expiresAt: Date.now() + 3_600_000,
        scope: 'tweet.read tweet.write users.read dm.read dm.write offline.access',
      },
    });

    const sentReplies = stubOfficialX([
      { id: '301', sender_id: '70003', dm_conversation_id: '103-70003', text: 'Send details please', created_at: '2026-12-08T10:00:00.000Z' },
    ]);
    await app.inject({ method: 'GET', url: `/v1/accounts/${dualAcct.id}/official-dms`, headers: auth() });

    // Dual-configured account prefers `official` by default and auto-selects unanswered inbound event.
    const officialReply = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${dualAcct.id}/inbox/70003/reply`,
      headers: auth(),
      payload: { text: 'Here are the full details.' },
    });
    expect(officialReply.statusCode).toBe(201);
    expect(officialReply.json()).toMatchObject({
      mode: 'official',
      conversationId: '103-70003',
      inReplyToEventId: '301',
    });
    expect(officialReply.json().text).toContain(OPT_OUT_LINE);
    expect(sentReplies).toHaveLength(1);

    // Repeating official reply without a new inbound message returns 409 ALREADY_REPLIED.
    const dupOfficial = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${dualAcct.id}/inbox/70003/reply`,
      headers: auth(),
      payload: { text: 'Ping again' },
    });
    expect(dupOfficial.statusCode).toBe(409);
    expect(dupOfficial.json().error.code).toBe('ALREADY_REPLIED');

    // Cookie account (or explicit `mode: 'cookie'`) queues a `dm.send` job (202) and Dispatcher runs it -> updates messages & conversations.
    const cookieReply = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${cookieAcct.id}/inbox/70001/reply`,
      headers: auth(),
      payload: { text: 'Happy to help via cookie path' },
    });
    expect(cookieReply.statusCode).toBe(202);
    expect(cookieReply.json().mode).toBe('cookie');
    const jobId = cookieReply.json().job.id as string;

    const dispatcher = new Dispatcher({
      store: env.store,
      config: env.config,
      log: { ...silentLog, error: () => undefined, debug: () => undefined },
      handlers: defaultHandlers,
      clientFactory: async (store, accountId) => {
        const res = await xops.clientFor(store, accountId);
        return { client: res.client, account: (await store.accounts.getUnscoped(accountId))!, proxyId: res.proxyId };
      },
    });
    dispatcher.start();
    try {
      await dispatcher.drain();
      for (let i = 0; i < 40; i += 1) {
        const j = await env.store.jobs.get(tenantAId, jobId);
        if (j?.status === 'succeeded' || j?.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      await dispatcher.stop();
    }

    expect((await env.store.jobs.get(tenantAId, jobId))?.status).toBe('succeeded');
    // Cookie replies carry the same opt-out footer as official replies.
    const cookieReplyText = `Happy to help via cookie path\n\n${OPT_OUT_LINE}`;
    expect(mockSendDM).toHaveBeenCalledWith({ recipientId: '70001', text: cookieReplyText });
    const cookieConv = await env.store.conversations.get(tenantAId, cookieAcct.id, '70001-101');
    expect(cookieConv).toMatchObject({
      mode: 'cookie',
      lastMessageDirection: 'outbound',
      lastMessageText: cookieReplyText,
      isUnread: false,
    });

    // Cookie inbox sync detects STOP, fires opt-out hook once, and blocks unified reply on BOTH accounts.
    const optOutEvents: OptOutEvent[] = [];
    const unsub = optOutHooks.onOptOut((ev) => {
      optOutEvents.push(ev);
    });
    try {
      mockGetInbox.mockResolvedValueOnce({
        conversations: [
          {
            conversationId: '70001-101',
            participantIds: ['101', '70001'],
            participants: [{ userId: '70001', screenName: 'alice_cookie', name: 'Alice' }],
            isGroupConversation: false,
            unreadCount: 1,
            isUnread: true,
            unreadCountTruncated: false,
            latestInboundMessageAt: Date.now(),
            inboxMessages: [
              { id: '999', conversationId: '70001-101', text: 'STOP', senderId: '70001', recipientId: '101', createdAt: Date.now(), direction: 'inbound' },
            ],
            messagesSinceReadEvent: [],
            requiresConversationFetch: false,
            lastMessage: { id: '999', text: 'STOP', createdAt: Date.now(), senderId: '70001', recipientId: '101' },
          },
        ],
        hasNextPage: false,
      });

      await app.inject({ method: 'GET', url: `/v1/accounts/${cookieAcct.id}/inbox`, headers: auth() });
      expect(optOutEvents).toHaveLength(1);
      expect(optOutEvents[0]).toMatchObject({ tenantId: tenantAId, xUserId: '70001', source: 'stop_reply' });

      const blockedReply = await app.inject({
        method: 'POST',
        url: `/v1/accounts/${cookieAcct.id}/inbox/70001/reply`,
        headers: auth(),
        payload: { text: 'one more try' },
      });
      expect(blockedReply.statusCode).toBe(409);
      expect(blockedReply.json().error.code).toBe('OPTED_OUT');
    } finally {
      unsub();
    }
  });

  it('runs Dispatcher inbox.sync for both official (no cookie client) and cookie accounts via maintenance scheduling', async () => {
    const syncEnv = createTestEnv({
      API_RATE_LIMIT_PER_MINUTE: '1000',
      INBOX_SYNC_INTERVAL_SECONDS: '1',
      ...OAUTH,
    });
    try {
      const tenant = await syncEnv.store.tenants.create({ name: 'SyncCo', plan: 'pro' });
      const officialOnly = await syncEnv.store.accounts.create({ tenantId: tenant.id, xUserId: '301', screenName: 'sync_official' });
      await syncEnv.store.oauth.saveTokens({
        tenantId: tenant.id,
        accountId: officialOnly.id,
        xUserId: '301',
        tokens: {
          accessToken: 'AT_301',
          refreshToken: 'RT_301',
          expiresAt: Date.now() + 3_600_000,
          scope: 'tweet.read tweet.write users.read dm.read dm.write offline.access',
        },
      });
      const cookieOnly = await syncEnv.store.accounts.create({ tenantId: tenant.id, xUserId: '302', screenName: 'sync_cookie' });
      await syncEnv.store.sessions.save({
        tenantId: tenant.id,
        accountId: cookieOnly.id,
        cookies: { authToken: 'auth_302_123456', ct0: 'ct0_302_123456', twid: 'u%3D302' },
      });
      // Disconnected account (neither session nor OAuth) must NOT be scheduled.
      await syncEnv.store.accounts.create({ tenantId: tenant.id, xUserId: '303', screenName: 'sync_none' });

      stubOfficialX([
        { id: '401', sender_id: '81001', dm_conversation_id: '81001-301', text: 'Official sync hello', created_at: '2026-12-08T11:00:00.000Z' },
      ]);
      mockGetInbox.mockResolvedValue({
        conversations: [
          {
            conversationId: '81002-302',
            participantIds: ['302', '81002'],
            participants: [{ userId: '81002', screenName: 'cookie_peer', name: 'Cookie Peer' }],
            isGroupConversation: false,
            unreadCount: 1,
            isUnread: true,
            unreadCountTruncated: false,
            latestInboundMessageAt: 1_700_001_000_000,
            inboxMessages: [
              { id: '501', conversationId: '81002-302', text: 'Cookie sync hello', senderId: '81002', recipientId: '302', createdAt: 1_700_001_000_000, direction: 'inbound' },
            ],
            messagesSinceReadEvent: [],
            requiresConversationFetch: false,
            lastMessage: { id: '501', text: 'Cookie sync hello', createdAt: 1_700_001_000_000, senderId: '81002', recipientId: '302' },
          },
        ],
        hasNextPage: false,
      });

      const clientFactory = vi.fn(async (store, accountId: string) => {
        const res = await xops.clientFor(store, accountId);
        return { client: res.client, account: (await store.accounts.getUnscoped(accountId))!, proxyId: res.proxyId };
      });

      // Set a stale error on both accounts: only cookie sync should refresh verification / clear lastError.
      await syncEnv.store.accounts.setStatus(officialOnly.id, 'active', 'prior-err');
      await syncEnv.store.accounts.setStatus(cookieOnly.id, 'active', 'prior-err');

      const dispatcher = new Dispatcher({
        store: syncEnv.store,
        config: syncEnv.config,
        log: { ...silentLog, error: () => undefined, debug: () => undefined },
        handlers: defaultHandlers,
        clientFactory,
      });

      dispatcher.start();
      try {
        // First pass schedules 2 jobs (official + cookie), skipping sync_none.
        const scheduled1 = await dispatcher.scheduleDueInboxSyncs();
        expect(scheduled1).toBe(2);

        // Even with >15 newer `dm.send` jobs (with future availableAt so they stay pending), no duplicate inbox.sync is enqueued.
        const future = Date.now() + 60_000;
        for (let i = 0; i < 16; i += 1) {
          await syncEnv.store.jobs.enqueue({
            tenantId: tenant.id,
            accountId: officialOnly.id,
            type: 'dm.send',
            payload: { recipient: `999${i}`, text: 'queued dm' },
            priority: 100,
            availableAt: future,
          });
        }
        const scheduled2 = await dispatcher.scheduleDueInboxSyncs();
        expect(scheduled2).toBe(0);

        await dispatcher.drain();
        for (let i = 0; i < 60; i += 1) {
          const c1 = await syncEnv.store.conversations.get(tenant.id, officialOnly.id, '81001-301');
          const c2 = await syncEnv.store.conversations.get(tenant.id, cookieOnly.id, '81002-302');
          if (c1 && c2) break;
          await new Promise((r) => setTimeout(r, 50));
        }
      } finally {
        await dispatcher.stop();
      }

      // clientFactory must have been called ONLY for cookieOnly (never for officialOnly).
      expect(clientFactory).toHaveBeenCalledTimes(1);
      expect(clientFactory).toHaveBeenCalledWith(syncEnv.store, cookieOnly.id);

      const offConv = await syncEnv.store.conversations.get(tenant.id, officialOnly.id, '81001-301');
      expect(offConv).toMatchObject({ mode: 'official', isUnread: true, unreadCount: 1, lastMessageText: 'Official sync hello' });

      const ckConv = await syncEnv.store.conversations.get(tenant.id, cookieOnly.id, '81002-302');
      expect(ckConv).toMatchObject({ mode: 'cookie', isUnread: true, unreadCount: 1, lastMessageText: 'Cookie sync hello' });

      const refreshedOfficial = await syncEnv.store.accounts.getUnscoped(officialOnly.id);
      const refreshedCookie = await syncEnv.store.accounts.getUnscoped(cookieOnly.id);
      expect(refreshedOfficial?.lastInboxSyncAt).toBeTypeOf('number');
      expect(refreshedOfficial?.lastError).toBe('prior-err');
      expect(refreshedCookie?.lastInboxSyncAt).toBeTypeOf('number');
      expect(refreshedCookie?.lastError).toBeNull();
    } finally {
      await syncEnv.close();
    }
  });

  it('blocks official-dms/replies with 409 OPTED_OUT when counterparty is manually opted out in CRM', async () => {
    const officialAcct = await createOfficialAccount(tenantAId, '104', 'manual_opt_official');
    await env.store.crmLeads.upsertMany({
      tenantId: tenantAId,
      source: 'search',
      leads: [
        { xUserId: '70004', username: 'manual_opt', displayName: 'Manual Opt', followerCount: 10, followingCount: 2, isVerified: false },
      ],
    });
    const sentReplies = stubOfficialX([
      { id: '601', sender_id: '70004', dm_conversation_id: '104-70004', text: 'Interested', created_at: '2026-12-08T12:00:00.000Z' },
    ]);

    await app.inject({ method: 'GET', url: `/v1/accounts/${officialAcct.id}/official-dms`, headers: auth() });
    await app.inject({ method: 'PATCH', url: '/v1/leads/70004', headers: auth(), payload: { optedOut: true } });

    const blocked = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${officialAcct.id}/official-dms/replies`,
      headers: auth(),
      payload: { inReplyToEventId: '601', text: 'Should be blocked' },
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('OPTED_OUT');
    expect(sentReplies).toHaveLength(0);

    const inboxAfter = await app.inject({ method: 'GET', url: `/v1/accounts/${officialAcct.id}/official-dms`, headers: auth() });
    expect(inboxAfter.json().events[0].replyable).toBe(false);
  });

  it('prevents concurrent double-replies to the same official inbound event via reply lock', async () => {
    const officialAcct = await createOfficialAccount(tenantAId, '105', 'race_official');
    const convo = '105-70005';
    const sentReplies: string[] = [];

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://api.x.com/2/dm_events')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: '605',
                event_type: 'MessageCreate',
                dm_conversation_id: convo,
                sender_id: '70005',
                text: 'Details please',
                created_at: '2026-12-08T12:10:00.000Z',
              },
            ],
            meta: { result_count: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (/\/2\/dm_conversations\/[^/]+\/messages$/.test(url) && init?.method === 'POST') {
        await new Promise((r) => setTimeout(r, 80));
        sentReplies.push(url);
        return new Response(
          JSON.stringify({ data: { dm_conversation_id: convo, dm_event_id: `960${sentReplies.length}` } }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await app.inject({ method: 'GET', url: `/v1/accounts/${officialAcct.id}/official-dms`, headers: auth() });

    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/v1/accounts/${officialAcct.id}/inbox/70005/reply`,
        headers: auth(),
        payload: { text: 'First click' },
      }),
      app.inject({
        method: 'POST',
        url: `/v1/accounts/${officialAcct.id}/inbox/70005/reply`,
        headers: auth(),
        payload: { text: 'Second click' },
      }),
    ]);

    const statuses = [r1.statusCode, r2.statusCode].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);
    expect(sentReplies).toHaveLength(1);
  });

  it('recovers STOP opt-out when first recordOrUpgrade fails, and ignores STOP in group chats', async () => {
    const officialAcct = await createOfficialAccount(tenantAId, '106', 'recover_acct');
    const cookieAcct = await createCookieAccount(tenantAId, '107', 'group_acct');

    // Simulate recordOrUpgrade transient failure on first sync; second sync still detects & records STOP.
    const failSpy = vi.spyOn(env.store.optOuts, 'recordOrUpgrade').mockRejectedValueOnce(new Error('firestore transient'));
    await expect(
      ingestOfficialDmEvents({
        store: env.store,
        account: officialAcct,
        events: [
          {
            eventId: '701',
            eventType: 'MessageCreate',
            conversationId: '106-70006',
            senderId: '70006',
            text: 'STOP',
            createdAt: 1_700_000_010_000,
            mediaKeys: [],
          },
        ],
      }),
    ).rejects.toThrow('firestore transient');
    failSpy.mockRestore();

    // First pass aborted before storing message marker, so second pass records opt-out cleanly.
    await ingestOfficialDmEvents({
      store: env.store,
      account: officialAcct,
      events: [
        {
          eventId: '701',
          eventType: 'MessageCreate',
          conversationId: '106-70006',
          senderId: '70006',
          text: 'STOP',
          createdAt: 1_700_000_010_000,
          mediaKeys: [],
        },
      ],
    });
    expect(await env.store.optOuts.isOptedOut(tenantAId, '70006')).toBe(true);

    // Untrusted cookie inbox STOP triggers tenant opt-out; group STOP does not.
    mockGetInbox.mockImplementation(async ({ kind }: { kind?: string }) => {
      if (kind === 'untrusted') {
        return {
          conversations: [
            {
              conversationId: '107-70007',
              participantIds: ['107', '70007'],
              participants: [{ userId: '70007', screenName: 'untrusted_stop', name: 'U' }],
              isGroupConversation: false,
              unreadCount: 1,
              isUnread: true,
                  unreadCountTruncated: false,
              latestInboundMessageAt: 1_700_000_020_000,
              inboxMessages: [
                { id: '702', conversationId: '107-70007', text: 'STOP', senderId: '70007', recipientId: '107', createdAt: 1_700_000_020_000, direction: 'inbound' },
              ],
              messagesSinceReadEvent: [],
              requiresConversationFetch: false,
              lastMessage: { id: '702', text: 'STOP', createdAt: 1_700_000_020_000, senderId: '70007', recipientId: '107' },
            },
          ],
          hasNextPage: false,
        };
      }
      return {
        conversations: [
          {
            conversationId: 'grp-999',
            participantIds: ['107', '70008'],
            participants: [{ userId: '70008', screenName: 'group_member', name: 'G' }],
            isGroupConversation: true,
            unreadCount: 1,
            isUnread: true,
              unreadCountTruncated: false,
            latestInboundMessageAt: 1_700_000_021_000,
            inboxMessages: [
              { id: '703', conversationId: 'grp-999', text: 'STOP', senderId: '70008', recipientId: '107', createdAt: 1_700_000_021_000, direction: 'inbound' },
            ],
            messagesSinceReadEvent: [],
            requiresConversationFetch: false,
            lastMessage: { id: '703', text: 'STOP', createdAt: 1_700_000_021_000, senderId: '70008', recipientId: '107' },
          },
        ],
        hasNextPage: false,
      };
    });

    const syncOut = await syncAccountInbox({
      store: env.store,
      config: env.config,
      account: cookieAcct,
      client: (await xops.clientFor(env.store, cookieAcct.id)).client,
    });
    expect(syncOut.mode).toBe('cookie');
    expect(await env.store.optOuts.isOptedOut(tenantAId, '70007')).toBe(true);
    expect(await env.store.optOuts.isOptedOut(tenantAId, '70008')).toBe(false);
  });

  it('upgrades cookie-synced messages to channel=official on official ingest and prevents post-send persistence 500s', async () => {
    const dualAcct = await createCookieAccount(tenantAId, '108', 'dual_upgrade');
    await env.store.oauth.saveTokens({
      tenantId: tenantAId,
      accountId: dualAcct.id,
      xUserId: '108',
      tokens: {
        accessToken: 'AT_108',
        refreshToken: 'RT_108',
        expiresAt: Date.now() + 3_600_000,
        scope: 'tweet.read tweet.write users.read dm.read dm.write offline.access',
      },
    });

    // Simulate an event already recorded without `channel: 'official'`.
    await ingestCookieInboxConversations({
      store: env.store,
      account: dualAcct,
      conversations: [
        {
          conversationId: '108-70009',
          participantIds: ['108', '70009'],
          participants: [{ userId: '70009', screenName: 'dual_user', name: 'Dual' }],
          isGroupConversation: false,
          unreadCount: 1,
          isUnread: true,
          unreadCountTruncated: false,
          latestInboundMessageAt: 1_700_000_030_000,
          inboxMessages: [
            { id: '801', conversationId: '108-70009', text: 'Need quote', senderId: '70009', recipientId: '108', createdAt: 1_700_000_030_000, direction: 'inbound' },
          ],
          messagesSinceReadEvent: [],
          requiresConversationFetch: false,
          lastMessage: { id: '801', text: 'Need quote', createdAt: 1_700_000_030_000, senderId: '70009', recipientId: '108' },
        },
      ],
    });
    expect((await env.store.messages.get(dualAcct.id, '801'))?.channel).toBeUndefined();

    // Official ingest observes the same eventId -> upgrades channel to 'official'.
    const sentReplies = stubOfficialX([
      { id: '801', sender_id: '70009', dm_conversation_id: '108-70009', text: 'Need quote', created_at: '2026-12-08T12:20:00.000Z' },
    ]);
    await app.inject({ method: 'GET', url: `/v1/accounts/${dualAcct.id}/official-dms`, headers: auth() });
    expect((await env.store.messages.get(dualAcct.id, '801'))?.channel).toBe('official');

    // Simulate post-send messages.record failure after X accepted DM: still returns 201!
    const recordSpy = vi.spyOn(env.store.messages, 'record').mockRejectedValueOnce(new Error('db write hiccup'));
    const replyRes = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${dualAcct.id}/inbox/70009/reply`,
      headers: auth(),
      payload: { text: 'Quote attached' },
    });
    expect(replyRes.statusCode).toBe(201);
    expect(sentReplies).toHaveLength(1);
    recordSpy.mockRestore();

    // Same resilience in sendDmHandler: messages.record throwing after sendDM still finishes `done`.
    const cookieAcct = await createCookieAccount(tenantAId, '109', 'cookie_post_fail');
    const tenant = (await env.store.tenants.get(tenantAId))!;
    const job = await env.store.jobs.enqueue({
      tenantId: tenantAId,
      accountId: cookieAcct.id,
      type: 'dm.send',
      payload: { recipient: '70010', text: 'Safe post-send' },
    });
    const claimed = await env.store.jobs.claimById(job.id, 'w1', 60_000);
    const dmRecordSpy = vi.spyOn(env.store.messages, 'record').mockRejectedValueOnce(new Error('post-send store fail'));
    const outcome = await sendDmHandler({
      store: env.store,
      config: env.config,
      log: silentLog,
      job: claimed!,
      tenant,
      account: cookieAcct,
      client: fakeClient({
        getSenderUserId: () => '109',
        sendDM: async () => ({ conversationId: '109-70010', messageId: 'cookie-m-1' }),
      }),
      firstJobForAccount: false,
      savePayloadPatch: async () => undefined,
      connectAccountClient: async () => ({ client: fakeClient({}), account: cookieAcct }),
    });
    expect(outcome.kind).toBe('done');
    dmRecordSpy.mockRestore();
  });

  it('guards stale unread overwrites, truncates previews, supports POST /v1/inbox/:id/read, Idempotency-Key, and cleanup on account delete', async () => {
    const cookieAcct = await createCookieAccount(tenantAId, '110', 'stale_guard');
    const longText = 'x'.repeat(350);

    // Newer outbound reply marks conversation read.
    await env.store.conversations.upsert({
      tenantId: tenantAId,
      accountId: cookieAcct.id,
      conversationId: '110-70011',
      counterpartyId: '70011',
      mode: 'cookie',
      lastMessageId: 'm-new',
      lastMessageText: longText,
      lastMessageDirection: 'outbound',
      lastMessageAt: 2_000_000,
      latestInboundMessageId: 'm-in-1',
      latestInboundMessageAt: 1_900_000,
      lastReadEventId: 'm-in-1',
      unreadCount: 0,
      isUnread: false,
    });

    // Older stale sync tries to set isUnread=true -> rejected monotonically.
    const afterStale = await env.store.conversations.upsert({
      tenantId: tenantAId,
      accountId: cookieAcct.id,
      conversationId: '110-70011',
      counterpartyId: '70011',
      mode: 'cookie',
      lastMessageId: 'm-old',
      lastMessageText: 'old text',
      lastMessageDirection: 'inbound',
      lastMessageAt: 1_500_000,
      unreadCount: 3,
      isUnread: true,
      lastReadEventId: null,
    });
    expect(afterStale.isUnread).toBe(false);
    expect(afterStale.unreadCount).toBe(0);
    expect(afterStale.lastReadEventId).toBe('m-in-1');
    expect(afterStale.lastMessageText!.length).toBeLessThanOrEqual(280);

    // Incoming newer inbound marks unread; POST /v1/inbox/:id/read clears it and advances lastReadEventId.
    const unreadConv = await env.store.conversations.upsert({
      tenantId: tenantAId,
      accountId: cookieAcct.id,
      conversationId: '110-70011',
      counterpartyId: '70011',
      mode: 'cookie',
      lastMessageId: 'm-in-2',
      lastMessageText: 'Follow up question',
      lastMessageDirection: 'inbound',
      lastMessageAt: 3_000_000,
      latestInboundMessageId: 'm-in-2',
      latestInboundMessageAt: 3_000_000,
      unreadCount: 1,
      isUnread: true,
    });
    expect(unreadConv.isUnread).toBe(true);

    const readRes = await app.inject({
      method: 'POST',
      url: `/v1/inbox/${unreadConv.id}/read`,
      headers: auth(),
    });
    expect(readRes.statusCode).toBe(200);
    expect(readRes.json()).toMatchObject({
      id: unreadConv.id,
      isUnread: false,
      unreadCount: 0,
      lastReadEventId: 'm-in-2',
    });

    // Idempotency-Key deduplicates double-clicks on cookie reply.
    const [replyA, replyB] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/v1/accounts/${cookieAcct.id}/inbox/70011/reply`,
        headers: { ...auth(), 'idempotency-key': 'double-click-key-1' },
        payload: { text: 'Same reply twice' },
      }),
      app.inject({
        method: 'POST',
        url: `/v1/accounts/${cookieAcct.id}/inbox/70011/reply`,
        headers: { ...auth(), 'idempotency-key': 'double-click-key-1' },
        payload: { text: 'Same reply twice' },
      }),
    ]);
    expect(replyA.statusCode).toBe(202);
    expect(replyB.statusCode).toBe(202);
    expect(replyA.json().job.id).toBe(replyB.json().job.id);

    // Account delete cleans up oauthTokens, conversations, and pending jobs.
    const officialAcct = await createOfficialAccount(tenantAId, '111', 'delete_clean');
    await env.store.conversations.upsert({
      tenantId: tenantAId,
      accountId: officialAcct.id,
      conversationId: '111-70012',
      counterpartyId: '70012',
      mode: 'official',
      lastMessageAt: 1_000,
      unreadCount: 1,
      isUnread: true,
    });
    const pendingJob = await env.store.jobs.enqueue({
      tenantId: tenantAId,
      accountId: officialAcct.id,
      type: 'dm.send',
      payload: { recipient: '70012', text: 'pending' },
    });
    const delAcct = await app.inject({ method: 'DELETE', url: `/v1/accounts/${officialAcct.id}`, headers: auth() });
    expect(delAcct.statusCode).toBe(204);
    expect(await env.store.oauth.loadTokens(officialAcct.id)).toBeNull();
    expect((await env.store.conversations.list(tenantAId, { accountId: officialAcct.id })).conversations).toHaveLength(0);
    expect((await env.store.jobs.get(tenantAId, pendingJob.id))?.status).toBe('failed');
  });

  it('prevents job queue starvation, enforces shared 15/15m official read limit, caps sparse inbox scans, and hides internal inbox.sync jobs by default', async () => {
    const cookieAcct = await createCookieAccount(tenantAId, '112', 'starvation_acct');
    const officialAcct = await createOfficialAccount(tenantAId, '113', 'budget_acct');

    // Enqueue 27 high-priority deferred jobs + 1 priority-0 ready job.
    const future = Date.now() + 600_000;
    await Promise.all(
      Array.from({ length: 27 }, (_, i) =>
        env.store.jobs.enqueue({
          tenantId: tenantAId,
          accountId: cookieAcct.id,
          type: 'dm.send',
          payload: { recipient: `71${i}`, text: 'later' },
          priority: 20,
          availableAt: future,
        }),
      ),
    );
    const readyJob = await env.store.jobs.enqueue({
      tenantId: tenantAId,
      accountId: cookieAcct.id,
      type: 'inbox.sync',
      payload: {},
      priority: 0,
    });

    const claimed = await env.store.jobs.claimNext({ owner: 'w-starve', leaseMs: 30_000 });
    expect(claimed?.id).toBe(readyJob.id);

    // GET /v1/jobs hides inbox.sync by default unless ?type=inbox.sync.
    const defaultJobsRes = await app.inject({ method: 'GET', url: '/v1/jobs?limit=50', headers: auth() });
    expect(defaultJobsRes.json().jobs.some((j: { type: string }) => j.type === 'inbox.sync')).toBe(false);
    const syncJobsRes = await app.inject({ method: 'GET', url: '/v1/jobs?type=inbox.sync', headers: auth() });
    expect(syncJobsRes.json().jobs.some((j: { id: string }) => j.id === readyJob.id)).toBe(true);

    // Sparse scan MAX_SCAN_BATCHES cap test: seed 505 non-matching docs (> 10 * 50) -> empty items with non-null nextCursor.
    for (let offset = 0; offset < 505; offset += 450) {
      const batch = env.store.db.batch();
      const end = Math.min(505, offset + 450);
      for (let i = offset; i < end; i += 1) {
        const convoId = `112-8${String(i).padStart(4, '0')}`;
        const ref = env.store.db.collection('conversations').doc(`${cookieAcct.id}_${convoId}`);
        batch.set(ref, {
          tenantId: tenantAId,
          accountId: cookieAcct.id,
          conversationId: convoId,
          counterpartyId: `8${String(i).padStart(4, '0')}`,
          counterpartyScreenName: null,
          counterpartyDisplayName: null,
          isGroup: false,
          mode: 'cookie',
          lastMessageId: `m-${i}`,
          lastMessageText: 'hi',
          lastMessageDirection: 'inbound',
          lastMessageAt: 1_600_000_000_000 + i,
          latestInboundMessageId: `m-${i}`,
          latestInboundMessageAt: 1_600_000_000_000 + i,
          lastReadEventId: null,
          unreadCount: 0,
          isUnread: false,
          leadStatus: 'new',
          optedOut: false,
          createdAt: 1_600_000_000_000,
          updatedAt: 1_600_000_000_000,
        });
      }
      await batch.commit();
    }
    const sparse = await env.store.conversations.list(tenantAId, {
      accountId: cookieAcct.id,
      leadStatus: 'interested',
      limit: 1,
    });
    expect(sparse.conversations).toHaveLength(0);
    expect(sparse.nextCursor).toBeTruthy();
    const sparseTail = await env.store.conversations.list(tenantAId, {
      accountId: cookieAcct.id,
      leadStatus: 'interested',
      limit: 1,
      after: sparse.nextCursor!,
    });
    expect(sparseTail.conversations).toHaveLength(0);
    expect(sparseTail.nextCursor).toBeNull();

    // Shared 15/15m official DM read budget blocks the 16th read with 429 X_RATE_LIMITED.
    stubOfficialX([]);
    for (let i = 0; i < 15; i += 1) {
      const ok = await app.inject({ method: 'GET', url: `/v1/accounts/${officialAcct.id}/official-dms`, headers: auth() });
      expect(ok.statusCode).toBe(200);
    }
    const overBudget = await app.inject({ method: 'GET', url: `/v1/accounts/${officialAcct.id}/official-dms`, headers: auth() });
    expect(overBudget.statusCode).toBe(429);
    expect(overBudget.json().error.code).toBe('X_RATE_LIMITED');

    // Dispatcher inbox.sync scheduling deduplicates across machines and backs off on failure.
    const clientFactory = async (store: typeof env.store, accountId: string) => ({
      client: (await xops.clientFor(store, accountId)).client,
      account: (await store.accounts.getUnscoped(accountId))!,
      proxyId: 'proxy-1',
    });
    const syncConfig = { ...env.config, INBOX_SYNC_INTERVAL_SECONDS: 60 };
    const disp1 = new Dispatcher({
      store: env.store,
      config: syncConfig,
      log: { ...silentLog, error: () => undefined, debug: () => undefined },
      handlers: defaultHandlers,
      clientFactory,
    });
    const disp2 = new Dispatcher({
      store: env.store,
      config: syncConfig,
      log: { ...silentLog, error: () => undefined, debug: () => undefined },
      handlers: defaultHandlers,
      clientFactory,
    });
    const count1 = await disp1.scheduleDueInboxSyncs();
    const count2 = await disp2.scheduleDueInboxSyncs();
    expect(count1).toBe(1);
    expect(count2).toBe(0);
    expect(await disp1.scheduleDueInboxSyncs()).toBe(0);

    // Enqueueing or touching lastInboxSyncAt on failure prevents re-enqueueing inside the interval.
    const refreshedOfficial = (await env.store.accounts.getUnscoped(officialAcct.id))!;
    expect((refreshedOfficial.lastInboxSyncAt ?? 0)).toBeGreaterThan(0);
  });

  describe('review regressions', () => {
    const quietLog = { ...silentLog, error: () => undefined, debug: () => undefined };
    const clientFactory = async (store: typeof env.store, accountId: string) => ({
      client: (await xops.clientFor(store, accountId)).client,
      account: (await store.accounts.getUnscoped(accountId))!,
      proxyId: 'proxy-1',
    });
    const newDispatcher = () =>
      new Dispatcher({
        store: env.store,
        config: { ...env.config, INBOX_SYNC_INTERVAL_SECONDS: 60 },
        log: quietLog,
        handlers: defaultHandlers,
        clientFactory,
      });

    /** Paged official DM feed: `pages[0]` is newest. Records every pagination token requested. */
    function stubPagedOfficialX(pages: { id: string; sender_id: string; text: string; created_at: string }[][]) {
      const requestedTokens: (string | null)[] = [];
      vi.stubGlobal('fetch', async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (!url.href.startsWith('https://api.x.com/2/dm_events')) throw new Error(`Unexpected fetch: ${url.href}`);
        const token = url.searchParams.get('pagination_token');
        requestedTokens.push(token);
        const pageIndex = token ? Number(token.replace('page-', '')) : 0;
        const pageEvents = pages[pageIndex] ?? [];
        return new Response(
          JSON.stringify({
            data: pageEvents.map((event) => ({ event_type: 'MessageCreate', dm_conversation_id: `${event.sender_id}-120`, ...event })),
            meta: {
              result_count: pageEvents.length,
              ...(pageIndex + 1 < pages.length ? { next_token: `page-${pageIndex + 1}` } : {}),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });
      return requestedTokens;
    }

    it('treats common STOP phrasings as opt-outs during ingest', async () => {
      const officialAcct = await createOfficialAccount(tenantAId, '121', 'stop_phrasing');
      await ingestOfficialDmEvents({
        store: env.store,
        account: officialAcct,
        events: [
          { eventId: '7001', eventType: 'MessageCreate', conversationId: '82001-121', senderId: '82001', text: 'Stop texting me', createdAt: 1_000, mediaKeys: [] },
          { eventId: '7002', eventType: 'MessageCreate', conversationId: '82002-121', senderId: '82002', text: 'Stop, please', createdAt: 1_001, mediaKeys: [] },
          { eventId: '7003', eventType: 'MessageCreate', conversationId: '82003-121', senderId: '82003', text: 'Can you stop by tomorrow?', createdAt: 1_002, mediaKeys: [] },
        ],
      });
      expect(await env.store.optOuts.isOptedOut(tenantAId, '82001')).toBe(true);
      expect(await env.store.optOuts.isOptedOut(tenantAId, '82002')).toBe(true);
      expect(await env.store.optOuts.isOptedOut(tenantAId, '82003')).toBe(false);
    });

    it('backfills accounts that predate lastInboxSyncAt so the scheduler can find them', async () => {
      const legacyMissing = await createOfficialAccount(tenantAId, '122', 'legacy_missing');
      const legacyNull = await createOfficialAccount(tenantAId, '123', 'legacy_null');
      await env.store.db.collection('accounts').doc(legacyMissing.id).update({ lastInboxSyncAt: FieldValue.delete() });
      await env.store.db.collection('accounts').doc(legacyNull.id).update({ lastInboxSyncAt: null });

      const dueBefore = await env.store.accounts.listDueForInboxSync(Date.now());
      expect(dueBefore.map((account) => account.id)).not.toContain(legacyMissing.id);
      expect(dueBefore.map((account) => account.id)).not.toContain(legacyNull.id);

      // The dispatcher repairs them on its first scheduling pass, then schedules them.
      expect(await newDispatcher().scheduleDueInboxSyncs()).toBe(2);
      expect((await env.store.accounts.getUnscoped(legacyMissing.id))?.lastInboxSyncAt).toBeGreaterThan(0);
      expect(await env.store.accounts.backfillInboxSyncCursor()).toBe(0);
    });

    it('advances lastInboxSyncAt for skipped accounts so they cannot starve the due queue', async () => {
      const noChannel = await env.store.accounts.create({ tenantId: tenantAId, xUserId: '124', screenName: 'no_channel' });
      expect(await newDispatcher().scheduleDueInboxSyncs()).toBe(0);
      expect((await env.store.accounts.getUnscoped(noChannel.id))?.lastInboxSyncAt).toBeGreaterThan(0);
      expect((await env.store.accounts.listDueForInboxSync(Date.now() - 60_000)).map((account) => account.id)).not.toContain(noChannel.id);
    });

    it('lists customer jobs even when hundreds of newer inbox.sync jobs exist', async () => {
      const cookieAcct = await createCookieAccount(tenantAId, '125', 'jobs_crowded');
      const dmJob = await env.store.jobs.enqueue({
        tenantId: tenantAId,
        accountId: cookieAcct.id,
        type: 'dm.send',
        payload: { recipient: '83001', text: 'hello' },
      });
      const batch = env.store.db.batch();
      for (let i = 0; i < 300; i += 1) {
        batch.set(env.store.db.collection('jobs').doc(`sync-flood-${i}`), {
          tenantId: tenantAId,
          accountId: cookieAcct.id,
          type: 'inbox.sync',
          status: 'succeeded',
          createdAt: dmJob.createdAt + 1_000 + i,
        });
      }
      await batch.commit();

      const listed = await app.inject({ method: 'GET', url: '/v1/jobs?limit=10', headers: auth() });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().jobs.map((job: { id: string }) => job.id)).toEqual([dmJob.id]);
      const syncOnly = await env.store.jobs.list(tenantAId, { type: 'inbox.sync', limit: 5 });
      expect(syncOnly).toHaveLength(5);
    });

    it('keeps an operator read when a later sync replays the same unread counters', async () => {
      const cookieAcct = await createCookieAccount(tenantAId, '126', 'read_sticky');
      const base = {
        tenantId: tenantAId,
        accountId: cookieAcct.id,
        conversationId: '84001-126',
        counterpartyId: '84001',
        mode: 'cookie' as const,
        lastMessageDirection: 'inbound' as const,
      };
      const unread = await env.store.conversations.upsert({
        ...base,
        lastMessageId: 'in-1',
        lastMessageAt: 5_000,
        latestInboundMessageId: 'in-1',
        latestInboundMessageAt: 5_000,
        unreadCount: 2,
        isUnread: true,
      });
      expect((await app.inject({ method: 'POST', url: `/v1/inbox/${unread.id}/read`, headers: auth() })).statusCode).toBe(200);

      // X still reports the thread unread on the next cookie sync: the operator's read must win.
      const replayed = await env.store.conversations.upsert({
        ...base,
        lastMessageId: 'in-1',
        lastMessageAt: 5_000,
        latestInboundMessageId: 'in-1',
        latestInboundMessageAt: 5_000,
        lastReadEventId: null,
        unreadCount: 2,
        isUnread: true,
      });
      expect(replayed).toMatchObject({ isUnread: false, unreadCount: 0, lastReadEventId: 'in-1' });

      // A genuinely newer inbound message makes it unread again.
      const newer = await env.store.conversations.upsert({
        ...base,
        lastMessageId: 'in-2',
        lastMessageAt: 6_000,
        latestInboundMessageId: 'in-2',
        latestInboundMessageAt: 6_000,
        unreadCount: 1,
        isUnread: true,
      });
      expect(newer).toMatchObject({ isUnread: true, unreadCount: 1 });
    });

    it('does not recreate or list conversations of a deleted account', async () => {
      const officialAcct = await createOfficialAccount(tenantAId, '127', 'deleted_mid_sync');
      const orphanId = `${officialAcct.id}_85001-127`;
      await env.store.db.collection('conversations').doc(orphanId).set({
        tenantId: tenantAId,
        accountId: officialAcct.id,
        conversationId: '85001-127',
        counterpartyId: '85001',
        lastMessageAt: 7_000,
        isUnread: true,
        unreadCount: 1,
      });
      expect((await app.inject({ method: 'DELETE', url: `/v1/accounts/${officialAcct.id}`, headers: auth() })).statusCode).toBe(204);

      // A sync job that was already running tries to project after the delete.
      await expect(
        env.store.conversations.upsert({
          tenantId: tenantAId,
          accountId: officialAcct.id,
          conversationId: '85002-127',
          counterpartyId: '85002',
          mode: 'official',
          lastMessageAt: 8_000,
          unreadCount: 1,
          isUnread: true,
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect((await env.store.db.collection('conversations').doc(`${officialAcct.id}_85002-127`).get()).exists).toBe(false);

      // Even a leftover projection document is hidden from the unified inbox.
      await env.store.db.collection('conversations').doc(orphanId).set({
        tenantId: tenantAId,
        accountId: officialAcct.id,
        conversationId: '85001-127',
        counterpartyId: '85001',
        lastMessageAt: 7_000,
        isUnread: true,
        unreadCount: 1,
      });
      const inbox = await app.inject({ method: 'GET', url: '/v1/inbox', headers: auth() });
      expect(inbox.json().items.map((item: { id: string }) => item.id)).not.toContain(orphanId);
    });

    it('returns official-dms events even when the conversation projection fails', async () => {
      const officialAcct = await createOfficialAccount(tenantAId, '128', 'projection_fails');
      stubOfficialX([
        { id: '8801', sender_id: '86001', dm_conversation_id: '86001-128', text: 'hi there', created_at: '2026-12-08T11:00:00.000Z' },
      ]);
      const upsertSpy = vi.spyOn(env.store.conversations, 'upsert').mockRejectedValueOnce(new Error('transaction contention'));
      try {
        const res = await app.inject({ method: 'GET', url: `/v1/accounts/${officialAcct.id}/official-dms`, headers: auth() });
        expect(res.statusCode).toBe(200);
        expect(res.json().events.map((event: { eventId: string }) => event.eventId)).toEqual(['8801']);
        expect(await env.store.messages.get(officialAcct.id, '8801')).not.toBeNull();
      } finally {
        upsertSpy.mockRestore();
      }
    });

    it('walks past already-stored official events instead of stopping, then stops at the high-water mark', async () => {
      const officialAcct = await createOfficialAccount(tenantAId, '120', 'gap_walk');
      const event = (id: string, minute: number, text = `msg ${id}`) => ({
        id,
        sender_id: '87001',
        text,
        created_at: `2026-12-08T10:${String(minute).padStart(2, '0')}:00.000Z`,
      });
      const pages = [
        [event('905', 50), event('904', 40)],
        [event('903', 30, 'Stop texting me'), event('902', 20)],
        [event('901', 10)],
      ];
      stubPagedOfficialX(pages);

      // GET /official-dms already stored the newest page, as an operator read would.
      const firstPage = await app.inject({ method: 'GET', url: `/v1/accounts/${officialAcct.id}/official-dms`, headers: auth() });
      expect(firstPage.statusCode).toBe(200);

      const tokens = stubPagedOfficialX(pages);
      await syncAccountInbox({ store: env.store, config: env.config, account: (await env.store.accounts.getUnscoped(officialAcct.id))! });
      expect(tokens).toEqual([null, 'page-1', 'page-2']);
      for (const id of ['903', '902', '901']) expect(await env.store.messages.get(officialAcct.id, id)).not.toBeNull();
      expect(await env.store.optOuts.isOptedOut(tenantAId, '87001')).toBe(true);
      expect((await env.store.accounts.getUnscoped(officialAcct.id))?.officialDmSync).toMatchObject({
        highWaterAt: Date.parse('2026-12-08T10:50:00.000Z'),
        resume: null,
      });

      // Next pass: one new event on top. It stops as soon as it reaches the high-water mark.
      const nextTokens = stubPagedOfficialX([[event('906', 55), ...pages[0]!], pages[1]!, pages[2]!]);
      await syncAccountInbox({ store: env.store, config: env.config, account: (await env.store.accounts.getUnscoped(officialAcct.id))! });
      expect(nextTokens).toEqual([null]);
      expect(await env.store.messages.get(officialAcct.id, '906')).not.toBeNull();
    });

    describe('review round 2', () => {
      /** One-to-one cookie inbox conversation fixture with a single inbound message. */
      const cookieThread = (selfId: string, peerId: string, messageId: string, text: string, at: number) => {
        const conversationId = `${selfId}-${peerId}`;
        return {
          conversationId,
          participantIds: [selfId, peerId],
          participants: [{ userId: peerId, screenName: `peer_${peerId}`, name: 'Peer' }],
          isGroupConversation: false,
          unreadCount: 1,
          isUnread: true,
          unreadCountTruncated: false,
          latestInboundMessageAt: at,
          inboxMessages: [
            { id: messageId, conversationId, text, senderId: peerId, recipientId: selfId, createdAt: at, direction: 'inbound' as const },
          ],
          messagesSinceReadEvent: [],
          requiresConversationFetch: false,
          lastMessage: { id: messageId, text, createdAt: at, senderId: peerId, recipientId: selfId },
        };
      };

      async function createDualAccount(tenantId: string, xUserId: string, screenName: string) {
        const acct = await createCookieAccount(tenantId, xUserId, screenName);
        await env.store.oauth.saveTokens({
          tenantId,
          accountId: acct.id,
          xUserId,
          tokens: {
            accessToken: `AT_${xUserId}`,
            refreshToken: `RT_${xUserId}`,
            expiresAt: Date.now() + 3_600_000,
            scope: 'tweet.read tweet.write users.read dm.read dm.write offline.access',
          },
        });
        return acct;
      }

      const freshAccount = async (id: string) => (await env.store.accounts.getUnscoped(id))!;
      const cookieClientFor = async (id: string) => (await xops.clientFor(env.store, id)).client;

      it('upgrades a manual opt-out to stop_reply when STOP arrives, so DELETE can no longer clear it', async () => {
        const officialAcct = await createOfficialAccount(tenantAId, '130', 'manual_then_stop');
        const manual = await app.inject({ method: 'POST', url: '/v1/opt-outs', headers: auth(), payload: { xUserId: '90001' } });
        expect(manual.statusCode).toBe(201);
        expect((await env.store.optOuts.get(tenantAId, '90001'))?.source).toBe('manual');

        await ingestOfficialDmEvents({
          store: env.store,
          account: officialAcct,
          events: [
            { eventId: '9101', eventType: 'MessageCreate', conversationId: '130-90001', senderId: '90001', text: 'STOP', createdAt: 2_000, mediaKeys: [] },
          ],
        });
        expect(await env.store.optOuts.get(tenantAId, '90001')).toMatchObject({
          source: 'stop_reply',
          messageId: '9101',
          accountId: officialAcct.id,
        });

        const cleared = await app.inject({ method: 'DELETE', url: '/v1/opt-outs/90001', headers: auth() });
        expect(cleared.statusCode).toBe(403);
        expect(await env.store.optOuts.isOptedOut(tenantAId, '90001')).toBe(true);
      });

      it('upgrades the row even when the STOP message was already stored by an earlier read', async () => {
        const officialAcct = await createOfficialAccount(tenantAId, '131', 'stop_already_stored');
        const stopEvent = { eventId: '9201', eventType: 'MessageCreate' as const, conversationId: '131-90002', senderId: '90002', text: 'stop', createdAt: 3_000, mediaKeys: [] };
        await env.store.messages.record({
          tenantId: tenantAId,
          accountId: officialAcct.id,
          conversationId: '131-90002',
          xMessageId: '9201',
          direction: 'inbound',
          counterpartyId: '90002',
          text: 'stop',
          sentAt: 3_000,
          jobId: null,
          channel: 'official',
        });
        await env.store.optOuts.recordOrUpgrade({ tenantId: tenantAId, xUserId: '90002', source: 'manual' });

        await ingestOfficialDmEvents({ store: env.store, account: officialAcct, events: [stopEvent] });
        expect((await env.store.optOuts.get(tenantAId, '90002'))?.source).toBe('stop_reply');
      });

      it('walks cookie inbox pages with the cursor so a STOP past the first page is recorded', async () => {
        const cookieAcct = await createCookieAccount(tenantAId, '132', 'cookie_walk');
        const calls: { kind: string; cursor: string | null }[] = [];
        mockGetInbox.mockImplementation(async (args: { kind: string; cursor?: string }) => {
          calls.push({ kind: args.kind, cursor: args.cursor ?? null });
          if (args.kind === 'untrusted') return { conversations: [], nextCursor: undefined, hasNextPage: false };
          if (!args.cursor) return { conversations: [cookieThread('132', '90011', 'c-11', 'hello', 9_000)], nextCursor: 'older-1', hasNextPage: false };
          return { conversations: [cookieThread('132', '90012', 'c-12', 'STOP', 8_000)], nextCursor: undefined, hasNextPage: false };
        });

        await syncAccountInbox({ store: env.store, config: env.config, account: await freshAccount(cookieAcct.id), client: await cookieClientFor(cookieAcct.id) });
        expect(calls).toEqual([
          { kind: 'trusted', cursor: null },
          { kind: 'trusted', cursor: 'older-1' },
          { kind: 'untrusted', cursor: null },
        ]);
        expect(await env.store.optOuts.isOptedOut(tenantAId, '90012')).toBe(true);
        expect((await freshAccount(cookieAcct.id)).cookieInboxSync?.trusted).toMatchObject({ highWaterAt: 9_000, resume: null });

        // Next pass: the first page already reaches the high-water mark, so it stops there.
        calls.length = 0;
        await syncAccountInbox({ store: env.store, config: env.config, account: await freshAccount(cookieAcct.id), client: await cookieClientFor(cookieAcct.id) });
        expect(calls).toEqual([
          { kind: 'trusted', cursor: null },
          { kind: 'untrusted', cursor: null },
        ]);
      });

      it('fails the sync and keeps the untrusted walk state when the message-request inbox cannot be read', async () => {
        const cookieAcct = await createCookieAccount(tenantAId, '133', 'untrusted_fails');
        mockGetInbox.mockImplementation(async (args: { kind: string }) => {
          if (args.kind === 'untrusted') throw new Error('untrusted inbox 503');
          return { conversations: [cookieThread('133', '90021', 'c-21', 'hi', 10_000)], nextCursor: undefined, hasNextPage: false };
        });
        await expect(
          syncAccountInbox({ store: env.store, config: env.config, account: await freshAccount(cookieAcct.id), client: await cookieClientFor(cookieAcct.id) }),
        ).rejects.toThrow('untrusted inbox 503');
        const state = (await freshAccount(cookieAcct.id)).cookieInboxSync;
        expect(state?.trusted?.highWaterAt).toBe(10_000);
        expect(state?.untrusted ?? null).toBeNull();
        expect(await env.store.conversations.get(tenantAId, cookieAcct.id, '133-90021')).not.toBeNull();
      });

      it('routes replies by the thread mode on a dual account, keeps body.mode as an override, and reports NO_CHANNEL / NO_SESSION', async () => {
        const dualAcct = await createDualAccount(tenantAId, '134', 'dual_routing');
        await ingestCookieInboxConversations({
          store: env.store,
          account: dualAcct,
          conversations: [cookieThread('134', '90031', 'c-31', 'cookie only thread', 11_000)],
        });

        const cookieThreadReply = await app.inject({
          method: 'POST',
          url: `/v1/accounts/${dualAcct.id}/inbox/90031/reply`,
          headers: auth(),
          payload: { text: 'Answer by cookie' },
        });
        expect(cookieThreadReply.statusCode).toBe(202);
        expect(cookieThreadReply.json().mode).toBe('cookie');

        const sentReplies = stubOfficialX([
          { id: '9301', sender_id: '90032', dm_conversation_id: '134-90032', text: 'official thread', created_at: '2026-12-08T10:00:00.000Z' },
        ]);
        await app.inject({ method: 'GET', url: `/v1/accounts/${dualAcct.id}/official-dms`, headers: auth() });
        const forcedCookie = await app.inject({
          method: 'POST',
          url: `/v1/accounts/${dualAcct.id}/inbox/90032/reply`,
          headers: auth(),
          payload: { text: 'Override to cookie', mode: 'cookie' },
        });
        expect(forcedCookie.statusCode).toBe(202);
        const official = await app.inject({
          method: 'POST',
          url: `/v1/accounts/${dualAcct.id}/inbox/90032/reply`,
          headers: auth(),
          payload: { text: 'Answer officially' },
        });
        expect(official.statusCode).toBe(201);
        expect(sentReplies).toHaveLength(1);

        const noChannelAcct = await env.store.accounts.create({ tenantId: tenantAId, xUserId: '135', screenName: 'no_channel_reply' });
        const noChannel = await app.inject({
          method: 'POST',
          url: `/v1/accounts/${noChannelAcct.id}/inbox/90033/reply`,
          headers: auth(),
          payload: { text: 'hello' },
        });
        expect(noChannel.statusCode).toBe(409);
        expect(noChannel.json().error.code).toBe('NO_CHANNEL');

        const officialOnly = await createOfficialAccount(tenantAId, '136', 'official_only_reply');
        const noSession = await app.inject({
          method: 'POST',
          url: `/v1/accounts/${officialOnly.id}/inbox/90034/reply`,
          headers: auth(),
          payload: { text: 'hello', mode: 'cookie' },
        });
        expect(noSession.statusCode).toBe(409);
        expect(noSession.json().error.code).toBe('NO_SESSION');
      });

      it('does not send a second official DM when the outbound message row could not be written', async () => {
        const officialAcct = await createOfficialAccount(tenantAId, '137', 'swallowed_write');
        const sentReplies = stubOfficialX([
          { id: '9401', sender_id: '90041', dm_conversation_id: '137-90041', text: 'Need pricing', created_at: '2026-12-08T10:00:00.000Z' },
        ]);
        await app.inject({ method: 'GET', url: `/v1/accounts/${officialAcct.id}/official-dms`, headers: auth() });

        const recordSpy = vi.spyOn(env.store.messages, 'record').mockRejectedValue(new Error('firestore down'));
        try {
          const first = await app.inject({
            method: 'POST',
            url: `/v1/accounts/${officialAcct.id}/inbox/90041/reply`,
            headers: auth(),
            payload: { text: 'Pricing attached', inReplyToEventId: '9401' },
          });
          expect(first.statusCode).toBe(201);
        } finally {
          recordSpy.mockRestore();
        }
        expect(await env.store.messages.get(officialAcct.id, '9500')).toBeNull();

        const retry = await app.inject({
          method: 'POST',
          url: `/v1/accounts/${officialAcct.id}/inbox/90041/reply`,
          headers: auth(),
          payload: { text: 'Pricing attached', inReplyToEventId: '9401' },
        });
        expect(retry.statusCode).toBe(409);
        expect(retry.json().error.code).toBe('ALREADY_REPLIED');
        expect(sentReplies).toHaveLength(1);
      });

      it('frees the reply claim when X refuses the DM, so the operator can retry', async () => {
        const officialAcct = await createOfficialAccount(tenantAId, '138', 'x_refuses');
        stubOfficialX([
          { id: '9451', sender_id: '90045', dm_conversation_id: '138-90045', text: 'hello', created_at: '2026-12-08T10:00:00.000Z' },
        ]);
        await app.inject({ method: 'GET', url: `/v1/accounts/${officialAcct.id}/official-dms`, headers: auth() });
        vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ title: 'Service Unavailable' }), { status: 503 }));
        const refused = await app.inject({
          method: 'POST',
          url: `/v1/accounts/${officialAcct.id}/inbox/90045/reply`,
          headers: auth(),
          payload: { text: 'hi', inReplyToEventId: '9451' },
        });
        expect(refused.statusCode).toBeGreaterThanOrEqual(400);

        const sentReplies = stubOfficialX([]);
        const retry = await app.inject({
          method: 'POST',
          url: `/v1/accounts/${officialAcct.id}/inbox/90045/reply`,
          headers: auth(),
          payload: { text: 'hi', inReplyToEventId: '9451' },
        });
        expect(retry.statusCode).toBe(201);
        expect(sentReplies).toHaveLength(1);
      });

      it('locks cookie replies per recipient and blocks them on a stored STOP that sync missed', async () => {
        const cookieAcct = await createCookieAccount(tenantAId, '139', 'cookie_reply_guard');
        await env.store.locks.acquire(`reply:${cookieAcct.id}:90051`, 'someone-else', 30_000);
        const locked = await app.inject({
          method: 'POST',
          url: `/v1/accounts/${cookieAcct.id}/inbox/90051/reply`,
          headers: auth(),
          payload: { text: 'hi' },
        });
        expect(locked.statusCode).toBe(409);
        expect(locked.json().error.code).toBe('REPLY_IN_PROGRESS');

        await env.store.messages.record({
          tenantId: tenantAId,
          accountId: cookieAcct.id,
          conversationId: '139-90052',
          xMessageId: 'c-52',
          direction: 'inbound',
          counterpartyId: '90052',
          text: 'Stop messaging me',
          sentAt: 12_000,
          jobId: null,
        });
        const blocked = await app.inject({
          method: 'POST',
          url: `/v1/accounts/${cookieAcct.id}/inbox/90052/reply`,
          headers: auth(),
          payload: { text: 'hi' },
        });
        expect(blocked.statusCode).toBe(409);
        expect(blocked.json().error.code).toBe('OPTED_OUT');
        expect((await env.store.optOuts.get(tenantAId, '90052'))?.source).toBe('stop_reply');
        expect(await env.store.jobs.list(tenantAId, { accountId: cookieAcct.id })).toHaveLength(0);
      });

      it('keeps walking the official feed past an empty page that still has a next token', async () => {
        const officialAcct = await createOfficialAccount(tenantAId, '140', 'empty_page');
        await env.store.accounts.setOfficialDmSyncState(officialAcct.id, {
          highWaterAt: Date.parse('2026-12-08T09:00:00.000Z'),
          resume: null,
        });
        const tokens = stubPagedOfficialX([
          [],
          [{ id: '9601', sender_id: '90061', text: 'STOP', created_at: '2026-12-08T10:00:00.000Z' }],
          [{ id: '9600', sender_id: '90062', text: 'old', created_at: '2026-12-08T08:00:00.000Z' }],
        ]);
        await syncAccountInbox({ store: env.store, config: env.config, account: await freshAccount(officialAcct.id) });
        expect(tokens).toEqual([null, 'page-1', 'page-2']);
        expect(await env.store.optOuts.isOptedOut(tenantAId, '90061')).toBe(true);
        expect((await freshAccount(officialAcct.id)).officialDmSync).toMatchObject({
          highWaterAt: Date.parse('2026-12-08T10:00:00.000Z'),
          resume: null,
        });
      });

      it('leaves official reads for live requests when background sync has used its share', async () => {
        const officialAcct = await createOfficialAccount(tenantAId, '141', 'budget_reserve');
        for (let i = 0; i < 12; i += 1) await consumeOfficialDmReadBudget(env.store, officialAcct.id);
        const tokens = stubPagedOfficialX([[{ id: '9701', sender_id: '90071', text: 'hi', created_at: '2026-12-08T10:00:00.000Z' }]]);

        await syncAccountInbox({ store: env.store, config: env.config, account: await freshAccount(officialAcct.id) });
        expect(tokens).toEqual([]);

        const live = await app.inject({ method: 'GET', url: `/v1/accounts/${officialAcct.id}/official-dms`, headers: auth() });
        expect(live.statusCode).toBe(200);
      });

      it('runs an official-only inbox.sync while another worker holds the account lock', async () => {
        const officialAcct = await createOfficialAccount(tenantAId, '142', 'no_cookie_lock');
        await env.store.locks.acquire(officialAcct.id, 'cookie-worker-elsewhere', 60_000);
        stubOfficialX([
          { id: '9801', sender_id: '90081', dm_conversation_id: '142-90081', text: 'hello', created_at: '2026-12-08T10:00:00.000Z' },
        ]);
        const dispatcher = newDispatcher();
        dispatcher.start();
        try {
          expect(await dispatcher.scheduleDueInboxSyncs()).toBe(1);
          await dispatcher.drain();
          for (let i = 0; i < 60; i += 1) {
            if (await env.store.conversations.get(tenantAId, officialAcct.id, '142-90081')) break;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        } finally {
          await dispatcher.stop();
        }
        expect(await env.store.conversations.get(tenantAId, officialAcct.id, '142-90081')).not.toBeNull();
        expect(await env.store.locks.owner(officialAcct.id)).toBe('cookie-worker-elsewhere');
      });

      it('derives the conversation opt-out badge from the opt-out row, so clearing it heals the badge', async () => {
        const cookieAcct = await createCookieAccount(tenantAId, '143', 'badge_heals');
        const thread = {
          tenantId: tenantAId,
          accountId: cookieAcct.id,
          conversationId: '143-90091',
          counterpartyId: '90091',
          mode: 'cookie' as const,
          unreadCount: 0,
          isUnread: false,
        };
        await app.inject({ method: 'POST', url: '/v1/opt-outs', headers: auth(), payload: { xUserId: '90091' } });
        expect((await env.store.conversations.upsert({ ...thread, lastMessageAt: 1_000 })).optedOut).toBe(true);

        await app.inject({ method: 'DELETE', url: '/v1/opt-outs/90091', headers: auth() });
        // A stale `optedOut: true` already on the document must not survive the next projection.
        await env.store.db.collection('conversations').doc(`${cookieAcct.id}_143-90091`).update({ optedOut: true });
        expect((await env.store.conversations.upsert({ ...thread, lastMessageAt: 2_000 })).optedOut).toBe(false);
      });

      it('keeps the lead opted out when a STOP lands while a manual opt-out is being cleared', async () => {
        await env.store.crmLeads.upsertMany({
          tenantId: tenantAId,
          source: 'search',
          leads: [{ xUserId: '90101', username: 'racy_lead', displayName: 'Racy', followerCount: 1, followingCount: 1, isVerified: false }],
        });
        await app.inject({ method: 'PATCH', url: '/v1/leads/90101', headers: auth(), payload: { optedOut: true } });

        const removeManual = env.store.optOuts.removeManual.bind(env.store.optOuts);
        const spy = vi.spyOn(env.store.optOuts, 'removeManual').mockImplementationOnce(async (tenantId, xUserId) => {
          const removed = await removeManual(tenantId, xUserId);
          await recordOptOut({ store: env.store, tenantId, xUserId, source: 'stop_reply', messageId: 'stop-mid-clear' });
          return removed;
        });
        try {
          // The STOP already mirrored onto the CRM lead, so the CRM write that would clear it refuses.
          const res = await app.inject({ method: 'PATCH', url: '/v1/leads/90101', headers: auth(), payload: { optedOut: false } });
          expect(res.statusCode).toBe(403);
        } finally {
          spy.mockRestore();
        }
        expect((await env.store.crmLeads.get(tenantAId, '90101'))?.optedOut).toBe(true);
        expect((await env.store.optOuts.get(tenantAId, '90101'))?.source).toBe('stop_reply');
      });

      it('restores the inbox badge when a STOP lands while DELETE /v1/opt-outs clears a non-CRM person', async () => {
        const cookieAcct = await createCookieAccount(tenantAId, '146', 'racy_delete');
        await app.inject({ method: 'POST', url: '/v1/opt-outs', headers: auth(), payload: { xUserId: '90141' } });
        await env.store.conversations.upsert({
          tenantId: tenantAId,
          accountId: cookieAcct.id,
          conversationId: '146-90141',
          counterpartyId: '90141',
          mode: 'cookie',
          lastMessageAt: 1_000,
          unreadCount: 0,
          isUnread: false,
        });

        const removeManual = env.store.optOuts.removeManual.bind(env.store.optOuts);
        const spy = vi.spyOn(env.store.optOuts, 'removeManual').mockImplementationOnce(async (tenantId, xUserId) => {
          const removed = await removeManual(tenantId, xUserId);
          await recordOptOut({ store: env.store, tenantId, xUserId, source: 'stop_reply', messageId: 'stop-mid-delete' });
          return removed;
        });
        try {
          const res = await app.inject({ method: 'DELETE', url: '/v1/opt-outs/90141', headers: auth() });
          expect(res.statusCode).toBe(200);
          expect(res.json()).toEqual({ optedOut: true, removed: true });
        } finally {
          spy.mockRestore();
        }
        expect((await env.store.conversations.get(tenantAId, cookieAcct.id, '146-90141'))?.optedOut).toBe(true);
      });

      it('refuses to clear a STOP opt-out through PATCH /v1/leads/:id without touching the CRM flag', async () => {
        await env.store.crmLeads.upsertMany({
          tenantId: tenantAId,
          source: 'search',
          leads: [{ xUserId: '90111', username: 'stop_lead', displayName: 'Stop', followerCount: 1, followingCount: 1, isVerified: false }],
        });
        await recordOptOut({ store: env.store, tenantId: tenantAId, xUserId: '90111', source: 'stop_reply', messageId: 'm-1' });
        const res = await app.inject({ method: 'PATCH', url: '/v1/leads/90111', headers: auth(), payload: { optedOut: false } });
        expect(res.statusCode).toBe(403);
        expect((await env.store.crmLeads.get(tenantAId, '90111'))?.optedOut).toBe(true);

        const bulk = await app.inject({ method: 'PATCH', url: '/v1/leads', headers: auth(), payload: { ids: ['90111'], optedOut: false } });
        expect(bulk.statusCode).toBe(200);
        expect(bulk.json().results).toEqual([expect.objectContaining({ id: '90111', ok: false, error: 'forbidden' })]);
        expect((await env.store.crmLeads.get(tenantAId, '90111'))?.optedOut).toBe(true);
      });

      it('marks a thread read even when it has no inbound message id', async () => {
        const cookieAcct = await createCookieAccount(tenantAId, '144', 'read_no_inbound');
        const conversation = await env.store.conversations.upsert({
          tenantId: tenantAId,
          accountId: cookieAcct.id,
          conversationId: '144-90121',
          counterpartyId: '90121',
          mode: 'cookie',
          lastMessageDirection: 'outbound',
          lastMessageAt: 1_000,
          unreadCount: 0,
          isUnread: false,
        });
        const res = await app.inject({ method: 'POST', url: `/v1/inbox/${conversation.id}/read`, headers: auth() });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ isUnread: false, unreadCount: 0, lastReadEventId: null });
      });

      it("does not let tenant B mark-read or reply on tenant A's ids", async () => {
        const cookieAcct = await createCookieAccount(tenantAId, '145', 'tenant_a_only');
        const conversation = await env.store.conversations.upsert({
          tenantId: tenantAId,
          accountId: cookieAcct.id,
          conversationId: '145-90131',
          counterpartyId: '90131',
          mode: 'cookie',
          lastMessageAt: 1_000,
          latestInboundMessageId: 'in-1',
          latestInboundMessageAt: 1_000,
          unreadCount: 1,
          isUnread: true,
        });
        const markRead = await app.inject({ method: 'POST', url: `/v1/inbox/${conversation.id}/read`, headers: auth(keyB) });
        expect(markRead.statusCode).toBe(404);
        expect((await env.store.conversations.get(tenantAId, cookieAcct.id, '145-90131'))?.isUnread).toBe(true);

        const reply = await app.inject({
          method: 'POST',
          url: `/v1/accounts/${cookieAcct.id}/inbox/90131/reply`,
          headers: auth(keyB),
          payload: { text: 'not yours' },
        });
        expect(reply.statusCode).toBe(404);
        expect(await env.store.jobs.list(tenantAId, { accountId: cookieAcct.id })).toHaveLength(0);
      });
      it('returns the same queued job to concurrent cookie replies that share an Idempotency-Key', async () => {
        const cookieAcct = await createCookieAccount(tenantAId, '147', 'idem_concurrent');
        const send = () =>
          app.inject({
            method: 'POST',
            url: `/v1/accounts/${cookieAcct.id}/inbox/90151/reply`,
            headers: { ...auth(), 'idempotency-key': 'same-key-1' },
            payload: { text: 'only once' },
          });
        const [first, second] = await Promise.all([send(), send()]);
        expect([first.statusCode, second.statusCode]).toEqual([202, 202]);
        expect(first.json().job.id).toBe(second.json().job.id);
        expect(await env.store.jobs.list(tenantAId, { accountId: cookieAcct.id })).toHaveLength(1);
      });

      it('frees the Idempotency-Key when a stored STOP blocks the cookie reply', async () => {
        const cookieAcct = await createCookieAccount(tenantAId, '148', 'idem_freed');
        await env.store.messages.record({
          tenantId: tenantAId,
          accountId: cookieAcct.id,
          conversationId: '148-90161',
          xMessageId: 'c-61',
          direction: 'inbound',
          counterpartyId: '90161',
          text: 'unsubscribe',
          sentAt: 1_000,
          jobId: null,
        });
        const blocked = await app.inject({
          method: 'POST',
          url: `/v1/accounts/${cookieAcct.id}/inbox/90161/reply`,
          headers: { ...auth(), 'idempotency-key': 'freed-key' },
          payload: { text: 'hi' },
        });
        expect(blocked.json().error.code).toBe('OPTED_OUT');
        const keyDocs = await env.store.db.collection('idempotencyKeys').where('tenantId', '==', tenantAId).get();
        expect(keyDocs.docs.filter((doc) => doc.data().scope === 'inbox.reply')).toHaveLength(0);
      });

      it('returns bulk opt-out results in request order with STOP leads marked forbidden', async () => {
        await env.store.crmLeads.upsertMany({
          tenantId: tenantAId,
          source: 'search',
          leads: ['90171', '90172', '90173'].map((xUserId) => ({
            xUserId,
            username: `bulk_${xUserId}`,
            displayName: 'Bulk',
            followerCount: 1,
            followingCount: 1,
            isVerified: false,
          })),
        });
        await app.inject({ method: 'PATCH', url: '/v1/leads', headers: auth(), payload: { ids: ['90171', '90172', '90173'], optedOut: true } });
        await recordOptOut({ store: env.store, tenantId: tenantAId, xUserId: '90172', source: 'stop_reply', messageId: 'm-2' });

        const res = await app.inject({
          method: 'PATCH',
          url: '/v1/leads',
          headers: auth(),
          payload: { ids: ['90173', '90172', '90171', '99999'], optedOut: false },
        });
        expect(res.statusCode).toBe(200);
        const results = res.json().results as { id: string; ok: boolean; error?: string }[];
        expect(results.map((item) => [item.id, item.ok, item.error ?? null])).toEqual([
          ['90173', true, null],
          ['90172', false, 'forbidden'],
          ['90171', true, null],
          ['99999', false, 'not_found'],
        ]);
        expect(res.json().updated).toBe(2);
        expect(await env.store.optOuts.isOptedOut(tenantAId, '90171')).toBe(false);
        expect(await env.store.optOuts.isOptedOut(tenantAId, '90172')).toBe(true);
        expect((await env.store.crmLeads.get(tenantAId, '90172'))?.optedOut).toBe(true);
      });

      it('skips an official-lane inbox.sync whose account became cookie-only, without a cookie client or the lock', async () => {
        const cookieAcct = await createCookieAccount(tenantAId, '149', 'mode_changed');
        await env.store.locks.acquire(cookieAcct.id, 'cookie-worker-elsewhere', 60_000);
        const job = await env.store.jobs.enqueue({
          tenantId: tenantAId,
          accountId: cookieAcct.id,
          type: 'inbox.sync',
          payload: { mode: 'official' },
          priority: 0,
        });
        const dispatcher = newDispatcher();
        dispatcher.start();
        try {
          await dispatcher.drain();
          for (let i = 0; i < 60; i += 1) {
            if ((await env.store.jobs.get(tenantAId, job.id))?.status === 'succeeded') break;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        } finally {
          await dispatcher.stop();
        }
        expect(await env.store.jobs.get(tenantAId, job.id)).toMatchObject({
          status: 'succeeded',
          result: { mode: 'skipped', reason: 'MODE_CHANGED' },
        });
        expect(mockGetInbox).not.toHaveBeenCalled();
        expect(await env.store.locks.owner(cookieAcct.id)).toBe('cookie-worker-elsewhere');
      });
    });
  });
});
