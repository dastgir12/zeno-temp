import { describe, expect, it } from 'vitest';
import { buildDmConversationId, deriveDmInboxConversationState, parseDmConversationMessages } from './dm-inbox.js';

function entry(id: string, time: string, senderId: string, recipientId: string, text: string) {
  return {
    message: {
      conversation_id: '123:456',
      message_data: { id, time, sender_id: senderId, recipient_id: recipientId, text },
    },
  };
}

describe('buildDmConversationId', () => {
  it("sorts numeric participant ids into X's canonical hyphenated conversation id", () => {
    expect(buildDmConversationId('1491019210872352772', '1443927645004210177')).toBe(
      '1443927645004210177-1491019210872352772',
    );
    // A conversation with yourself is the same id twice.
    expect(buildDmConversationId('42', '42')).toBe('42-42');
  });

  it('degrades gracefully with a missing side', () => {
    expect(buildDmConversationId('123', '')).toBe('123');
  });
});

describe('parseDmConversationMessages', () => {
  it('normalizes raw DM entries into message objects with direction', () => {
    const messages = parseDmConversationMessages(
      [entry('msg-1', '1000', '123', '456', 'hello'), entry('msg-2', '2000', '456', '123', 'hi back')],
      '123',
    );
    expect(messages).toEqual([
      {
        id: 'msg-1',
        conversationId: '123:456',
        text: 'hello',
        senderId: '123',
        recipientId: '456',
        createdAt: 1000,
        direction: 'outbound',
      },
      {
        id: 'msg-2',
        conversationId: '123:456',
        text: 'hi back',
        senderId: '456',
        recipientId: '123',
        createdAt: 2000,
        direction: 'inbound',
      },
    ]);
  });
});

describe('deriveDmInboxConversationState', () => {
  it('marks a conversation read when inbound messages are at or before the last read event', () => {
    const result = deriveDmInboxConversationState({
      conversation: {
        conversation_id: '123:456',
        participants: [{ user_id: '123', last_read_event_id: 'msg-2' }, { user_id: '456' }],
      },
      entries: [entry('msg-1', '1000', '123', '456', 'hello'), entry('msg-2', '2000', '456', '123', 'hi back')],
      senderUserId: '123',
    });
    expect(result).toMatchObject({
      unreadCount: 0,
      isUnread: false,
      lastReadEventId: 'msg-2',
      unreadCountTruncated: false,
      requiresConversationFetch: false,
    });
    expect(result.messagesSinceReadEvent).toEqual([]);
  });

  it('counts only inbound messages newer than the last read event', () => {
    const result = deriveDmInboxConversationState({
      conversation: {
        conversation_id: '123:456',
        participants: [{ user_id: '123', last_read_event_id: 'msg-1' }, { user_id: '456' }],
      },
      entries: [
        entry('msg-1', '1000', '123', '456', 'hello'),
        entry('msg-2', '2000', '456', '123', 'reply one'),
        entry('msg-3', '3000', '123', '456', 'follow up'),
        entry('msg-4', '4000', '456', '123', 'reply two'),
      ],
      senderUserId: '123',
    });
    expect(result).toMatchObject({ unreadCount: 2, isUnread: true, unreadCountTruncated: false });
    expect(result.messagesSinceReadEvent.map((m) => m.id)).toEqual(['msg-2', 'msg-3', 'msg-4']);
  });

  it('treats a missing last_read_event_id conservatively', () => {
    const read = deriveDmInboxConversationState({
      conversation: { conversation_id: '123:456', participants: [{ user_id: '123' }, { user_id: '456' }] },
      entries: [entry('msg-1', '1000', '456', '123', 'hello'), entry('msg-2', '2000', '123', '456', 'reply')],
      senderUserId: '123',
    });
    expect(read).toMatchObject({ unreadCount: 0, isUnread: false, lastReadEventId: undefined });

    const unread = deriveDmInboxConversationState({
      conversation: { conversation_id: '123:456', participants: [{ user_id: '123' }, { user_id: '456' }] },
      entries: [entry('msg-3', '3000', '456', '123', 'fresh reply')],
      senderUserId: '123',
    });
    expect(unread).toMatchObject({
      unreadCount: 1,
      isUnread: true,
      unreadCountTruncated: true,
      requiresConversationFetch: true,
    });
  });

  it('flags truncated unread counts when the read pointer is outside the inbox window', () => {
    const result = deriveDmInboxConversationState({
      conversation: {
        conversation_id: '123:456',
        participants: [{ user_id: '123', last_read_event_id: 'older-read-event' }, { user_id: '456' }],
      },
      entries: [entry('msg-2', '2000', '456', '123', 'reply one'), entry('msg-3', '3000', '123', '456', 'follow up')],
      senderUserId: '123',
    });
    expect(result).toMatchObject({
      unreadCount: 1,
      isUnread: true,
      unreadCountTruncated: true,
      requiresConversationFetch: true,
    });
  });
});
