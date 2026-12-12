import { describe, expect, it, vi } from 'vitest';
import { XClientError } from './errors.js';
import {
  buildAuthorizeUrl,
  createPkcePair,
  exchangeCodeForTokens,
  listDmEvents,
  postTweet,
  refreshTokens,
  sendDmReply,
  whoAmI,
  X_INBOUND_SCOPES,
} from './official.js';

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

describe('PKCE and authorize URL', () => {
  it('builds an S256 challenge and a valid authorize URL', () => {
    const { verifier, challenge } = createPkcePair();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(challenge).not.toBe(verifier);
    const url = new URL(
      buildAuthorizeUrl({ clientId: 'CID', redirectUri: 'https://x.test/cb', state: 'ST', codeChallenge: challenge }),
    );
    expect(url.origin + url.pathname).toBe('https://x.com/i/oauth2/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('CID');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBe(challenge);
    expect(url.searchParams.get('scope')).toContain('tweet.write');
    expect(url.searchParams.get('scope')).toContain('offline.access');
  });
});

describe('token exchange and refresh', () => {
  it('exchanges a code, using HTTP Basic for a confidential client', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>).authorization).toMatch(/^Basic /);
      expect(String(init?.body)).toContain('grant_type=authorization_code');
      return jsonResponse(200, { access_token: 'AT', refresh_token: 'RT', expires_in: 7200, scope: 'tweet.write' });
    });
    const t = await exchangeCodeForTokens(
      { clientId: 'CID', clientSecret: 'SEC', code: 'CODE', redirectUri: 'https://x.test/cb', codeVerifier: 'VER' },
      fetchImpl as unknown as typeof fetch,
    );
    expect(t.accessToken).toBe('AT');
    expect(t.refreshToken).toBe('RT');
    expect(t.expiresAt).toBeGreaterThan(Date.now());
  });

  it('keeps the old refresh token when X does not rotate it', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { access_token: 'AT2', expires_in: 7200 }));
    const t = await refreshTokens({ clientId: 'CID', refreshToken: 'OLD' }, fetchImpl as unknown as typeof fetch);
    expect(t.accessToken).toBe('AT2');
    expect(t.refreshToken).toBe('OLD');
  });

  it('surfaces a failed refresh as OAUTH_INVALID with a re-authorize hint', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(400, { error: 'invalid_grant', error_description: 'expired' }));
    await expect(refreshTokens({ clientId: 'CID', refreshToken: 'X' }, fetchImpl as unknown as typeof fetch)).rejects.toMatchObject({
      code: 'OAUTH_INVALID',
    } satisfies Partial<XClientError>);
  });
});

describe('postTweet', () => {
  const ok = () => jsonResponse(201, { data: { id: '1809', text: 'hi' } });

  it('posts text and returns the tweet id', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer AT');
      expect(JSON.parse(String(init?.body))).toEqual({ text: 'hi' });
      return ok();
    });
    expect(await postTweet({ accessToken: 'AT', text: 'hi' }, fetchImpl as unknown as typeof fetch)).toEqual({ tweetId: '1809', text: 'hi' });
  });

  it('threads a reply and attaches media', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({ text: 'yo', reply: { in_reply_to_tweet_id: '42' }, media: { media_ids: ['m1'] } });
      return ok();
    });
    await postTweet({ accessToken: 'AT', text: 'yo', replyToTweetId: '42', mediaIds: ['m1'] }, fetchImpl as unknown as typeof fetch);
  });

  it('maps 401 to OAUTH_INVALID, 429 to X_RATE_LIMITED with reset, and a refusal to API_ERROR', async () => {
    const unauth = vi.fn(async () => jsonResponse(401, { title: 'Unauthorized' }));
    await expect(postTweet({ accessToken: 'bad', text: 'x' }, unauth as unknown as typeof fetch)).rejects.toMatchObject({ code: 'OAUTH_INVALID' });

    const limited = vi.fn(async () => jsonResponse(429, { title: 'Too Many Requests' }, { 'x-rate-limit-reset': '1900000000' }));
    const err = await postTweet({ accessToken: 'AT', text: 'x' }, limited as unknown as typeof fetch).catch((e) => e);
    expect(err).toMatchObject({ code: 'X_RATE_LIMITED' });
    expect((err as XClientError).rateLimitResetAt).toBe(1900000000 * 1000);

    const dup = vi.fn(async () => jsonResponse(403, { detail: 'You are not allowed to create a Tweet with duplicate content.' }));
    await expect(postTweet({ accessToken: 'AT', text: 'x' }, dup as unknown as typeof fetch)).rejects.toMatchObject({ code: 'API_ERROR' });
  });
});

describe('whoAmI', () => {
  it('reads the authorized user id', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { data: { id: '777', username: 'someone', name: 'Some One' } }));
    expect(await whoAmI('AT', fetchImpl as unknown as typeof fetch)).toEqual({ userId: '777', username: 'someone', name: 'Some One' });
  });
});

describe('official DM events', () => {
  it('asks for the inbound scopes when building the consent URL for the reply loop', () => {
    const url = new URL(
      buildAuthorizeUrl({ clientId: 'CID', redirectUri: 'https://x.test/cb', state: 'ST', codeChallenge: 'CH', scopes: X_INBOUND_SCOPES }),
    );
    const scope = url.searchParams.get('scope')!.split(' ');
    expect(scope).toEqual(expect.arrayContaining(['dm.read', 'dm.write', 'tweet.write', 'offline.access']));
  });

  it('lists message events with the fields the loop needs and passes pagination through', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url));
      expect(u.origin + u.pathname).toBe('https://api.x.com/2/dm_events');
      expect(u.searchParams.get('event_types')).toBe('MessageCreate');
      expect(u.searchParams.get('dm_event.fields')).toContain('sender_id');
      expect(u.searchParams.get('pagination_token')).toBe('P1');
      expect(u.searchParams.get('max_results')).toBe('50');
      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer AT');
      return jsonResponse(200, {
        data: [
          {
            id: '9001',
            event_type: 'MessageCreate',
            text: 'DM us for details, you said?',
            created_at: '2026-09-11T03:00:00.000Z',
            sender_id: '352109266',
            dm_conversation_id: '352109266-555',
            attachments: { media_keys: ['3_1'] },
          },
          { id: 'junk' },
        ],
        meta: { next_token: 'P2' },
      });
    });
    const page = await listDmEvents({ accessToken: 'AT', paginationToken: 'P1', maxResults: 50 }, fetchImpl as unknown as typeof fetch);
    expect(page.nextToken).toBe('P2');
    expect(page.events).toEqual([
      {
        eventId: '9001',
        eventType: 'MessageCreate',
        conversationId: '352109266-555',
        senderId: '352109266',
        text: 'DM us for details, you said?',
        createdAt: Date.parse('2026-09-11T03:00:00.000Z'),
        mediaKeys: ['3_1'],
      },
    ]);
  });

  it('reads one conversation via the per-conversation endpoint and ends cleanly without a next token', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toContain('/2/dm_conversations/352109266-555/dm_events?');
      return jsonResponse(200, { data: [], meta: { result_count: 0 } });
    });
    const page = await listDmEvents({ accessToken: 'AT', conversationId: '352109266-555' }, fetchImpl as unknown as typeof fetch);
    expect(page).toEqual({ events: [], nextToken: null });
  });

  it('replies into an existing conversation and returns the new event id', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.x.com/2/dm_conversations/352109266-555/messages');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ text: 'Here are the details. Reply STOP to opt out.' });
      return jsonResponse(201, { data: { dm_conversation_id: '352109266-555', dm_event_id: '9002' } });
    });
    expect(
      await sendDmReply(
        { accessToken: 'AT', conversationId: '352109266-555', text: 'Here are the details. Reply STOP to opt out.' },
        fetchImpl as unknown as typeof fetch,
      ),
    ).toEqual({ eventId: '9002', conversationId: '352109266-555' });
  });

  it('maps DM failures like tweets: 401 OAUTH_INVALID, 429 X_RATE_LIMITED, 403 API_ERROR', async () => {
    const unauth = vi.fn(async () => jsonResponse(401, { title: 'Unauthorized' }));
    await expect(listDmEvents({ accessToken: 'bad' }, unauth as unknown as typeof fetch)).rejects.toMatchObject({ code: 'OAUTH_INVALID' });

    const limited = vi.fn(async () => jsonResponse(429, { title: 'Too Many Requests' }, { 'x-rate-limit-reset': '1900000000' }));
    const err = await sendDmReply({ accessToken: 'AT', conversationId: 'c', text: 'x' }, limited as unknown as typeof fetch).catch((e) => e);
    expect(err).toMatchObject({ code: 'X_RATE_LIMITED' });
    expect((err as XClientError).rateLimitResetAt).toBe(1900000000 * 1000);

    const forbidden = vi.fn(async () => jsonResponse(403, { detail: 'You are not permitted to perform this action.' }));
    await expect(sendDmReply({ accessToken: 'AT', conversationId: 'c', text: 'x' }, forbidden as unknown as typeof fetch)).rejects.toMatchObject({
      code: 'API_ERROR',
    });
  });
});
