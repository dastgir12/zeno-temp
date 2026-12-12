import { XClientError } from '@xeno/x-client';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireScope } from '../auth.js';
import { ApiError } from '../errors.js';
import { resolveSchedule } from '../dispatcher/window.js';
import type { AccountDoc, WithId } from '../store/types.js';
import type { RouteDeps } from './deps.js';
import {
  accountView,
  accountsHealthSummary,
  cookiesInput,
  countryInput,
  errorBody,
  idParam,
  normalizeCookies,
  sendWindowInput,
  summarizeAccountHealth,
  timezoneInput,
  toAccountView,
  userView,
  windowDefaults,
} from './schemas.js';

export async function registerAccountRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { store } = deps;
  const defaults = windowDefaults(deps.config);

  async function tenantLimits(tenantId: string) {
    const tenant = await store.tenants.get(tenantId);
    if (!tenant) throw new ApiError(401, 'UNAUTHENTICATED', 'Tenant no longer exists');
    return tenant.limits;
  }

  /** Today's usage in the account's own time zone. */
  function usageOf(account: WithId<AccountDoc>) {
    return store.usage.get(account.id, resolveSchedule(account, defaults).timeZone);
  }

  async function ownedAccount(tenantId: string, accountId: string) {
    const account = await store.accounts.get(tenantId, accountId);
    if (!account) throw new ApiError(404, 'NOT_FOUND', 'Account not found');
    return account;
  }

  r.get(
    '/v1/accounts',
    {
      preHandler: requireScope('accounts'),
      schema: {
        tags: ['accounts'],
        summary: 'List connected X accounts with today\'s usage and a fleet health summary',
        security: [{ bearerAuth: [] }],
        response: { 200: z.object({ accounts: z.array(accountView), summary: accountsHealthSummary }) },
      },
    },
    async (req) => {
      const limits = await tenantLimits(req.caller.tenantId);
      const accounts = await store.accounts.list(req.caller.tenantId);
      const views = await Promise.all(
        accounts.map(async (a) => toAccountView(a, await usageOf(a), limits, defaults, await store.oauth.hasTokens(a.id))),
      );
      return { accounts: views, summary: summarizeAccountHealth(accounts) };
    },
  );

  r.post(
    '/v1/accounts',
    {
      preHandler: requireScope('accounts'),
      schema: {
        tags: ['accounts'],
        summary: 'Connect an X account by importing its session cookies',
        description:
          'Send the cookies in whatever form is easiest: the raw Cookie request header copied from DevTools, the Cookie-Editor JSON export (as text or as the array), or auth_token/ct0/twid already split out. The server picks out what it needs, keeps the rest of the jar (X expects a full browser jar on every request), verifies the session and stores it encrypted.',
        security: [{ bearerAuth: [] }],
        body: z.object({
          cookies: cookiesInput,
          country: countryInput.optional(),
          timezone: timezoneInput.optional(),
          sendWindow: sendWindowInput.optional(),
          displayName: z.string().max(120).optional(),
          dmPerDay: z.number().int().min(0).max(500).optional(),
          followPerDay: z.number().int().min(0).max(500).optional(),
        }),
        response: { 201: accountView, 401: errorBody, 409: errorBody, 429: errorBody, 503: errorBody },
      },
    },
    async (req, reply) => {
      const country = req.body.country?.toUpperCase() ?? null;
      // Verify through the proxy the account will then keep, so the session
      // is first seen by X from the IP that will use it.
      const proxy = await store.proxies.pickAvailable({ country });
      const cookies = normalizeCookies(req.body.cookies);
      const identified = await deps.xops.identifySession(store, cookies, proxy?.url);
      const account = await store.accounts.create({
        tenantId: req.caller.tenantId,
        xUserId: identified.xUserId,
        screenName: identified.screenName,
        displayName: req.body.displayName ?? identified.displayName,
        country,
        ...(req.body.timezone !== undefined ? { timezone: req.body.timezone } : {}),
        ...(req.body.sendWindow !== undefined ? { sendWindow: req.body.sendWindow } : {}),
      });
      await store.sessions.save({ tenantId: req.caller.tenantId, accountId: account.id, cookies: identified.cookies });
      if (proxy) {
        await store.proxies.assignSpecific(req.caller.tenantId, account.id, proxy.proxyId, { country });
      }
      if (req.body.dmPerDay !== undefined || req.body.followPerDay !== undefined) {
        await store.db
          .collection('accounts')
          .doc(account.id)
          .update({
            ...(req.body.dmPerDay !== undefined ? { dmPerDay: req.body.dmPerDay } : {}),
            ...(req.body.followPerDay !== undefined ? { followPerDay: req.body.followPerDay } : {}),
          });
      }
      const limits = await tenantLimits(req.caller.tenantId);
      const fresh = await ownedAccount(req.caller.tenantId, account.id);
      return reply.code(201).send(toAccountView(fresh, null, limits, defaults));
    },
  );

  r.get(
    '/v1/accounts/:id',
    {
      preHandler: requireScope('accounts'),
      schema: {
        tags: ['accounts'],
        summary: 'Get one account',
        security: [{ bearerAuth: [] }],
        params: idParam,
        response: { 200: accountView, 404: errorBody },
      },
    },
    async (req) => {
      const account = await ownedAccount(req.caller.tenantId, req.params.id);
      const limits = await tenantLimits(req.caller.tenantId);
      return toAccountView(account, await usageOf(account), limits, defaults, await store.oauth.hasTokens(account.id));
    },
  );

  r.patch(
    '/v1/accounts/:id',
    {
      preHandler: requireScope('accounts'),
      schema: {
        tags: ['accounts'],
        summary: 'Change an account\'s country, time zone, send window, display name or daily limits',
        description:
          'Changing the country moves the account to a proxy exit in that country from its next job onwards. The send window is judged in the account\'s time zone (explicit, else the country\'s main zone, else UTC). Send null for a limit or the window to fall back to the default, null for the time zone to fall back to the country\'s, or null for country to allow any.',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: z
          .object({
            country: countryInput.nullable().optional(),
            timezone: timezoneInput.nullable().optional(),
            sendWindow: sendWindowInput.nullable().optional(),
            displayName: z.string().min(1).max(120).optional(),
            dmPerDay: z.number().int().min(0).max(500).nullable().optional(),
            followPerDay: z.number().int().min(0).max(500).nullable().optional(),
          })
          .refine((b) => Object.keys(b).length > 0, 'Nothing to update'),
        response: { 200: accountView, 404: errorBody },
      },
    },
    async (req) => {
      const account = await ownedAccount(req.caller.tenantId, req.params.id);
      await store.accounts.updateSettings(account.id, {
        ...(req.body.displayName !== undefined ? { displayName: req.body.displayName } : {}),
        ...(req.body.dmPerDay !== undefined ? { dmPerDay: req.body.dmPerDay } : {}),
        ...(req.body.followPerDay !== undefined ? { followPerDay: req.body.followPerDay } : {}),
        ...(req.body.country !== undefined ? { country: req.body.country } : {}),
        ...(req.body.timezone !== undefined ? { timezone: req.body.timezone } : {}),
        ...(req.body.sendWindow !== undefined ? { sendWindow: req.body.sendWindow } : {}),
      });
      const limits = await tenantLimits(req.caller.tenantId);
      const fresh = await ownedAccount(req.caller.tenantId, account.id);
      return toAccountView(fresh, await usageOf(fresh), limits, defaults);
    },
  );

  r.delete(
    '/v1/accounts/:id',
    {
      preHandler: requireScope('accounts'),
      schema: {
        tags: ['accounts'],
        summary: 'Disconnect an account and delete its stored session',
        security: [{ bearerAuth: [] }],
        params: idParam,
        response: { 204: z.null(), 404: errorBody },
      },
    },
    async (req, reply) => {
      await store.accounts.delete(req.caller.tenantId, req.params.id);
      await store.proxies.release(req.params.id);
      await Promise.all([
        store.conversations.deleteForAccount(req.params.id),
        store.jobs.cancelPendingForAccount(req.params.id),
      ]).catch((err) => {
        req.log.warn(
          { accountId: req.params.id, err: err instanceof Error ? err.message : String(err) },
          'partial cleanup failure while deleting account',
        );
      });
      return reply.code(204).send(null);
    },
  );

  r.post(
    '/v1/accounts/:id/verify',
    {
      preHandler: requireScope('accounts'),
      schema: {
        tags: ['accounts'],
        summary: 'Re-check the stored session against X and update the account status',
        security: [{ bearerAuth: [] }],
        params: idParam,
        response: { 200: accountView, 404: errorBody },
      },
    },
    async (req) => {
      const account = await ownedAccount(req.caller.tenantId, req.params.id);
      const cookies = await store.sessions.load(account.id);
      if (!cookies) {
        await store.accounts.setStatus(account.id, 'session_expired', 'No stored session');
      } else {
        try {
          const identified = await deps.xops.identifySession(store, cookies);
          await store.sessions.save({ tenantId: account.tenantId, accountId: account.id, cookies: identified.cookies });
          await store.accounts.markVerified(account.id, identified.screenName);
        } catch (err) {
          if (err instanceof XClientError && err.code === 'SESSION_EXPIRED') {
            await store.accounts.setStatus(account.id, 'session_expired', err.message);
          } else if (err instanceof XClientError && err.code === 'ACCOUNT_SUSPENDED') {
            await store.accounts.setStatus(account.id, 'suspended', err.message);
          } else {
            throw err;
          }
        }
      }
      const limits = await tenantLimits(req.caller.tenantId);
      const fresh = await ownedAccount(req.caller.tenantId, account.id);
      return toAccountView(fresh, await usageOf(fresh), limits, defaults);
    },
  );

  r.put(
    '/v1/accounts/:id/session',
    {
      preHandler: requireScope('accounts'),
      schema: {
        tags: ['accounts'],
        summary: 'Replace a connected account\'s stored session with freshly collected cookies',
        description:
          'Push a fresh cookie import (same formats as connect) into an account whose session rotated or expired, without disconnecting it or losing its proxy, settings, usage or history. This is what the browser collector calls when it sees auth_token change. The fresh cookies must belong to the same X user the account was connected as.',
        security: [{ bearerAuth: [] }],
        params: idParam,
        body: z.object({ cookies: cookiesInput }),
        response: { 200: accountView, 400: errorBody, 401: errorBody, 404: errorBody, 409: errorBody, 429: errorBody, 503: errorBody },
      },
    },
    async (req) => {
      const account = await ownedAccount(req.caller.tenantId, req.params.id);
      const cookies = normalizeCookies(req.body.cookies);
      const identified = await deps.xops.identifySession(store, cookies);
      if (identified.xUserId !== account.xUserId) {
        throw new ApiError(
          409,
          'ACCOUNT_MISMATCH',
          `These cookies are signed in as @${identified.screenName}, not this account. Switch the browser to the right X account, or connect @${identified.screenName} as a new account.`,
        );
      }
      await store.sessions.save({ tenantId: account.tenantId, accountId: account.id, cookies: identified.cookies });
      await store.accounts.markVerified(account.id, identified.screenName);
      const limits = await tenantLimits(req.caller.tenantId);
      const fresh = await ownedAccount(req.caller.tenantId, account.id);
      return toAccountView(fresh, await usageOf(fresh), limits, defaults);
    },
  );

  r.get(
    '/v1/accounts/:id/users/:screenName',
    {
      preHandler: requireScope('accounts'),
      schema: {
        tags: ['accounts'],
        summary: 'Look up an X user through this account\'s session',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().min(1), screenName: z.string().min(1).max(64) }),
        response: { 200: userView, 404: errorBody },
      },
    },
    async (req) => {
      const account = await ownedAccount(req.caller.tenantId, req.params.id);
      const { client } = await deps.xops.clientFor(store, account.id);
      const user = await client.lookupUserByScreenName(req.params.screenName);
      await store.usage.increment({
        tenantId: account.tenantId,
        accountId: account.id,
        kind: 'lookup',
        timeZone: resolveSchedule(account, defaults).timeZone,
      });
      return {
        userId: user.userId,
        screenName: user.screenName,
        displayName: user.displayName ?? null,
        canDm: user.canDm,
        bio: user.bio ?? null,
        location: user.location ?? null,
        followerCount: user.followerCount ?? null,
        followingCount: user.followingCount ?? null,
        isVerified: user.isVerified ?? null,
        profileImageUrl: user.profileImageUrl ?? null,
        createdAt: user.createdAt ?? null,
      };
    },
  );

  const connectionLeadView = z.object({
    xUserId: z.string(),
    username: z.string(),
    displayName: z.string(),
    bio: z.string().nullable(),
    location: z.string().nullable(),
    followerCount: z.number(),
    followingCount: z.number(),
    isVerified: z.boolean(),
    canDm: z.boolean().nullable(),
    profileImageUrl: z.string().nullable(),
    createdAt: z.string().nullable(),
  });

  r.get(
    '/v1/accounts/:id/connections',
    {
      preHandler: requireScope('accounts'),
      schema: {
        tags: ['accounts'],
        summary: 'Fetch followers or following for this connected X account',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().min(1) }),
        querystring: z.object({
          kind: z.enum(['followers', 'following']).default('followers'),
          count: z.coerce.number().int().min(1).max(100).default(50),
          cursor: z.string().optional(),
        }),
        response: {
          200: z.object({
            items: z.array(connectionLeadView),
            nextCursor: z.string().nullable(),
          }),
          404: errorBody,
        },
      },
    },
    async (req) => {
      const account = await ownedAccount(req.caller.tenantId, req.params.id);
      const { client } = await deps.xops.clientFor(store, account.id);
      const username = account.screenName.replace(/^@/, '');
      const connectionParams = {
        username,
        count: req.query.count,
        ...(req.query.cursor !== undefined ? { cursor: req.query.cursor } : {}),
      };
      const page =
        req.query.kind === 'following'
          ? await client.getFollowing(connectionParams)
          : await client.getFollowers(connectionParams);
      return {
        items: page.users.map((u) => ({
          xUserId: u.xUserId,
          username: u.username,
          displayName: u.displayName,
          bio: u.bio ?? null,
          location: u.location ?? null,
          followerCount: u.followerCount,
          followingCount: u.followingCount,
          isVerified: u.isVerified,
          canDm: u.canDm ?? null,
          profileImageUrl: u.profileImageUrl ?? null,
          createdAt: u.createdAt ?? null,
        })),
        nextCursor: page.nextCursor ?? null,
      };
    },
  );
}
