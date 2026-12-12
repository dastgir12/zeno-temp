import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { ApiError } from './errors.js';
import type { CustomerIdentity } from './security/customer-identity.js';
import type { Store, VerifiedKey } from './store/index.js';
import { ALL_SCOPES, type ApiScope, type UserDoc, type WithId } from './store/types.js';

/** Who is calling: a tenant API key, an authenticated customer JWT, or the operator's admin key. */
export type Caller =
  | (VerifiedKey & { kind: 'apiKey'; admin: false })
  | {
      kind: 'customer';
      admin: false;
      keyId: null;
      userId: string;
      tenantId: string;
      tokenVersion: number;
      scopes: ApiScope[];
    }
  | { kind: 'admin'; admin: true; keyId: 'admin'; tenantId: ''; scopes: [] };

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the auth plugin on every protected /v1 route. */
    caller: Caller;
  }
  interface FastifyInstance {
    keyRateLimiter: KeyRateLimiter;
  }
}

/** Fixed-window limiter; in-memory, per process, self-sweeping to bound memory. */
export class KeyRateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(private readonly perMinute: number) {}

  /** Returns seconds to wait, or 0 when the request is allowed. */
  check(key: string, at = Date.now()): number {
    if (this.windows.size >= 5_000) {
      this.sweep(at);
      if (this.windows.size >= 10_000) {
        const oldestKey = this.windows.keys().next().value;
        if (oldestKey !== undefined) this.windows.delete(oldestKey);
      }
    }
    const w = this.windows.get(key);
    if (!w || at - w.start >= 60_000) {
      this.windows.set(key, { start: at, count: 1 });
      return 0;
    }
    if (w.count < this.perMinute) {
      w.count += 1;
      return 0;
    }
    return Math.max(1, Math.ceil((w.start + 60_000 - at) / 1000));
  }

  /** Drop stale windows. */
  sweep(at = Date.now()): void {
    for (const [k, w] of this.windows) {
      if (at - w.start >= 60_000) this.windows.delete(k);
    }
  }
}

export interface AuthOptions {
  store: Store;
  perMinute: number;
  /**
   * Firebase Auth (or the in-memory stand-in) for dashboard customers.
   * Null disables customer bearer tokens; API keys still work.
   */
  customerIdentity: CustomerIdentity | null;
  /** Operator key for /v1/admin. Undefined disables the admin routes entirely. */
  adminApiKey?: string;
}

const API_KEY_PREFIX = 'xeno_live_';

/** Exact method + path allowlist for public customer auth endpoints. */
const PUBLIC_AUTH_ENDPOINTS = new Set([
  'POST:/v1/auth/register',
  'POST:/v1/auth/login',
  'POST:/v1/auth/google',
  'POST:/v1/auth/refresh',
  'GET:/v1/auth/providers',
]);

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function requestPath(rawUrl: string): string {
  const q = rawUrl.indexOf('?');
  return q === -1 ? rawUrl : rawUrl.slice(0, q);
}

/**
 * Deterministic Bearer authentication for every /v1 route:
 * 1. Constant-time match against ADMIN_API_KEY
 * 2. Prefix `xeno_live_` -> API key lookup in Firestore
 * 3. Anything else -> Firebase ID token for a dashboard customer
 */
export const authPlugin = fp(async (app: FastifyInstance, opts: AuthOptions) => {
  const limiter = new KeyRateLimiter(opts.perMinute);
  app.decorate('keyRateLimiter', limiter);
  // Reference-typed decorations start as null so the value is per request.
  app.decorateRequest('caller', null as never);

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/v1/') || req.method === 'OPTIONS') return;

    const routeKey = `${req.method.toUpperCase()}:${requestPath(req.url)}`;
    if (PUBLIC_AUTH_ENDPOINTS.has(routeKey)) return;

    const header = req.headers.authorization;
    const isLogout = routeKey === 'POST:/v1/auth/logout';
    // Allow logout to proceed without throwing when Authorization is missing or expired,
    // so single-session refreshToken revocation still works; `allSessions: true` still
    // enforces a valid customer caller inside the logout handler.
    if (isLogout && !header) {
      return;
    }

    const [scheme, token] = (header ?? '').split(' ', 2);
    if (scheme?.toLowerCase() !== 'bearer' || !token) {
      if (isLogout) return;
      throw new ApiError(401, 'UNAUTHENTICATED', 'Missing bearer API key');
    }
    const plaintext = token.trim();

    if (opts.adminApiKey && safeEqual(plaintext, opts.adminApiKey)) {
      req.caller = { kind: 'admin', admin: true, keyId: 'admin', tenantId: '', scopes: [] };
      return;
    }

    if (plaintext.startsWith(API_KEY_PREFIX)) {
      const verified = await opts.store.apiKeys.verify(plaintext);
      if (!verified) {
        if (isLogout) return;
        throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid or revoked API key');
      }
      const wait = limiter.check(verified.keyId);
      if (wait > 0) {
        void reply.header('retry-after', String(wait));
        throw new ApiError(429, 'RATE_LIMITED', `Too many requests; retry in ${wait}s`);
      }
      req.caller = { kind: 'apiKey', ...verified, admin: false };
      return;
    }

    if (!opts.customerIdentity) {
      if (isLogout) return;
      throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid or expired token');
    }
    const verified = await opts.customerIdentity.verifyIdToken(plaintext);
    if (!verified) {
      if (isLogout) return;
      throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid or expired token');
    }
    const user = await opts.store.users.getByFirebaseUid(verified.uid);
    if (!user || user.status !== 'active') {
      if (isLogout) return;
      throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid or expired token');
    }
    const wait = limiter.check(`user:${user.id}`);
    if (wait > 0) {
      void reply.header('retry-after', String(wait));
      throw new ApiError(429, 'RATE_LIMITED', `Too many requests; retry in ${wait}s`);
    }
    req.caller = {
      kind: 'customer',
      admin: false,
      keyId: null,
      userId: user.id,
      tenantId: user.tenantId,
      tokenVersion: user.tokenVersion,
      scopes: [...ALL_SCOPES],
    };
  });
});

/** Route preHandler: rejects callers whose credentials lack the scope, and the admin key. */
export function requireScope(scope: ApiScope) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    if (req.caller.admin) {
      throw new ApiError(403, 'FORBIDDEN', 'The admin key cannot act as a tenant; use a tenant API key');
    }
    if (!req.caller.scopes.includes(scope)) {
      throw new ApiError(403, 'FORBIDDEN', `API key lacks the '${scope}' scope`);
    }
  };
}

/**
 * Verify that a customer JWT caller's user record still exists, is active, and
 * matches the JWT `tokenVersion`. Shared between `requireLiveCustomerSession`
 * and `GET /v1/me` so session revocation logic lives in one place.
 */
export function assertLiveCustomerUser(
  user: WithId<UserDoc> | null,
  caller: Extract<Caller, { kind: 'customer' }>,
): WithId<UserDoc> {
  if (!user || user.status !== 'active' || user.tokenVersion !== caller.tokenVersion) {
    throw new ApiError(401, 'UNAUTHENTICATED', 'Session has been revoked');
  }
  return user;
}

/**
 * Route preHandler for sensitive endpoints: when called with a customer JWT,
 * verifies live `user.status`, `user.tokenVersion`, and `tenant.status` in
 * Firestore so `allSessions` logout and workspace suspensions take effect at once.
 */
export function requireLiveCustomerSession(store: Store) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    if (req.caller.kind !== 'customer') return;
    const [user, tenant] = await Promise.all([
      store.users.get(req.caller.userId),
      store.tenants.get(req.caller.tenantId),
    ]);
    assertLiveCustomerUser(user, req.caller);
    if (!tenant || tenant.status !== 'active') {
      throw new ApiError(403, 'FORBIDDEN', 'Workspace is suspended or unavailable');
    }
  };
}

/** Route preHandler for /v1/admin: only the operator key. */
export async function requireAdmin(req: FastifyRequest, _reply: FastifyReply): Promise<void> {
  if (!req.caller.admin) {
    throw new ApiError(403, 'FORBIDDEN', 'Admin key required');
  }
}
