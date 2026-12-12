import type { XAuthCookies, XClient } from '@xeno/x-client';
import type { Config } from '../config.js';
import type { DispatcherStats } from '../dispatcher/dispatcher.js';
import type { CustomerIdentity } from '../security/customer-identity.js';
import type { CustomerGoogleUser } from '../security/google-customer.js';
import type { LeadProviderChain } from '../leads/index.js';
import type { Store } from '../store/index.js';
import type { AccountDoc, WithId } from '../store/types.js';
import type { IdentifiedSession, LoginOps } from '../x/client-factory.js';

/** X operations the routes need, injectable so route tests never reach X. */
export interface XOps {
  identifySession(store: Store, cookies: XAuthCookies, proxyUrl?: string): Promise<IdentifiedSession>;
  identifyLoginSession(
    store: Store,
    cookies: XAuthCookies,
    screenName: string | null,
    proxyUrl: string | undefined,
  ): Promise<IdentifiedSession>;
  clientFor(store: Store, accountId: string): Promise<{ client: XClient; account: WithId<AccountDoc>; proxyId: string }>;
  login: LoginOps;
}

export interface RouteDeps {
  config: Config;
  store: Store;
  xops: XOps;
  dispatcherStats: () => DispatcherStats | null;
  /** Test seam for customer Google Sign-In token verification. */
  customerGoogleVerifier?: { verify(idToken: string): Promise<CustomerGoogleUser> };
  /**
   * Dashboard customer identity. Production passes Firebase Auth.
   * Tests pass an in-memory double. Absent disables `/v1/auth` sign-in.
   */
  customerIdentity?: CustomerIdentity | null;
  /** Optional shared LeadProviderChain (overridable in tests). */
  leadProviders?: LeadProviderChain;
}
