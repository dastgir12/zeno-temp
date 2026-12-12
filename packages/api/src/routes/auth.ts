import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { KeyRateLimiter } from '../auth.js';
import { ApiError } from '../errors.js';
import {
  FIREBASE_PASSWORD_MARKER,
  IdentityError,
  type CustomerIdentity,
  type IssuedSession,
} from '../security/customer-identity.js';
import {
  CustomerGoogleAuthError,
  CustomerGoogleVerifier,
} from '../security/google-customer.js';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, verifyDummyPassword } from '../security/password.js';
import { normalizeEmail, StoreError } from '../store/index.js';
import type { TenantDoc, UserDoc, WithId } from '../store/types.js';
import type { RouteDeps } from './deps.js';
import { errorBody } from './schemas.js';

const authUserView = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
});

const authTenantView = z.object({
  id: z.string(),
  name: z.string(),
  plan: z.string(),
  status: z.string(),
  limits: z.object({
    accounts: z.number(),
    dmPerAccountPerDay: z.number(),
    followPerAccountPerDay: z.number(),
    scrapePerAccountPerDay: z.number(),
  }),
});

const authSessionResponse = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.number(),
  refreshExpiresAt: z.number(),
  user: authUserView,
  tenant: authTenantView,
});

const refreshResponse = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresIn: z.number(),
  refreshExpiresAt: z.number(),
});

function enforceAuthLimit(limiter: KeyRateLimiter, key: string, reply: FastifyReply): void {
  const wait = limiter.check(key);
  if (wait > 0) {
    void reply.header('retry-after', String(wait));
    throw new ApiError(429, 'RATE_LIMITED', `Too many auth attempts; retry in ${wait}s`);
  }
}


function toUserView(user: WithId<UserDoc>) {
  return { id: user.id, email: user.email, name: user.name };
}

function toTenantView(tenant: WithId<TenantDoc>) {
  return {
    id: tenant.id,
    name: tenant.name,
    plan: tenant.plan,
    status: tenant.status,
    limits: tenant.limits,
  };
}

/**
 * Customer authentication routes. The dashboard still calls these URLs.
 * Passwords, Google exchange, and refresh tokens live in Firebase Auth.
 * Firestore keeps the workspace profile, linked by `firebaseUid`.
 */
export async function registerAuthRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { store, config } = deps;
  const ipLimiter = new KeyRateLimiter(config.AUTH_RATE_LIMIT_PER_MINUTE);
  const emailLimiter = new KeyRateLimiter(config.AUTH_RATE_LIMIT_PER_MINUTE);
  const identity: CustomerIdentity | null = deps.customerIdentity ?? null;

  const googleVerifier =
    deps.customerGoogleVerifier ??
    (config.customerGoogleClientId
      ? new CustomerGoogleVerifier({ clientId: config.customerGoogleClientId })
      : null);

  function requireIdentity(): CustomerIdentity {
    if (!identity) {
      throw new ApiError(503, 'NOT_CONFIGURED', 'Customer sign-in is not configured');
    }
    return identity;
  }

  function refreshExpiresAt(): number {
    return Date.now() + config.REFRESH_TOKEN_TTL_DAYS * 86_400_000;
  }

  function sessionBody(session: IssuedSession, user: WithId<UserDoc>, tenant: WithId<TenantDoc>) {
    return {
      accessToken: session.idToken,
      refreshToken: session.refreshToken,
      expiresIn: session.expiresIn,
      refreshExpiresAt: refreshExpiresAt(),
      user: toUserView(user),
      tenant: toTenantView(tenant),
    };
  }

  async function activeProfile(session: IssuedSession): Promise<{ user: WithId<UserDoc>; tenant: WithId<TenantDoc> }> {
    const user = await store.users.getByFirebaseUid(session.uid);
    if (!user) {
      throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid email or password');
    }
    if (user.status !== 'active') {
      throw new ApiError(403, 'FORBIDDEN', 'Account is disabled');
    }
    const tenant = await store.tenants.get(user.tenantId);
    if (!tenant || tenant.status !== 'active') {
      throw new ApiError(403, 'FORBIDDEN', 'Workspace is suspended or unavailable');
    }
    return { user, tenant };
  }

  r.get(
    '/v1/auth/providers',
    {
      schema: {
        tags: ['auth'],
        summary: 'Enabled customer auth providers',
        response: {
          200: z.object({
            google: z.object({
              enabled: z.boolean(),
              clientId: z.string().nullable(),
            }),
          }),
        },
      },
    },
    async () => ({
      google: {
        enabled: Boolean(googleVerifier),
        clientId: config.customerGoogleClientId,
      },
    }),
  );

  r.post(
    '/v1/auth/register',
    {
      schema: {
        tags: ['auth'],
        summary: 'Register a customer account and provision a tenant workspace',
        body: z.object({
          email: z.string().trim().email().max(254),
          password: z.string().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_LENGTH),
          name: z.string().trim().min(1).max(120).optional(),
        }),
        response: { 201: authSessionResponse, 400: errorBody, 409: errorBody, 429: errorBody, 503: errorBody },
      },
    },
    async (req, reply) => {
      const email = normalizeEmail(req.body.email);
      enforceAuthLimit(ipLimiter, `ip:${req.ip}`, reply);
      enforceAuthLimit(emailLimiter, `email:${email}`, reply);

      const idp = requireIdentity();
      let session: IssuedSession;
      try {
        session = await idp.signUp(email, req.body.password);
      } catch (err) {
        if (err instanceof IdentityError && err.code === 'EMAIL_EXISTS') {
          throw new ApiError(409, 'CONFLICT', 'An account with this email already exists');
        }
        throw err;
      }

      try {
        const { user, tenant } = await store.users.createWithTenant({
          email,
          firebaseUid: session.uid,
          passwordHash: FIREBASE_PASSWORD_MARKER,
          ...(req.body.name !== undefined ? { name: req.body.name } : {}),
        });
        return reply.code(201).send(sessionBody(session, user, tenant));
      } catch (err) {
        await idp.deleteUser(session.uid).catch(() => undefined);
        if (err instanceof StoreError && err.code === 'CONFLICT') {
          throw new ApiError(409, 'CONFLICT', err.message);
        }
        throw err;
      }
    },
  );

  r.post(
    '/v1/auth/login',
    {
      schema: {
        tags: ['auth'],
        summary: 'Sign in with email and password',
        body: z.object({
          email: z.string().trim().email().max(254),
          password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
        }),
        response: { 200: authSessionResponse, 401: errorBody, 403: errorBody, 429: errorBody, 503: errorBody },
      },
    },
    async (req, reply) => {
      const email = normalizeEmail(req.body.email);
      enforceAuthLimit(ipLimiter, `ip:${req.ip}`, reply);
      enforceAuthLimit(emailLimiter, `email:${email}`, reply);

      const idp = requireIdentity();
      let session: IssuedSession;
      try {
        session = await idp.signIn(email, req.body.password);
      } catch (err) {
        if (err instanceof IdentityError && err.code === 'INVALID_CREDENTIALS') {
          await verifyDummyPassword(req.body.password);
          throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid email or password');
        }
        throw err;
      }

      const { user, tenant } = await activeProfile(session);
      await store.users.touchLastLogin(user.id);
      return sessionBody(session, user, tenant);
    },
  );

  r.post(
    '/v1/auth/google',
    {
      schema: {
        tags: ['auth'],
        summary: 'Sign in or register using a Google Sign-In ID token',
        body: z.object({
          idToken: z.string().min(10).max(8192),
        }),
        response: {
          200: authSessionResponse,
          401: errorBody,
          403: errorBody,
          409: errorBody,
          429: errorBody,
          503: errorBody,
        },
      },
    },
    async (req, reply) => {
      enforceAuthLimit(ipLimiter, `ip:${req.ip}`, reply);
      if (!googleVerifier) {
        throw new ApiError(503, 'NOT_CONFIGURED', 'Google customer sign-in is not configured');
      }

      let googleUser;
      try {
        googleUser = await googleVerifier.verify(req.body.idToken);
      } catch (err) {
        if (err instanceof CustomerGoogleAuthError) {
          throw new ApiError(401, 'UNAUTHENTICATED', err.message);
        }
        throw err;
      }

      const idp = requireIdentity();
      const { user, tenant } = await store.users.findOrCreateWithGoogle({
        googleSub: googleUser.sub,
        email: googleUser.email,
        name: googleUser.name,
      });
      if (user.status !== 'active') {
        throw new ApiError(403, 'FORBIDDEN', 'Account is disabled');
      }
      if (tenant.status !== 'active') {
        throw new ApiError(403, 'FORBIDDEN', 'Workspace is suspended or unavailable');
      }

      const session = await idp.signInWithGoogle({
        idToken: req.body.idToken,
        googleSub: googleUser.sub,
        email: googleUser.email,
        name: googleUser.name,
      });
      if (user.firebaseUid && user.firebaseUid !== session.uid) {
        throw new ApiError(409, 'CONFLICT', 'User is linked to a different Firebase account');
      }
      if (!user.firebaseUid) {
        await store.users.setFirebaseUid(user.id, session.uid);
      }
      return sessionBody(session, user, tenant);
    },
  );

  r.post(
    '/v1/auth/refresh',
    {
      schema: {
        tags: ['auth'],
        summary: 'Exchange a Firebase refresh token for a new ID token',
        body: z.object({
          refreshToken: z.string().min(16).max(512),
        }),
        response: {
          200: refreshResponse,
          400: errorBody,
          401: errorBody,
          429: errorBody,
          503: errorBody,
        },
      },
    },
    async (req, reply) => {
      enforceAuthLimit(ipLimiter, `ip:${req.ip}`, reply);
      const idp = requireIdentity();
      let session: IssuedSession;
      try {
        session = await idp.refresh(req.body.refreshToken);
      } catch (err) {
        if (err instanceof IdentityError) {
          throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid or expired refresh token');
        }
        throw err;
      }

      const user = await store.users.getByFirebaseUid(session.uid);
      if (!user || user.status !== 'active') {
        throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid or expired refresh token');
      }
      const tenant = await store.tenants.get(user.tenantId);
      if (!tenant || tenant.status !== 'active') {
        throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid or expired refresh token');
      }

      return {
        accessToken: session.idToken,
        refreshToken: session.refreshToken,
        expiresIn: session.expiresIn,
        refreshExpiresAt: refreshExpiresAt(),
      };
    },
  );

  r.post(
    '/v1/auth/logout',
    {
      schema: {
        tags: ['auth'],
        summary: 'Revoke one Firebase refresh token, or every session for this user',
        body: z
          .object({
            refreshToken: z.string().min(16).max(512).optional(),
            allSessions: z.boolean().optional(),
          })
          .optional(),
        response: { 204: z.null(), 400: errorBody, 401: errorBody },
      },
    },
    async (req, reply) => {
      const allSessions = req.body?.allSessions === true;
      const refreshToken = req.body?.refreshToken;

      if (allSessions) {
        if (req.caller?.kind !== 'customer') {
          throw new ApiError(401, 'UNAUTHENTICATED', 'Valid customer access token required to log out all sessions');
        }
        const user = await store.users.get(req.caller.userId);
        if (user?.firebaseUid) {
          await requireIdentity().revokeRefreshTokens(user.firebaseUid);
        }
        await store.users.incrementTokenVersion(req.caller.userId);
        return reply.code(204).send(null);
      }

      if (!refreshToken) {
        throw new ApiError(400, 'VALIDATION', 'refreshToken is required unless allSessions is true');
      }
      await requireIdentity().revokeRefreshToken(refreshToken);
      return reply.code(204).send(null);
    },
  );
}
