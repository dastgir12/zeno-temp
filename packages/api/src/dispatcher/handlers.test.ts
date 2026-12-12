import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { XClientError, type XLeadPage } from '@xeno/x-client';
import { followHandler, scrapeHandler, sendDmHandler, type HandlerContext } from './handlers.js';
import { createTestEnv, EMULATOR_HOST, fakeClient, silentLog, type TestEnv } from '../test-support.js';
import type { AccountDoc, JobDoc, TenantDoc, WithId } from '../store/types.js';

describe.skipIf(!EMULATOR_HOST)('job handlers (emulator)', () => {
  let env: TestEnv;
  let tenant: WithId<TenantDoc>;
  let account: WithId<AccountDoc>;

  beforeAll(() => {
    env = createTestEnv();
  });
  afterAll(async () => {
    await env.close();
  });
  beforeEach(async () => {
    await env.clear();
    tenant = await env.store.tenants.create({ name: 'T', plan: 'starter', limits: { dmPerAccountPerDay: 2, scrapePerAccountPerDay: 150 } });
    account = await env.store.accounts.create({ tenantId: tenant.id, xUserId: '1', screenName: 'one' });
  });

  function ctx(
    type: JobDoc['type'],
    payload: Record<string, unknown>,
    client: ReturnType<typeof fakeClient>,
    overrides: Partial<HandlerContext> = {},
  ): HandlerContext {
    const job = {
      id: 'job1',
      tenantId: tenant.id,
      accountId: account.id,
      type,
      payload,
      status: 'running',
      priority: 0,
      createdAt: 0,
      updatedAt: 0,
      availableAt: 0,
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: 'm',
      leaseExpiresAt: null,
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
      expiresAt: null,
    } satisfies WithId<JobDoc>;
    return { store: env.store, config: env.config, log: silentLog, job, tenant, account, client, firstJobForAccount: false, ...overrides };
  }

  describe('dm.send', () => {
    it('resolves the recipient, sends, records the message and counts usage', async () => {
      const lookup = vi.fn(async () => ({ userId: '999', screenName: 'lead', canDm: true }));
      const sendDM = vi.fn(async () => ({ conversationId: '999-1', messageId: 'm1' }));
      const warmup = vi.fn(async () => undefined);
      const client = fakeClient({ lookupUserByScreenName: lookup, sendDM, performSessionWarmup: warmup });

      const out = await sendDmHandler(ctx('dm.send', { recipient: '@lead', text: 'hi' }, client, { firstJobForAccount: true }));

      expect(out).toMatchObject({ kind: 'done', result: { recipientId: '999', messageId: 'm1', dmToday: 1 } });
      expect(lookup).toHaveBeenCalledWith('lead');
      expect(warmup).toHaveBeenCalledTimes(1);
      expect(sendDM).toHaveBeenCalledWith({ recipientId: '999', text: 'hi' });
      const messages = await env.store.messages.list(tenant.id, { accountId: account.id });
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ direction: 'outbound', counterpartyId: '999', jobId: 'job1' });
      expect((await env.store.usage.get(account.id))?.dm).toBe(1);
    });

    it('skips the lookup for a numeric recipient and rejects closed DMs', async () => {
      const sendDM = vi.fn(async () => ({ conversationId: 'c', messageId: 'm' }));
      const numeric = fakeClient({ sendDM });
      await sendDmHandler(ctx('dm.send', { recipient: '12345', text: 'hi' }, numeric));
      expect(sendDM).toHaveBeenCalledWith({ recipientId: '12345', text: 'hi' });

      const closed = fakeClient({ lookupUserByScreenName: async () => ({ userId: '2', screenName: 'x', canDm: false }) });
      await expect(sendDmHandler(ctx('dm.send', { recipient: 'x', text: 'hi' }, closed))).rejects.toMatchObject({
        code: 'DMS_CLOSED',
      } satisfies Partial<XClientError>);
      // The refused send gave its slot back: only the delivered one counts.
      expect((await env.store.usage.get(account.id))?.dm).toBe(1);

      // The same when X itself refuses at send time.
      const refused = fakeClient({
        sendDM: async () => {
          throw new XClientError('Sender is not verified to send message requests', 'SENDER_NOT_VERIFIED');
        },
      });
      await expect(sendDmHandler(ctx('dm.send', { recipient: '777', text: 'hi' }, refused))).rejects.toMatchObject({ code: 'SENDER_NOT_VERIFIED' });
      expect((await env.store.usage.get(account.id))?.dm).toBe(1);
    });

    it('blocks opted-out CRM leads terminally, flips new->contacted on send, and ignores CRM update failures', async () => {
      // Raise this test account's cap above the 2-DM fixture default so all assertions run under one account.
      await env.store.accounts.updateSettings(account.id, { dmPerDay: 5 });
      const richAccount = (await env.store.accounts.getUnscoped(account.id))!;
      await env.store.crmLeads.upsertMany({
        tenantId: tenant.id,
        source: 'search',
        leads: [
          { xUserId: '501', username: 'optout_lead', displayName: 'OptOut', followerCount: 10, followingCount: 5, isVerified: false },
          { xUserId: '502', username: 'new_lead', displayName: 'NewLead', followerCount: 10, followingCount: 5, isVerified: false },
          { xUserId: '503', username: 'interested_lead', displayName: 'Interested', followerCount: 10, followingCount: 5, isVerified: false },
        ],
      });
      await env.store.crmLeads.patchOne(tenant.id, '501', { optedOut: true, actor: 'user' });
      await env.store.crmLeads.patchOne(tenant.id, '503', { status: 'interested', actor: 'user' });

      const sendDM = vi.fn(async () => ({ conversationId: 'conv-1', messageId: 'msg-1' }));
      const client = fakeClient({ sendDM });

      // Seed 1 normal DM first, then confirm opted-out DM returns its reserved slot so dm stays 1.
      await sendDmHandler(ctx('dm.send', { recipient: '500', text: 'baseline' }, client, { account: richAccount }));
      expect((await env.store.usage.get(account.id))?.dm).toBe(1);

      // Opted-out CRM lead fails terminally (OPTED_OUT), releases quota, and never sends DM.
      await expect(
        sendDmHandler(ctx('dm.send', { recipient: '501', text: 'hi' }, client, { account: richAccount })),
      ).rejects.toMatchObject({
        code: 'OPTED_OUT',
        message: 'Lead has opted out',
      });
      expect(sendDM).toHaveBeenCalledTimes(1);
      expect((await env.store.usage.get(account.id))?.dm).toBe(1);

      // New CRM lead flips new -> contacted and records account.
      await sendDmHandler(ctx('dm.send', { recipient: '502', text: 'hello' }, client, { account: richAccount }));
      const contacted = await env.store.crmLeads.get(tenant.id, '502');
      expect(contacted?.status).toBe('contacted');
      expect(contacted?.contactedByAccountIds).toEqual([account.id]);

      // Interested CRM lead keeps status 'interested' while recording account.
      await sendDmHandler(ctx('dm.send', { recipient: '503', text: 'follow up' }, client, { account: richAccount }));
      const interested = await env.store.crmLeads.get(tenant.id, '503');
      expect(interested?.status).toBe('interested');
      expect(interested?.contactedByAccountIds).toEqual([account.id]);

      // Even if CRM markContactedByAccount fails, an already-sent DM still finishes as done.
      const spy = vi.spyOn(env.store.crmLeads, 'markContactedByAccount').mockRejectedValueOnce(new Error('crm unavailable'));
      const fallbackTenant = await env.store.tenants.create({ name: 'T2', plan: 'starter' });
      const fallbackAcct = await env.store.accounts.create({ tenantId: fallbackTenant.id, xUserId: '2', screenName: 'two' });
      const out = await sendDmHandler(
        ctx('dm.send', { recipient: '504', text: 'hi' }, client, { tenant: fallbackTenant, account: fallbackAcct }),
      );
      expect(out.kind).toBe('done');
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });

    it('defers to the account\'s next local midnight when the daily DM limit is reached, without sending', async () => {
      await env.store.accounts.updateSettings(account.id, { country: 'AU' });
      const sydney = (await env.store.accounts.getUnscoped(account.id))!;
      const sendDM = vi.fn(async () => ({ conversationId: 'c', messageId: 'm' }));
      const client = fakeClient({ sendDM });
      await sendDmHandler(ctx('dm.send', { recipient: '1', text: 'a' }, client, { account: sydney }));
      await sendDmHandler(ctx('dm.send', { recipient: '1', text: 'b' }, client, { account: sydney }));
      const third = await sendDmHandler(ctx('dm.send', { recipient: '1', text: 'c' }, client, { account: sydney }));
      expect(third.kind).toBe('defer');
      expect(third.kind === 'defer' && third.reason.code).toBe('DAILY_DM_LIMIT');
      expect(third.kind === 'defer' && third.reason.message).toContain('Australia/Sydney');
      // The reset is 00:00 in Sydney, not 00:00 UTC.
      const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'Australia/Sydney', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
      expect(third.kind === 'defer' && fmt.format(new Date(third.availableAt))).toBe('00:00');
      expect(third.kind === 'defer' && third.availableAt).toBeGreaterThan(Date.now());
      expect(sendDM).toHaveBeenCalledTimes(2);
      // Usage was counted on Sydney's day.
      expect((await env.store.usage.get(account.id, 'Australia/Sydney'))?.dm).toBe(2);
    });

    it('defers when outside the account\'s own send window, judged in its own time zone', async () => {
      // A window on the account itself that is closed right now in Sydney.
      const sydneyHour = Number(
        new Intl.DateTimeFormat('en-US', { timeZone: 'Australia/Sydney', hourCycle: 'h23', hour: '2-digit' }).format(new Date()),
      );
      const hh = (h: number) => `${String(h % 24).padStart(2, '0')}:00`;
      await env.store.accounts.updateSettings(account.id, {
        timezone: 'Australia/Sydney',
        sendWindow: { start: hh(sydneyHour + 2), end: hh(sydneyHour + 3) },
      });
      const scheduled = (await env.store.accounts.getUnscoped(account.id))!;
      const sendDM = vi.fn();
      const out = await sendDmHandler(ctx('dm.send', { recipient: '1', text: 'a' }, fakeClient({ sendDM }), { account: scheduled }));
      expect(out.kind).toBe('defer');
      expect(out.kind === 'defer' && out.reason.code).toBe('OUTSIDE_SEND_WINDOW');
      expect(out.kind === 'defer' && out.reason.message).toContain('Australia/Sydney');
      expect(sendDM).not.toHaveBeenCalled();
      expect((await env.store.usage.get(account.id))?.dm ?? 0).toBe(0);

      // Clearing the account's window falls back to the service default, always open in tests.
      await env.store.accounts.updateSettings(account.id, { sendWindow: null });
      const reopened = (await env.store.accounts.getUnscoped(account.id))!;
      const okSend = vi.fn(async () => ({ conversationId: 'c', messageId: 'm' }));
      const open = await sendDmHandler(ctx('dm.send', { recipient: '1', text: 'a' }, fakeClient({ sendDM: okSend }), { account: reopened }));
      expect(open.kind).toBe('done');
    });
  });

  describe('follow', () => {
    it('follows by user id and reports X\'s state', async () => {
      const followUser = vi.fn(async () => ({ userId: '7', screenName: 'seven', following: true }));
      const out = await followHandler(ctx('follow', { target: '7' }, fakeClient({ followUser })));
      expect(out).toMatchObject({ kind: 'done', result: { userId: '7', following: true, followRequestSent: null } });
      expect((await env.store.usage.get(account.id))?.follow).toBe(1);
    });
  });

  describe('scrape', () => {
    function page(ids: string[], nextCursor?: string): XLeadPage {
      return {
        users: ids.map((id) => ({
          xUserId: id,
          username: `u${id}`,
          displayName: `U ${id}`,
          followerCount: 1,
          followingCount: 1,
          isVerified: false,
        })),
        ...(nextCursor ? { nextCursor } : {}),
        hasNextPage: Boolean(nextCursor),
      };
    }

    it('pages until maxLeads, dedupes, stores leads as pages land and counts usage', async () => {
      const searchUsers = vi
        .fn<(args: { query: string; cursor?: string }) => Promise<XLeadPage>>()
        .mockResolvedValueOnce(page(['1', '2', '3'], 'c1'))
        .mockResolvedValueOnce(page(['3', '4', '5'], 'c2'))
        .mockResolvedValueOnce(page(['6'], 'c3'));
      const out = await scrapeHandler(ctx('scrape.search', { target: 'founders', maxLeads: 4 }, fakeClient({ searchUsers })));

      expect(out).toMatchObject({ kind: 'done', result: { leadCount: 4, pages: 2, nextCursor: 'c2' } });
      expect(searchUsers).toHaveBeenNthCalledWith(2, { query: 'founders', count: 100, cursor: 'c1' });
      const leads = await env.store.leads.listForScrape(tenant.id, 'job1');
      expect(leads.leads.map((l) => l.xUserId).sort()).toEqual(['1', '2', '3', '4']);
      expect((await env.store.usage.get(account.id))?.scrape).toBe(4);
    });

    it('stops at the end of the timeline', async () => {
      const getFollowers = vi.fn(async () => page(['9']));
      const out = await scrapeHandler(ctx('scrape.followers', { target: 'someone', maxLeads: 50 }, fakeClient({ getFollowers })));
      expect(out).toMatchObject({ kind: 'done', result: { leadCount: 1, pages: 1, nextCursor: null } });
    });

    it('defers when the daily scrape quota is exhausted mid-run, keeping what it stored', async () => {
      await env.store.usage.increment({ tenantId: tenant.id, accountId: account.id, kind: 'scrape', by: 149 });
      const searchUsers = vi.fn(async () => page(['1', '2'], 'more'));
      const out = await scrapeHandler(ctx('scrape.search', { target: 'q', maxLeads: 10 }, fakeClient({ searchUsers })));
      expect(out.kind).toBe('defer');
      expect(out.kind === 'defer' && out.reason.code).toBe('DAILY_SCRAPE_LIMIT');
      expect(searchUsers).toHaveBeenCalledTimes(1);
      expect((await env.store.leads.listForScrape(tenant.id, 'job1')).leads).toHaveLength(2);
    });
  });
});
