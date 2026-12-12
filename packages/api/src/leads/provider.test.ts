import { describe, expect, it, vi } from 'vitest';
import { fakeClient } from '../test-support.js';
import {
  ApifyScweetLeadProvider,
  DefiniteLeadProvider,
  LeadProviderChain,
  LeadProviderError,
  normalizeApifyLeadItem,
  XClientLeadProvider,
  type LeadProvider,
} from './index.js';

describe('normalizeApifyLeadItem', () => {
  it('normalizes resolved numeric IDs and isolates unresolved usernames', () => {
    const resolved = normalizeApifyLeadItem({
      rest_id: '987654',
      screen_name: '@Founder',
      name: 'Ada',
      description: 'Building SaaS',
      followers_count: '1200',
      friends_count: 300,
      is_blue_verified: true,
    });
    expect(resolved).toEqual({
      resolved: true,
      lead: {
        xUserId: '987654',
        username: 'Founder',
        displayName: 'Ada',
        bio: 'Building SaaS',
        followerCount: 1200,
        followingCount: 300,
        isVerified: true,
      },
    });

    const unresolved = normalizeApifyLeadItem({
      id: 'not-numeric-id',
      username: 'nonid_user',
      name: 'No ID',
      followers: 42,
    });
    expect(unresolved).toEqual({
      resolved: false,
      lead: {
        username: 'nonid_user',
        displayName: 'No ID',
        bio: null,
        location: null,
        followerCount: 42,
        followingCount: 0,
        isVerified: false,
        canDm: null,
        profileImageUrl: null,
      },
    });

    // Search mode never falls back to bare tweet `raw.id`, even when numeric.
    const tweetRowNoAuthor = normalizeApifyLeadItem(
      { id: '18888888888888', username: 'tweet_author', text: 'hello world' },
      'search',
    );
    expect(tweetRowNoAuthor?.resolved).toBe(false);

    const tweetRowWithAuthor = normalizeApifyLeadItem(
      {
        id: '18888888888888',
        text: 'hello world',
        author: { id: '445566', userName: 'founder_handle', name: 'Founder' },
      },
      'search',
    );
    expect(tweetRowWithAuthor).toMatchObject({
      resolved: true,
      lead: { xUserId: '445566', username: 'founder_handle', displayName: 'Founder' },
    });
  });
});

describe('ApifyScweetLeadProvider', () => {
  it('starts run, persists runId immediately, polls, and normalizes items', async () => {
    const calls: { url: string; body?: string }[] = [];
    const onRunStarted = vi.fn(async () => undefined);
    const provider = new ApifyScweetLeadProvider({
      token: 'apify-token',
      estimatedCostPer1kUsd: 2.0,
      pollIntervalMs: 1,
      fetchImpl: (async (url, init) => {
        const u = String(url);
        calls.push({ url: u, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
        if (u.includes('/acts/altimis~scweet/runs')) {
          return new Response(JSON.stringify({ data: { id: 'run-1', status: 'RUNNING' } }), { status: 201 });
        }
        if (u.includes('/actor-runs/run-1')) {
          return new Response(
            JSON.stringify({
              data: { id: 'run-1', status: 'SUCCEEDED', defaultDatasetId: 'ds-1', usageTotalUsd: 0.12 },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify([
            { user_id: '111', username: 'alice', name: 'Alice', followers_count: 10 },
            { id: '9999999', username: 'tweet_only_id', name: 'Tweet Only' },
          ]),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    const result = await provider.discover({
      mode: 'search',
      target: 'saas',
      maxLeads: 50,
      onRunStarted,
    });

    expect(onRunStarted).toHaveBeenCalledWith('apify', 'run-1');
    expect(calls[0]?.url).toContain('maxTotalChargeUsd=');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      scrape: 'tweets',
      search_terms: ['saas'],
      max_items: 100,
    });
    expect(result.leads).toHaveLength(1);
    expect(result.leads[0]?.xUserId).toBe('111');
    expect(result.unresolved).toHaveLength(1);
    expect(result.unresolved[0]?.username).toBe('tweet_only_id');
    expect(result.estimatedCostUsd).toBe(0.12);
    expect(result.externalRunId).toBe('run-1');
  });

  it('resumes an existing runId without starting a duplicate paid run', async () => {
    const calls: string[] = [];
    const provider = new ApifyScweetLeadProvider({
      token: 'apify-token',
      pollIntervalMs: 1,
      fetchImpl: (async (url) => {
        const u = String(url);
        calls.push(u);
        if (u.includes('/actor-runs/run-existing')) {
          return new Response(
            JSON.stringify({ data: { id: 'run-existing', status: 'SUCCEEDED', defaultDatasetId: 'ds-2' } }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify([{ user_id: '222', username: 'bob', name: 'Bob' }]), { status: 200 });
      }) as typeof fetch,
    });

    const res = await provider.discover({
      mode: 'followers',
      target: 'someone',
      maxLeads: 10,
      resumeRunId: 'run-existing',
    });

    expect(calls.some((c) => c.includes('/acts/'))).toBe(false);
    expect(res.leads[0]?.xUserId).toBe('222');
  });

  it('includes Apify statusMessage when a run fails', async () => {
    const provider = new ApifyScweetLeadProvider({
      token: 'apify-token',
      pollIntervalMs: 1,
      fetchImpl: (async (url) => {
        const u = String(url);
        if (u.includes('/acts/altimis~scweet/runs')) {
          return new Response(JSON.stringify({ data: { id: 'run-fail', status: 'RUNNING' } }), { status: 201 });
        }
        return new Response(
          JSON.stringify({
            data: {
              id: 'run-fail',
              status: 'FAILED',
              statusMessage: 'Monthly usage hard limit exceeded',
            },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });

    await expect(provider.discover({ mode: 'search', target: 'saas', maxLeads: 10 })).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: 'Apify run run-fail ended with status FAILED: Monthly usage hard limit exceeded',
    });
  });

  it('includes Apify response error details on 4xx/5xx HTTP errors', async () => {
    const provider = new ApifyScweetLeadProvider({
      token: 'apify-token',
      pollIntervalMs: 1,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { message: 'Input validation failed: max_items must be >= 100' } }), {
          status: 400,
        })) as typeof fetch,
    });

    await expect(provider.discover({ mode: 'search', target: 'saas', maxLeads: 10 })).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: 'Apify responded with status 400: Input validation failed: max_items must be >= 100',
    });
  });
});

describe('DefiniteLeadProvider and LeadProviderChain', () => {
  it('keeps Definite stubbed as unconfigured and never falls back to cookies silently', async () => {
    const definite = new DefiniteLeadProvider({ apiUrl: 'https://definite.internal', apiKey: 'k' });
    expect(definite.isConfigured()).toBe(false);

    const chain = new LeadProviderChain([definite, new XClientLeadProvider()]);
    await expect(
      chain.discover({
        mode: 'search',
        target: 'founders',
        maxLeads: 10,
        client: fakeClient({}),
      }),
    ).rejects.toMatchObject({ code: 'NO_COOKIELESS_PROVIDER' });
  });

  it('falls back only on failure (not low results), opens circuit breaker, and enforces opt-in for x-client', async () => {
    let nowMs = 1_000_000;
    const failingApify: LeadProvider = {
      name: 'apify',
      isConfigured: () => true,
      capabilities: () => ({
        modes: ['search', 'followers', 'following'],
        verifiedOnly: false,
        maxPerRun: 5000,
        requiresCookies: false,
      }),
      discover: vi.fn(async () => {
        throw new LeadProviderError('UPSTREAM_ERROR', '502 bad gateway', true);
      }),
    };

    const chain = new LeadProviderChain([failingApify, new XClientLeadProvider()], {
      failureThreshold: 2,
      cooldownMs: 60_000,
      now: () => nowMs,
    });

    // Rejects unsupported mode even before attempting run.
    await expect(
      chain.discover({ mode: 'community', target: '123', maxLeads: 10 }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_MODE' });

    // 1st failure (retried once -> 2 calls -> still 1 recorded chain failure)
    // Propagates retryable UPSTREAM_ERROR on default path so job-level resume runs.
    await expect(
      chain.discover({ mode: 'search', target: 'saas', maxLeads: 10 }),
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });
    expect(chain.breakerStatus('apify').open).toBe(false);

    // 2nd failure trips the circuit breaker open.
    await expect(
      chain.discover({ mode: 'search', target: 'saas', maxLeads: 10 }),
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', retryable: true });
    expect(chain.breakerStatus('apify').open).toBe(true);

    // Chain retry resumes `startedRunId` from `onRunStarted` without starting a duplicate paid run.
    const seenResumeIds: (string | undefined)[] = [];
    const flakyApify: LeadProvider = {
      name: 'apify',
      isConfigured: () => true,
      capabilities: () => ({
        modes: ['search', 'followers', 'following'],
        verifiedOnly: false,
        maxPerRun: 5000,
        requiresCookies: false,
      }),
      discover: vi.fn<LeadProvider['discover']>(async (req) => {
        seenResumeIds.push(req.resumeRunId);
        if (!req.resumeRunId) {
          await req.onRunStarted?.('apify', 'run-started-once');
          throw new LeadProviderError('TIMEOUT', 'poll timed out', true);
        }
        return {
          provider: 'apify',
          leads: [{ xUserId: '888', username: 'resumed_in_chain', displayName: 'Resumed', followerCount: 1, followingCount: 0, isVerified: false }],
          unresolved: [],
          nextCursor: null,
          estimatedCostUsd: 0.05,
          externalRunId: req.resumeRunId,
        };
      }),
    };
    const resumeChain = new LeadProviderChain([flakyApify]);
    const chainResumed = await resumeChain.discover({ mode: 'search', target: 'saas', maxLeads: 10 });
    expect(seenResumeIds).toEqual([undefined, 'run-started-once']);
    expect(chainResumed.leads[0]?.xUserId).toBe('888');

    // With explicit allowCookieFallback + client, x-client succeeds even when circuit is open.
    const searchUsers = vi.fn(async () => ({
      users: [{ xUserId: '555', username: 'optin', displayName: 'Opt In', followerCount: 1, followingCount: 1, isVerified: false }],
      hasNextPage: false,
    }));
    const optInRes = await chain.discover({
      mode: 'search',
      target: 'saas',
      maxLeads: 10,
      allowCookieFallback: true,
      client: fakeClient({ searchUsers }),
    });
    expect(optInRes.provider).toBe('x-client');
    expect(optInRes.leads[0]?.xUserId).toBe('555');

    // Circuit recovers after cooldown.
    nowMs += 61_000;
    expect(chain.breakerStatus('apify').open).toBe(false);
  });
});
