import { XLoginError, type LoginOutcome } from '@xeno/x-client';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireScope } from '../auth.js';
import { ApiError } from '../errors.js';
import { LOGIN_TTL_MS } from '../store/index.js';
import type { RouteDeps } from './deps.js';
import { accountView, compact, countryInput, errorBody, sendWindowInput, timezoneInput, toAccountView, windowDefaults } from './schemas.js';

const challengeView = z.object({
  loginId: z.string(),
  state: z.enum(['two_factor', 'email_code', 'alternate_identifier']),
  prompt: z.string(),
  /** Send `code` for two_factor and email_code, `identifier` for alternate_identifier. */
  expects: z.enum(['code', 'identifier']),
  expiresAt: z.number(),
});

/**
 * Login is a small state machine over HTTP:
 *
 *   POST /v1/accounts/login            -> 201 account | 202 challenge
 *   POST /v1/accounts/login/{loginId}  -> 201 account | 202 challenge
 *
 * A 202 carries what X asked for; the caller answers it on the second
 * route. The flow state (cookies so far, flow token, and the password until
 * X has consumed it) lives encrypted in Firestore for ten minutes.
 */
export async function registerLoginRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { store } = deps;
  const defaults = windowDefaults(deps.config);

  async function finish(
    reply: FastifyReply,
    tenantId: string,
    outcome: LoginOutcome,
    proxy: { proxyId: string; url: string } | null,
    extras: {
      displayName?: string;
      dmPerDay?: number;
      followPerDay?: number;
      country?: string;
      timezone?: string;
      sendWindow?: { start: string; end: string };
    },
    existingLoginId: string | null,
    username: string,
  ) {
    if (outcome.kind === 'challenge') {
      const record = existingLoginId
        ? (await store.logins.advance(existingLoginId, { challenge: outcome.challenge, prompt: outcome.prompt, state: outcome.state }),
          { id: existingLoginId, expiresAt: null as number | null })
        : await store.logins.create({
            tenantId,
            username,
            proxyId: proxy?.proxyId ?? null,
            country: extras.country?.toUpperCase() ?? null,
            challenge: outcome.challenge,
            prompt: outcome.prompt,
            state: outcome.state,
          });
      const expiresAt = record.expiresAt ?? Date.now() + LOGIN_TTL_MS;
      return reply.code(202).send({
        loginId: record.id,
        state: outcome.challenge,
        prompt: outcome.prompt,
        expects: outcome.challenge === 'alternate_identifier' ? ('identifier' as const) : ('code' as const),
        expiresAt,
      });
    }

    const identified = await deps.xops.identifyLoginSession(store, outcome.cookies, outcome.screenName, proxy?.url);
    // The caller's country wins; otherwise the one X keeps on the account.
    const country = extras.country?.toUpperCase() ?? outcome.countryCode ?? null;
    const account = await store.accounts.create({
      tenantId,
      xUserId: identified.xUserId,
      screenName: identified.screenName,
      displayName: extras.displayName ?? identified.displayName,
      country,
      ...(extras.timezone !== undefined ? { timezone: extras.timezone } : {}),
      ...(extras.sendWindow !== undefined ? { sendWindow: extras.sendWindow } : {}),
    });
    await store.sessions.save({ tenantId, accountId: account.id, cookies: identified.cookies });
    if (proxy) {
      // Pin the account to the IP its login ran through. In residential mode
      // a login that ran without a known country moves to the account's
      // country on its first job (assign rotates the session).
      await store.proxies.assignSpecific(tenantId, account.id, proxy.proxyId, { country });
    }
    if (extras.dmPerDay !== undefined || extras.followPerDay !== undefined) {
      await store.db
        .collection('accounts')
        .doc(account.id)
        .update({
          ...(extras.dmPerDay !== undefined ? { dmPerDay: extras.dmPerDay } : {}),
          ...(extras.followPerDay !== undefined ? { followPerDay: extras.followPerDay } : {}),
        });
    }
    if (existingLoginId) await store.logins.delete(existingLoginId);
    const tenant = await store.tenants.get(tenantId);
    if (!tenant) throw new ApiError(401, 'UNAUTHENTICATED', 'Tenant no longer exists');
    const fresh = await store.accounts.get(tenantId, account.id);
    if (!fresh) throw new ApiError(500, 'INTERNAL', 'Account vanished after creation');
    return reply.code(201).send(toAccountView(fresh, null, tenant.limits, defaults));
  }

  function mapLoginError(err: unknown, log: { warn(obj: object, msg: string): void }, username: string): never {
    if (err instanceof XLoginError) {
      const status =
        err.reason === 'bad_credentials' || err.reason === 'bad_code' || err.reason === 'denied'
          ? 401
          : err.reason === 'expired'
            ? 410
            : 422;
      // 4xx responses are not logged by the error handler, but for a login
      // the reason X gave is exactly what an operator needs to see.
      log.warn(
        { username, reason: err.reason, httpStatus: err.httpStatus ?? null, apiErrors: err.apiErrors ?? null, err: err.message },
        'X login failed',
      );
      throw new ApiError(status, `LOGIN_${err.reason.toUpperCase()}`, err.message);
    }
    throw err;
  }

  r.post(
    '/v1/accounts/login',
    {
      preHandler: requireScope('accounts'),
      schema: {
        tags: ['accounts'],
        deprecated: true,
        summary: 'Deprecated: connect an X account with its username and password',
        description:
          'Deprecated. X refuses its username-and-password flow to non-browser clients (the flow start answers error 131 regardless of credentials), so this route fails for every account. Connect accounts by cookie import: POST /v1/accounts with the raw Cookie header or the Cookie-Editor export. Kept only so existing callers get a clear answer; it may be removed. Runs X\'s login through the proxy the account will keep. Returns 201 with the account when the login completes, or 202 when X asks for a 2FA code, an emailed code, or a second identifier; answer that on POST /v1/accounts/login/{loginId}. Supply totpSecret to answer authenticator 2FA automatically. Accounts that sign in with Google or Apple have no password: see LOGIN_PASSWORD_NOT_SET.',
        security: [{ bearerAuth: [] }],
        body: z.object({
          username: z.string().min(1).max(200).describe('Username, email or phone'),
          password: z.string().min(1).max(500),
          email: z.string().max(200).optional().describe('Answers the alternate-identifier prompt automatically'),
          totpSecret: z.string().min(8).max(200).optional().describe('Base32 authenticator secret'),
          country: countryInput.optional(),
          timezone: timezoneInput.optional(),
          sendWindow: sendWindowInput.optional(),
          displayName: z.string().max(120).optional(),
          dmPerDay: z.number().int().min(0).max(500).optional(),
          followPerDay: z.number().int().min(0).max(500).optional(),
        }),
        response: {
          201: accountView,
          202: challengeView,
          401: errorBody,
          409: errorBody,
          422: errorBody,
          429: errorBody,
          503: errorBody,
        },
      },
    },
    async (req, reply) => {
      void reply.header('Deprecation', 'true').header('Link', '</v1/accounts>; rel="successor-version"');
      const proxy = await store.proxies.pickAvailable({ country: req.body.country ?? null });
      if (!proxy) {
        throw new ApiError(503, 'NO_PROXY', 'No proxy with a free slot; add proxies or raise PROXY_MAX_ACCOUNTS');
      }
      const { username, password, email, totpSecret, ...extras } = req.body;
      let outcome: LoginOutcome;
      try {
        outcome = await deps.xops.login.start({
          username,
          password,
          proxyUrl: proxy.url,
          ...(email ? { email } : {}),
          ...(totpSecret ? { totpSecret } : {}),
        });
      } catch (err) {
        mapLoginError(err, req.log, username);
      }
      return finish(reply, req.caller.tenantId, outcome, proxy, compact(extras), null, username);
    },
  );

  r.post(
    '/v1/accounts/login/:loginId',
    {
      preHandler: requireScope('accounts'),
      schema: {
        tags: ['accounts'],
        deprecated: true,
        summary: 'Deprecated: answer the challenge from a pending login',
        security: [{ bearerAuth: [] }],
        params: z.object({ loginId: z.string().min(1) }),
        body: z.object({
          code: z.string().min(4).max(20).optional(),
          identifier: z.string().min(1).max(200).optional(),
          totpSecret: z.string().min(8).max(200).optional(),
          country: countryInput.optional(),
          timezone: timezoneInput.optional(),
          sendWindow: sendWindowInput.optional(),
          displayName: z.string().max(120).optional(),
          dmPerDay: z.number().int().min(0).max(500).optional(),
          followPerDay: z.number().int().min(0).max(500).optional(),
        }),
        response: {
          201: accountView,
          202: challengeView,
          401: errorBody,
          404: errorBody,
          409: errorBody,
          410: errorBody,
          422: errorBody,
        },
      },
    },
    async (req, reply) => {
      void reply.header('Deprecation', 'true').header('Link', '</v1/accounts>; rel="successor-version"');
      const { code, identifier, totpSecret, ...extras } = req.body;
      if (!code && !identifier && !totpSecret) {
        throw new ApiError(400, 'VALIDATION', 'Provide code, identifier or totpSecret');
      }
      const { doc, state } = await store.logins.take(req.caller.tenantId, req.params.loginId);
      const proxyRef = doc.proxyId ? await store.proxies.resolve(doc.proxyId) : null;

      let outcome: LoginOutcome;
      try {
        outcome = await deps.xops.login.continue(state, {
          ...(code ? { code } : {}),
          ...(identifier ? { identifier } : {}),
          ...(totpSecret ? { totpSecret } : {}),
        });
      } catch (err) {
        if (err instanceof XLoginError && err.reason !== 'bad_code') {
          // Anything but a wrong code ends the attempt; a wrong code may be retried.
          await store.logins.delete(doc.id);
        }
        mapLoginError(err, req.log, doc.username);
      }
      // The country from the first step carries over unless this step overrides it.
      const merged = compact({ ...extras, country: extras.country ?? doc.country ?? undefined });
      return finish(reply, req.caller.tenantId, outcome, proxyRef, merged, doc.id, doc.username);
    },
  );
}
