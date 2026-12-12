import { describe, expect, it, vi } from 'vitest';
import {
  buildCommunityMembersVariables,
  buildFollowersVariables,
  buildUserByScreenNameVariables,
  mergeLeadProfile,
  parseUserIdFromTwid,
  XClient,
} from './client.js';
import { XClientError } from './errors.js';
import type { XLead, XUserLookupResult } from './types.js';

function makeClient(): XClient {
  return new XClient({ auth: { authToken: 'auth', ct0: 'ct0', twid: 'u%3D123' } });
}

describe('mergeLeadProfile', () => {
  it('backfills follower and following counts from a richer profile lookup', () => {
    const lead: XLead = {
      xUserId: '641633',
      username: 'marckohlbrugge',
      displayName: 'Marc Kohlbrugge',
      followerCount: 0,
      followingCount: 0,
      isVerified: true,
    };
    const lookup: XUserLookupResult = {
      userId: '641633',
      screenName: 'marckohlbrugge',
      canDm: true,
      followerCount: 138765,
      followingCount: 1229,
      bio: 'Bootstrapped founder.',
    };
    expect(mergeLeadProfile(lead, lookup)).toMatchObject({
      followerCount: 138765,
      followingCount: 1229,
      bio: 'Bootstrapped founder.',
      canDm: true,
    });
  });
});

describe('variable builders', () => {
  it('matches the Scweet UserByScreenName variable payload', () => {
    expect(buildUserByScreenNameVariables('@marclou')).toEqual({
      screen_name: 'marclou',
      withGrokTranslatedBio: false,
    });
  });

  it('builds the Scweet-style follower payload', () => {
    expect(buildFollowersVariables({ userId: '123', count: 40, cursor: 'abc' })).toEqual({
      userId: '123',
      count: 40,
      includePromotedContent: false,
      withGrokTranslatedBio: false,
      cursor: 'abc',
    });
  });

  it('includes count and omits a null cursor for community members', () => {
    expect(buildCommunityMembersVariables({ communityId: ' 777 ', count: 50 })).toEqual({
      communityId: '777',
      count: 50,
    });
  });
});

describe('parseUserIdFromTwid', () => {
  it('decodes the URL-encoded twid cookie', () => {
    expect(parseUserIdFromTwid('u%3D1234567890')).toBe('1234567890');
    expect(parseUserIdFromTwid('u=42')).toBe('42');
  });

  it('returns null for missing or malformed values', () => {
    expect(parseUserIdFromTwid(undefined)).toBeNull();
    expect(parseUserIdFromTwid('garbage')).toBeNull();
    expect(parseUserIdFromTwid('%E0%A4%A')).toBeNull();
  });
});

describe('XClient.getSenderUserId', () => {
  it('reads the sender id from the twid cookie without a network call', () => {
    expect(makeClient().getSenderUserId()).toBe('123');
  });

  it('throws a typed error when twid is absent', () => {
    const client = new XClient({ auth: { authToken: 'auth', ct0: 'ct0' } });
    expect(() => client.getSenderUserId()).toThrow(XClientError);
  });
});

describe('XClient DM inbox params', () => {
  type WithParams = { buildDmInboxParams: (count: number, cursor?: string, o?: { requireMaxId?: boolean }) => URLSearchParams };

  it('omits max_id from trusted first-page inbox requests', () => {
    const params = (makeClient() as unknown as WithParams).buildDmInboxParams(100);
    expect(params.get('count')).toBe('100');
    expect(params.has('max_id')).toBe(false);
  });

  it('sets max_id=0 for untrusted first-page inbox requests', () => {
    const params = (makeClient() as unknown as WithParams).buildDmInboxParams(100, undefined, { requireMaxId: true });
    expect(params.get('max_id')).toBe('0');
  });

  it('keeps the provided untrusted cursor as max_id', () => {
    const params = (makeClient() as unknown as WithParams).buildDmInboxParams(100, 'cursor-1', { requireMaxId: true });
    expect(params.get('max_id')).toBe('cursor-1');
  });

  it('clamps count into the 1..200 range X accepts', () => {
    const c = makeClient() as unknown as WithParams;
    expect(c.buildDmInboxParams(0).get('count')).toBe('1');
    expect(c.buildDmInboxParams(999).get('count')).toBe('200');
  });
});

describe('XClient DM conversation lookup', () => {
  it('falls back to the untrusted/message-request inbox when trusted inbox has no conversation', async () => {
    const client = makeClient();
    vi.spyOn(client, 'lookupUserByScreenName').mockResolvedValue({ userId: '456', screenName: 'lead', canDm: true });

    const getConversationMessages = vi
      .spyOn(client, 'getConversationMessages')
      .mockImplementation(async ({ conversationId }) => {
        if (conversationId !== 'untrusted-conv') return null;
        return {
          conversationId: 'untrusted-conv',
          messages: [
            {
              id: 'msg-1',
              conversationId: 'untrusted-conv',
              text: 'reply from request inbox',
              senderId: '456',
              recipientId: '123',
              createdAt: 2_000,
              direction: 'inbound',
            },
          ],
          nextCursor: null,
          hasMore: false,
        };
      });

    const getInboxConversations = vi
      .spyOn(client, 'getInboxConversations')
      .mockResolvedValueOnce({ conversations: [], nextCursor: undefined, hasNextPage: false })
      .mockResolvedValueOnce({
        conversations: [
          {
            conversationId: 'untrusted-conv',
            participantIds: ['123', '456'],
            participants: [{ userId: '456', screenName: 'lead', name: 'Lead' }],
            unreadCount: 0,
            isUnread: false,
            unreadCountTruncated: false,
            inboxMessages: [],
            messagesSinceReadEvent: [],
            requiresConversationFetch: false,
          },
        ],
        nextCursor: undefined,
        hasNextPage: false,
      });

    const result = await client.getConversationMessagesByScreenName({ screenName: 'lead', limit: 20 });

    expect(getInboxConversations).toHaveBeenLastCalledWith({ count: 200, kind: 'untrusted' });
    expect(getConversationMessages).toHaveBeenLastCalledWith({
      conversationId: 'untrusted-conv',
      limit: 20,
      beforeSentAt: undefined,
      minEntryId: undefined,
    });
    expect(result.conversationId).toBe('untrusted-conv');
    expect(result.messages[0]?.text).toBe('reply from request inbox');
  });

  it('does not resolve a screen-name lookup through a group DM containing that user', async () => {
    const client = makeClient();
    vi.spyOn(client, 'lookupUserByScreenName').mockResolvedValue({ userId: '456', screenName: 'lead', canDm: true });
    const getConversationMessages = vi.spyOn(client, 'getConversationMessages').mockResolvedValue(null);
    vi.spyOn(client, 'getInboxConversations')
      .mockResolvedValueOnce({
        conversations: [
          {
            conversationId: 'group-conv',
            participantIds: ['123', '456', '789'],
            participants: [
              { userId: '456', screenName: 'lead', name: 'Lead' },
              { userId: '789', screenName: 'someone_else', name: 'Someone Else' },
            ],
            isGroupConversation: true,
            unreadCount: 0,
            isUnread: false,
            unreadCountTruncated: false,
            inboxMessages: [],
            messagesSinceReadEvent: [],
            requiresConversationFetch: false,
          },
        ],
        nextCursor: undefined,
        hasNextPage: false,
      })
      .mockResolvedValueOnce({ conversations: [], nextCursor: undefined, hasNextPage: false });

    const result = await client.getConversationMessagesByScreenName({ screenName: 'lead', limit: 20 });

    expect(result.conversationId).toBeNull();
    expect(result.messages).toEqual([]);
    expect(getConversationMessages).not.toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'group-conv' }));
  });
});
