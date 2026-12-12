import { createHash, randomBytes } from 'node:crypto';
import { XClientError } from './errors.js';

/**
 * The official X API v2, used only for posting tweets. Unlike the rest of
 * this package it needs no cookies, no proxy and no TLS impersonation: it is
 * a plain OAuth 2.0 user-context REST client. X sanctions tweet creation
 * (`POST /2/tweets`), so there is nothing to hide from.
 *
 * Tweeting authenticates with a per-account OAuth 2.0 user access token the
 * account owner granted through the authorization-code + PKCE flow. Tokens
 * expire (about two hours); a refresh token renews them when `offline.access`
 * was granted.
 */

const AUTHORIZE_URL = 'https://x.com/i/oauth2/authorize';
const TOKEN_URL = 'https://api.x.com/2/oauth2/token';
const TWEETS_URL = 'https://api.x.com/2/tweets';
const ME_URL = 'https://api.x.com/2/users/me';

/** The scopes a posting integration needs. `offline.access` yields a refresh token. */
export const X_POST_SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'offline.access'] as const;

/**
 * Posting plus the DM scopes the inbound-marketing loop needs: read the
 * inbox to find people who wrote first, and reply to them. X's rules allow
 * DMs only in reply to an inbound message; nothing here initiates one.
 */
export const X_INBOUND_SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'dm.read', 'dm.write', 'offline.access'] as const;

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string | null;
  /** Epoch ms the access token expires, or null when unknown. */
  expiresAt: number | null;
  scope: string;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

/** A PKCE verifier (43-128 url-safe chars) and its S256 challenge. */
export function createPkcePair(): PkcePair {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/** An opaque state value tying an authorize request to its callback. */
export function createOAuthState(): string {
  return randomBytes(24).toString('base64url');
}

export interface AuthorizeUrlArgs {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes?: readonly string[];
}

/** The URL to send the account owner to so they can grant posting access. */
export function buildAuthorizeUrl(args: AuthorizeUrlArgs): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: args.clientId,
    redirect_uri: args.redirectUri,
    scope: (args.scopes ?? X_POST_SCOPES).join(' '),
    state: args.state,
    code_challenge: args.codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

function authHeader(clientId: string, clientSecret?: string): Record<string, string> {
  // Confidential clients authenticate with HTTP Basic; public (PKCE-only)
  // clients send the client id in the body instead.
  if (clientSecret) {
    return { authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}` };
  }
  return {};
}

function toTokens(body: TokenResponse, fallbackScope: string): OAuthTokens {
  if (!body.access_token) {
    throw new XClientError(
      `X token endpoint returned no access token${body.error ? `: ${body.error}` : ''}`,
      'OAUTH_INVALID',
    );
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? null,
    expiresAt: typeof body.expires_in === 'number' ? Date.now() + body.expires_in * 1000 : null,
    scope: body.scope ?? fallbackScope,
  };
}

export interface ExchangeCodeArgs {
  clientId: string;
  clientSecret?: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}

/** Exchanges an authorization code for tokens (end of the consent flow). */
export async function exchangeCodeForTokens(args: ExchangeCodeArgs, fetchImpl: typeof fetch = fetch): Promise<OAuthTokens> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: args.code,
    redirect_uri: args.redirectUri,
    code_verifier: args.codeVerifier,
    client_id: args.clientId,
  });
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...authHeader(args.clientId, args.clientSecret) },
    body: body.toString(),
  });
  const json = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok) {
    throw new XClientError(
      `X token exchange failed (HTTP ${res.status})${json.error_description ? `: ${json.error_description}` : ''}`,
      'OAUTH_INVALID',
      res.status,
    );
  }
  return toTokens(json, X_POST_SCOPES.join(' '));
}

export interface RefreshArgs {
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
}

/** Renews an access token with a refresh token. */
export async function refreshTokens(args: RefreshArgs, fetchImpl: typeof fetch = fetch): Promise<OAuthTokens> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: args.refreshToken,
    client_id: args.clientId,
  });
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...authHeader(args.clientId, args.clientSecret) },
    body: body.toString(),
  });
  const json = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok) {
    throw new XClientError(
      `X token refresh failed (HTTP ${res.status})${json.error_description ? `: ${json.error_description}` : ''}. The account owner must re-authorize.`,
      'OAUTH_INVALID',
      res.status,
    );
  }
  // X rotates the refresh token; keep whichever it returns, else the old one.
  const tokens = toTokens(json, X_POST_SCOPES.join(' '));
  return { ...tokens, refreshToken: tokens.refreshToken ?? args.refreshToken };
}

export interface XIdentity {
  userId: string;
  username: string;
  name: string;
}

/** Who a token belongs to, via `GET /2/users/me`. */
export async function whoAmI(accessToken: string, fetchImpl: typeof fetch = fetch): Promise<XIdentity> {
  const res = await fetchImpl(ME_URL, { headers: { authorization: `Bearer ${accessToken}` } });
  const json = (await res.json().catch(() => ({}))) as { data?: { id?: string; username?: string; name?: string } };
  if (!res.ok || !json.data?.id) {
    throw new XClientError(`Could not read the authorized user (HTTP ${res.status})`, 'OAUTH_INVALID', res.status);
  }
  return { userId: json.data.id, username: json.data.username ?? '', name: json.data.name ?? json.data.username ?? '' };
}

export interface PostTweetArgs {
  accessToken: string;
  text: string;
  replyToTweetId?: string;
  quoteTweetId?: string;
  mediaIds?: string[];
}

export interface PostedTweet {
  tweetId: string;
  text: string;
}

/** Rate-limit reset (epoch ms) from `x-rate-limit-reset` when present. */
function rateLimitReset(headers: Headers): number | undefined {
  const v = headers.get('x-rate-limit-reset');
  return v ? Number.parseInt(v, 10) * 1000 : undefined;
}

/**
 * Posts a tweet with an OAuth user access token. Errors are classified so the
 * dispatcher can react: an expired or revoked token is `OAUTH_INVALID` (the
 * caller refreshes or asks for re-auth), a 429 is `X_RATE_LIMITED`, a policy
 * or duplicate refusal is `API_ERROR` (terminal for the job).
 */
export async function postTweet(args: PostTweetArgs, fetchImpl: typeof fetch = fetch): Promise<PostedTweet> {
  const payload: Record<string, unknown> = { text: args.text };
  if (args.replyToTweetId) payload.reply = { in_reply_to_tweet_id: args.replyToTweetId };
  if (args.quoteTweetId) payload.quote_tweet_id = args.quoteTweetId;
  if (args.mediaIds && args.mediaIds.length > 0) payload.media = { media_ids: args.mediaIds };

  const res = await fetchImpl(TWEETS_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${args.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const json = (await res.json().catch(() => ({}))) as {
    data?: { id?: string; text?: string };
    title?: string;
    detail?: string;
    errors?: { message?: string }[];
  };

  if (res.ok && json.data?.id) {
    return { tweetId: json.data.id, text: json.data.text ?? args.text };
  }
  const detail = json.detail ?? json.title ?? json.errors?.[0]?.message ?? `HTTP ${res.status}`;
  if (res.status === 401) {
    throw new XClientError(`X rejected the posting token: ${detail}`, 'OAUTH_INVALID', res.status);
  }
  if (res.status === 429) {
    throw new XClientError('X rate limited tweet posting', 'X_RATE_LIMITED', res.status, undefined, rateLimitReset(res.headers));
  }
  throw new XClientError(`X refused the tweet: ${detail}`, 'API_ERROR', res.status);
}

// ---------- Direct messages on the official API (v2) ----------
//
// Only two operations, on purpose: read what arrived, and reply to it. X's
// developer policy forbids automated DMs to anyone who has not messaged
// first, so there is no "send to a stranger" function in this module. The
// caller is expected to hold an inbound event before replying; the API layer
// enforces that.

const DM_EVENTS_URL = 'https://api.x.com/2/dm_events';
const DM_CONVERSATIONS_URL = 'https://api.x.com/2/dm_conversations';

/** One message event from `GET /2/dm_events`. */
export interface DmEvent {
  eventId: string;
  eventType: 'MessageCreate' | 'ParticipantsJoin' | 'ParticipantsLeave';
  conversationId: string;
  /** The X user id that sent it; null for participant events. */
  senderId: string | null;
  text: string | null;
  /** Epoch ms, or null when X omitted created_at. */
  createdAt: number | null;
  /** Media keys attached to the message, if any. */
  mediaKeys: string[];
}

export interface DmEventPage {
  events: DmEvent[];
  /** Pass back as paginationToken for the next (older) page; null at the end. */
  nextToken: string | null;
}

export interface ListDmEventsArgs {
  accessToken: string;
  /** Restrict to one conversation (`GET /2/dm_conversations/{id}/dm_events`). */
  conversationId?: string;
  /** 1-100; X's default is 100. */
  maxResults?: number;
  paginationToken?: string;
  /** Defaults to MessageCreate only, which is all the reply loop needs. */
  eventTypes?: DmEvent['eventType'][];
}

interface RawDmEvent {
  id?: string;
  event_type?: string;
  text?: string;
  created_at?: string;
  sender_id?: string;
  dm_conversation_id?: string;
  attachments?: { media_keys?: string[] };
}

interface DmErrorBody {
  title?: string;
  detail?: string;
  errors?: { message?: string }[];
}

function dmError(res: Response, json: DmErrorBody, what: string): XClientError {
  const detail = json.detail ?? json.title ?? json.errors?.[0]?.message ?? `HTTP ${res.status}`;
  if (res.status === 401) return new XClientError(`X rejected the token while ${what}: ${detail}`, 'OAUTH_INVALID', res.status);
  if (res.status === 429) return new XClientError(`X rate limited ${what}`, 'X_RATE_LIMITED', res.status, undefined, rateLimitReset(res.headers));
  return new XClientError(`X refused ${what}: ${detail}`, 'API_ERROR', res.status);
}

function toDmEvent(raw: RawDmEvent): DmEvent | null {
  if (!raw.id || !raw.dm_conversation_id) return null;
  const type = raw.event_type;
  const eventType: DmEvent['eventType'] =
    type === 'ParticipantsJoin' || type === 'ParticipantsLeave' ? type : 'MessageCreate';
  const created = raw.created_at ? Date.parse(raw.created_at) : Number.NaN;
  return {
    eventId: raw.id,
    eventType,
    conversationId: raw.dm_conversation_id,
    senderId: raw.sender_id ?? null,
    text: raw.text ?? null,
    createdAt: Number.isFinite(created) ? created : null,
    mediaKeys: raw.attachments?.media_keys ?? [],
  };
}

/**
 * Lists recent DM events for the authorized user, newest first. Needs the
 * `dm.read` scope. X allows 15 calls per 15 minutes per user, so callers
 * should poll sparingly and page only when they need history.
 */
export async function listDmEvents(args: ListDmEventsArgs, fetchImpl: typeof fetch = fetch): Promise<DmEventPage> {
  const params = new URLSearchParams({
    'dm_event.fields': 'id,text,event_type,created_at,dm_conversation_id,sender_id,attachments',
    event_types: (args.eventTypes ?? ['MessageCreate']).join(','),
  });
  if (args.maxResults) params.set('max_results', String(Math.min(100, Math.max(1, args.maxResults))));
  if (args.paginationToken) params.set('pagination_token', args.paginationToken);
  const base = args.conversationId
    ? `${DM_CONVERSATIONS_URL}/${encodeURIComponent(args.conversationId)}/dm_events`
    : DM_EVENTS_URL;

  const res = await fetchImpl(`${base}?${params.toString()}`, { headers: { authorization: `Bearer ${args.accessToken}` } });
  const json = (await res.json().catch(() => ({}))) as DmErrorBody & { data?: RawDmEvent[]; meta?: { next_token?: string } };
  if (!res.ok) throw dmError(res, json, 'reading direct messages');
  const events = (json.data ?? []).map(toDmEvent).filter((e): e is DmEvent => e !== null);
  return { events, nextToken: json.meta?.next_token ?? null };
}

export interface SendDmReplyArgs {
  accessToken: string;
  /** The conversation the inbound message arrived in. */
  conversationId: string;
  text: string;
  /** An uploaded media id to attach (optional). */
  mediaId?: string;
}

export interface SentDm {
  eventId: string;
  conversationId: string;
}

/**
 * Sends a message into an existing conversation
 * (`POST /2/dm_conversations/{id}/messages`). Needs `dm.write`. This is the
 * reply half of the loop: the conversation id comes from an inbound event, so
 * a message can only go where someone has already written to us.
 */
export async function sendDmReply(args: SendDmReplyArgs, fetchImpl: typeof fetch = fetch): Promise<SentDm> {
  const payload: Record<string, unknown> = { text: args.text };
  if (args.mediaId) payload.attachments = [{ media_id: args.mediaId }];
  const res = await fetchImpl(`${DM_CONVERSATIONS_URL}/${encodeURIComponent(args.conversationId)}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${args.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const json = (await res.json().catch(() => ({}))) as DmErrorBody & { data?: { dm_conversation_id?: string; dm_event_id?: string } };
  if (!res.ok || !json.data?.dm_event_id) throw dmError(res, json, 'sending the reply');
  return { eventId: json.data.dm_event_id, conversationId: json.data.dm_conversation_id ?? args.conversationId };
}
