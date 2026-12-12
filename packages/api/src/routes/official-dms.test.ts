import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../server.js';
import { createTestEnv, EMULATOR_HOST, type TestEnv } from '../test-support.js';
import type { XOps } from './deps.js';
import { isOptOut, OPT_OUT_LINE, withOptOut } from './official-dms.js';

const OAUTH = {
  X_OAUTH_CLIENT_ID: 'test-client-id',
  X_OAUTH_CLIENT_SECRET: 'test-secret',
  X_OAUTH_REDIRECT_URI: 'https://xeno.test/oauth/x/callback',
};

const SELF = '555';
const THEM = '352109266';
const CONVO = `${THEM}-${SELF}`;

describe('opt-out helpers', () => {
  it('recognises the ways people say stop', () => {
    for (const t of ['STOP', 'stop', ' Stop.', 'STOP please', 'unsubscribe me', 'opt out', 'opt-out please', 'Leave me alone']) expect(isOptOut(t)).toBe(true);
    for (const t of ['Stop, please', 'stop it', 'Stop texting me', 'stop contacting me', 'STOP 🛑', '🛑 stop']) expect(isOptOut(t)).toBe(true);
    for (const t of ['Stop by my office', 'Can you stop by tomorrow?', 'Stopped by earlier', 'tell me more', '', null, undefined]) expect(isOptOut(t)).toBe(false);
  });

  it('adds the opt-out line only when the text has none', () => {
    expect(withOptOut('Here are the details.')).toBe(`Here are the details.\n\n${OPT_OUT_LINE}`);
    expect(withOptOut('Details inside. Reply STOP anytime.')).toBe('Details inside. Reply STOP anytime.');
  });
});

describe.skipIf(!EMULATOR_HOST)('official DM reply loop (emulator)', () => {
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
    key = (await env.store.apiKeys.create({ tenantId, label: 'test', scopes: ['inbox', 'dm', 'accounts'] })).key;
  });
  afterEach(() => vi.unstubAllGlobals());
  const auth = () => ({ authorization: `Bearer ${key}` });

  async function authorizedAccount(scope = 'tweet.read tweet.write users.read dm.read dm.write offline.access'): Promise<string> {
    const a = await env.store.accounts.create({ tenantId, xUserId: SELF, screenName: 'spare' });
    await env.store.oauth.saveTokens({
      tenantId,
      accountId: a.id,
      xUserId: SELF,
      tokens: { accessToken: 'AT', refreshToken: 'RT', expiresAt: Date.now() + 3_600_000, scope },
    });
    return a.id;
  }

  type RawEvent = { id: string; sender_id: string; text: string; created_at?: string; event_type?: string; dm_conversation_id?: string };

  /** Fakes X: dm_events answers with `events`; replies are captured in `sent`. */
  function stubX(events: RawEvent[]) {
    const sent: { url: string; body: unknown; auth: string | undefined }[] = [];
    let nextReplyId = 9100;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input);
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (u.startsWith('https://api.x.com/2/dm_events')) {
        return json(200, {
          data: events.map((e) => ({
            event_type: 'MessageCreate',
            dm_conversation_id: CONVO,
            created_at: '2026-09-11T03:00:00.000Z',
            ...e,
          })),
          meta: { result_count: events.length },
        });
      }
      if (/\/2\/dm_conversations\/[^/]+\/messages$/.test(u) && init?.method === 'POST') {
        sent.push({ url: u, body: JSON.parse(String(init.body)), auth: (init.headers as Record<string, string>).authorization });
        return json(201, { data: { dm_conversation_id: CONVO, dm_event_id: String(nextReplyId++) } });
      }
      throw new Error('unexpected fetch ' + u);
    });
    return sent;
  }

  it('refuses a reply to a message it has never seen arrive', async () => {
    const id = await authorizedAccount();
    stubX([]);
    const res = await app.inject({ method: 'POST', url: `/v1/accounts/${id}/official-dms/replies`, headers: auth(), payload: { inReplyToEventId: '9001', text: 'hi' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('NO_CONSENT');
  });

  it('reading the inbox records inbound messages as consent and marks them replyable', async () => {
    const id = await authorizedAccount();
    stubX([
      { id: '9002', sender_id: SELF, text: 'sent from x.com by hand' },
      { id: '9001', sender_id: THEM, text: 'DM us for details, you said?' },
    ]);
    const res = await app.inject({ method: 'GET', url: `/v1/accounts/${id}/official-dms`, headers: auth() });
    expect(res.statusCode).toBe(200);
    const { events, nextToken } = res.json();
    expect(nextToken).toBeNull();
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ eventId: '9002', direction: 'outbound', replyable: false });
    expect(events[1]).toMatchObject({ eventId: '9001', direction: 'inbound', senderId: THEM, replyable: true, optOut: false });

    const recorded = await env.store.messages.get(id, '9001');
    expect(recorded).toMatchObject({ direction: 'inbound', counterpartyId: THEM, conversationId: CONVO, channel: 'official', text: 'DM us for details, you said?' });
    expect(await env.store.messages.get(id, '9002')).toMatchObject({ direction: 'outbound', counterpartyId: THEM });
  });

  it('replies once per inbound message, appends the opt-out line, and records the consent link', async () => {
    const id = await authorizedAccount();
    const sent = stubX([{ id: '9001', sender_id: THEM, text: 'details please' }]);
    await app.inject({ method: 'GET', url: `/v1/accounts/${id}/official-dms`, headers: auth() });

    const first = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${id}/official-dms/replies`,
      headers: auth(),
      payload: { inReplyToEventId: '9001', text: 'Here are the details. Want a chat with a specialist?' },
    });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ eventId: '9100', conversationId: CONVO, inReplyToEventId: '9001' });
    expect(first.json().text).toContain(OPT_OUT_LINE);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(`https://api.x.com/2/dm_conversations/${CONVO}/messages`);
    expect(sent[0]!.auth).toBe('Bearer AT');
    expect((sent[0]!.body as { text: string }).text).toContain('Reply STOP to opt out.');

    const outbound = await env.store.messages.get(id, '9100');
    expect(outbound).toMatchObject({ direction: 'outbound', inReplyToXMessageId: '9001', counterpartyId: THEM, channel: 'official' });

    const second = await app.inject({
      method: 'POST',
      url: `/v1/accounts/${id}/official-dms/replies`,
      headers: auth(),
      payload: { inReplyToEventId: '9001', text: 'one more thing' },
    });
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe('ALREADY_REPLIED');
    expect(sent).toHaveLength(1);

    // The inbox now shows the message as answered.
    const again = await app.inject({ method: 'GET', url: `/v1/accounts/${id}/official-dms`, headers: auth() });
    expect(again.json().events[0]).toMatchObject({ eventId: '9001', replyable: false });
  });

  it('never messages someone who said STOP, even in reply to their earlier message', async () => {
    const id = await authorizedAccount();
    const sent = stubX([
      { id: '9003', sender_id: THEM, text: 'STOP' },
      { id: '9001', sender_id: THEM, text: 'details please' },
    ]);
    const inbox = await app.inject({ method: 'GET', url: `/v1/accounts/${id}/official-dms`, headers: auth() });
    expect(inbox.json().events[0]).toMatchObject({ eventId: '9003', optOut: true, replyable: false });
    expect(inbox.json().events[1]).toMatchObject({ eventId: '9001', replyable: false });

    for (const eventId of ['9001', '9003']) {
      const res = await app.inject({ method: 'POST', url: `/v1/accounts/${id}/official-dms/replies`, headers: auth(), payload: { inReplyToEventId: eventId, text: 'but wait' } });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('OPTED_OUT');
    }
    expect(sent).toHaveLength(0);
  });

  it('asks for a fresh grant when the token on file lacks the DM scopes', async () => {
    const id = await authorizedAccount('tweet.read tweet.write users.read offline.access');
    stubX([{ id: '9001', sender_id: THEM, text: 'hello' }]);
    const res = await app.inject({ method: 'GET', url: `/v1/accounts/${id}/official-dms`, headers: auth() });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('OAUTH_REQUIRED');
  });

  it('answers 503 when no X app is configured', async () => {
    const bare = createTestEnv({ API_RATE_LIMIT_PER_MINUTE: '1000' });
    const bareApp = await buildServer({ config: bare.config, store: bare.store, xops, dispatcherStats: () => null, checkDatastore: async () => null });
    try {
      const tenant = await bare.store.tenants.create({ name: 'Bare', plan: 'pro' });
      const k = (await bare.store.apiKeys.create({ tenantId: tenant.id, label: 't', scopes: ['inbox'] })).key;
      const a = await bare.store.accounts.create({ tenantId: tenant.id, xUserId: SELF, screenName: 'spare' });
      const res = await bareApp.inject({ method: 'GET', url: `/v1/accounts/${a.id}/official-dms`, headers: { authorization: `Bearer ${k}` } });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('OAUTH_NOT_CONFIGURED');
    } finally {
      await bareApp.close();
      await bare.close();
    }
  });
});
