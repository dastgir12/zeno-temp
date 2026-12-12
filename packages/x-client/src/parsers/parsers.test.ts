import { describe, expect, it } from 'vitest';
import { parseCommunityMembersTimelineResponse } from './community-parser.js';
import { parseFollowersTimelineResponse } from './follower-parser.js';
import { parseSearchRepliersResponse, parseSearchUsersResponse } from './search-parser.js';

describe('parseFollowersTimelineResponse', () => {
  it('extracts users and the bottom cursor from a followers timeline payload', () => {
    const result = parseFollowersTimelineResponse({
      data: {
        user: {
          result: {
            timeline: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        content: {
                          __typename: 'TimelineTimelineItem',
                          itemContent: {
                            __typename: 'TimelineUser',
                            user_results: {
                              result: {
                                __typename: 'User',
                                rest_id: '123',
                                avatar: { image_url: 'https://pbs.twimg.com/profile_images/example_normal.jpg' },
                                core: {
                                  created_at: 'Wed Dec 02 00:01:29 +0000 2009',
                                  name: 'Valentin Crafts',
                                  screen_name: 'valentindrown',
                                },
                                dm_permissions: { can_dm: true },
                                legacy: {
                                  description: 'I design digital products for people.',
                                  followers_count: 392,
                                  friends_count: 785,
                                },
                                location: { location: 'San Francisco, CA' },
                                profile_bio: { description: 'I design digital products for people.' },
                                verification: { verified: false },
                              },
                            },
                          },
                        },
                      },
                      {
                        content: {
                          __typename: 'TimelineTimelineCursor',
                          cursorType: 'Bottom',
                          value: '1861532089065416182|2040404708673191914',
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    });

    expect(result.hasNextPage).toBe(true);
    expect(result.nextCursor).toBe('1861532089065416182|2040404708673191914');
    expect(result.users).toEqual([
      {
        xUserId: '123',
        username: 'valentindrown',
        displayName: 'Valentin Crafts',
        profileImageUrl: 'https://pbs.twimg.com/profile_images/example_normal.jpg',
        bio: 'I design digital products for people.',
        location: 'San Francisco, CA',
        followerCount: 392,
        followingCount: 785,
        isVerified: false,
        canDm: true,
        createdAt: 'Wed Dec 02 00:01:29 +0000 2009',
      },
    ]);
  });

  it('forces verified=true for blue verified followers payloads', () => {
    const result = parseFollowersTimelineResponse(
      {
        data: {
          user: {
            result: {
              timeline: {
                timeline: {
                  instructions: [
                    {
                      entries: [
                        {
                          content: {
                            itemContent: {
                              user_results: {
                                result: {
                                  __typename: 'User',
                                  rest_id: '456',
                                  core: { name: 'Blue User', screen_name: 'blueuser' },
                                  legacy: { followers_count: 12, friends_count: 34 },
                                },
                              },
                            },
                          },
                        },
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
      },
      { forceVerified: true },
    );
    expect(result.users[0]?.isVerified).toBe(true);
    expect(result.hasNextPage).toBe(false);
  });
});

function searchPayloadForUser(result: Record<string, unknown>) {
  return {
    data: {
      search_by_raw_query: {
        search_timeline: {
          timeline: {
            instructions: [
              {
                entries: [
                  {
                    content: {
                      itemContent: {
                        user_results: {
                          result: {
                            __typename: 'User',
                            rest_id: '123',
                            core: { name: 'Candidate User', screen_name: 'candidate' },
                            legacy: { followers_count: 100, friends_count: 25 },
                            ...result,
                          },
                        },
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    },
  };
}

describe('parseSearchUsersResponse', () => {
  it('preserves missing DM permission as unknown', () => {
    expect(parseSearchUsersResponse(searchPayloadForUser({})).users[0]?.canDm).toBeUndefined();
  });

  it('uses current DM permission when present', () => {
    expect(parseSearchUsersResponse(searchPayloadForUser({ dm_permissions: { can_dm: true } })).users[0]?.canDm).toBe(true);
    expect(parseSearchUsersResponse(searchPayloadForUser({ dm_permissions: { can_dm: false } })).users[0]?.canDm).toBe(false);
  });

  it('falls back to legacy DM permission only when the current field is absent', () => {
    expect(parseSearchUsersResponse(searchPayloadForUser({ legacy: { can_dm: true } })).users[0]?.canDm).toBe(true);
    expect(
      parseSearchUsersResponse(searchPayloadForUser({ dm_permissions: { can_dm: false }, legacy: { can_dm: true } }))
        .users[0]?.canDm,
    ).toBe(false);
  });
});

describe('parseSearchRepliersResponse', () => {
  it('extracts reply authors once each and the bottom cursor', () => {
    const author = (id: string, screenName: string) => ({
      __typename: 'User',
      rest_id: id,
      core: { name: screenName, screen_name: screenName },
      legacy: { followers_count: 1, friends_count: 1 },
    });
    const tweet = (a: ReturnType<typeof author>) => ({
      content: { itemContent: { tweet_results: { result: { core: { user_results: { result: a } } } } } },
    });
    const result = parseSearchRepliersResponse({
      data: {
        search_by_raw_query: {
          search_timeline: {
            timeline: {
              instructions: [
                {
                  entries: [
                    tweet(author('1', 'one')),
                    tweet(author('1', 'one')),
                    {
                      content: {
                        items: [
                          { item: { itemContent: { tweet_results: { result: { tweet: { core: { user_results: { result: author('2', 'two') } } } } } } } },
                        ],
                      },
                    },
                    { content: { __typename: 'TimelineTimelineCursor', cursorType: 'Bottom', value: 'next' } },
                  ],
                },
              ],
            },
          },
        },
      },
    });
    expect(result.users.map((u) => u.username)).toEqual(['one', 'two']);
    expect(result.nextCursor).toBe('next');
  });
});

describe('parseCommunityMembersTimelineResponse', () => {
  it('extracts users and next cursor from a community members payload', () => {
    const result = parseCommunityMembersTimelineResponse({
      data: {
        communityResults: {
          result: {
            members_slice: {
              items_results: [
                {
                  result: {
                    __typename: 'User',
                    rest_id: '641633',
                    avatar: { image_url: 'https://pbs.twimg.com/profile_images/example_normal.jpg' },
                    core: { name: 'Marc Kohlbrugge', screen_name: 'marckohlbrugge' },
                    legacy: {
                      created_at: 'Wed Aug 08 01:31:45 +0000 2007',
                      description: 'Bootstrapped founder.',
                      followers_count: 12457,
                      friends_count: 982,
                    },
                    profile_bio: { description: 'Bootstrapped founder.' },
                    verification: { verified: false },
                    is_blue_verified: true,
                  },
                },
                { result: { __typename: 'TimelineUserUnavailable' } },
              ],
              slice_info: { next_cursor: 'CycRAAAAAAwABAwK' },
            },
          },
        },
      },
    });

    expect(result).toEqual({
      users: [
        {
          xUserId: '641633',
          username: 'marckohlbrugge',
          displayName: 'Marc Kohlbrugge',
          profileImageUrl: 'https://pbs.twimg.com/profile_images/example_normal.jpg',
          bio: 'Bootstrapped founder.',
          location: undefined,
          followerCount: 12457,
          followingCount: 982,
          isVerified: true,
          canDm: undefined,
          createdAt: 'Wed Aug 08 01:31:45 +0000 2007',
        },
      ],
      nextCursor: 'CycRAAAAAAwABAwK',
      hasNextPage: true,
    });
  });

  it('returns an empty page when the payload shape is missing', () => {
    expect(parseCommunityMembersTimelineResponse(null)).toEqual({ users: [], hasNextPage: false });
  });

  it('extracts follower and following counts from modern relationship_counts payloads', () => {
    const page = parseFollowersTimelineResponse({
      data: {
        user: {
          result: {
            timeline: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        content: {
                          __typename: 'TimelineTimelineItem',
                          itemContent: {
                            __typename: 'TimelineUser',
                            user_results: {
                              result: {
                                __typename: 'User',
                                rest_id: '9001',
                                core: { name: 'Modern User', screen_name: 'modernuser' },
                                relationship_counts: { followers: 4321, following: 187 },
                              },
                            },
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    });

    expect(page.users[0]).toMatchObject({
      xUserId: '9001',
      username: 'modernuser',
      followerCount: 4321,
      followingCount: 187,
    });
  });
});
