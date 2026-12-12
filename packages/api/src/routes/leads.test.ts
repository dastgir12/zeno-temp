import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Dispatcher } from '../dispatcher/dispatcher.js';
import { defaultHandlers, discoverHandler } from '../dispatcher/handlers.js';
import { LeadProviderChain, LeadProviderError, XClientLeadProvider, type LeadProvider } from '../leads/index.js';
import { buildServer } from '../server.js';
import { createTestEnv, EMULATOR_HOST, fakeClient, silentLog, type TestEnv } from '../test-support.js';
import type { XOps } from './deps.js';

describe.skipIf(!EMULATOR_HOST)('Lead CRM & discovery (emulator)', () => {
  let env: TestEnv;
  let app: FastifyInstance;
  let key: string;
  let tenantId: string;
  let otherKey: string;
  let otherTenantId: string;

  const mockApifyDiscover = vi.fn<LeadProvider['discover']>();
  const mockApifyGetRunStatus = vi.fn<NonNullable<LeadProvider['getRunStatus']>>();
  const mockApifyAbortRun = vi.fn<NonNullable<LeadProvider['abortRun']>>(async () => undefined);
  const mockApifyProvider: LeadProvider = {
    name: 'apify',
    isConfigured: () => true,
    capabilities: () => ({
      modes: ['search', 'followers', 'following'],
      verifiedOnly: false,
      maxPerRun: 5000,
      requiresCookies: false,
    }),
    discover: mockApifyDiscover,
    getRunStatus: mockApifyGetRunStatus,
    abortRun: mockApifyAbortRun,
  };
  const chain = new LeadProviderChain([mockApifyProvider, new XClientLeadProvider()]);

  const xops: XOps = {
    identifySession: vi.fn(),
    identifyLoginSession: vi.fn(),
    clientFor: vi.fn(),
    login: { start: vi.fn(), continue: vi.fn() },
  };

  beforeAll(async () => {
    env = createTestEnv({
      API_RATE_LIMIT_PER_MINUTE: '1000',
      APIFY_API_TOKEN: 'test-apify-token',
      APIFY_MONTHLY_BUDGET_USD: '5',
      APIFY_ESTIMATED_COST_PER_1K_USD: '1',
    });
    app = await buildServer({
      config: env.config,
      store: env.store,
      xops,
      leadProviders: chain,
      dispatcherStats: () => null,
      checkDatastore: async () => null,
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await env.close();
  });

  beforeEach(async () => {
    await env.clear();
    mockApifyDiscover.mockReset();
    mockApifyGetRunStatus.mockReset();
    mockApifyAbortRun.mockReset();
    mockApifyAbortRun.mockResolvedValue(undefined);
    const tenant = await env.store.tenants.create({ name: 'Acme', plan: 'pro' });
    tenantId = tenant.id;
    key = (await env.store.apiKeys.create({ tenantId, label: 'leads-key' })).key;

    const other = await env.store.tenants.create({ name: 'Other', plan: 'starter' });
    otherTenantId = other.id;
    otherKey = (await env.store.apiKeys.create({ tenantId: otherTenantId, label: 'other-key' })).key;
  });

  const auth = (k = key) => ({ authorization: `Bearer ${k}` });

  it('deduplicates CRM upserts, preserves CRM fields and canDm, and isolates tenants', async () => {
    const first = await env.store.crmLeads.upsertMany({
      tenantId,
      source: 'search',
      scrapeJobId: 'job-1',
      leads: [
        {
          xUserId: '1001',
          username: 'SarahBuilds',
          displayName: 'Sarah',
          bio: 'v1',
          followerCount: 100,
          followingCount: 10,
          isVerified: false,
          canDm: true,
        },
        {
          xUserId: 'bad-id',
          username: 'ignored',
          displayName: 'Ignored',
          followerCount: 0,
          followingCount: 0,
          isVerified: false,
        },
      ],
    });
    expect(first).toEqual({ created: 1, updated: 0, skippedInvalid: 1 });

    // User marks status interested and adds tag.
    await env.store.crmLeads.patchOne(tenantId, '1001', {
      status: 'interested',
      tags: ['Founder'],
    });

    // Re-scraping same xUserId updates username & followers, leaves status/tags/canDm intact.
    const second = await env.store.crmLeads.upsertMany({
      tenantId,
      source: 'followers',
      scrapeJobId: 'job-2',
      leads: [
        {
          xUserId: '1001',
          username: 'SarahRenamed',
          displayName: 'Sarah P',
          bio: 'v2',
          followerCount: 500,
          followingCount: 20,
          isVerified: true,
        },
      ],
    });
    expect(second).toEqual({ created: 0, updated: 1, skippedInvalid: 0 });

    const detail = await app.inject({ method: 'GET', url: '/v1/leads/1001', headers: auth() });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().lead).toMatchObject({
      id: '1001',
      username: 'SarahRenamed',
      followerCount: 500,
      status: 'interested',
      tags: ['founder'],
      canDm: true,
      seenCount: 2,
      sources: ['search', 'followers'],
    });

    // Other tenant cannot read this lead.
    const foreign = await app.inject({ method: 'GET', url: '/v1/leads/1001', headers: auth(otherKey) });
    expect(foreign.statusCode).toBe(404);
  });

  it('lists with filters, prefix search, cursor pagination, summary, and enforces leads scope', async () => {
    await env.store.crmLeads.upsertMany({
      tenantId,
      source: 'search',
      leads: [
        { xUserId: '1', username: 'alice_ai', displayName: 'Alice', followerCount: 50, followingCount: 5, isVerified: false, canDm: true },
        { xUserId: '2', username: 'alex_saas', displayName: 'Alex', followerCount: 80, followingCount: 5, isVerified: false, canDm: false },
        { xUserId: '3', username: 'bob_dev', displayName: 'Bob', followerCount: 90, followingCount: 5, isVerified: true, canDm: true },
      ],
    });
    await env.store.crmLeads.patchOne(tenantId, '1', { status: 'interested', tags: ['priority'] });
    await env.store.crmLeads.patchOne(tenantId, '2', { status: 'contacted', optedOut: true });

    // Scope guard: key with only 'scrape' cannot hit /v1/leads.
    const scrapeOnlyKey = (await env.store.apiKeys.create({ tenantId, scopes: ['scrape'] })).key;
    expect((await app.inject({ method: 'GET', url: '/v1/leads', headers: auth(scrapeOnlyKey) })).statusCode).toBe(403);

    // Multi-status + pagination
    const page1 = await app.inject({
      method: 'GET',
      url: '/v1/leads?status=new,interested&limit=1',
      headers: auth(),
    });
    expect(page1.statusCode).toBe(200);
    expect(page1.json().items).toHaveLength(1);
    expect(page1.json().nextCursor).toBeTruthy();

    const page2 = await app.inject({
      method: 'GET',
      url: `/v1/leads?status=new,interested&limit=5&after=${encodeURIComponent(page1.json().nextCursor)}`,
      headers: auth(),
    });
    expect(page2.statusCode).toBe(200);
    expect(page2.json().items).toHaveLength(1);

    // Prefix search on usernameLower
    const search = await app.inject({ method: 'GET', url: '/v1/leads?q=@al', headers: auth() });
    expect(search.statusCode).toBe(200);
    expect(search.json().items.map((l: { xUserId: string }) => l.xUserId)).toEqual(['2', '1']);

    // Mismatched cursor rejected with 400.
    const badCursor = await app.inject({
      method: 'GET',
      url: `/v1/leads?q=al&after=${encodeURIComponent(page1.json().nextCursor)}`,
      headers: auth(),
    });
    expect(badCursor.statusCode).toBe(400);

    // Summary endpoint
    const summary = await app.inject({ method: 'GET', url: '/v1/leads/summary', headers: auth() });
    expect(summary.statusCode).toBe(200);
    expect(summary.json()).toEqual({
      total: 3,
      byStatus: { new: 1, contacted: 1, interested: 1, not_interested: 0 },
      optedOut: 1,
      canDm: 2,
    });
  });

  it('bounds sparse scan iterations in CrmLeadRepo.list and resumes cleanly via nextCursor', async () => {
    // Seed 6 leads with distinct timestamps so ordering is deterministic:
    // only ids '201' and '206' match BOTH status='new' AND canDm=true.
    for (let i = 1; i <= 6; i += 1) {
      const id = String(200 + i);
      await env.store.crmLeads.upsertMany({
        tenantId,
        source: 'search',
        leads: [
          {
            xUserId: id,
            username: `sparse_${i}`,
            displayName: `Sparse ${i}`,
            followerCount: 10,
            followingCount: 1,
            isVerified: false,
            canDm: i === 1 || i === 6,
          },
        ],
      });
      // Give strictly increasing lastSeenAt for deterministic descending order (206 .. 201).
      await env.db.collection('crmLeads').doc(`${tenantId}_${id}`).update({ lastSeenAt: 1_000_000 + i * 100 });
    }

    // With maxScanBatches=2 and scanBatchSize=2, first call scans 206,205,204,203 (finds only 206 < limit=5).
    // Must stop at cap and return a nextCursor resuming from 203 without skipping 201 or duplicating 206.
    const cap1 = await env.store.crmLeads.list(tenantId, {
      statuses: ['new'],
      canDm: true,
      limit: 5,
      maxScanBatches: 2,
      scanBatchSize: 2,
    });
    expect(cap1.leads.map((l) => l.xUserId)).toEqual(['206']);
    expect(cap1.nextCursor).toBeTruthy();

    const cap2 = await env.store.crmLeads.list(tenantId, {
      statuses: ['new'],
      canDm: true,
      limit: 5,
      after: cap1.nextCursor!,
      maxScanBatches: 2,
      scanBatchSize: 2,
    });
    expect(cap2.leads.map((l) => l.xUserId)).toEqual(['201']);
    expect(cap2.nextCursor).toBeNull();

    // When a capped slice finds 0 matching docs, return leads: [] with non-null nextCursor so paging continues.
    const emptyStep1 = await env.store.crmLeads.list(tenantId, {
      statuses: ['new'],
      canDm: true,
      limit: 5,
      maxScanBatches: 1,
      scanBatchSize: 2,
    });
    expect(emptyStep1.leads.map((l) => l.xUserId)).toEqual(['206']);
    expect(emptyStep1.nextCursor).toBeTruthy();

    const emptyStep2 = await env.store.crmLeads.list(tenantId, {
      statuses: ['new'],
      canDm: true,
      limit: 5,
      after: emptyStep1.nextCursor!,
      maxScanBatches: 1,
      scanBatchSize: 2,
    });
    expect(emptyStep2.leads).toEqual([]);
    expect(emptyStep2.nextCursor).toBeTruthy();

    const emptyStep3 = await env.store.crmLeads.list(tenantId, {
      statuses: ['new'],
      canDm: true,
      limit: 5,
      after: emptyStep2.nextCursor!,
      maxScanBatches: 2,
      scanBatchSize: 2,
    });
    expect(emptyStep3.leads.map((l) => l.xUserId)).toEqual(['201']);
    expect(emptyStep3.nextCursor).toBeNull();
  });

  it('handles bulk PATCH with addTags+removeTags, sticky stop_reply guard, and workspace notes', async () => {
    await env.store.crmLeads.upsertMany({
      tenantId,
      source: 'search',
      leads: [
        { xUserId: '10', username: 'u10', displayName: 'U10', followerCount: 1, followingCount: 1, isVerified: false },
        { xUserId: '11', username: 'u11', displayName: 'U11', followerCount: 1, followingCount: 1, isVerified: false },
      ],
    });
    await env.store.crmLeads.upsertMany({
      tenantId: otherTenantId,
      source: 'search',
      leads: [{ xUserId: '99', username: 'u99', displayName: 'U99', followerCount: 1, followingCount: 1, isVerified: false }],
    });

    await env.store.crmLeads.patchOne(tenantId, '10', { tags: ['old', 'keep'] });

    // Bulk PATCH with addTags + removeTags + foreign/missing IDs
    const bulk = await app.inject({
      method: 'PATCH',
      url: '/v1/leads',
      headers: auth(),
      payload: {
        ids: ['10', '11', '99', 'missing-id', '10'],
        status: 'contacted',
        addTags: ['Warm'],
        removeTags: ['old'],
      },
    });
    expect(bulk.statusCode).toBe(200);
    expect(bulk.json().updated).toBe(2);
    expect(bulk.json().results).toEqual([
      { id: '10', ok: true },
      { id: '11', ok: true },
      { id: '99', ok: false, error: 'not_found', message: 'Lead not found' },
      { id: 'missing-id', ok: false, error: 'not_found', message: 'Lead not found' },
    ]);

    const lead10 = await env.store.crmLeads.get(tenantId, '10');
    expect(lead10?.tags).toEqual(['keep', 'warm']);

    // Overlapping addTags & removeTags rejected 400.
    const overlap = await app.inject({
      method: 'PATCH',
      url: '/v1/leads',
      headers: auth(),
      payload: { ids: ['10'], addTags: ['same'], removeTags: ['SAME'] },
    });
    expect(overlap.statusCode).toBe(400);

    // Sticky STOP opt-out cannot be downgraded by manual opt-out or cleared via user PATCH.
    await env.store.crmLeads.patchOne(tenantId, '10', { optedOut: true, actor: 'system' });
    const manualOptOutOnStop = await app.inject({
      method: 'PATCH',
      url: '/v1/leads/10',
      headers: auth(),
      payload: { optedOut: true },
    });
    expect(manualOptOutOnStop.statusCode).toBe(200);
    expect(manualOptOutOnStop.json().lead.optOutSource).toBe('stop_reply');

    const clearStop = await app.inject({
      method: 'PATCH',
      url: '/v1/leads/10',
      headers: auth(),
      payload: { optedOut: false },
    });
    expect(clearStop.statusCode).toBe(403);

    await env.store.crmLeads.patchOne(tenantId, '11', { optedOut: true, actor: 'user' });
    const clearManual = await app.inject({
      method: 'PATCH',
      url: '/v1/leads/11',
      headers: auth(),
      payload: { optedOut: false },
    });
    expect(clearManual.statusCode).toBe(200);
    expect(clearManual.json().lead.optedOut).toBe(false);

    // System status update only flips new -> contacted, never overwrites interested.
    await env.store.crmLeads.patchOne(tenantId, '11', { status: 'interested', actor: 'user' });
    await env.store.crmLeads.markContactedByAccount(tenantId, '11', 'acct-1');
    expect((await env.store.crmLeads.get(tenantId, '11'))?.status).toBe('interested');

    // Workspace notes add + list + delete.
    const noteRes = await app.inject({
      method: 'POST',
      url: '/v1/leads/10/notes',
      headers: auth(),
      payload: { body: 'Follow up next week' },
    });
    expect(noteRes.statusCode).toBe(201);
    const noteId = noteRes.json().note.id as string;
    expect((await env.store.crmLeads.get(tenantId, '10'))?.noteCount).toBe(1);

    const delNote = await app.inject({
      method: 'DELETE',
      url: `/v1/leads/10/notes/${noteId}`,
      headers: auth(),
    });
    expect(delNote.statusCode).toBe(204);
    expect((await env.store.crmLeads.get(tenantId, '10'))?.noteCount).toBe(0);
  });

  it('queues idempotent async discovery, runs handler with quota/budget reconciliation, and stores unresolved separately', async () => {
    const providersRes = await app.inject({ method: 'GET', url: '/v1/leads/providers', headers: auth() });
    expect(providersRes.statusCode).toBe(200);
    expect(providersRes.json().providers.find((p: { name: string }) => p.name === 'apify')?.configured).toBe(true);

    // Unsupported mode rejected with 400.
    const unsupported = await app.inject({
      method: 'POST',
      url: '/v1/leads/discover',
      headers: auth(),
      payload: { mode: 'community', target: 'comm-1', maxLeads: 10 },
    });
    expect(unsupported.statusCode).toBe(400);

    // allowCookieFallback: true without accountId fails fast 400.
    const missingFallbackAcct = await app.inject({
      method: 'POST',
      url: '/v1/leads/discover',
      headers: auth(),
      payload: { mode: 'search', target: 'saas', maxLeads: 10, allowCookieFallback: true },
    });
    expect(missingFallbackAcct.statusCode).toBe(400);

    // Concurrent double-click with Idempotency-Key returns the exact same job and enqueues only once.
    const [q1, q2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/v1/leads/discover',
        headers: { ...auth(), 'idempotency-key': 'click-once-123' },
        payload: { mode: 'search', target: 'saas founder', maxLeads: 50 },
      }),
      app.inject({
        method: 'POST',
        url: '/v1/leads/discover',
        headers: { ...auth(), 'idempotency-key': 'click-once-123' },
        payload: { mode: 'search', target: 'saas founder', maxLeads: 50 },
      }),
    ]);
    expect(q1.statusCode).toBe(202);
    expect(q2.statusCode).toBe(202);
    expect(q2.json().job.id).toBe(q1.json().job.id);
    const queuedDiscoverJobs = (await env.store.jobs.list(tenantId, {})).filter(
      (j) => j.type === 'leads.discover',
    );
    expect(queuedDiscoverJobs).toHaveLength(1);

    const jobId = q1.json().job.id as string;
    const jobDoc = await env.store.jobs.get(tenantId, jobId);
    expect(jobDoc?.accountId).toBe(`tenant:${tenantId}`);

    mockApifyDiscover.mockImplementationOnce(async (req) => {
      await req.onRunStarted?.('apify', 'apify-run-xyz');
      return {
        provider: 'apify',
        leads: [
          { xUserId: '777', username: 'found1', displayName: 'Found One', followerCount: 20, followingCount: 5, isVerified: false },
        ],
        unresolved: [
          { username: 'no_id_profile', displayName: 'No Id', followerCount: 3, followingCount: 1, isVerified: false, canDm: null, bio: null, location: null, profileImageUrl: null },
        ],
        nextCursor: null,
        estimatedCostUsd: 0.02,
        externalRunId: 'apify-run-xyz',
      };
    });

    const claimed = await env.store.jobs.claimNext({ owner: 'worker-1', leaseMs: 30_000, accountId: `tenant:${tenantId}` });
    expect(claimed?.id).toBe(jobId);

    const tenant = (await env.store.tenants.get(tenantId))!;
    const out = await discoverHandler({
      store: env.store,
      config: env.config,
      log: silentLog,
      job: claimed!,
      tenant,
      account: {
        id: claimed!.accountId,
        tenantId,
        xUserId: '',
        screenName: '',
        displayName: '',
        status: 'active',
        dmPerDay: null,
        followPerDay: null,
        country: null,
        timezone: null,
        sendWindow: null,
        createdAt: tenant.createdAt,
        updatedAt: tenant.updatedAt,
        lastVerifiedAt: null,
        lastError: null,
      },
      client: fakeClient({}),
      firstJobForAccount: true,
      leadProviders: chain,
      savePayloadPatch: (patch) => env.store.jobs.setPayloadPatch(jobId, 'worker-1', patch),
    });

    // Saving before the job reaches succeeded must fail with 409; cross-tenant save returns 404.
    const saveBeforeFinish = await app.inject({
      method: 'POST',
      url: `/v1/leads/discover/${jobId}/save`,
      headers: auth(),
    });
    expect(saveBeforeFinish.statusCode).toBe(409);
    expect(saveBeforeFinish.json().error.code).toBe('JOB_NOT_FINISHED');

    const saveOtherTenant = await app.inject({
      method: 'POST',
      url: `/v1/leads/discover/${jobId}/save`,
      headers: auth(otherKey),
    });
    expect(saveOtherTenant.statusCode).toBe(404);

    expect(out.kind).toBe('done');
    await env.store.jobs.complete(jobId, 'worker-1', out.kind === 'done' ? out.result : {});

    // apifyRunId saved on payload for retry resume.
    const updatedJob = await env.store.jobs.get(tenantId, jobId);
    expect(updatedJob?.payload.apifyRunId).toBe('apify-run-xyz');

    // Results paginated from separate collections.
    const poll = await app.inject({ method: 'GET', url: `/v1/leads/discover/${jobId}`, headers: auth() });
    expect(poll.statusCode).toBe(200);
    expect(poll.json().leads).toHaveLength(1);
    expect(poll.json().unresolved).toHaveLength(1);
    expect(poll.json().job.result).toMatchObject({ provider: 'apify', leadCount: 1, unresolvedCount: 1, estimatedCostUsd: 0.02 });

    // Resolved lead NOT saved to CRM yet because saveToCrm defaults false.
    expect(await env.store.crmLeads.get(tenantId, '777')).toBeNull();

    // Explicit POST /v1/leads/discover/:id/save idempotently saves resolved leads to CRM.
    const saveRes1 = await app.inject({
      method: 'POST',
      url: `/v1/leads/discover/${jobId}/save`,
      headers: auth(),
    });
    expect(saveRes1.statusCode).toBe(200);
    expect(saveRes1.json()).toEqual({ saved: 1, created: 1, updated: 0 });
    expect((await env.store.crmLeads.get(tenantId, '777'))?.username).toBe('found1');

    const saveRes2 = await app.inject({
      method: 'POST',
      url: `/v1/leads/discover/${jobId}/save`,
      headers: auth(),
    });
    expect(saveRes2.statusCode).toBe(200);
    expect(saveRes2.json()).toEqual({ saved: 1, created: 0, updated: 1 });
    // Re-saving the exact same discovery job does NOT inflate seenCount.
    expect((await env.store.crmLeads.get(tenantId, '777'))?.seenCount).toBe(1);

    // Unused daily rows released (only 2 consumed out of 50 reserved).
    const daily = await env.store.usage.get(`tenant:${tenantId}`, 'UTC');
    expect(daily?.discover).toBe(2);

    // Monthly Apify budget reconciled to actual 0.02.
    const monthly = await env.store.providerUsage.getMonthly('apify');
    expect(monthly?.reservedUsd).toBe(0);
    expect(monthly?.spentUsd).toBe(0.02);

    // Backfill legacy scrape leads idempotently without overwriting fresher CRM leads.
    await env.store.leads.addMany({
      tenantId,
      scrapeJobId: 'legacy-job',
      leads: [
        { xUserId: '888', username: 'legacy_u', displayName: 'Legacy', followerCount: 5, followingCount: 1, isVerified: false },
        { xUserId: '777', username: 'stale_777', displayName: 'Stale 777', bio: 'stale bio', followerCount: 1, followingCount: 1, isVerified: false },
      ],
    });
    const backfill = await env.store.crmLeads.backfillFromScrapes(tenantId);
    expect(backfill.created).toBe(1);
    expect((await env.store.crmLeads.get(tenantId, '888'))?.sources).toContain('backfill');
    const keptFresh = await env.store.crmLeads.get(tenantId, '777');
    expect(keptFresh?.username).toBe('found1');
    expect(keptFresh?.followerCount).toBe(20);
    expect(keptFresh?.bio).toBeNull();
  });

  it('enforces accountId tenant ownership and active status across all discovery branches', async () => {
    const otherAcct = await env.store.accounts.create({
      tenantId: otherTenantId,
      xUserId: 'other-x-1',
      screenName: 'other_acct',
    });
    const pausedAcct = await env.store.accounts.create({
      tenantId,
      xUserId: 'paused-x-1',
      screenName: 'paused_acct',
    });
    await env.db.collection('accounts').doc(pausedAcct.id).update({ status: 'paused' });

    const crossTenantPayloads = [
      { mode: 'search', target: 'saas', maxLeads: 10, provider: 'x-client', accountId: otherAcct.id },
      { mode: 'search', target: 'saas', maxLeads: 10, allowCookieFallback: true, accountId: otherAcct.id },
      { mode: 'search', target: 'saas', maxLeads: 10, provider: 'apify', allowCookieFallback: true, accountId: otherAcct.id },
    ];
    for (const payload of crossTenantPayloads) {
      const res = await app.inject({ method: 'POST', url: '/v1/leads/discover', headers: auth(), payload });
      expect(res.statusCode).toBe(404);
    }

    const inactiveRes = await app.inject({
      method: 'POST',
      url: '/v1/leads/discover',
      headers: auth(),
      payload: { mode: 'search', target: 'saas', maxLeads: 10, provider: 'x-client', accountId: pausedAcct.id },
    });
    expect(inactiveRes.statusCode).toBe(409);
    expect(inactiveRes.json().error.code).toBe('ACCOUNT_NOT_ACTIVE');
  });

  it('blocks cookie-less discovery with 424 when unconfigured unless x-client opted in with accountId', async () => {
    const bareEnv = createTestEnv({ APIFY_API_TOKEN: '', DEFINITE_API_URL: '', DEFINITE_API_KEY: '' });
    const bareApp = await buildServer({
      config: bareEnv.config,
      store: bareEnv.store,
      xops,
      dispatcherStats: () => null,
      checkDatastore: async () => null,
    });
    await bareApp.ready();
    try {
      const t = await bareEnv.store.tenants.create({ name: 'Bare', plan: 'starter' });
      const k = (await bareEnv.store.apiKeys.create({ tenantId: t.id })).key;
      const bareAcct = await bareEnv.store.accounts.create({
        tenantId: t.id,
        xUserId: 'bare-x-1',
        screenName: 'bare_sender',
      });

      const blocked = await bareApp.inject({
        method: 'POST',
        url: '/v1/leads/discover',
        headers: { authorization: `Bearer ${k}` },
        payload: { mode: 'search', target: 'saas', maxLeads: 10 },
      });
      expect(blocked.statusCode).toBe(424);

      const missingAcct = await bareApp.inject({
        method: 'POST',
        url: '/v1/leads/discover',
        headers: { authorization: `Bearer ${k}` },
        payload: { mode: 'search', target: 'saas', maxLeads: 10, provider: 'x-client' },
      });
      expect(missingAcct.statusCode).toBe(400);

      const optedIn = await bareApp.inject({
        method: 'POST',
        url: '/v1/leads/discover',
        headers: { authorization: `Bearer ${k}` },
        payload: { mode: 'search', target: 'saas', maxLeads: 10, provider: 'x-client', accountId: bareAcct.id },
      });
      expect(optedIn.statusCode).toBe(202);
    } finally {
      await bareApp.close();
      await bareEnv.close();
    }
  });

  it('rejects mismatched Idempotency-Key payloads, blocks default-chain Apify when budget exhausted, and records resumed spend', async () => {
    const first = await app.inject({
      method: 'POST',
      url: '/v1/leads/discover',
      headers: { ...auth(), 'idempotency-key': 'idem-mismatch-1' },
      payload: { mode: 'search', target: 'alpha', maxLeads: 10 },
    });
    expect(first.statusCode).toBe(202);

    const mismatch = await app.inject({
      method: 'POST',
      url: '/v1/leads/discover',
      headers: { ...auth(), 'idempotency-key': 'idem-mismatch-1' },
      payload: { mode: 'followers', target: 'beta', maxLeads: 10 },
    });
    expect(mismatch.statusCode).toBe(409);

    // Resumed job (apifyRunId already set) still records spentUsd in providerUsage.
    const tenant = (await env.store.tenants.get(tenantId))!;
    const resumedJob = await env.store.jobs.enqueue({
      tenantId,
      accountId: `tenant:${tenantId}`,
      lockKey: `tenant:${tenantId}`,
      type: 'leads.discover',
      payload: {
        mode: 'search',
        target: 'alpha',
        maxLeads: 10,
        verifiedOnly: false,
        allowCookieFallback: false,
        saveToCrm: false,
        apifyRunId: 'resumed-run-1',
      },
    });
    const claimedResumed = await env.store.jobs.claimById(
      resumedJob.id,
      'worker-resumed',
      30_000,
    );
    mockApifyDiscover.mockResolvedValueOnce({
      provider: 'apify',
      leads: [{ xUserId: '303', username: 'resumed', displayName: 'Resumed', followerCount: 1, followingCount: 1, isVerified: false }],
      unresolved: [],
      nextCursor: null,
      estimatedCostUsd: 0.45,
      externalRunId: 'resumed-run-1',
    });

    await discoverHandler({
      store: env.store,
      config: env.config,
      log: silentLog,
      job: claimedResumed!,
      tenant,
      account: {
        id: claimedResumed!.accountId,
        tenantId,
        xUserId: '',
        screenName: '',
        displayName: '',
        status: 'active',
        dmPerDay: null,
        followPerDay: null,
        country: null,
        timezone: null,
        sendWindow: null,
        createdAt: tenant.createdAt,
        updatedAt: tenant.updatedAt,
        lastVerifiedAt: null,
        lastError: null,
      },
      client: fakeClient({}),
      firstJobForAccount: true,
      leadProviders: chain,
    });
    expect((await env.store.providerUsage.getMonthly('apify'))?.spentUsd).toBe(0.45);

    // Exhaust monthly budget ($5) so default chain (provider omitted) refuses to invoke Apify.
    const { usageMonth } = await import('../store/index.js');
    await env.store.providerUsage.reserveBudget({
      provider: 'apify',
      estimatedUsd: 4.55,
      monthlyBudgetUsd: 5,
      month: usageMonth(),
    });
    const overBudgetJob = await env.store.jobs.enqueue({
      tenantId,
      accountId: `tenant:${tenantId}`,
      lockKey: `tenant:${tenantId}`,
      type: 'leads.discover',
      payload: {
        mode: 'search',
        target: 'over',
        maxLeads: 10,
        verifiedOnly: false,
        allowCookieFallback: false,
        saveToCrm: false,
      },
    });
    const claimedOver = await env.store.jobs.claimById(
      overBudgetJob.id,
      'worker-over',
      30_000,
    );
    mockApifyDiscover.mockClear();
    await expect(
      discoverHandler({
        store: env.store,
        config: env.config,
        log: silentLog,
        job: claimedOver!,
        tenant,
        account: {
          id: claimedOver!.accountId,
          tenantId,
          xUserId: '',
          screenName: '',
          displayName: '',
          status: 'active',
          dmPerDay: null,
          followPerDay: null,
          country: null,
          timezone: null,
          sendWindow: null,
          createdAt: tenant.createdAt,
          updatedAt: tenant.updatedAt,
          lastVerifiedAt: null,
          lastError: null,
        },
        client: fakeClient({}),
        firstJobForAccount: true,
        leadProviders: chain,
        savePayloadPatch: (patch) => env.store.jobs.setPayloadPatch(overBudgetJob.id, 'worker-over', patch),
      }),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    expect(mockApifyDiscover).not.toHaveBeenCalled();
  });

  it('persists reservations across retryable failures and reconciles crashed discover jobs in maintenance', async () => {
    const tenant = (await env.store.tenants.get(tenantId))!;
    const job = await env.store.jobs.enqueue({
      tenantId,
      accountId: `tenant:${tenantId}`,
      lockKey: `tenant:${tenantId}`,
      type: 'leads.discover',
      payload: {
        mode: 'search',
        target: 'crash-test',
        maxLeads: 20,
        verifiedOnly: false,
        allowCookieFallback: false,
        saveToCrm: false,
      },
      maxAttempts: 2,
    });

    const claimed1 = (await env.store.jobs.claimById(job.id, 'worker-crash', 1000))!;
    mockApifyDiscover.mockClear();
    mockApifyDiscover.mockImplementationOnce(async (req) => {
      await req.onRunStarted?.('apify', 'run-crashed-1');
      throw new LeadProviderError('TIMEOUT', 'poll timeout', true);
    });
    mockApifyDiscover.mockImplementationOnce(async () => {
      throw new LeadProviderError('TIMEOUT', 'poll timeout on retry', true);
    });

    await expect(
      discoverHandler({
        store: env.store,
        config: env.config,
        log: silentLog,
        job: claimed1,
        tenant,
        account: {
          id: claimed1.accountId,
          tenantId,
          xUserId: '',
          screenName: '',
          displayName: '',
          status: 'active',
          dmPerDay: null,
          followPerDay: null,
          country: null,
          timezone: null,
          sendWindow: null,
          createdAt: tenant.createdAt,
          updatedAt: tenant.updatedAt,
          lastVerifiedAt: null,
          lastError: null,
        },
        client: fakeClient({}),
        firstJobForAccount: true,
        leadProviders: chain,
        savePayloadPatch: (patch) => env.store.jobs.setPayloadPatch(job.id, 'worker-crash', patch),
      }),
    ).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true });

    // Reservation and runId remain persisted on the job across the retryable failure.
    const midJob = await env.store.jobs.get(tenantId, job.id);
    expect(midJob?.payload.apifyRunId).toBe('run-crashed-1');
    expect(midJob?.payload.discoverReserved).toMatchObject({ rows: 20, usd: 0.05, reconciled: false });
    expect((await env.store.usage.get(`tenant:${tenantId}`, 'UTC'))?.discover).toBe(20);
    expect((await env.store.providerUsage.getMonthly('apify'))?.reservedUsd).toBe(0.05);

    // Simulate lease expiry on attempt 2 -> failed job.
    await env.db.collection('jobs').doc(job.id).update({
      attempts: 2,
      leaseExpiresAt: Date.now() - 5000,
    });
    const dispatcher = new Dispatcher({
      store: env.store,
      config: env.config,
      log: { ...silentLog, error: () => undefined, debug: () => undefined },
      handlers: defaultHandlers,
      clientFactory: async () => {
        throw new Error('unused');
      },
      leadProviders: chain,
    });

    // If Apify API is unreachable during sweep, reservation is NOT prematurely zeroed out.
    mockApifyGetRunStatus.mockRejectedValueOnce(new Error('apify network timeout'));
    await dispatcher.maintenance();
    expect((await env.store.providerUsage.getMonthly('apify'))?.reservedUsd).toBe(0.05);
    expect(
      ((await env.store.jobs.get(tenantId, job.id))?.payload.discoverReserved as { reconciled?: boolean })
        ?.reconciled,
    ).toBe(false);

    // Next maintenance cycle reaches Apify, aborts active run, and atomically reconciles spend + rows.
    mockApifyGetRunStatus.mockResolvedValueOnce({ terminal: false, status: 'RUNNING', costUsd: 0.01 });
    mockApifyGetRunStatus.mockResolvedValueOnce({ terminal: true, status: 'ABORTED', costUsd: 0.03 });
    await dispatcher.maintenance();

    expect(mockApifyAbortRun).toHaveBeenCalledWith('run-crashed-1');
    expect((await env.store.usage.get(`tenant:${tenantId}`, 'UTC'))?.discover).toBe(0);
    const monthly = await env.store.providerUsage.getMonthly('apify');
    expect(monthly?.reservedUsd).toBe(0);
    expect(monthly?.spentUsd).toBe(0.03);
    expect(
      ((await env.store.jobs.get(tenantId, job.id))?.payload.discoverReserved as { reconciled?: boolean })
        ?.reconciled,
    ).toBe(true);
  });

  it('runs allowCookieFallback end-to-end through Dispatcher with lazy account lock and scrape quota', async () => {
    const acct = await env.store.accounts.create({
      tenantId,
      xUserId: 'acct-x-1',
      screenName: 'fallback_sender',
    });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/leads/discover',
      headers: auth(),
      payload: {
        mode: 'community',
        target: 'comm-99',
        maxLeads: 5,
        allowCookieFallback: true,
        accountId: acct.id,
        saveToCrm: true,
      },
    });
    expect(res.statusCode).toBe(202);
    const jobId = res.json().job.id as string;
    expect((await env.store.jobs.get(tenantId, jobId))?.accountId).toBe(`tenant:${tenantId}`);

    const getCommunityMembers = vi.fn(async () => ({
      users: [
        { xUserId: '9901', username: 'comm_user', displayName: 'Comm User', followerCount: 12, followingCount: 4, isVerified: true },
      ],
      hasNextPage: false,
    }));
    const clientFactory = vi.fn(async () => ({
      client: fakeClient({ getCommunityMembers }),
      account: acct,
      proxyId: 'p1',
    }));

    const e2eDispatcher = new Dispatcher({
      store: env.store,
      config: env.config,
      log: { ...silentLog, error: () => undefined, debug: () => undefined },
      handlers: defaultHandlers,
      clientFactory,
      leadProviders: chain,
    });

    e2eDispatcher.start();
    try {
      await e2eDispatcher.drain();
      for (let i = 0; i < 40; i += 1) {
        const j = await env.store.jobs.get(tenantId, jobId);
        if (j?.status === 'succeeded' || j?.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      await e2eDispatcher.stop();
    }

    const finished = await env.store.jobs.get(tenantId, jobId);
    expect(finished?.status).toBe('succeeded');
    expect(finished?.result).toMatchObject({ provider: 'x-client', leadCount: 1, savedToCrm: true });
    expect(clientFactory).toHaveBeenCalledWith(env.store, acct.id);
    expect((await env.store.crmLeads.get(tenantId, '9901'))?.username).toBe('comm_user');
    expect((await env.store.usage.get(acct.id))?.scrape).toBe(1);
    // Fallback lock must be released once the job finishes so future DM jobs are unblocked.
    expect(await env.store.locks.acquire(acct.id, 'other-worker', 5000)).toBe(true);
  });

  it('runs concurrent maintenance sweeps idempotently without double-reconciling', async () => {
    const { usageMonth } = await import('../store/index.js');
    const month = usageMonth();
    await env.store.providerUsage.reserveBudget({
      provider: 'apify',
      estimatedUsd: 0.25,
      monthlyBudgetUsd: 5,
      month,
    });
    const failedJob = await env.store.jobs.enqueue({
      tenantId,
      accountId: `tenant:${tenantId}`,
      lockKey: `tenant:${tenantId}`,
      type: 'leads.discover',
      payload: {
        mode: 'search',
        target: 'race-sweep',
        maxLeads: 20,
        verifiedOnly: false,
        allowCookieFallback: false,
        saveToCrm: false,
        apifyRunId: 'run-race-1',
        discoverReserved: { rows: 20, usd: 0.25, month, reconciled: false },
      },
    });
    await env.db.collection('jobs').doc(failedJob.id).update({ status: 'failed' });

    mockApifyGetRunStatus.mockResolvedValue({ terminal: true, status: 'SUCCEEDED', costUsd: 0.14 });
    const dispatcher = new Dispatcher({
      store: env.store,
      config: env.config,
      log: { ...silentLog, error: () => undefined, debug: () => undefined },
      handlers: defaultHandlers,
      clientFactory: async () => {
        throw new Error('unused');
      },
      leadProviders: chain,
    });

    const [swept1, swept2] = await Promise.all([
      dispatcher.sweepDiscoverReservations(),
      dispatcher.sweepDiscoverReservations(),
    ]);
    expect(swept1 + swept2).toBe(1);
    expect(await dispatcher.sweepDiscoverReservations()).toBe(0);

    const monthly = await env.store.providerUsage.getMonthly('apify', month);
    expect(monthly?.reservedUsd).toBe(0);
    expect(monthly?.spentUsd).toBe(0.14);
  });

  it('keeps discover and scrape quotas consistent across retryable failures, post-release errors, and retries', async () => {
    const acct = await env.store.accounts.create({
      tenantId,
      xUserId: 'retry-x-1',
      screenName: 'retry_sender',
    });
    const tenant = (await env.store.tenants.get(tenantId))!;

    const enqueued = await env.store.jobs.enqueue({
      tenantId,
      accountId: acct.id,
      lockKey: acct.id,
      type: 'leads.discover',
      payload: {
        mode: 'search',
        target: 'founders',
        maxLeads: 25,
        verifiedOnly: false,
        provider: 'x-client',
        allowCookieFallback: false,
        saveToCrm: false,
      },
    });

    const failingClient = fakeClient({
      searchUsers: async () => {
        throw new LeadProviderError('UPSTREAM_ERROR', 'transient x failure', true);
      },
    });

    const attempt1 = (await env.store.jobs.claimById(enqueued.id, 'worker-1', 30_000))!;
    await expect(
      discoverHandler({
        store: env.store,
        config: env.config,
        log: silentLog,
        job: attempt1,
        tenant,
        account: acct,
        client: failingClient,
        firstJobForAccount: true,
        leadProviders: chain,
        savePayloadPatch: (patch) => env.store.jobs.setPayloadPatch(enqueued.id, 'worker-1', patch),
      }),
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });

    // Retryable failure releases scrape reservation once (0) and preserves discover reservation (25).
    expect((await env.store.usage.get(acct.id))?.scrape ?? 0).toBe(0);
    expect((await env.store.usage.get(`tenant:${tenantId}`, 'UTC'))?.discover).toBe(25);

    // Retry the job: even if leads.addMany throws AFTER unused scrape release, scrape is not released twice.
    await env.store.jobs.fail(
      enqueued.id,
      'worker-1',
      { code: 'UPSTREAM_ERROR', message: 'transient x failure' },
      { retryAt: Date.now() - 10 },
    );
    const attempt2 = (await env.store.jobs.claimById(enqueued.id, 'worker-2', 30_000))!;
    const succeedingClient = fakeClient({
      searchUsers: async () => ({
        users: Array.from({ length: 10 }, (_, idx) => ({
          xUserId: String(4000 + idx),
          username: `retry_lead_${idx}`,
          displayName: `Retry Lead ${idx}`,
          followerCount: 10,
          followingCount: 1,
          isVerified: false,
        })),
        hasNextPage: false,
      }),
    });

    const addManySpy = vi.spyOn(env.store.leads, 'addMany').mockRejectedValueOnce(new Error('transient lead write error'));
    await expect(
      discoverHandler({
        store: env.store,
        config: env.config,
        log: silentLog,
        job: attempt2,
        tenant,
        account: acct,
        client: succeedingClient,
        firstJobForAccount: false,
        leadProviders: chain,
        savePayloadPatch: (patch) => env.store.jobs.setPayloadPatch(enqueued.id, 'worker-2', patch),
      }),
    ).rejects.toThrow('transient lead write error');
    addManySpy.mockRestore();

    // Unused 15 scrape & 15 discover were released once; used 10 stay accounted for without double release.
    expect((await env.store.usage.get(acct.id))?.scrape).toBe(10);
    expect((await env.store.usage.get(`tenant:${tenantId}`, 'UTC'))?.discover).toBe(10);
  });

  it('rejects cross-tenant accountId in job payload before acquiring lock or calling clientFactory', async () => {
    const otherAcct = await env.store.accounts.create({
      tenantId: otherTenantId,
      xUserId: 'cross-b-1',
      screenName: 'tenant_b_acct',
    });

    const enqueued = await env.store.jobs.enqueue({
      tenantId,
      accountId: `tenant:${tenantId}`,
      lockKey: `tenant:${tenantId}`,
      type: 'leads.discover',
      payload: {
        mode: 'community',
        target: 'comm-cross-tenant',
        maxLeads: 5,
        verifiedOnly: false,
        allowCookieFallback: true,
        accountId: otherAcct.id,
        saveToCrm: false,
      },
    });

    const acquireSpy = vi.spyOn(env.store.locks, 'acquire');
    const clientFactory = vi.fn(async () => {
      throw new Error('clientFactory must not be called for cross-tenant account');
    });

    const dispatcher = new Dispatcher({
      store: env.store,
      config: env.config,
      log: { ...silentLog, error: () => undefined, debug: () => undefined },
      handlers: defaultHandlers,
      clientFactory,
      leadProviders: chain,
    });

    dispatcher.start();
    try {
      await dispatcher.drain();
      for (let i = 0; i < 40; i += 1) {
        const j = await env.store.jobs.get(tenantId, enqueued.id);
        if (j?.status === 'succeeded' || j?.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      await dispatcher.stop();
    }

    expect(clientFactory).not.toHaveBeenCalled();
    const lockCallsOnB = acquireSpy.mock.calls.filter(([acctId]) => acctId === otherAcct.id);
    expect(lockCallsOnB).toHaveLength(0);
    acquireSpy.mockRestore();

    expect(await env.store.locks.acquire(otherAcct.id, 'probe-b', 5000)).toBe(true);
    const finished = await env.store.jobs.get(tenantId, enqueued.id);
    expect(finished?.status).toBe('failed');
    expect(finished?.error?.code).toBe('NOT_FOUND');
  });

  it('sweeps failed x-client discover job without Apify USD idempotently and marks reconciled', async () => {
    const { usageMonth } = await import('../store/index.js');
    const month = usageMonth();

    // Reserve 20 rows for the job under test + 10 rows for an unrelated active job (30 total).
    await env.store.usage.reserveAmount({
      tenantId,
      accountId: `tenant:${tenantId}`,
      kind: 'discover',
      amount: 30,
      limit: 500,
      timeZone: 'UTC',
    });

    const job = await env.store.jobs.enqueue({
      tenantId,
      accountId: `tenant:${tenantId}`,
      lockKey: `tenant:${tenantId}`,
      type: 'leads.discover',
      payload: {
        mode: 'search',
        target: 'x-client-sweep',
        maxLeads: 20,
        verifiedOnly: false,
        provider: 'x-client',
        allowCookieFallback: false,
        saveToCrm: false,
        discoverReserved: { rows: 20, usd: 0, month, reconciled: false },
      },
    });
    const claimed = await env.store.jobs.claimById(job.id, 'worker-x', 30_000);
    expect(claimed).not.toBeNull();
    await env.store.jobs.fail(job.id, 'worker-x', { code: 'UPSTREAM_ERROR', message: 'failed x-client run' });

    const dispatcher = new Dispatcher({
      store: env.store,
      config: env.config,
      log: { ...silentLog, error: () => undefined, debug: () => undefined },
      handlers: defaultHandlers,
      clientFactory: async () => {
        throw new Error('unused');
      },
      leadProviders: chain,
    });

    expect(await dispatcher.sweepDiscoverReservations()).toBe(1);
    expect(await dispatcher.sweepDiscoverReservations()).toBe(0);

    expect((await env.store.usage.get(`tenant:${tenantId}`, 'UTC'))?.discover).toBe(10);
    const updated = await env.store.jobs.get(tenantId, job.id);
    expect((updated?.payload.discoverReserved as { reconciled?: boolean })?.reconciled).toBe(true);
  });

  it('does not double-release discover rows or USD when reconcileAtomically returns false on success path', async () => {
    const { usageMonth } = await import('../store/index.js');
    const month = usageMonth();
    const tenant = (await env.store.tenants.get(tenantId))!;

    // Baseline quota + Apify USD representing another active job (10 rows, $0.02).
    await env.store.usage.reserveAmount({
      tenantId,
      accountId: `tenant:${tenantId}`,
      kind: 'discover',
      amount: 10,
      limit: 500,
      timeZone: 'UTC',
    });
    await env.store.providerUsage.reserveBudget({
      provider: 'apify',
      estimatedUsd: 0.02,
      monthlyBudgetUsd: 5,
      month,
    });

    const job = await env.store.jobs.enqueue({
      tenantId,
      accountId: `tenant:${tenantId}`,
      lockKey: `tenant:${tenantId}`,
      type: 'leads.discover',
      payload: {
        mode: 'search',
        target: 'reconcile-false',
        maxLeads: 20,
        verifiedOnly: false,
        allowCookieFallback: false,
        saveToCrm: false,
      },
    });
    const claimed = (await env.store.jobs.claimById(job.id, 'worker-slow', 30_000))!;

    const dispatcher = new Dispatcher({
      store: env.store,
      config: env.config,
      log: { ...silentLog, error: () => undefined, debug: () => undefined },
      handlers: defaultHandlers,
      clientFactory: async () => {
        throw new Error('unused');
      },
      leadProviders: chain,
    });

    // While worker-slow awaits Apify, fail the job and let the sweeper reconcile it first.
    mockApifyGetRunStatus.mockResolvedValue({ terminal: true, status: 'ABORTED', costUsd: 0 });
    mockApifyDiscover.mockImplementationOnce(async () => {
      await env.store.jobs.fail(job.id, 'worker-slow', { code: 'LEASE_LOST', message: 'sweeper took over' });
      expect(await dispatcher.sweepDiscoverReservations()).toBe(1);
      return {
        provider: 'apify',
        leads: [
          { xUserId: '5555', username: 'late_lead', displayName: 'Late', followerCount: 10, followingCount: 2, isVerified: false },
        ],
        unresolved: [],
        nextCursor: null,
        estimatedCostUsd: 0.01,
        externalRunId: 'run-late-1',
      };
    });

    const out = await discoverHandler({
      store: env.store,
      config: env.config,
      log: silentLog,
      job: claimed,
      tenant,
      account: {
        id: claimed.accountId,
        tenantId,
        xUserId: '',
        screenName: '',
        displayName: '',
        status: 'active',
        dmPerDay: null,
        followPerDay: null,
        country: null,
        timezone: null,
        sendWindow: null,
        createdAt: tenant.createdAt,
        updatedAt: tenant.updatedAt,
        lastVerifiedAt: null,
        lastError: null,
      },
      client: fakeClient({}),
      firstJobForAccount: true,
      leadProviders: chain,
      savePayloadPatch: (patch) => env.store.jobs.setPayloadPatch(job.id, 'worker-slow', patch),
    });

    expect(out.kind).toBe('done');
    expect((await env.store.usage.get(`tenant:${tenantId}`, 'UTC'))?.discover).toBe(10);
    const monthly = await env.store.providerUsage.getMonthly('apify', month);
    expect(monthly?.reservedUsd).toBe(0.02);
    expect(monthly?.spentUsd).toBe(0);
  });
});
