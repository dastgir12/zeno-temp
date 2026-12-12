import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createTransaction, fetchImpersonated, getQueryId } = vi.hoisted(() => ({
  createTransaction: vi.fn(),
  fetchImpersonated: vi.fn(),
  getQueryId: vi.fn(),
}));

vi.mock('x-client-transaction-id', () => ({
  ClientTransaction: { create: createTransaction },
  handleXMigration: vi.fn().mockResolvedValue({}),
}));

vi.mock('./http-client.js', () => ({
  CHROME_120_USER_AGENT: 'test-user-agent',
  fetchImpersonated,
}));

vi.mock('./query-id-discovery.js', () => ({
  getQueryId,
  invalidateManifestCache: vi.fn(),
  setQueryIdDiscoveryCookie: vi.fn(),
  discoverFollowerQueryIds: vi.fn().mockResolvedValue({
    followers: null,
    following: null,
    blueVerifiedFollowers: null,
  }),
}));

import { XClient } from './client.js';

function searchBody(users: Array<{ id: string; name: string; screenName: string }>) {
  return {
    data: {
      search_by_raw_query: {
        search_timeline: {
          timeline: {
            instructions: [
              {
                entries: users.map((u) => ({
                  content: {
                    itemContent: {
                      user_results: {
                        result: {
                          __typename: 'User',
                          rest_id: u.id,
                          core: { name: u.name, screen_name: u.screenName },
                          legacy: { followers_count: 100, friends_count: 25 },
                        },
                      },
                    },
                  },
                })),
              },
            ],
          },
        },
      },
    },
  };
}

describe('XClient lead scraping', () => {
  beforeEach(() => {
    createTransaction.mockReset();
    fetchImpersonated.mockReset();
    getQueryId.mockReset();
    getQueryId.mockResolvedValue(null);
  });

  it('searches for leads when the obsolete transaction runtime is unavailable', async () => {
    createTransaction.mockRejectedValue(
      new Error('Unable to resolve the X ondemand chunk URL from the homepage runtime.'),
    );
    fetchImpersonated.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      finalUrl: 'https://x.com/i/api/graphql/search/SearchTimeline',
      text: async () => JSON.stringify(searchBody([{ id: '123', name: 'Candidate', screenName: 'candidate' }])),
    });

    const client = new XClient({ auth: { authToken: 'auth', ct0: 'ct0', twid: 'u%3D456' } });
    const scrape = await client.searchUsers({ query: 'founders' });

    expect(scrape.users).toEqual([expect.objectContaining({ xUserId: '123', username: 'candidate' })]);
    expect(fetchImpersonated).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpersonated.mock.calls[0] ?? [];
    expect(String(url)).toContain('/i/api/graphql/rkp6b4vtR9u7v3naGoOzUQ/SearchTimeline');
    expect(init?.headers).not.toHaveProperty('x-client-transaction-id');
  });

  it('re-discovers the query id and retries once after a stale-id 404', async () => {
    createTransaction.mockRejectedValue(
      new Error('Unable to resolve the X ondemand chunk URL from the homepage runtime.'),
    );
    getQueryId.mockResolvedValueOnce(null).mockResolvedValueOnce('freshQueryId00');
    fetchImpersonated
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        headers: new Headers(),
        finalUrl: 'https://x.com/i/api/graphql/old/SearchTimeline',
        text: async () => '<html>not found</html>',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        finalUrl: 'https://x.com/i/api/graphql/freshQueryId00/SearchTimeline',
        text: async () => JSON.stringify(searchBody([{ id: '9', name: 'Nine', screenName: 'nine' }])),
      });

    const client = new XClient({ auth: { authToken: 'auth', ct0: 'ct0', twid: 'u%3D456' } });
    const scrape = await client.searchUsers({ query: 'founders' });

    expect(scrape.users.map((u) => u.username)).toEqual(['nine']);
    expect(fetchImpersonated).toHaveBeenCalledTimes(2);
    expect(String(fetchImpersonated.mock.calls[1]?.[0])).toContain('/graphql/freshQueryId00/SearchTimeline');
  });

  it('surfaces a 429 as X_RATE_LIMITED with the reset time', async () => {
    createTransaction.mockRejectedValue(
      new Error('Unable to resolve the X ondemand chunk URL from the homepage runtime.'),
    );
    fetchImpersonated.mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers({ 'x-rate-limit-reset': '1700000000' }),
      finalUrl: 'https://x.com/i/api/graphql/x/SearchTimeline',
      text: async () => '',
    });
    const client = new XClient({ auth: { authToken: 'auth', ct0: 'ct0', twid: 'u%3D456' } });
    await expect(client.searchUsers({ query: 'founders' })).rejects.toMatchObject({
      code: 'X_RATE_LIMITED',
      httpStatus: 429,
      rateLimitResetAt: 1_700_000_000_000,
    });
  });
});
