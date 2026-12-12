/**
 * Runs against the Firestore emulator. Skipped when FIRESTORE_EMULATOR_HOST
 * is not set; `npm run test:emulator` starts the emulator and sets it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { createTestEnv, EMULATOR_HOST, type TestEnv } from '../test-support.js';
import { StoreError, type Store } from './index.js';

describe.skipIf(!EMULATOR_HOST)('store (emulator)', () => {
  let env: TestEnv;
  let db: Firestore;
  let store: Store;

  beforeAll(() => {
    env = createTestEnv();
    db = env.db;
    store = env.store;
  });

  beforeEach(async () => {
    await env.clear();
  });

  afterAll(async () => {
    await env.close();
  });

  describe('tenants and api keys', () => {
    it('creates a tenant with plan defaults and verifies a key once', async () => {
      const tenant = await store.tenants.create({ name: 'Acme', plan: 'pro' });
      expect(tenant.limits.accounts).toBe(10);

      const { key, record } = await store.apiKeys.create({ tenantId: tenant.id, label: 'ci' });
      expect(key.startsWith('xeno_live_')).toBe(true);
      expect(record.prefix).toBe(key.slice(0, 16));

      const verified = await store.apiKeys.verify(key);
      expect(verified).toEqual({ keyId: record.id, tenantId: tenant.id, scopes: record.scopes });
      expect(await store.apiKeys.verify('xeno_live_nope')).toBeNull();
      expect(await store.apiKeys.verify('garbage')).toBeNull();
    });

    it('revokes only keys the tenant owns', async () => {
      const a = await store.tenants.create({ name: 'A' });
      const b = await store.tenants.create({ name: 'B' });
      const { key, record } = await store.apiKeys.create({ tenantId: a.id });
      await expect(store.apiKeys.revoke(b.id, record.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await store.apiKeys.revoke(a.id, record.id);
      expect(await store.apiKeys.verify(key)).toBeNull();
    });
  });

  describe('accounts and sessions', () => {
    it('enforces the account limit and uniqueness per tenant, and scopes reads', async () => {
      const tenant = await store.tenants.create({ name: 'T', plan: 'starter', limits: { accounts: 1 } });
      const other = await store.tenants.create({ name: 'O' });
      const acct = await store.accounts.create({ tenantId: tenant.id, xUserId: '1', screenName: 'one' });

      await expect(
        store.accounts.create({ tenantId: tenant.id, xUserId: '1', screenName: 'one' }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(
        store.accounts.create({ tenantId: tenant.id, xUserId: '2', screenName: 'two' }),
      ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });

      expect(await store.accounts.get(tenant.id, acct.id)).toMatchObject({ screenName: 'one' });
      expect(await store.accounts.get(other.id, acct.id)).toBeNull();
    });

    it('stores cookies encrypted and round-trips them', async () => {
      const tenant = await store.tenants.create({ name: 'T' });
      const acct = await store.accounts.create({ tenantId: tenant.id, xUserId: '1', screenName: 'one' });
      await store.sessions.save({
        tenantId: tenant.id,
        accountId: acct.id,
        cookies: { authToken: 'A', ct0: 'C', twid: 'u%3D1' },
      });
      const raw = (await db.collection('sessions').doc(acct.id).get()).data();
      expect(JSON.stringify(raw)).not.toContain('"A"');
      expect(raw?.cookiesEnc).toMatch(/^v1\./);
      expect(await store.sessions.load(acct.id)).toEqual({ authToken: 'A', ct0: 'C', twid: 'u%3D1' });

      await store.sessions.save({ tenantId: tenant.id, accountId: acct.id, cookies: { authToken: 'A', ct0: 'C2' } });
      expect(await store.sessions.load(acct.id)).toEqual({ authToken: 'A', ct0: 'C2' });
      expect((await db.collection('sessions').doc(acct.id).get()).data()?.rotations).toBe(1);

      // The full cookie jar round-trips too, encrypted.
      const jar = [
        { name: 'guest_id', value: 'v1%3A9' },
        { name: 'kdt', value: 'zzz' },
      ];
      await store.sessions.save({ tenantId: tenant.id, accountId: acct.id, cookies: { authToken: 'A', ct0: 'C', twid: 'u%3D1', jar } });
      const withJar = (await db.collection('sessions').doc(acct.id).get()).data();
      expect(JSON.stringify(withJar)).not.toContain('guest_id');
      expect(await store.sessions.load(acct.id)).toEqual({ authToken: 'A', ct0: 'C', twid: 'u%3D1', jar });

      await store.accounts.delete(tenant.id, acct.id);
      expect(await store.sessions.load(acct.id)).toBeNull();
      expect(await store.accounts.getUnscoped(acct.id)).toBeNull();
    });
  });

  describe('jobs', () => {
    it('claims by priority then age, and exactly one racer wins a job', async () => {
      const low = await store.jobs.enqueue({ tenantId: 't', accountId: 'a', type: 'dm.send', payload: {}, priority: 0 });
      const high = await store.jobs.enqueue({ tenantId: 't', accountId: 'a', type: 'dm.send', payload: {}, priority: 100 });
      await store.jobs.enqueue({
        tenantId: 't',
        accountId: 'a',
        type: 'dm.send',
        payload: {},
        priority: 200,
        availableAt: Date.now() + 60_000,
      });

      const results = await Promise.all([
        store.jobs.claimNext({ owner: 'm1', leaseMs: 10_000 }),
        store.jobs.claimNext({ owner: 'm2', leaseMs: 10_000 }),
      ]);
      const ids = results.map((r) => r?.id).sort();
      expect(ids).toEqual([high.id, low.id].sort());
      expect(new Set(results.map((r) => r?.leaseOwner)).size).toBe(2);
      expect(await store.jobs.claimNext({ owner: 'm3', leaseMs: 10_000 })).toBeNull();
    });

    it('rejects completion by a non-owner and honours retry with backoff', async () => {
      const job = await store.jobs.enqueue({ tenantId: 't', accountId: 'a', type: 'follow', payload: {}, maxAttempts: 2 });
      const claimed = await store.jobs.claimById(job.id, 'm1', 5_000);
      expect(claimed?.attempts).toBe(1);

      await expect(store.jobs.complete(job.id, 'm2', {})).rejects.toMatchObject({ code: 'INVALID_STATE' });

      const status = await store.jobs.fail(job.id, 'm1', { code: 'X_RATE_LIMITED', message: 'x' }, { retryAt: Date.now() - 1 });
      expect(status).toBe('pending');
      const again = await store.jobs.claimById(job.id, 'm1', 5_000);
      expect(again?.attempts).toBe(2);
      const final = await store.jobs.fail(job.id, 'm1', { code: 'X_RATE_LIMITED', message: 'x' }, { retryAt: Date.now() - 1 });
      expect(final).toBe('failed');
      expect((await store.jobs.getUnscoped(job.id))?.expiresAt).not.toBeNull();
    });

    it('requeues jobs whose lease expired and fails those out of attempts', async () => {
      const a = await store.jobs.enqueue({ tenantId: 't', accountId: 'a', type: 'dm.send', payload: {}, maxAttempts: 3 });
      const b = await store.jobs.enqueue({ tenantId: 't', accountId: 'a', type: 'dm.send', payload: {}, maxAttempts: 1 });
      await store.jobs.claimById(a.id, 'dead', 1);
      await store.jobs.claimById(b.id, 'dead', 1);
      await new Promise((r) => setTimeout(r, 20));

      expect(await store.jobs.requeueExpired()).toEqual({ requeued: 1, failed: 1 });
      expect((await store.jobs.getUnscoped(a.id))?.status).toBe('pending');
      expect((await store.jobs.getUnscoped(b.id))?.status).toBe('failed');
    });

    it('purges finished jobs once their expiry has passed', async () => {
      const done = await store.jobs.enqueue({ tenantId: 't', accountId: 'a', type: 'dm.send', payload: {} });
      await store.jobs.claimById(done.id, 'm1', 5_000);
      await store.jobs.complete(done.id, 'm1', { ok: true });
      const open = await store.jobs.enqueue({ tenantId: 't', accountId: 'a', type: 'dm.send', payload: {} });

      expect(await store.jobs.purgeFinished()).toBe(0);
      await db.collection('jobs').doc(done.id).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1) });
      expect(await store.jobs.purgeFinished()).toBe(1);
      expect(await store.jobs.getUnscoped(done.id)).toBeNull();
      expect(await store.jobs.getUnscoped(open.id)).not.toBeNull();
    });

    it('scopes reads and cancellation by tenant', async () => {
      const job = await store.jobs.enqueue({ tenantId: 't1', accountId: 'a', type: 'dm.send', payload: {} });
      expect(await store.jobs.get('t2', job.id)).toBeNull();
      await expect(store.jobs.cancel('t2', job.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await store.jobs.cancel('t1', job.id);
      expect((await store.jobs.get('t1', job.id))?.error?.code).toBe('CANCELLED');
    });

    it('notifies a watcher when pending work appears', async () => {
      const seen: number[] = [];
      const waitFor = (predicate: () => boolean, ms = 8_000) =>
        new Promise<void>((resolve, reject) => {
          const deadline = Date.now() + ms;
          const tick = () => {
            if (predicate()) return resolve();
            if (Date.now() > deadline) return reject(new Error(`watcher timed out; seen=${JSON.stringify(seen)}`));
            setTimeout(tick, 25);
          };
          tick();
        });

      const stop = store.jobs.watchPending({ accountId: 'w' }, (jobs) => seen.push(jobs.length));
      try {
        await waitFor(() => seen.length > 0);
        expect(seen[0]).toBe(0);
        await store.jobs.enqueue({ tenantId: 't', accountId: 'w', type: 'dm.send', payload: {} });
        await waitFor(() => seen[seen.length - 1] === 1);
      } finally {
        stop();
      }
    });
  });

  describe('locks and usage', () => {
    it('grants an account lock to one owner until it lapses', async () => {
      // Emulator transactions take hundreds of ms each; keep the held lock
      // well clear of that so only the explicit lapse below can expire it.
      expect(await store.locks.acquire('acct', 'm1', 10_000)).toBe(true);
      expect(await store.locks.acquire('acct', 'm2', 10_000)).toBe(false);
      expect(await store.locks.renew('acct', 'm1', 10_000)).toBe(true);
      expect(await store.locks.owner('acct')).toBe('m1');
      await store.locks.release('acct', 'm2');
      expect(await store.locks.owner('acct')).toBe('m1');
      await store.locks.release('acct', 'm1');
      expect(await store.locks.owner('acct')).toBeNull();

      await store.locks.acquire('acct', 'm1', 1);
      await new Promise((r) => setTimeout(r, 10));
      expect(await store.locks.acquire('acct', 'm2', 200)).toBe(true);
    });

    it('reserves quota atomically and stops at the limit', async () => {
      const args = { tenantId: 't', accountId: 'q', kind: 'dm' as const, limit: 2 };
      const results = await Promise.all([store.usage.reserve(args), store.usage.reserve(args), store.usage.reserve(args)]);
      expect(results.filter((r) => r !== null).length).toBe(2);
      expect(results.filter((r) => r === null).length).toBe(1);
      expect((await store.usage.get('q'))?.dm).toBe(2);

      // A released slot can be taken again, and release never goes below zero.
      await store.usage.release({ tenantId: 't', accountId: 'q', kind: 'dm' });
      expect((await store.usage.get('q'))?.dm).toBe(1);
      expect(await store.usage.reserve(args)).toBe(2);
      await store.usage.release({ tenantId: 't', accountId: 'nobody', kind: 'dm' });
      expect(await store.usage.get('nobody')).toBeNull();
      await store.usage.increment({ tenantId: 't', accountId: 'q', kind: 'lookup', by: 3 });
      const doc = await store.usage.get('q');
      // "Today" follows the account's zone: a Sydney reservation lands on Sydney's date, invisible to a UTC read
      // whenever the two calendars disagree, and never shares a document with the UTC day.
      await store.usage.reserve({ tenantId: 't', accountId: 'syd', kind: 'dm', limit: 5, timeZone: 'Australia/Sydney' });
      expect((await store.usage.get('syd', 'Australia/Sydney'))?.dm).toBe(1);
      const sydDay = (await store.usage.get('syd', 'Australia/Sydney'))?.day;
      const utcDay = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const sydExpected = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(new Date()).replace(/-/g, '');
      expect(sydDay).toBe(sydExpected);
      if (sydExpected !== utcDay) expect(await store.usage.get('syd')).toBeNull();
      expect(doc?.lookup).toBe(3);
      expect(doc?.dm).toBe(2);
    }, 30_000);
  });

  describe('proxies', () => {
    it('assigns the least-loaded healthy proxy stickily and encrypts credentials', async () => {
      await store.proxies.upsertPool([
        { provider: 'static', address: '10.0.0.1', port: 8000, username: 'u', password: 'p' },
        { provider: 'static', address: '10.0.0.2', port: 8000 },
      ]);
      const raw = await db.collection('proxies').get();
      expect(raw.docs.some((d) => JSON.stringify(d.data()).includes('"p"'))).toBe(false);

      const first = await store.proxies.assign('t', 'acct1');
      const second = await store.proxies.assign('t', 'acct2');
      expect(first.proxyId).not.toBe(second.proxyId);
      expect(await store.proxies.assign('t', 'acct1')).toEqual(first);
      const urls = [first.url, second.url].sort();
      expect(urls).toEqual(['http://10.0.0.2:8000', 'http://u:p@10.0.0.1:8000']);

      // Default cap is one account per proxy: a third account finds no room,
      // and acct1 cannot move onto acct2's proxy when its own goes unhealthy.
      await expect(store.proxies.assign('t', 'acct3')).rejects.toMatchObject({
        code: 'NO_PROXY',
        message: expect.stringContaining('PROXY_MAX_ACCOUNTS'),
      });
      await store.proxies.markHealth(first.proxyId, false);
      await expect(store.proxies.assign('t', 'acct1')).rejects.toMatchObject({ code: 'NO_PROXY' });
      expect((await store.proxies.get(second.proxyId))?.assignedCount).toBe(1);
    });

    it('prefers a proxy in the requested country in list mode', async () => {
      await store.proxies.upsertPool([
        { provider: 'static', address: '10.0.0.1', port: 8000, country: 'US' },
        { provider: 'static', address: '10.0.0.2', port: 8000, country: 'AU' },
      ]);
      expect((await store.proxies.assign('t', 'aussie', { country: 'au' })).url).toBe('http://10.0.0.2:8000');
      expect((await store.proxies.pickAvailable({ country: 'US' }))?.url).toBe('http://10.0.0.1:8000');
      // No proxy in the country: any proxy with room will do.
      expect((await store.proxies.assign('t', 'brit', { country: 'GB' })).url).toBe('http://10.0.0.1:8000');
    });

    it('in residential mode gives every account its own sticky session in its country', async () => {
      const gw = { provider: 'webshare' as const, host: 'p.example', port: 80, username: 'gwuser', password: 'gw pass' };
      store.proxies.setGateway(gw);
      try {
        const a = await store.proxies.assign('t', 'acct1', { country: 'AU' });
        expect(a.proxyId).toMatch(/^gw:AU:\d+$/);
        expect(a.url).toMatch(/^http:\/\/gwuser-au-\d+:gw%20pass@p\.example:80$/);
        // Sticky: the same call returns the same session.
        expect(await store.proxies.assign('t', 'acct1', { country: 'au' })).toEqual(a);
        // Another account never shares a session.
        const b = await store.proxies.assign('t', 'acct2', { country: 'AU' });
        expect(b.proxyId).not.toBe(a.proxyId);
        // No country: any exit.
        const c = await store.proxies.assign('t', 'acct3');
        expect(c.proxyId).toMatch(/^gw:-:\d+$/);
        expect(c.url).toMatch(/^http:\/\/gwuser-\d+:/);

        // A country change rotates the session into the new country.
        const moved = await store.proxies.assign('t', 'acct1', { country: 'US' });
        expect(moved.proxyId).toMatch(/^gw:US:\d+$/);
        expect(moved.proxyId).not.toBe(a.proxyId);

        // Marking a session unhealthy drops it; the next assign mints a new one.
        await store.proxies.markHealth(moved.proxyId, false);
        const fresh = await store.proxies.assign('t', 'acct1', { country: 'US' });
        expect(fresh.proxyId).not.toBe(moved.proxyId);

        // Session keys resolve back to their URL, and the bootstrap pool is one rotating endpoint.
        expect(await store.proxies.resolve(fresh.proxyId)).toEqual(fresh);
        expect(await store.proxies.usableUrls()).toEqual(['http://gwuser-rotate:gw%20pass@p.example:80']);

        // Pinning a minted session (the login path) keeps exactly that session.
        const picked = await store.proxies.pickAvailable({ country: 'GB' });
        expect(picked?.proxyId).toMatch(/^gw:GB:\d+$/);
        expect(await store.proxies.assignSpecific('t', 'acct4', picked!.proxyId, { country: 'GB' })).toEqual(picked);
        expect(await store.proxies.assign('t', 'acct4', { country: 'GB' })).toEqual(picked);

        // Release is clean and touches no list-mode counters.
        await store.proxies.release('acct4');
        expect((await db.collection('proxyAssignments').doc('acct4').get()).exists).toBe(false);
        expect(await store.proxies.list()).toEqual([]);
      } finally {
        store.proxies.setGateway(null);
      }
    });

    it('shares proxies only up to the configured cap', async () => {
      const { ProxyRepo } = await import('./proxies.js');
      const shared = new ProxyRepo(db, env.cipher, { maxAccountsPerProxy: 2 });
      await shared.upsertPool([{ provider: 'static', address: '10.0.0.1', port: 8000 }]);

      const a = await shared.assign('t', 'a1');
      const b = await shared.assign('t', 'a2');
      expect(a.proxyId).toBe(b.proxyId);
      expect((await shared.get(a.proxyId))?.assignedCount).toBe(2);
      await expect(shared.assign('t', 'a3')).rejects.toMatchObject({ code: 'NO_PROXY' });

      // Releasing one account frees the slot.
      await shared.release('a2');
      expect((await shared.assign('t', 'a3')).proxyId).toBe(a.proxyId);
    });

    it('throws NO_PROXY when the pool is exhausted and drops missing proxies on reconcile', async () => {
      await expect(store.proxies.assign('t', 'x')).rejects.toBeInstanceOf(StoreError);
      await store.proxies.upsertPool([{ provider: 'static', address: '10.0.0.9', port: 1 }]);
      expect((await store.proxies.usableUrls()).length).toBe(1);
      await store.proxies.upsertPool([]);
      expect((await store.proxies.usableUrls()).length).toBe(0);
    });
  });

  describe('pending logins', () => {
    const state = {
      version: 1 as const,
      flowToken: 'ft',
      guestToken: 'gt',
      jar: { att: 'a' },
      username: 'u',
      password: 'pw',
      email: null,
      proxyUrl: null,
      userAgent: 'ua',
      bearerToken: 'b',
      pending: 'two_factor' as const,
      startedAt: 0,
    };

    it('stores state encrypted, scopes by tenant, counts continues and purges expired', async () => {
      const login = await store.logins.create({ tenantId: 't1', username: 'u', proxyId: null, challenge: 'two_factor', prompt: 'code', state });
      const raw = (await db.collection('logins').doc(login.id).get()).data();
      expect(JSON.stringify(raw)).not.toContain('"pw"');

      await expect(store.logins.take('t2', login.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const taken = await store.logins.take('t1', login.id);
      expect(taken.state).toEqual(state);
      expect(taken.doc.continues).toBe(1);

      await store.logins.advance(login.id, { challenge: 'email_code', prompt: 'email', state: { ...state, pending: 'email_code' } });
      expect((await store.logins.take('t1', login.id)).state.pending).toBe('email_code');

      await db.collection('logins').doc(login.id).update({ expiresAt: Date.now() - 1 });
      await expect(store.logins.take('t1', login.id)).rejects.toMatchObject({ code: 'INVALID_STATE' });

      const stale = await store.logins.create({ tenantId: 't1', username: 'u', proxyId: null, challenge: 'two_factor', prompt: 'p', state });
      await db.collection('logins').doc(stale.id).update({ expiresAt: Date.now() - 1 });
      expect(await store.logins.purgeExpired()).toBe(1);
    });

    it('stops after the continue budget', async () => {
      const login = await store.logins.create({ tenantId: 't1', username: 'u', proxyId: null, challenge: 'two_factor', prompt: 'p', state });
      for (let i = 0; i < 5; i++) await store.logins.take('t1', login.id);
      await expect(store.logins.take('t1', login.id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    });
  });

  describe('oauth tokens and state', () => {
    const tokens = { accessToken: 'AT', refreshToken: 'RT', expiresAt: Date.now() + 7200_000, scope: 'tweet.write' };

    it('stores tokens encrypted and round-trips them', async () => {
      await store.oauth.saveTokens({ tenantId: 't1', accountId: 'acc', xUserId: '99', tokens });
      const raw = (await db.collection('oauthTokens').doc('acc').get()).data();
      expect(JSON.stringify(raw)).not.toContain('"AT"');
      expect(await store.oauth.hasTokens('acc')).toBe(true);
      expect(await store.oauth.loadTokens('acc')).toEqual(tokens);
      await store.oauth.deleteTokens('acc');
      expect(await store.oauth.loadTokens('acc')).toBeNull();
    });

    it('consumes a PKCE state exactly once, hides the verifier, and rejects an expired one', async () => {
      await store.oauth.createState({ state: 's1', tenantId: 't1', codeVerifier: 'VER', accountId: 'acc' });
      const raw = (await db.collection('oauthStates').doc('s1').get()).data();
      expect(JSON.stringify(raw)).not.toContain('VER');
      const taken = await store.oauth.takeState('s1');
      expect(taken).toEqual({ tenantId: 't1', codeVerifier: 'VER', accountId: 'acc' });
      expect(await store.oauth.takeState('s1')).toBeNull(); // gone after one use

      await store.oauth.createState({ state: 's2', tenantId: 't1', codeVerifier: 'V2', accountId: null });
      await db.collection('oauthStates').doc('s2').update({ expiresAt: Date.now() - 1 });
      expect(await store.oauth.takeState('s2')).toBeNull();
      await store.oauth.createState({ state: 's3', tenantId: 't1', codeVerifier: 'V3', accountId: null });
      await db.collection('oauthStates').doc('s3').update({ expiresAt: Date.now() - 1 });
      expect(await store.oauth.purgeExpiredStates()).toBe(1);
    });
  });
});
