import {
  buildAuthorizeUrl,
  createOAuthState,
  createPkcePair,
  exchangeCodeForTokens,
  whoAmI,
  X_INBOUND_SCOPES,
} from '@xeno/x-client';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireScope } from '../auth.js';
import { ApiError } from '../errors.js';
import { tweetPostPayload } from '../dispatcher/handlers.js';
import type { WithId, AccountDoc } from '../store/types.js';
import type { RouteDeps } from './deps.js';
import { errorBody, idParam, jobView, toJobView } from './schemas.js';

/**
 * Tweet posting on the official X API. Unlike the cookie-driven routes this
 * uses OAuth 2.0 user tokens: the account owner authorizes once via the
 * consent flow, then tweets are queued like any other job. Posting is a
 * sanctioned X endpoint, so there is no proxy or impersonation here.
 */
export async function registerTweetRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { store, config } = deps;

  function oauthConfig(): { clientId: string; redirectUri: string; clientSecret?: string } {
    if (!config.X_OAUTH_CLIENT_ID || !config.X_OAUTH_REDIRECT_URI) {
      throw new ApiError(503, 'OAUTH_NOT_CONFIGURED', 'Tweet posting is not configured on this server (set X_OAUTH_CLIENT_ID and X_OAUTH_REDIRECT_URI).');
    }
    return {
      clientId: config.X_OAUTH_CLIENT_ID,
      redirectUri: config.X_OAUTH_REDIRECT_URI,
      ...(config.X_OAUTH_CLIENT_SECRET ? { clientSecret: config.X_OAUTH_CLIENT_SECRET } : {}),
    };
  }

  async function ownedActiveAccount(tenantId: string, accountId: string): Promise<WithId<AccountDoc>> {
    const account = await store.accounts.get(tenantId, accountId);
    if (!account) throw new ApiError(404, 'NOT_FOUND', 'Account not found');
    if (account.status !== 'active') throw new ApiError(409, 'ACCOUNT_NOT_ACTIVE', `Account is ${account.status}`);
    return account;
  }

  // Start the consent flow. Returns a URL to send the account owner to.
  r.post(
    '/v1/oauth/x/authorize-url',
    {
      preHandler: requireScope('post'),
      schema: {
        tags: ['posts'],
        summary: 'Begin authorizing an account to post tweets (returns a consent URL)',
        description:
          'Send the account owner to the returned URL. After they approve, X redirects to the configured callback and the account is connected for posting. Pass accountId to authorize an already-connected account; omit it to connect a new one from the authorization.',
        security: [{ bearerAuth: [] }],
        body: z.object({ accountId: z.string().min(1).optional() }),
        response: { 200: z.object({ url: z.string(), expiresInSeconds: z.number() }), 404: errorBody, 503: errorBody },
      },
    },
    async (req) => {
      const { clientId, redirectUri } = oauthConfig();
      let accountId: string | null = null;
      if (req.body.accountId) {
        accountId = (await ownedActiveAccount(req.caller.tenantId, req.body.accountId)).id;
      }
      const state = createOAuthState();
      const pkce = createPkcePair();
      await store.oauth.createState({ state, tenantId: req.caller.tenantId, codeVerifier: pkce.verifier, accountId });
      // One consent covers posting and the reply loop (dm.read, dm.write),
      // so an owner never has to come back for a second grant.
      const url = buildAuthorizeUrl({ clientId, redirectUri, state, codeChallenge: pkce.challenge, scopes: X_INBOUND_SCOPES });
      return { url, expiresInSeconds: 600 };
    },
  );

  // Queue a tweet.
  r.post(
    '/v1/accounts/:id/tweets',
    {
      preHandler: requireScope('post'),
      schema: {
        tags: ['posts'],
        summary: 'Queue a tweet from an account authorized for posting',
        description:
          'The account must have completed the posting authorization. Optionally schedule with scheduledAt (epoch ms). Long text is only accepted for Premium accounts; X refuses over-length tweets.',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: tweetPostPayload.extend({ scheduledAt: z.number().int().positive().optional() }),
        response: { 202: jobView, 404: errorBody, 409: errorBody },
      },
    },
    async (req, reply) => {
      const account = await ownedActiveAccount(req.caller.tenantId, req.params.id);
      if (!(await store.oauth.hasTokens(account.id))) {
        throw new ApiError(409, 'OAUTH_REQUIRED', 'This account has not authorized posting. Call /v1/oauth/x/authorize-url first.');
      }
      const { scheduledAt, ...payload } = req.body;
      const job = await store.jobs.enqueue({
        tenantId: account.tenantId,
        accountId: account.id,
        type: 'tweet.post',
        payload,
        priority: 50,
        ...(scheduledAt ? { availableAt: scheduledAt } : {}),
      });
      return reply.code(202).send(toJobView(job));
    },
  );

  // OAuth redirect target. A browser hits this with no API key, so it lives
  // outside /v1 (the auth hook only guards /v1) and validates via the state
  // it issued.
  app.get<{ Querystring: { code?: string; state?: string; error?: string; error_description?: string } }>(
    '/oauth/x/callback',
    { schema: { hide: true } },
    async (req, reply) => {
      const q = req.query;
      const done = (title: string, ok: boolean) =>
        reply
          .code(ok ? 200 : 400)
          .type('text/html')
          .send(
            `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
              `<h1 style="font-size:1.25rem">${title}</h1><p>${ok ? 'You can close this tab and return to the console.' : 'Please start the authorization again from the console.'}</p></body>`,
          );

      if (q.error) return done(`Authorization was declined (${q.error})`, false);
      if (!q.code || !q.state) return done('Missing authorization code', false);

      let cfg: { clientId: string; redirectUri: string; clientSecret?: string };
      try {
        cfg = oauthConfig();
      } catch {
        return done('Tweet posting is not configured on this server', false);
      }

      const pending = await store.oauth.takeState(q.state);
      if (!pending) return done('This authorization link has expired', false);

      try {
        const tokens = await exchangeCodeForTokens({
          clientId: cfg.clientId,
          ...(cfg.clientSecret ? { clientSecret: cfg.clientSecret } : {}),
          code: q.code,
          redirectUri: cfg.redirectUri,
          codeVerifier: pending.codeVerifier,
        });
        const me = await whoAmI(tokens.accessToken);

        let accountId = pending.accountId;
        if (accountId) {
          const acct = await store.accounts.get(pending.tenantId, accountId);
          if (!acct) return done('The account to connect no longer exists', false);
          if (acct.xUserId !== me.userId) return done('The X account you approved does not match the one being connected', false);
        } else {
          const existing = (await store.accounts.list(pending.tenantId)).find((a) => a.xUserId === me.userId);
          accountId =
            existing?.id ??
            (
              await store.accounts.create({
                tenantId: pending.tenantId,
                xUserId: me.userId,
                screenName: me.username,
                displayName: me.name,
              })
            ).id;
        }
        await store.oauth.saveTokens({ tenantId: pending.tenantId, accountId, xUserId: me.userId, tokens });
        return done(`@${me.username} is now connected for posting`, true);
      } catch (err) {
        req.log.warn({ err: (err as Error).message }, 'oauth callback failed');
        return done('Could not complete the authorization', false);
      }
    },
  );
}
