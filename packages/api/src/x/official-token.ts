import { refreshTokens, XClientError, type OAuthTokens } from '@xeno/x-client';
import type { Config } from '../config.js';
import type { Store } from '../store/index.js';
import type { AccountDoc, WithId } from '../store/types.js';

/**
 * Access-token care for the official X API, shared by tweet posting and the
 * DM reply loop. Loads the account's OAuth tokens, refreshes them when they
 * are about to expire, and offers a one-shot refresh-and-retry for a token X
 * rejects mid-call. A token that cannot be refreshed becomes OAUTH_REQUIRED,
 * which tells the caller the owner has to authorize again.
 */

export interface OfficialTokenDeps {
  store: Store;
  config: Pick<Config, 'X_OAUTH_CLIENT_ID' | 'X_OAUTH_CLIENT_SECRET'>;
  account: Pick<WithId<AccountDoc>, 'id' | 'tenantId' | 'xUserId'>;
}

/** Whether the stored grant includes a scope, e.g. `dm.write`. */
export function hasScope(tokens: OAuthTokens, scope: string): boolean {
  return tokens.scope.split(/\s+/).includes(scope);
}

async function refreshAndSave(deps: OfficialTokenDeps, tokens: OAuthTokens): Promise<OAuthTokens> {
  const clientId = deps.config.X_OAUTH_CLIENT_ID;
  if (!tokens.refreshToken || !clientId) {
    throw new XClientError('The X authorization has expired and cannot be renewed; re-authorize the account.', 'OAUTH_REQUIRED');
  }
  const refreshed = await refreshTokens({
    clientId,
    ...(deps.config.X_OAUTH_CLIENT_SECRET ? { clientSecret: deps.config.X_OAUTH_CLIENT_SECRET } : {}),
    refreshToken: tokens.refreshToken,
  });
  await deps.store.oauth.saveTokens({ tenantId: deps.account.tenantId, accountId: deps.account.id, xUserId: deps.account.xUserId, tokens: refreshed });
  return refreshed;
}

/** The account's tokens, refreshed first if they expire within a minute. */
export async function loadFreshTokens(deps: OfficialTokenDeps): Promise<OAuthTokens> {
  const tokens = await deps.store.oauth.loadTokens(deps.account.id);
  if (!tokens) {
    throw new XClientError('This account has not authorized the official X API. Connect it first.', 'OAUTH_REQUIRED');
  }
  const nearExpiry = tokens.expiresAt !== null && tokens.expiresAt - Date.now() < 60_000;
  if (!nearExpiry) return tokens;
  if (!tokens.refreshToken || !deps.config.X_OAUTH_CLIENT_ID) return tokens; // let X decide; the call may still work
  return refreshAndSave(deps, tokens);
}

/**
 * Runs `call` with a fresh access token. If X answers OAUTH_INVALID, refreshes
 * once and retries; a second failure surfaces as OAUTH_REQUIRED.
 */
export async function withOfficialToken<T>(deps: OfficialTokenDeps, call: (tokens: OAuthTokens) => Promise<T>): Promise<T> {
  const tokens = await loadFreshTokens(deps);
  try {
    return await call(tokens);
  } catch (err) {
    if (!(err instanceof XClientError) || err.code !== 'OAUTH_INVALID') throw err;
    let refreshed: OAuthTokens;
    try {
      refreshed = await refreshAndSave(deps, tokens);
    } catch {
      throw new XClientError('The X authorization was rejected and could not be refreshed; re-authorize the account.', 'OAUTH_REQUIRED');
    }
    try {
      return await call(refreshed);
    } catch (err2) {
      if (err2 instanceof XClientError && err2.code === 'OAUTH_INVALID') {
        throw new XClientError('The X authorization was rejected and could not be refreshed; re-authorize the account.', 'OAUTH_REQUIRED');
      }
      throw err2;
    }
  }
}
