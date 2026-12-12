/**
 * Pure parsing of X's DM inbox and conversation payloads. No network.
 */
import type { XDMConversationMessage, XDMInboxConversation } from './types.js';

export interface DmParticipantRaw {
  user_id?: string;
  last_read_event_id?: string;
}

export interface DmConversationRaw {
  conversation_id?: string;
  participants?: DmParticipantRaw[];
}

export interface DmMessageDataRaw {
  id?: string;
  time?: string;
  recipient_id?: string;
  sender_id?: string;
  text?: string;
}

export interface DmMessageRaw {
  id?: string;
  time?: string;
  conversation_id?: string;
  request_id?: string;
  message_data?: DmMessageDataRaw;
}

export interface DmMessageEntryRaw {
  message?: DmMessageRaw;
  welcome_message_create?: DmMessageRaw;
}

export interface DmLegacyUserRaw {
  id_str?: string;
  screen_name?: string;
  name?: string;
}

export interface DmInboxStateRaw {
  cursor?: string;
  entries?: DmMessageEntryRaw[];
  users?: Record<string, DmLegacyUserRaw>;
  conversations?: Record<string, DmConversationRaw>;
}

export interface DmConversationTimelineRaw {
  status?: 'AT_END' | 'HAS_MORE';
  min_entry_id?: string;
  max_entry_id?: string;
  entries?: DmMessageEntryRaw[];
}

function toTimestamp(value?: string): number {
  const parsed = Number(value ?? '');
  return Number.isFinite(parsed) ? parsed : 0;
}

export function extractDmMessage(entry: DmMessageEntryRaw): DmMessageRaw | null {
  return entry.message ?? entry.welcome_message_create ?? null;
}

/**
 * X's canonical one-to-one conversation id: the two user ids joined with a
 * hyphen, numerically smaller first (`123-456`). This is the form X uses in
 * `dm/new2.json` results, the inbox and `dm/conversation/{id}.json`; the
 * colon form DMpro used internally is not a valid X id. A conversation with
 * yourself is `id-id`.
 */
export function buildDmConversationId(leftUserId: string, rightUserId: string): string {
  const values = [leftUserId.trim(), rightUserId.trim()].filter(Boolean);
  const left = values[0];
  const right = values[1];
  if (values.length !== 2 || left === undefined || right === undefined) {
    return values.join('-');
  }
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) {
    return BigInt(left) <= BigInt(right) ? `${left}-${right}` : `${right}-${left}`;
  }
  return left.localeCompare(right) <= 0 ? `${left}-${right}` : `${right}-${left}`;
}

export function parseDmConversationMessages(
  entries: DmMessageEntryRaw[],
  senderUserId: string,
): XDMConversationMessage[] {
  return entries
    .map((entry) => extractDmMessage(entry))
    .filter((message): message is DmMessageRaw => Boolean(message))
    .map((message) => {
      const data = message.message_data ?? {};
      const senderId = data.sender_id ?? '';
      const recipientId = data.recipient_id ?? '';
      return {
        id:
          data.id ??
          message.id ??
          message.request_id ??
          `${message.conversation_id ?? 'unknown'}:${data.time ?? '0'}`,
        conversationId: message.conversation_id ?? '',
        text: data.text ?? '',
        senderId,
        recipientId,
        createdAt: toTimestamp(data.time ?? message.time),
        direction: (senderId === senderUserId ? 'outbound' : 'inbound') as 'outbound' | 'inbound',
      };
    })
    .filter((message) => message.text.length > 0 || message.id.length > 0);
}

export type DmInboxConversationState = Pick<
  XDMInboxConversation,
  | 'unreadCount'
  | 'isUnread'
  | 'lastReadEventId'
  | 'unreadCountTruncated'
  | 'latestInboundMessageAt'
  | 'inboxMessages'
  | 'messagesSinceReadEvent'
  | 'requiresConversationFetch'
  | 'lastMessage'
>;

/**
 * Derives unread state for one conversation from the inbox window. The read
 * pointer is `last_read_event_id` on our own participant entry; when it is
 * missing, or older than the window, the count is flagged as truncated so
 * the caller fetches the conversation to get the real number.
 */
export function deriveDmInboxConversationState(args: {
  conversation: DmConversationRaw;
  entries: DmMessageEntryRaw[];
  senderUserId: string;
}): DmInboxConversationState {
  const lastReadEventId =
    args.conversation.participants
      ?.find((participant) => participant.user_id === args.senderUserId)
      ?.last_read_event_id?.trim() || undefined;
  const inboxMessages = parseDmConversationMessages(args.entries, args.senderUserId).sort(
    (left, right) => right.createdAt - left.createdAt,
  );
  const latestInboundMessageAt = inboxMessages.find((message) => message.direction === 'inbound')?.createdAt;
  const newest = inboxMessages[0];
  const lastMessage = newest
    ? {
        id: newest.id,
        text: newest.text,
        createdAt: newest.createdAt,
        senderId: newest.senderId,
        recipientId: newest.recipientId,
      }
    : undefined;

  if (!newest) {
    return {
      unreadCount: 0,
      isUnread: false,
      lastReadEventId,
      unreadCountTruncated: false,
      latestInboundMessageAt,
      inboxMessages: [],
      messagesSinceReadEvent: [],
      requiresConversationFetch: false,
      lastMessage,
    };
  }

  if (!lastReadEventId) {
    const isUnread = newest.direction === 'inbound';
    return {
      unreadCount: isUnread ? 1 : 0,
      isUnread,
      lastReadEventId,
      unreadCountTruncated: isUnread,
      latestInboundMessageAt,
      inboxMessages,
      messagesSinceReadEvent: isUnread ? [newest] : [],
      requiresConversationFetch: isUnread,
      lastMessage,
    };
  }

  const messagesSinceReadEvent: XDMConversationMessage[] = [];
  let unreadCount = 0;
  let sawReadPointer = false;

  for (const message of inboxMessages) {
    if (message.id === lastReadEventId) {
      sawReadPointer = true;
      break;
    }
    messagesSinceReadEvent.push(message);
    if (message.direction === 'inbound') {
      unreadCount += 1;
    }
  }

  const isUnread = unreadCount > 0;
  const unreadCountTruncated = isUnread && !sawReadPointer;

  return {
    unreadCount,
    isUnread,
    lastReadEventId,
    unreadCountTruncated,
    latestInboundMessageAt,
    inboxMessages,
    messagesSinceReadEvent: messagesSinceReadEvent.slice().reverse(),
    requiresConversationFetch: unreadCountTruncated,
    lastMessage,
  };
}

export function isOneToOneInboxConversation(
  conversation: XDMInboxConversation,
  senderUserId: string,
  expectedParticipantUserId?: string,
): boolean {
  if (conversation.isGroupConversation) {
    return false;
  }
  const nonSelfParticipantIds = conversation.participantIds.filter(
    (participantId) => participantId && participantId !== senderUserId,
  );
  if (nonSelfParticipantIds.length !== 1) {
    return false;
  }
  if (conversation.participants.length > 1) {
    return false;
  }
  return expectedParticipantUserId ? nonSelfParticipantIds[0] === expectedParticipantUserId : true;
}
