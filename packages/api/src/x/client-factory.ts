import {
  continueLogin,
  getXClientLogger,
  lookupUserByRestId,
  parseUserIdFromTwid,
  startLogin,
  XClient,
  XClientError,
  type ContinueLoginInput,
  type LoginFlowState,
  type LoginOutcome,
  type StartLoginArgs,
  type XAuthCookies,
} from '@xeno/x-client';
import { StoreError } from '../store/base.js';
import type { Store } from '../store/index.js';
import type { AccountDoc, WithId } from '../store/types.js';

/**
 * Replaces DMpro's Convex session store. Builds an XClient for an account
 * from its encrypted session and sticky proxy, and persists rotated cookies
 * back the moment X changes them.
 */
export async function createClientForAccount(
  store: Store,
  accountId: string,
): Promise<{ client: XClient; account: WithId<AccountDoc>; proxyId: string }> {
  const account = await store.accounts.getUnscoped(accountId);
  if (!account) throw new StoreError('Account not found', 'NOT_FOUND');
  if (account.status === 'disabled') throw new StoreError('Account is disabled', 'FORBIDDEN');

  const cookies = await store.sessions.load(accountId);
  if (!cookies) throw new XClientError('No stored session for account', 'SESSION_EXPIRED');

  const isDirect = process.env.PROXY_MODE === 'direct';
  const proxy = isDirect
    ? { proxyId: 'direct', url: undefined }
    : await store.proxies.assign(account.tenantId, accountId, { country: account.country ?? null });

  const client = new XClient({
    auth: cookies,
    ...(proxy.url ? { proxyUrl: proxy.url } : {}),
    accountId,
    onAuthCookiesChanged: async (next) => {
      await store.sessions.save({ tenantId: account.tenantId, accountId, cookies: next });
    },
  });
  return { client, account, proxyId: proxy.proxyId };
}

export interface IdentifiedSession {
  xUserId: string;
  screenName: string;
  displayName: string;
  canDm: boolean;
  cookies: XAuthCookies;
}

/**
 * Verifies a cookie jar against X and returns who it belongs to. Used
 * before an account record exists, so it borrows any proxy with room rather
 * than a per-account assignment. Pass `proxyUrl` to pin the check to the
 * IP the session was created on.
 */
/**
 * Rejects if `p` has not settled within `ms`. The X client has its own 30s
 * timeout, but a proxy tunnel that connects and then stalls can outlive it, so
 * a hard JS-level bound guarantees the import cannot hang indefinitely (it was
 * hanging the whole POST /v1/accounts request when the residential hop stalled).
 */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Upper bound on the opportunistic identity lookup before we trust the twid. */
const IDENTIFY_LOOKUP_TIMEOUT_MS = 20_000;

export async function identifySession(store: Store, cookies: XAuthCookies, proxyUrl?: string): Promise<IdentifiedSession> {
  const auth: XAuthCookies = { ...cookies };
  const proxy = proxyUrl ?? (process.env.PROXY_MODE === 'direct' ? undefined : (await store.proxies.pickAvailable())?.url);

  const userId = parseUserIdFromTwid(auth.twid);
  if (!userId) {
    throw new XClientError('Session must include a twid cookie', 'SESSION_EXPIRED');
  }
  // Trust the cookies when they carry auth_token + ct0 + a valid twid: twid
  // encodes the numeric user id and is only ever set by X on login. The
  // profile lookup is opportunistic. Verifying on a fresh datacenter->
  // residential hop is exactly what Cloudflare's bot-fight catches, and X has
  // retired the v1.1 identity endpoints, so a failed lookup must not block the
  // import. This mirrors DMpro's production cookie-onboarding path.
  try {
    const user = await withTimeout(
      lookupUserByRestId({ auth, userId, ...(proxy ? { proxyUrl: proxy } : {}) }),
      IDENTIFY_LOOKUP_TIMEOUT_MS,
      'cookie identify lookup',
    );
    return {
      xUserId: user.userId,
      screenName: user.screenName,
      displayName: user.displayName ?? user.screenName,
      canDm: user.canDm,
      cookies: auth, // may have been rotated during the lookup
    };
  } catch (err) {
    if (err instanceof XClientError && err.code === 'SESSION_EXPIRED') throw err;
    getXClientLogger().warn(
      { userId, err: (err as Error).message },
      'cookie identify lookup failed; trusting twid and hydrating on first operation',
    );
    return {
      xUserId: userId,
      screenName: `id_${userId}`,
      displayName: `id_${userId}`,
      canDm: true,
      cookies: auth,
    };
  }
}

/**
 * Completes a session that came out of the login flow: fills in a missing
 * twid by looking the screen name up through the new cookies, then verifies
 * the whole jar the same way a cookie import is verified.
 */
export async function identifyLoginSession(
  store: Store,
  cookies: XAuthCookies,
  screenName: string | null,
  proxyUrl: string | undefined,
): Promise<IdentifiedSession> {
  const auth: XAuthCookies = { ...cookies };
  if (!auth.twid) {
    if (!screenName) throw new XClientError('Login produced a session without an identity', 'SESSION_EXPIRED');
    const client = new XClient({ auth, ...(proxyUrl ? { proxyUrl } : {}) });
    const user = await client.lookupUserByScreenName(screenName);
    auth.twid = `u%3D${user.userId}`;
  }
  return identifySession(store, auth, proxyUrl);
}

/** X login operations, injectable so route tests never reach X. */
export interface LoginOps {
  start(args: StartLoginArgs): Promise<LoginOutcome>;
  continue(state: LoginFlowState, input: ContinueLoginInput): Promise<LoginOutcome>;
}

export const realLoginOps: LoginOps = {
  start: startLogin,
  continue: continueLogin,
};
