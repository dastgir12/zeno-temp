import type { XClient } from '@xeno/x-client';
import type { Config } from '../config.js';
import { resolveAccountInboxMode } from '../inbox/sync.js';
import type { LeadProviderChain } from '../leads/index.js';
import { StoreError, usageMonth, type Store } from '../store/index.js';
import {
  DISCOVER_JOB_TYPES,
  OFFICIAL_API_JOB_TYPES,
  type AccountDoc,
  type JobDoc,
  type JobType,
  type WithId,
} from '../store/types.js';
import type { HandlerLogger, JobHandler } from './handlers.js';
import { planRetry } from './retry.js';

/**
 * A client that throws if used. Official-API jobs (tweet posting) authenticate
 * with an OAuth token from the store, not a cookie session, so no XClient is
 * built for them; this satisfies the handler context without pretending one
 * exists.
 */
function throwingClient(): XClient {
  return new Proxy({} as XClient, {
    get() {
      throw new Error('This job type uses the official API and has no cookie client');
    },
  });
}

export interface DispatcherLogger extends HandlerLogger {
  error(obj: Record<string, unknown>, msg: string): void;
  debug(obj: Record<string, unknown>, msg: string): void;
}

export type ClientFactory = (
  store: Store,
  accountId: string,
) => Promise<{ client: XClient; account: WithId<AccountDoc>; proxyId: string }>;

export interface DispatcherDeps {
  store: Store;
  config: Config;
  log: DispatcherLogger;
  handlers: Record<JobType, JobHandler>;
  clientFactory: ClientFactory;
  /** Job types this machine will claim. Default: every registered handler. */
  types?: JobType[];
  /** Optional discovery provider chain shared across jobs. */
  leadProviders?: LeadProviderChain;
}

export interface DispatcherStats {
  machineId: string;
  running: boolean;
  activeAccounts: string[];
  jobsCompleted: number;
  jobsFailed: number;
  jobsDeferred: number;
  lastDrainAt: number | null;
  lastMaintenanceAt: number | null;
}

/**
 * A working cookie session re-proves itself on every completed job, but we do
 * not want a write per job. Refresh its verification at most this often. Kept
 * well below the view's ACCOUNT_STALE_MS so an actively-working account never
 * reads "stale".
 */
const VERIFY_REFRESH_MS = 60 * 60 * 1000;

function gaussianMs(min: number, max: number): number {
  const mean = (min + max) / 2;
  const std = (max - min) / 6;
  const u = 1 - Math.random();
  const v = Math.random();
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  return Math.min(max, Math.max(min, Math.round(mean + z * std)));
}

/**
 * Turns pending jobs into paced X calls.
 *
 * One Firestore listener on the pending set wakes `drain()`. Drain groups
 * pending jobs by account, takes the account lock, and runs that account's
 * jobs one after another under a job lease that is renewed while work is in
 * flight. A maintenance loop requeues lapsed leases, sweeps lapsed locks,
 * purges finished jobs and re-drains in case a listener event was missed.
 */
export class Dispatcher {
  private readonly machineId: string;
  private readonly types: JobType[];
  private readonly active = new Set<string>();
  private readonly activeDiscovers = new Set<string>();
  /** Accounts whose official-only inbox.sync runs right now (outside the cookie account lock). */
  private readonly activeOfficialSyncs = new Set<string>();
  private readonly warmed = new Set<string>();
  private unsubscribe: (() => void) | null = null;
  private maintenanceTimer: NodeJS.Timeout | null = null;
  private drainTimer: NodeJS.Timeout | null = null;
  private draining = false;
  private drainRequested = false;
  private running = false;
  private counters = { completed: 0, failed: 0, deferred: 0 };
  private lastDrainAt: number | null = null;
  private lastMaintenanceAt: number | null = null;
  /** True once this process has repaired accounts that predate `lastInboxSyncAt`. */
  private inboxSyncCursorBackfilled = false;

  constructor(private readonly deps: DispatcherDeps) {
    this.machineId = deps.config.MACHINE_ID;
    this.types = deps.types ?? (Object.keys(deps.handlers) as JobType[]);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.unsubscribe = this.deps.store.jobs.watchPending(
      { types: this.types, limit: 200 },
      (jobs) => {
        if (jobs.length > 0) this.requestDrain();
      },
      (err) => this.deps.log.error({ err: err.message }, 'pending-jobs listener failed; relying on maintenance drain'),
    );
    const every = this.deps.config.MAINTENANCE_INTERVAL_SECONDS * 1000;
    this.maintenanceTimer = setInterval(() => void this.maintenance(), every);
    this.deps.log.info({ machineId: this.machineId, types: this.types }, 'dispatcher started');
  }

  async stop(): Promise<void> {
    this.running = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
    if (this.drainTimer) clearTimeout(this.drainTimer);
    // Let in-flight account loops and discovery jobs exit cleanly.
    while (this.active.size > 0 || this.activeDiscovers.size > 0 || this.activeOfficialSyncs.size > 0) {
      await new Promise((r) => setTimeout(r, 100));
    }
    this.deps.log.info({ machineId: this.machineId }, 'dispatcher stopped');
  }

  stats(): DispatcherStats {
    return {
      machineId: this.machineId,
      running: this.running,
      activeAccounts: [...this.active],
      jobsCompleted: this.counters.completed,
      jobsFailed: this.counters.failed,
      jobsDeferred: this.counters.deferred,
      lastDrainAt: this.lastDrainAt,
      lastMaintenanceAt: this.lastMaintenanceAt,
    };
  }

  /** Debounced: many listener events in a burst produce one drain. */
  requestDrain(): void {
    if (!this.running) return;
    if (this.drainTimer) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      void this.drain();
    }, 250);
  }

  async drain(): Promise<void> {
    if (!this.running) return;
    if (this.draining) {
      this.drainRequested = true;
      return;
    }
    this.draining = true;
    try {
      const pending = await this.deps.store.jobs.pendingQuery({ types: this.types }).limit(200).get();
      const ts = Date.now();
      const accounts = new Set<string>();
      const discovers = new Set<string>();
      const officialSyncs = new Map<string, string>();
      for (const d of pending.docs) {
        const job = d.data() as JobDoc;
        if (job.availableAt > ts) continue;
        if (job.accountId.startsWith('tenant:')) {
          discovers.add(job.accountId);
        } else if (isOfficialInboxSync(job)) {
          if (!officialSyncs.has(job.accountId)) officialSyncs.set(job.accountId, d.id);
        } else {
          accounts.add(job.accountId);
        }
      }
      // Official-only inbox syncs need no cookie client, so they do not take the account lock:
      // a backlog walk must not make that account's dm.send jobs wait.
      for (const [accountId, jobId] of officialSyncs) {
        if (this.activeOfficialSyncs.size >= this.deps.config.MAX_CONCURRENT_ACCOUNTS) break;
        if (this.activeOfficialSyncs.has(accountId)) continue;
        void this.runOfficialInboxSync(accountId, jobId);
      }
      // `active` (X account workers) and `activeDiscovers` (`tenant:*` discovery lanes) enforce
      // MAX_CONCURRENT_ACCOUNTS separately so DM/scrape volume cannot starve discovery and vice versa;
      // total concurrent workers can therefore reach up to 2x (intentional).
      for (const accountId of accounts) {
        if (this.active.size >= this.deps.config.MAX_CONCURRENT_ACCOUNTS) break;
        if (this.active.has(accountId)) continue;
        void this.workAccount(accountId, this.active);
      }
      for (const laneId of discovers) {
        if (this.activeDiscovers.size >= this.deps.config.MAX_CONCURRENT_ACCOUNTS) break;
        if (this.activeDiscovers.has(laneId)) continue;
        void this.workAccount(laneId, this.activeDiscovers);
      }
      this.lastDrainAt = ts;
    } catch (err) {
      this.deps.log.error({ err: (err as Error).message }, 'drain failed');
    } finally {
      this.draining = false;
      if (this.drainRequested) {
        this.drainRequested = false;
        this.requestDrain();
      }
    }
  }

  private async runMaintenanceStep<T>(name: string, fn: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      this.deps.log.error({ step: name, err: (err as Error).message }, 'maintenance step failed');
      return fallback;
    }
  }

  async maintenance(): Promise<void> {
    const { store, log } = this.deps;
    const requeued = await this.runMaintenanceStep('requeueExpired', () => store.jobs.requeueExpired(), {
      requeued: 0,
      failed: 0,
    });
    const locks = await this.runMaintenanceStep('locks.sweepExpired', () => store.locks.sweepExpired(), 0);
    const discoverSwept = await this.runMaintenanceStep('sweepDiscoverReservations', () => this.sweepDiscoverReservations(), 0);
    const inboxScheduled = await this.runMaintenanceStep('scheduleDueInboxSyncs', () => this.scheduleDueInboxSyncs(), 0);
    const purged = await this.runMaintenanceStep('jobs.purgeFinished', () => store.jobs.purgeFinished(), 0);
    const logins = await this.runMaintenanceStep('logins.purgeExpired', () => store.logins.purgeExpired(), 0);
    const refreshTokens = await this.runMaintenanceStep(
      'refreshTokens.purgeExpired',
      () => (store.refreshTokens ? store.refreshTokens.purgeExpired() : Promise.resolve(0)),
      0,
    );
    this.lastMaintenanceAt = Date.now();
    if (requeued.requeued || requeued.failed || locks || purged || logins || refreshTokens || discoverSwept || inboxScheduled) {
      log.info(
        {
          ...requeued,
          locksSwept: locks,
          purged,
          loginsPurged: logins,
          refreshTokensPurged: refreshTokens,
          discoverSwept,
          inboxScheduled,
        },
        'maintenance pass',
      );
    }
    this.requestDrain();
  }

  /** Schedule periodic `inbox.sync` jobs for due active accounts respecting interval limits. */
  async scheduleDueInboxSyncs(): Promise<number> {
    const { store, config } = this.deps;
    if (config.INBOX_SYNC_INTERVAL_SECONDS <= 0 || !this.types.includes('inbox.sync')) return 0;

    if (!this.inboxSyncCursorBackfilled) {
      const repaired = await store.accounts.backfillInboxSyncCursor();
      this.inboxSyncCursorBackfilled = true;
      if (repaired > 0) this.deps.log.info({ repaired }, 'backfilled lastInboxSyncAt on pre-existing accounts');
    }

    const intervalMs = config.INBOX_SYNC_INTERVAL_SECONDS * 1000;
    const ts = Date.now();
    const cutoff = ts - intervalMs;
    const slot = Math.floor(ts / intervalMs);
    const dueAccounts = await store.accounts.listDueForInboxSync(cutoff);
    let scheduled = 0;

    for (const acct of dueAccounts) {
      try {
        if (await this.scheduleInboxSyncFor(acct.id, acct.tenantId, slot)) scheduled += 1;
      } catch (err) {
        this.deps.log.warn(
          { accountId: acct.id, err: err instanceof Error ? err.message : String(err) },
          'failed to schedule inbox.sync for account',
        );
      }
      // Always push the account to the back of the due queue, including when it was skipped
      // (no inbox channel, job already in flight) or failed. Otherwise those accounts stay at
      // the front of `listDueForInboxSync` forever and starve every account behind them.
      await store.accounts.touchInboxSynced(acct.id, ts).catch((err: unknown) => {
        this.deps.log.warn(
          { accountId: acct.id, err: err instanceof Error ? err.message : String(err) },
          'failed to advance lastInboxSyncAt',
        );
      });
    }

    return scheduled;
  }

  /** Enqueue one slot's `inbox.sync` job for an account; false when skipped or already queued. */
  private async scheduleInboxSyncFor(accountId: string, tenantId: string, slot: number): Promise<boolean> {
    const { store, config } = this.deps;
    const mode = await resolveAccountInboxMode(store, config, accountId);
    if (!mode) return false;
    if (await store.jobs.hasActiveOfType(accountId, 'inbox.sync')) return false;

    const { created } = await store.jobs.enqueueIfAbsent({
      id: `inbox-sync_${accountId}_${slot}`,
      tenantId,
      accountId,
      type: 'inbox.sync',
      // The mode picks the dispatcher lane: official-only syncs run without the account lock.
      payload: { mode },
      priority: 0,
      maxAttempts: 2,
    });
    return created;
  }

  /**
   * Reconcile quota and Apify spend reservations on failed `leads.discover` jobs
   * (for example after worker crashes, exhausted retries, or cancellations).
   * Atomically reconciles `providerUsage` and marks the job reconciled in one transaction.
   */
  async sweepDiscoverReservations(): Promise<number> {
    const { store, log } = this.deps;
    const unreconciled = await store.jobs.listUnreconciledDiscoverFailures();
    let swept = 0;
    for (const job of unreconciled) {
      const reserved = job.payload.discoverReserved as
        | { rows?: number; usd?: number; month?: string; reconciled?: boolean }
        | undefined;
      if (!reserved || reserved.reconciled) continue;

      const apifyRunId = typeof job.payload.apifyRunId === 'string' ? job.payload.apifyRunId : null;
      let actualUsd = 0;
      if (apifyRunId && this.deps.leadProviders) {
        try {
          const status = await this.deps.leadProviders.getProviderRunStatus('apify', apifyRunId);
          if (status && !status.terminal) {
            await this.deps.leadProviders.abortProviderRun('apify', apifyRunId).catch(() => undefined);
            const refreshed = await this.deps.leadProviders.getProviderRunStatus('apify', apifyRunId);
            actualUsd = refreshed?.costUsd ?? status.costUsd;
          } else if (status) {
            actualUsd = status.costUsd;
          }
        } catch (err) {
          // Apify API unreachable: keep reservation intact and retry on the next maintenance pass.
          log.warn(
            { jobId: job.id, apifyRunId, err: (err as Error).message },
            'deferring discover budget sweep until Apify run status is reachable',
          );
          continue;
        }
      }

      const month = reserved.month || usageMonth(job.createdAt);
      const reservedUsd = reserved.usd ?? 0;
      const reconciled = await store.providerUsage.reconcileJobReservation({
        jobId: job.id,
        provider: 'apify',
        month,
        reservedUsd,
        actualUsd,
        leadsFetched: 0,
        updateUsage: reservedUsd > 0 || actualUsd > 0,
      });
      if (!reconciled) continue;

      if ((reserved.rows ?? 0) > 0) {
        await store.usage
          .releaseAmount({
            tenantId: job.tenantId,
            accountId: `tenant:${job.tenantId}`,
            kind: 'discover',
            amount: reserved.rows ?? 0,
            timeZone: 'UTC',
          })
          .catch((err) => log.warn({ jobId: job.id, err: (err as Error).message }, 'discover row release failed'));
      }
      swept += 1;
    }
    return swept;
  }

  private async workAccount(accountId: string, activeSet: Set<string> = this.active): Promise<void> {
    const { store, config, log } = this.deps;
    const lockTtl = config.ACCOUNT_LOCK_SECONDS * 1000;
    const leaseMs = config.JOB_LEASE_SECONDS * 1000;

    if (activeSet.has(accountId)) return;
    activeSet.add(accountId);
    try {
      const locked = await store.locks.acquire(accountId, this.machineId, lockTtl);
      if (!locked) {
        log.debug({ accountId }, 'account locked by another machine');
        return;
      }
      try {
        while (this.running) {
          const job = await store.jobs.claimNext({
            owner: this.machineId,
            leaseMs,
            accountId,
            types: this.types,
            skip: isOfficialInboxSync,
          });
          if (!job) break;
          await this.runJob(job, lockTtl, leaseMs, { holdsAccountLock: true });
          if (this.running) {
            await new Promise((r) => setTimeout(r, gaussianMs(1_000, 3_000)));
          }
        }
      } finally {
        await store.locks.release(accountId, this.machineId).catch(() => undefined);
      }
    } catch (err) {
      log.error({ accountId, err: (err as Error).message }, 'account worker crashed');
    } finally {
      activeSet.delete(accountId);
    }
  }

  /** Claim and run one official-only inbox.sync job without taking the account lock. */
  private async runOfficialInboxSync(accountId: string, jobId: string): Promise<void> {
    const { store, config, log } = this.deps;
    this.activeOfficialSyncs.add(accountId);
    try {
      const leaseMs = config.JOB_LEASE_SECONDS * 1000;
      const job = await store.jobs.claimById(jobId, this.machineId, leaseMs);
      if (!job) return;
      await this.runJob(job, config.ACCOUNT_LOCK_SECONDS * 1000, leaseMs, { holdsAccountLock: false });
    } catch (err) {
      log.error({ accountId, jobId, err: (err as Error).message }, 'official inbox sync worker crashed');
    } finally {
      this.activeOfficialSyncs.delete(accountId);
    }
  }

  private async runJob(
    job: WithId<JobDoc>,
    lockTtl: number,
    leaseMs: number,
    options: { holdsAccountLock: boolean },
  ): Promise<void> {
    const { store, config, log, handlers, clientFactory } = this.deps;
    const owner = this.machineId;
    const fallbackLockOwner = `${owner}:${job.id}`;
    const jobLog = { jobId: job.id, type: job.type, accountId: job.accountId, attempt: job.attempts };

    let fallbackLockAccountId: string | null = null;
    const renew = setInterval(() => {
      void store.jobs.renewLease(job.id, owner, leaseMs).catch((err) => {
        log.warn({ ...jobLog, err: (err as Error).message }, 'lease renew failed');
      });
      // renew() acquires a free lock, so only renew a lock this run actually holds.
      if (options.holdsAccountLock) {
        void store.locks.renew(job.accountId, owner, lockTtl).catch(() => undefined);
      }
      if (fallbackLockAccountId) {
        void store.locks.renew(fallbackLockAccountId, fallbackLockOwner, lockTtl).catch(() => undefined);
      }
    }, Math.max(5_000, Math.floor(leaseMs / 3)));

    let proxyId: string | null = null;
    try {
      const handler = handlers[job.type];
      if (!handler) throw new Error(`no handler for job type ${job.type}`);

      const tenant = await store.tenants.get(job.tenantId);
      if (!tenant) throw new Error(`tenant ${job.tenantId} not found`);

      let account: WithId<AccountDoc>;
      let client: XClient;
      const isSyntheticTenantLane = job.accountId.startsWith('tenant:');
      const isCookielessDiscover = DISCOVER_JOB_TYPES.includes(job.type) && isSyntheticTenantLane;
      let isOfficialRun = OFFICIAL_API_JOB_TYPES.includes(job.type);

      if (isCookielessDiscover) {
        account = {
          id: job.accountId,
          tenantId: job.tenantId,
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
        };
        client = throwingClient();
      } else if (OFFICIAL_API_JOB_TYPES.includes(job.type)) {
        // Official-API jobs use an OAuth token, not cookies or a proxy.
        const acct = await store.accounts.getUnscoped(job.accountId);
        if (!acct) throw new Error(`account ${job.accountId} not found`);
        account = acct;
        client = throwingClient();
      } else if (job.type === 'inbox.sync') {
        const mode = await resolveAccountInboxMode(store, config, job.accountId);
        if (mode === 'cookie' && !options.holdsAccountLock) {
          // Scheduled as official-only, but the account lost its official grant since. A cookie
          // sync must run under the account lock, so finish this one and let the next slot
          // schedule it on the locked lane.
          await store.jobs.complete(job.id, owner, { mode: 'skipped', reason: 'MODE_CHANGED' });
          this.counters.completed += 1;
          return;
        }
        if (mode === 'cookie') {
          const built = await clientFactory(store, job.accountId);
          proxyId = built.proxyId;
          account = built.account;
          client = built.client;
        } else {
          isOfficialRun = true;
          const acct = await store.accounts.getUnscoped(job.accountId);
          if (!acct) throw new Error(`account ${job.accountId} not found`);
          account = acct;
          client = throwingClient();
        }
      } else {
        const built = await clientFactory(store, job.accountId);
        proxyId = built.proxyId;
        account = built.account;
        client = built.client;
      }
      if (!isCookielessDiscover && account.status !== 'active') {
        await store.jobs.fail(job.id, owner, {
          code: 'ACCOUNT_NOT_ACTIVE',
          message: `Account is ${account.status}`,
        });
        this.counters.failed += 1;
        return;
      }

      const firstJobForAccount = !this.warmed.has(job.accountId);
      this.warmed.add(job.accountId);

      const outcome = await handler({
        store,
        config,
        log,
        job,
        tenant,
        account,
        client,
        firstJobForAccount,
        ...(this.deps.leadProviders ? { leadProviders: this.deps.leadProviders } : {}),
        savePayloadPatch: (patch) => store.jobs.setPayloadPatch(job.id, owner, patch),
        connectAccountClient: async (acctId) => {
          const owned = await store.accounts.get(job.tenantId, acctId);
          if (!owned) {
            throw new StoreError('Account not found', 'NOT_FOUND');
          }
          const locked = await store.locks.acquire(acctId, fallbackLockOwner, lockTtl);
          if (!locked) {
            throw new StoreError('Account busy with another job', 'ACCOUNT_BUSY');
          }
          fallbackLockAccountId = acctId;
          const built = await clientFactory(store, acctId);
          proxyId = built.proxyId;
          if (built.account.status !== 'active') {
            throw new StoreError(`Account is ${built.account.status}`, 'FORBIDDEN');
          }
          return { client: built.client, account: built.account };
        },
      });

      if (outcome.kind === 'defer') {
        await store.jobs.defer(job.id, owner, outcome.availableAt, outcome.reason);
        this.counters.deferred += 1;
        log.info({ ...jobLog, availableAt: outcome.availableAt, reason: outcome.reason.code }, 'job deferred');
        return;
      }
      await store.jobs.complete(job.id, owner, outcome.result);
      this.counters.completed += 1;
      // A completed cookie job is live proof the session works. Keep the
      // health signal honest by refreshing verification, but only when it
      // would actually change something, so this is not a write per job.
      if (!isOfficialRun && !isCookielessDiscover) {
        const verifiedAt = account.lastVerifiedAt ?? 0;
        if (account.lastError !== null || Date.now() - verifiedAt > VERIFY_REFRESH_MS) {
          await store.accounts.touchVerified(job.accountId).catch(() => undefined);
        }
      }
      log.info(jobLog, 'job completed');
    } catch (err) {
      const plan = planRetry(err, job);
      try {
        if (plan.kind === 'defer') {
          await store.jobs.defer(job.id, owner, plan.availableAt, plan.error);
          this.counters.deferred += 1;
        } else if (plan.kind === 'retry') {
          const status = await store.jobs.fail(job.id, owner, plan.error, { retryAt: plan.retryAt });
          if (status === 'failed') this.counters.failed += 1;
          if (plan.proxyUnhealthy && proxyId) {
            await store.proxies.markHealth(proxyId, false).catch(() => undefined);
          }
        } else {
          await store.jobs.fail(job.id, owner, plan.error);
          this.counters.failed += 1;
          const targetAccountId =
            fallbackLockAccountId ?? (job.accountId.startsWith('tenant:') ? null : job.accountId);
          if (plan.accountStatus && targetAccountId) {
            await store.accounts.setStatus(targetAccountId, plan.accountStatus, plan.error.message).catch(() => undefined);
          }
        }
        if (job.type === 'inbox.sync') {
          const intervalMs = Math.max(0, config.INBOX_SYNC_INTERVAL_SECONDS * 1000);
          const backoffAt = plan.kind === 'retry' ? Math.max(Date.now(), plan.retryAt - intervalMs) : Date.now();
          await store.accounts.touchInboxSynced(job.accountId, backoffAt).catch(() => undefined);
        }
      } catch (inner) {
        log.error({ ...jobLog, err: (inner as Error).message }, 'could not record job outcome');
      }
      log.warn({ ...jobLog, code: plan.error.code, plan: plan.kind, err: plan.error.message }, 'job failed');
    } finally {
      clearInterval(renew);
      if (fallbackLockAccountId) {
        await store.locks.release(fallbackLockAccountId, fallbackLockOwner).catch(() => undefined);
      }
    }
  }
}

/** True for an inbox.sync job scheduled for an official-only account (runs outside the account lock). */
function isOfficialInboxSync(job: Pick<JobDoc, 'type' | 'payload'>): boolean {
  return job.type === 'inbox.sync' && (job.payload as { mode?: unknown } | undefined)?.mode === 'official';
}
