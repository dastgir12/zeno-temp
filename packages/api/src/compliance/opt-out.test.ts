import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dispatcher } from '../dispatcher/dispatcher.js';
import { defaultHandlers } from '../dispatcher/handlers.js';
import type { XOps } from '../routes/deps.js';
import { buildServer } from '../server.js';
import { createTestEnv, EMULATOR_HOST, fakeClient, silentLog, type TestEnv } from '../test-support.js';
import { optOutHooks, recordOptOut, type OptOutEvent } from './opt-out.js';

const OAUTH = {
  X_OAUTH_CLIENT_ID: 'test-client-id',
  X_OAUTH_CLIENT_SECRET: 'test-secret',
  X_OAUTH_REDIRECT_URI: 'https://xeno.test/oauth/x/callback',
};

describe.skipIf(!EMULATOR_HOST)('opt-out foundation (emulator)', () => {
  let env: TestEnv;
  let app: FastifyInstance;
  let tenantAId: string;
  let tenantBId: string;
  let keyA: string;
  let keyB: string;
  let acctA1Id: string;
  let acctB1Id: string;

  const mockSendDM = vi.fn(async () => ({ conversationId: 'conv-1', messageId: 'msg-1' }));
  const mockLookupUser = vi.fn(async (screenName: string) => ({
    userId: screenName === 'stopped_user' ? '90001' : '90002',
    screenName,
    canDm: true,
  }));
  const mockWarmup = vi.fn(async () => undefined);

  const xops: XOps = {
    identifySession: vi.fn(),
    identifyLoginSession: vi.fn(),
    clientFor: vi.fn(),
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
    mockSendDM.mockReset();
    mockSendDM.mockResolvedValue({ conversationId: 'conv-1', messageId: 'msg-1' });
    mockLookupUser.mockReset();
    mockLookupUser.mockImplementation(async (screenName: string) => ({
      userId: screenName === 'stopped_user' ? '90001' : '90002',
      screenName,
      canDm: true,
    }));
    mockWarmup.mockReset();
    mockWarmup.mockResolvedValue(undefined);

    const tenantA = await env.store.tenants.create({ name: 'Tenant A', plan: 'pro' });
    const tenantB = await env.store.tenants.create({ name: 'Tenant B', plan: 'pro' });
    tenantAId = tenantA.id;
    tenantBId = tenantB.id;
    keyA = (await env.store.apiKeys.create({ tenantId: tenantAId, label: 'a', scopes: ['inbox', 'dm', 'accounts', 'leads'] })).key;
    keyB = (await env.store.apiKeys.create({ tenantId: tenantBId, label: 'b', scopes: ['inbox', 'dm', 'accounts', 'leads'] })).key;

    const acctA1 = await env.store.accounts.create({ tenantId: tenantAId, xUserId: '100', screenName: 'sender_a' });
    const acctB1 = await env.store.accounts.create({ tenantId: tenantBId, xUserId: '200', screenName: 'sender_b' });
    acctA1Id = acctA1.id;
    acctB1Id = acctB1.id;

    await env.store.oauth.saveTokens({
      tenantId: tenantAId,
      accountId: acctA1Id,
      xUserId: '100',
      tokens: {
        accessToken: 'AT_A',
        refreshToken: 'RT_A',
        expiresAt: Date.now() + 3_600_000,
        scope: 'tweet.read tweet.write users.read dm.read dm.write offline.access',
      },
    });
    await env.store.oauth.saveTokens({
      tenantId: tenantBId,
      accountId: acctB1Id,
      xUserId: '200',
      tokens: {
        accessToken: 'AT_B',
        refreshToken: 'RT_B',
        expiresAt: Date.now() + 3_600_000,
        scope: 'tweet.read tweet.write users.read dm.read dm.write offline.access',
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  function stubOfficialDm(opts: { inboundId: string; senderId: string; selfId: string; text: string }) {
    const convo = `${opts.senderId}-${opts.selfId}`;
    const sent: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://api.x.com/2/dm_events')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: opts.inboundId,
                event_type: 'MessageCreate',
                dm_conversation_id: convo,
                sender_id: opts.senderId,
                text: opts.text,
                created_at: '2026-12-08T10:00:00.000Z',
              },
            ],
            meta: { result_count: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (/\/2\/dm_conversations\/[^/]+\/messages$/.test(url) && init?.method === 'POST') {
        sent.push(url);
        return new Response(
          JSON.stringify({ data: { dm_conversation_id: convo, dm_event_id: '99999' } }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    return sent;
  }

  it('recordOrUpgrade creates once, and a later manual call never overwrites a STOP row', async () => {
    const first = await env.store.optOuts.recordOrUpgrade({
      tenantId: tenantAId,
      xUserId: '5001',
      source: 'stop_reply',
      accountId: acctA1Id,
      messageId: 'msg-first',
      createdAt: 1_700_000_000_000,
    });
    expect(first).toEqual({ created: true, upgraded: false });

    const second = await env.store.optOuts.recordOrUpgrade({
      tenantId: tenantAId,
      xUserId: '5001',
      source: 'manual',
      accountId: 'other-acct',
      messageId: 'msg-second',
      createdAt: 1_700_000_999_000,
    });
    expect(second).toEqual({ created: false, upgraded: false });

    const stored = await env.store.optOuts.get(tenantAId, '5001');
    expect(stored).toMatchObject({
      tenantId: tenantAId,
      xUserId: '5001',
      source: 'stop_reply',
      accountId: acctA1Id,
      messageId: 'msg-first',
      createdAt: 1_700_000_000_000,
    });
  });

  it('fires opt-out hooks strictly once per unique opt-out and isolates throwing listeners', async () => {
    const received: OptOutEvent[] = [];
    const warnSpy = vi.fn();

    const unsubGood = optOutHooks.onOptOut((ev) => {
      received.push(ev);
    });
    const unsubBad = optOutHooks.onOptOut(async () => {
      throw new Error('listener exploded');
    });

    try {
      const created1 = await recordOptOut({
        store: env.store,
        tenantId: tenantAId,
        xUserId: '6001',
        source: 'stop_reply',
        accountId: acctA1Id,
        messageId: 'm-1',
        log: { warn: warnSpy },
      });
      const created2 = await recordOptOut({
        store: env.store,
        tenantId: tenantAId,
        xUserId: '6001',
        source: 'stop_reply',
        accountId: acctA1Id,
        messageId: 'm-2',
        log: { warn: warnSpy },
      });

      expect(created1).toBe(true);
      expect(created2).toBe(false);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        tenantId: tenantAId,
        xUserId: '6001',
        accountId: acctA1Id,
        source: 'stop_reply',
        messageId: 'm-1',
      });
      expect(typeof received[0]!.at).toBe('number');
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      unsubGood();
      unsubBad();
    }
  });

  it('blocks a non-CRM user who sent STOP across official reply, cookie enqueue, and cookie worker (returning DM quota)', async () => {
    const nonCrmUserId = '90001';
    const sentOfficial = stubOfficialDm({
      inboundId: '7701',
      senderId: nonCrmUserId,
      selfId: '100',
      text: 'STOP please',
    });

    // 1. Official inbox sync detects inbound STOP and records into optOuts without creating a CRM stub.
    const inboxRes = await app.inject({
      method: 'GET',
      url: `/v1/accounts/${acctA1Id}/official-dms`,
      headers: auth(keyA),
    });
    expect(inboxRes.statusCode).toBe(200);
    expect(inboxRes.json().events[0]).toMatchObject({ eventId: '7701', optOut: true, replyable: false });
    expect(await env.store.optOuts.isOptedOut(tenantAId, nonCrmUserId)).toBe(true);
    expect(await env.store.crmLeads.get(tenantAId, nonCrmUserId)).toBeNull();

    // 2. Official reply route blocks with 409 OPTED_OUT.
    const officialReplyRes = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${acctA1Id}/official-dms/replies`,
      headers: auth(keyA),
      payload: { inReplyToEventId: '7701', text: 'checking in' },
    });
    expect(officialReplyRes.statusCode).toBe(409);
    expect(officialReplyRes.json().error.code).toBe('OPTED_OUT');
    expect(sentOfficial).toHaveLength(0);

    // 3. Cookie enqueue route blocks numeric recipient with 409 OPTED_OUT.
    const enqueueNumericRes = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${acctA1Id}/dms`,
      headers: auth(keyA),
      payload: { recipient: nonCrmUserId, text: 'hello' },
    });
    expect(enqueueNumericRes.statusCode).toBe(409);
    expect(enqueueNumericRes.json().error.code).toBe('OPTED_OUT');

    // 4. Screen-name recipient skips enqueue check, then fails terminally OPTED_OUT in Dispatcher and returns DM quota.
    const enqueueScreenNameRes = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${acctA1Id}/dms`,
      headers: auth(keyA),
      payload: { recipient: '@stopped_user', text: 'hello' },
    });
    expect(enqueueScreenNameRes.statusCode).toBe(202);
    const jobId = enqueueScreenNameRes.json().id as string;

    const dispatcher = new Dispatcher({
      store: env.store,
      config: env.config,
      log: { ...silentLog, error: () => undefined, debug: () => undefined },
      handlers: defaultHandlers,
      clientFactory: async (store, accountId) => ({
        client: fakeClient({
          lookupUserByScreenName: mockLookupUser,
          sendDM: mockSendDM,
          performSessionWarmup: mockWarmup,
        }),
        account: (await store.accounts.getUnscoped(accountId))!,
        proxyId: 'p1',
      }),
    });

    dispatcher.start();
    try {
      await dispatcher.drain();
      for (let i = 0; i < 40; i += 1) {
        const job = await env.store.jobs.get(tenantAId, jobId);
        if (job?.status === 'failed' || job?.status === 'succeeded') break;
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      await dispatcher.stop();
    }

    const finished = await env.store.jobs.get(tenantAId, jobId);
    expect(finished?.status).toBe('failed');
    expect(finished?.error?.code).toBe('OPTED_OUT');
    expect(mockSendDM).not.toHaveBeenCalled();
    expect((await env.store.usage.get(acctA1Id))?.dm ?? 0).toBe(0);
  });

  it('heals optOuts on official reply when message-scan detects a pre-existing inbound STOP', async () => {
    const targetId = '90011';
    const convo = `${targetId}-100`;
    await env.store.messages.record({
      tenantId: tenantAId,
      accountId: acctA1Id,
      conversationId: convo,
      xMessageId: '8801',
      direction: 'inbound',
      counterpartyId: targetId,
      text: 'tell me more',
      sentAt: 1000,
      jobId: null,
      channel: 'official',
    });
    await env.store.messages.record({
      tenantId: tenantAId,
      accountId: acctA1Id,
      conversationId: convo,
      xMessageId: '8802',
      direction: 'inbound',
      counterpartyId: targetId,
      text: 'unsubscribe',
      sentAt: 2000,
      jobId: null,
      channel: 'official',
    });

    const events: OptOutEvent[] = [];
    const unsub = optOutHooks.onOptOut((ev) => {
      events.push(ev);
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/v1/accounts/${acctA1Id}/official-dms/replies`,
        headers: auth(keyA),
        payload: { inReplyToEventId: '8801', text: 'following up' },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('OPTED_OUT');
      expect(await env.store.optOuts.isOptedOut(tenantAId, targetId)).toBe(true);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ tenantId: tenantAId, xUserId: targetId, messageId: '8802', source: 'stop_reply' });
    } finally {
      unsub();
    }
  });

  it('mirrors opt-out to existing CRM lead with stop_reply and does not create stub leads when missing', async () => {
    await env.store.crmLeads.upsertMany({
      tenantId: tenantAId,
      source: 'search',
      leads: [
        { xUserId: '7001', username: 'existing_lead', displayName: 'Existing', followerCount: 10, followingCount: 1, isVerified: false },
      ],
    });

    await recordOptOut({
      store: env.store,
      tenantId: tenantAId,
      xUserId: '7001',
      source: 'stop_reply',
      accountId: acctA1Id,
      messageId: 'm-exist',
    });
    await recordOptOut({
      store: env.store,
      tenantId: tenantAId,
      xUserId: '7002',
      source: 'stop_reply',
      accountId: acctA1Id,
      messageId: 'm-missing',
    });

    const mirrored = await env.store.crmLeads.get(tenantAId, '7001');
    expect(mirrored?.optedOut).toBe(true);
    expect(mirrored?.optOutSource).toBe('stop_reply');

    expect(await env.store.crmLeads.get(tenantAId, '7002')).toBeNull();
    expect(await env.store.optOuts.isOptedOut(tenantAId, '7002')).toBe(true);
  });

  it('isolates opt-outs per tenant so tenant A opt-out does not block tenant B', async () => {
    const sharedXUserId = '80085';
    stubOfficialDm({
      inboundId: '7901',
      senderId: sharedXUserId,
      selfId: '200',
      text: 'interested in pricing',
    });

    await recordOptOut({
      store: env.store,
      tenantId: tenantAId,
      xUserId: sharedXUserId,
      source: 'stop_reply',
      accountId: acctA1Id,
      messageId: 'm-tenant-a',
    });

    expect(await env.store.optOuts.isOptedOut(tenantAId, sharedXUserId)).toBe(true);
    expect(await env.store.optOuts.isOptedOut(tenantBId, sharedXUserId)).toBe(false);

    // Tenant A blocked at enqueue time.
    const resA = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${acctA1Id}/dms`,
      headers: auth(keyA),
      payload: { recipient: sharedXUserId, text: 'hi from A' },
    });
    expect(resA.statusCode).toBe(409);
    expect(resA.json().error.code).toBe('OPTED_OUT');

    // Tenant B still succeeds on both cookie enqueue and official reply.
    const resB = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${acctB1Id}/dms`,
      headers: auth(keyB),
      payload: { recipient: sharedXUserId, text: 'hi from B' },
    });
    expect(resB.statusCode).toBe(202);

    await app.inject({ method: 'GET', url: `/v1/accounts/${acctB1Id}/official-dms`, headers: auth(keyB) });
    const replyB = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${acctB1Id}/official-dms/replies`,
      headers: auth(keyB),
      payload: { inReplyToEventId: '7901', text: 'Here are the details.' },
    });
    expect(replyB.statusCode).toBe(201);
  });

  it('syncs manual opt-outs with optOuts store, preserves them on DELETE /v1/leads/:id, supports /v1/opt-outs, and protects stop_reply', async () => {
    const xUserId = '88001';
    await env.store.crmLeads.upsertMany({
      tenantId: tenantAId,
      source: 'search',
      leads: [{ xUserId, username: 'manual_lead', displayName: 'Manual Lead', followerCount: 10, followingCount: 5, isVerified: false }],
    });

    // PATCH optedOut: true records manual opt-out in optOuts store too.
    const markRes = await app.inject({
      method: 'PATCH',
      url: `/v1/leads/${xUserId}`,
      headers: auth(keyA),
      payload: { optedOut: true },
    });
    expect(markRes.statusCode).toBe(200);
    expect((await env.store.optOuts.get(tenantAId, xUserId))?.source).toBe('manual');

    // Deleting the CRM lead keeps the optOuts block intact.
    const delLeadRes = await app.inject({ method: 'DELETE', url: `/v1/leads/${xUserId}`, headers: auth(keyA) });
    expect(delLeadRes.statusCode).toBe(204);
    expect((await env.store.optOuts.get(tenantAId, xUserId))?.source).toBe('manual');

    const blockedRes = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${acctA1Id}/dms`,
      headers: auth(keyA),
      payload: { recipient: xUserId, text: 'hi after lead delete' },
    });
    expect(blockedRes.statusCode).toBe(409);
    expect(blockedRes.json().error.code).toBe('OPTED_OUT');

    // Non-CRM DELETE /v1/opt-outs/:xUserId clears manual opt-out.
    const clearNonCrm = await app.inject({ method: 'DELETE', url: `/v1/opt-outs/${xUserId}`, headers: auth(keyA) });
    expect(clearNonCrm.statusCode).toBe(200);
    expect(clearNonCrm.json()).toEqual({ optedOut: false, removed: true });
    expect(await env.store.optOuts.isOptedOut(tenantAId, xUserId)).toBe(false);

    // Non-CRM POST /v1/opt-outs blocks without needing a CRM lead.
    const nonCrmUser = '88002';
    const postOptOut = await app.inject({
      method: 'POST',
      url: '/v1/opt-outs',
      headers: auth(keyA),
      payload: { xUserId: nonCrmUser },
    });
    expect(postOptOut.statusCode).toBe(201);
    expect(await env.store.optOuts.isOptedOut(tenantAId, nonCrmUser)).toBe(true);

    // Re-adding CRM lead & clearing via PATCH optedOut: false removes manual optOuts doc too.
    await env.store.crmLeads.upsertMany({
      tenantId: tenantAId,
      source: 'search',
      leads: [{ xUserId: nonCrmUser, username: 'later_crm', displayName: 'Later', followerCount: 1, followingCount: 1, isVerified: false }],
    });
    const clearViaLead = await app.inject({
      method: 'PATCH',
      url: `/v1/leads/${nonCrmUser}`,
      headers: auth(keyA),
      payload: { optedOut: false },
    });
    expect(clearViaLead.statusCode).toBe(200);
    expect(await env.store.optOuts.isOptedOut(tenantAId, nonCrmUser)).toBe(false);

    // Permanent stop_reply opt-out cannot be cleared via DELETE /v1/opt-outs/:xUserId or PATCH.
    const stopUser = '88003';
    await recordOptOut({
      store: env.store,
      tenantId: tenantAId,
      xUserId: stopUser,
      source: 'stop_reply',
      accountId: acctA1Id,
      messageId: 'm-stop-perm',
    });
    const denyClear = await app.inject({ method: 'DELETE', url: `/v1/opt-outs/${stopUser}`, headers: auth(keyA) });
    expect(denyClear.statusCode).toBe(403);
    expect(await env.store.optOuts.isOptedOut(tenantAId, stopUser)).toBe(true);
  });
});
