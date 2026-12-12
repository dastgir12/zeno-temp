import type { XQueryIds } from './query-ids.js';

/**
 * An authenticated X web session.
 *
 * `authToken`, `ct0` and `twid` are the credentials the client must send and
 * keep rotated. `jar` is the rest of the cookies the user exported from the
 * browser (guest_id, kdt, personalization_id, lang, …), in export order.
 * A real browser session ships 15-30 cookies; X's Cloudflare bot-fight flags
 * requests that carry only the three auth cookies, so when a full jar is
 * available every request forwards it. (Ported from DMpro's production cookie
 * handling, which is the path proven to work.)
 */
export interface XAuthCookies {
  /** `auth_token` cookie: the long-lived session credential. */
  authToken: string;
  /** `ct0` cookie: CSRF token, echoed back as the `x-csrf-token` header. Rotates. */
  ct0: string;
  /** `twid` cookie, `u%3D<userId>` (URL-encoded `u=<id>`); identifies the sender. */
  twid?: string;
  /** The full exported cookie jar in order, if the caller supplied one. */
  jar?: XCookie[];
}

export interface XCookie {
  name: string;
  value: string;
}

/** Minimal logger contract so the client never depends on a logging library. */
export interface XClientLogger {
  debug(obj: Record<string, unknown>, msg: string): void;
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface XClientOptions {
  auth: XAuthCookies;
  /** Residential proxy URL, `http://user:pass@host:port`. Required against production X. */
  proxyUrl?: string;
  /** Override the derived user agent. Keep the major version at 120 to match the TLS fingerprint. */
  userAgent?: string;
  /** Called whenever X rotates `ct0` or `auth_token` so the caller can persist them. */
  onAuthCookiesChanged?: (next: XAuthCookies) => Promise<void> | void;
  /**
   * Account identifier used as the rate-limiter bucket key. When omitted the
   * proactive limiter is a no-op (bootstrap and discovery paths only).
   */
  accountId?: string;
  /** Override bundled GraphQL operation ids. */
  queryIds?: Partial<XQueryIds>;
  /** Override the public web bearer token. */
  bearerToken?: string;
}

export interface XUserLookupResult {
  userId: string;
  screenName: string;
  canDm: boolean;
  displayName?: string;
  profileImageUrl?: string;
  bio?: string;
  location?: string;
  followerCount?: number;
  followingCount?: number;
  isVerified?: boolean;
  createdAt?: string;
}

export interface XDMSendResult {
  conversationId: string;
  messageId: string;
}

/**
 * Categories accepted by X's chunked media-upload endpoint when the media is
 * destined for a Direct Message. `dm_video` and `dm_gif` go through a
 * server-side encode that must be polled via STATUS; `dm_image` is synchronous.
 */
export type XDMMediaCategory = 'dm_image' | 'dm_gif' | 'dm_video';

export interface XMediaUploadResult {
  /** `media_id_string`: always use this in other request bodies to avoid int53 precision loss. */
  mediaId: string;
  size: number;
  expiresAfterSecs?: number;
  category?: string;
}

export interface XFollowUserResult {
  userId: string;
  screenName?: string;
  following?: boolean;
  followRequestSent?: boolean;
  followedBy?: boolean;
}

export interface XLead {
  xUserId: string;
  username: string;
  displayName: string;
  profileImageUrl?: string;
  bio?: string;
  location?: string;
  followerCount: number;
  followingCount: number;
  isVerified: boolean;
  canDm?: boolean;
  createdAt?: string;
}

export interface XLeadPage {
  users: XLead[];
  nextCursor?: string;
  hasNextPage: boolean;
}

export interface XDMConversationMessage {
  id: string;
  conversationId: string;
  text: string;
  senderId: string;
  recipientId: string;
  createdAt: number;
  direction: 'inbound' | 'outbound';
}

export interface XDMConversationMessagesResult {
  conversationId: string | null;
  messages: XDMConversationMessage[];
  nextCursor: number | null;
  hasMore: boolean;
}

export interface XDMParticipant {
  userId: string;
  screenName?: string;
  name?: string;
}

export interface XDMInboxConversation {
  conversationId: string;
  participantIds: string[];
  participants: XDMParticipant[];
  isGroupConversation?: boolean;
  unreadCount: number;
  isUnread: boolean;
  lastReadEventId?: string;
  unreadCountTruncated?: boolean;
  latestInboundMessageAt?: number;
  inboxMessages: XDMConversationMessage[];
  messagesSinceReadEvent: XDMConversationMessage[];
  requiresConversationFetch: boolean;
  lastMessage?: {
    id: string;
    text: string;
    createdAt: number;
    senderId: string;
    recipientId: string;
  };
}

export interface XDMInboxResult {
  conversations: XDMInboxConversation[];
  nextCursor?: string;
  hasNextPage: boolean;
}

export interface XUnreadDMInboxResult extends XDMInboxResult {
  unreadConversations: XDMInboxConversation[];
}
