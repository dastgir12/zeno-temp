import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { XClientError } from '@xeno/x-client';
import type { JobHandler } from './handlers.js';
import { Dispatcher } from './dispatcher.js';
import { createTestEnv, EMULATOR_HOST, fakeClient, silentLog, waitFor, type TestEnv } from '../test-support.js';
import type { AccountDoc, WithId } from '../store/types.js';

describe.skipIf(!EMULATOR_HOST)('Dispatcher (emulator)', () => {
  let env: TestEnv;
  let tenantId: string;
  let account: WithId<AccountDoc>;

  beforeAll(() => {
    env = createTestEnv();
  });
  afterAll(async () => {
    await env.close();
  });
  beforeEach(async () => {
    await env.clear();
    const tenant = await env.store.tenants.create({ name: 'T', plan: 'internal' });
    tenantId = tenant.id;
    account = await env.store.accounts.create({ tenantId, xUserId: '1', screenName: 'one' });
  });

  function makeDispatcher(handler: JobHandler, overrides: Partial<ConstructorParameters<typeof Dispatcher>[0]> = {}) {
    const handlers = { 'dm.send': handler, follow: handler } as ConstructorParameters<typeof Dispatcher>[0]['handlers'];
    return new Dispatcher({
      store: env.store,
      config: env.config,
      log: silentLog,
      handlers,
      clientFactory: async () => ({ client: fakeClient({}), account, proxyId: 'p1' }),
      types: ['dm.send', 'follow'],
      ...overrides,
    });
  }

  it('runs pending jobs for an account in order under a lock and releases it', async () => {
    const order: string[] = [];
    const handler: JobHandler = async (ctx) => {
      order.push(String(ctx.job.payload.n));
      expect(await env.store.locks.owner(account.id)).toBe('test-machine');
      return { kind: 'done', result: { n: ctx.job.payload.n } };
    };
    const d = makeDispatcher(handler);
    d.start();
    try {
      const a = await env.store.jobs.enqueue({ tenantId, accountId: account.id, type: 'dm.send', payload: { n: 1 }, priority: 0 });
      const b = await env.store.jobs.enqueue({ tenantId, accountId: account.id, type: 'dm.send', payload: { n: 2 }, priority: 100 });
      await waitFor(async () => (await env.store.jobs.getUnscoped(a.id))?.status === 'succeeded', 20_000);
      await waitFor(async () => (await env.store.jobs.getUnscoped(b.id))?.status === 'succeeded', 20_000);
      expect(order).toEqual(['2', '1']);
      expect((await env.store.jobs.getUnscoped(b.id))?.result).toEqual({ n: 2 });
      await waitFor(async () => (await env.store.locks.owner(account.id)) === null);
      expect(d.stats().jobsCompleted).toBe(2);
    } finally {
      await d.stop();
    }
  }, 60_000);

  it('applies the retry plan: rate limits reschedule, session expiry fails and flips the account', async () => {
    const handler: JobHandler = async (ctx) => {
      if (ctx.job.payload.mode === 'rate') throw new XClientError('slow down', 'X_RATE_LIMITED', 429, undefined, Date.now() + 60_000);
      throw new XClientError('cookies dead', 'SESSION_EXPIRED');
    };
    const d = makeDispatcher(handler);
    d.start();
    try {
      const rate = await env.store.jobs.enqueue({ tenantId, accountId: account.id, type: 'dm.send', payload: { mode: 'rate' } });
      await waitFor(async () => {
        const j = await env.store.jobs.getUnscoped(rate.id);
        return j?.status === 'pending' && j.attempts === 1 && j.availableAt > Date.now() + 30_000;
      }, 20_000);
      expect((await env.store.jobs.getUnscoped(rate.id))?.error?.code).toBe('X_X_RATE_LIMITED');

      const dead = await env.store.jobs.enqueue({ tenantId, accountId: account.id, type: 'follow', payload: { mode: 'dead' } });
      await waitFor(async () => (await env.store.jobs.getUnscoped(dead.id))?.status === 'failed', 20_000);
      await waitFor(async () => (await env.store.accounts.getUnscoped(account.id))?.status === 'session_expired');
    } finally {
      await d.stop();
    }
  }, 60_000);

  it('defers without spending an attempt and does not run jobs for inactive accounts', async () => {
    const deferAt = Date.now() + 3_600_000;
    const handler: JobHandler = async () => ({ kind: 'defer', availableAt: deferAt, reason: { code: 'WINDOW', message: 'later' } });
    const d = makeDispatcher(handler);
    d.start();
    try {
      const job = await env.store.jobs.enqueue({ tenantId, accountId: account.id, type: 'dm.send', payload: {} });
      await waitFor(async () => (await env.store.jobs.getUnscoped(job.id))?.availableAt === deferAt, 20_000);
      const deferred = await env.store.jobs.getUnscoped(job.id);
      expect(deferred?.status).toBe('pending');
      expect(deferred?.attempts).toBe(0);

      await env.store.accounts.setStatus(account.id, 'disabled');
      const spy = vi.fn(handler);
      const d2 = makeDispatcher(spy, {
        clientFactory: async () => ({
          client: fakeClient({}),
          account: { ...account, status: 'disabled' },
          proxyId: 'p1',
        }),
      });
      await d.stop();
      d2.start();
      try {
        const blocked = await env.store.jobs.enqueue({ tenantId, accountId: account.id, type: 'follow', payload: {} });
        await waitFor(async () => (await env.store.jobs.getUnscoped(blocked.id))?.status === 'failed', 20_000);
        expect((await env.store.jobs.getUnscoped(blocked.id))?.error?.code).toBe('ACCOUNT_NOT_ACTIVE');
        expect(spy).not.toHaveBeenCalled();
      } finally {
        await d2.stop();
      }
    } finally {
      await d.stop();
    }
  }, 60_000);
});
