import { Timestamp, type DocumentReference, type Query, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { collections, newId, now, Repository, StoreError, withId } from './base.js';
import { CUSTOMER_JOB_TYPES, type JobDoc, type JobError, type JobStatus, type JobType, type WithId } from './types.js';

const FINISHED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INBOX_SYNC_FINISHED_TTL_MS = 24 * 60 * 60 * 1000;
const CLAIM_CANDIDATES = 25;
const MAX_CLAIM_PAGES = 10;

function finishedTtlFor(type: JobType): number {
  return type === 'inbox.sync' ? INBOX_SYNC_FINISHED_TTL_MS : FINISHED_TTL_MS;
}

export interface EnqueueArgs {
  id?: string;
  tenantId: string;
  accountId: string;
  lockKey?: string;
  type: JobType;
  payload: Record<string, unknown>;
  priority?: number;
  availableAt?: number;
  maxAttempts?: number;
}

export interface ClaimArgs {
  owner: string;
  leaseMs: number;
  /** Restrict to one account; the dispatcher claims per account it holds a lock for. */
  accountId?: string;
  /** Restrict to job types this machine can run. */
  types?: JobType[];
  /** Leave candidates for which this returns true (they are run by another lane). */
  skip?: (job: JobDoc) => boolean;
}

/**
 * The durable job queue. Firestore has no SKIP LOCKED, so a claim reads a
 * page of pending candidates by priority, then wins each one inside a
 * transaction that re-checks the status. A loser simply moves to the next
 * candidate. Every state change is owner-checked so a machine whose lease
 * expired cannot finish a job another machine has since claimed.
 */
export class JobRepo extends Repository {
  private ref(jobId: string): DocumentReference {
    return this.db.collection(collections.jobs).doc(jobId);
  }

  pendingQuery(args: { accountId?: string | undefined; types?: JobType[] | undefined } = {}): Query {
    let q: Query = this.db.collection(collections.jobs).where('status', '==', 'pending');
    if (args.accountId) q = q.where('accountId', '==', args.accountId);
    if (args.types && args.types.length > 0) q = q.where('type', 'in', args.types);
    return q.orderBy('priority', 'desc').orderBy('createdAt', 'asc');
  }

  async enqueue(args: EnqueueArgs): Promise<WithId<JobDoc>> {
    const doc = this.buildPendingDoc(args);
    const id = args.id ?? newId();
    await this.ref(id).set(doc);
    return { id, ...doc };
  }

  /**
   * Transactionally enqueue a job with a deterministic ID only if no document with that ID exists.
   * Used by multi-machine background schedulers (like `inbox.sync`) to prevent duplicate enqueues.
   */
  async enqueueIfAbsent(args: EnqueueArgs & { id: string }): Promise<{ job: WithId<JobDoc>; created: boolean }> {
    const ref = this.ref(args.id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        return { job: { id: snap.id, ...(snap.data() as JobDoc) }, created: false };
      }
      const doc = this.buildPendingDoc(args);
      tx.set(ref, doc);
      return { job: { id: args.id, ...doc }, created: true };
    });
  }

  private buildPendingDoc(args: EnqueueArgs): JobDoc {
    const ts = now();
    return {
      tenantId: args.tenantId,
      accountId: args.accountId,
      ...(args.lockKey ? { lockKey: args.lockKey } : {}),
      type: args.type,
      payload: args.payload,
      status: 'pending',
      priority: args.priority ?? 0,
      createdAt: ts,
      updatedAt: ts,
      availableAt: args.availableAt ?? ts,
      attempts: 0,
      maxAttempts: args.maxAttempts ?? 3,
      leaseOwner: null,
      leaseExpiresAt: null,
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
      expiresAt: null,
    };
  }

  /** Tenant-scoped read. */
  async get(tenantId: string, jobId: string): Promise<WithId<JobDoc> | null> {
    const doc = withId<JobDoc>(await this.ref(jobId).get());
    return doc && doc.tenantId === tenantId ? doc : null;
  }

  async getUnscoped(jobId: string): Promise<WithId<JobDoc> | null> {
    return withId<JobDoc>(await this.ref(jobId).get());
  }

  /**
   * Tenant-scoped job listing, newest first. The type filter runs inside Firestore
   * (`type ==` or `type in CUSTOMER_JOB_TYPES`) so high-volume background `inbox.sync`
   * jobs can never crowd customer jobs out of the page.
   */
  async list(
    tenantId: string,
    args: { accountId?: string; status?: JobStatus; type?: JobType; includeInternal?: boolean; limit?: number } = {},
  ): Promise<WithId<JobDoc>[]> {
    const limit = args.limit ?? 50;
    let q: Query = this.db.collection(collections.jobs).where('tenantId', '==', tenantId);
    if (args.accountId) q = q.where('accountId', '==', args.accountId);
    if (args.status) q = q.where('status', '==', args.status);
    if (args.type) {
      q = q.where('type', '==', args.type);
    } else if (!args.includeInternal) {
      q = q.where('type', 'in', [...CUSTOMER_JOB_TYPES]);
    }
    const snap = await q.orderBy('createdAt', 'desc').limit(limit).get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as JobDoc) }));
  }

  /** True when the account already has a pending or running job of this type. */
  async hasActiveOfType(accountId: string, type: JobType): Promise<boolean> {
    const [pendingSnap, runningSnap] = await Promise.all([
      this.pendingQuery({ accountId, types: [type] }).limit(1).get(),
      this.db
        .collection(collections.jobs)
        .where('status', '==', 'running')
        .where('accountId', '==', accountId)
        .where('type', '==', type)
        .limit(1)
        .get(),
    ]);
    return !pendingSnap.empty || !runningSnap.empty;
  }

  /**
   * Claims the highest-priority available job, or null when there is none.
   * Candidates not yet `availableAt` are skipped in memory: Firestore cannot
   * combine an inequality on availableAt with ordering by priority.
   */
  async claimNext(args: ClaimArgs): Promise<WithId<JobDoc> | null> {
    const ts = now();
    let cursor: QueryDocumentSnapshot | undefined;
    for (let page = 0; page < MAX_CLAIM_PAGES; page += 1) {
      let q = this.pendingQuery({ accountId: args.accountId, types: args.types }).limit(CLAIM_CANDIDATES);
      if (cursor) q = q.startAfter(cursor);
      const snap = await q.get();
      if (snap.empty) break;
      for (const candidate of snap.docs) {
        const data = candidate.data() as JobDoc;
        if (data.availableAt > ts) continue;
        if (args.skip?.(data)) continue;
        const claimed = await this.tryClaim(candidate.ref, args.owner, args.leaseMs);
        if (claimed) return claimed;
      }
      if (snap.docs.length < CLAIM_CANDIDATES) break;
      cursor = snap.docs[snap.docs.length - 1];
    }
    return null;
  }

  /** Claims one specific job if it is still pending and available. */
  async claimById(jobId: string, owner: string, leaseMs: number): Promise<WithId<JobDoc> | null> {
    return this.tryClaim(this.ref(jobId), owner, leaseMs);
  }

  private async tryClaim(ref: DocumentReference, owner: string, leaseMs: number): Promise<WithId<JobDoc> | null> {
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const doc = snap.data() as JobDoc | undefined;
      const ts = now();
      if (!doc || doc.status !== 'pending' || doc.availableAt > ts) return null;
      const update: Partial<JobDoc> = {
        status: 'running',
        leaseOwner: owner,
        leaseExpiresAt: ts + leaseMs,
        startedAt: doc.startedAt ?? ts,
        attempts: doc.attempts + 1,
        updatedAt: ts,
      };
      tx.update(ref, update);
      return { id: snap.id, ...doc, ...update } as WithId<JobDoc>;
    });
  }

  /** Extends the lease; throws INVALID_STATE if the caller no longer owns the job. */
  async renewLease(jobId: string, owner: string, leaseMs: number): Promise<void> {
    const ref = this.ref(jobId);
    await this.db.runTransaction(async (tx) => {
      const doc = (await tx.get(ref)).data() as JobDoc | undefined;
      this.assertOwned(doc, owner);
      const ts = now();
      tx.update(ref, { leaseExpiresAt: ts + leaseMs, updatedAt: ts });
    });
  }

  async complete(jobId: string, owner: string, result: Record<string, unknown>): Promise<void> {
    const ref = this.ref(jobId);
    await this.db.runTransaction(async (tx) => {
      const doc = (await tx.get(ref)).data() as JobDoc | undefined;
      this.assertOwned(doc, owner);
      const ts = now();
      tx.update(ref, {
        status: 'succeeded',
        result,
        error: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        finishedAt: ts,
        updatedAt: ts,
        expiresAt: Timestamp.fromMillis(ts + finishedTtlFor(doc.type)),
      });
    });
  }

  /**
   * Records a failure. With `retryAt` and attempts remaining the job goes
   * back to pending for that time; otherwise it is final.
   */
  async fail(jobId: string, owner: string, error: JobError, options: { retryAt?: number } = {}): Promise<JobStatus> {
    const ref = this.ref(jobId);
    return this.db.runTransaction(async (tx) => {
      const doc = (await tx.get(ref)).data() as JobDoc | undefined;
      this.assertOwned(doc, owner);
      const ts = now();
      const canRetry = options.retryAt !== undefined && doc.attempts < doc.maxAttempts;
      if (canRetry) {
        tx.update(ref, {
          status: 'pending',
          error,
          leaseOwner: null,
          leaseExpiresAt: null,
          availableAt: options.retryAt,
          updatedAt: ts,
        });
        return 'pending';
      }
      tx.update(ref, {
        status: 'failed',
        error,
        leaseOwner: null,
        leaseExpiresAt: null,
        finishedAt: ts,
        updatedAt: ts,
        expiresAt: Timestamp.fromMillis(ts + finishedTtlFor(doc.type)),
      });
      return 'failed';
    });
  }

  /**
   * Puts a running job back to pending for a later time WITHOUT spending an
   * attempt. For conditions that are not the job's fault: outside the send
   * window, daily quota reached, no proxy available.
   */
  async defer(jobId: string, owner: string, availableAt: number, reason: JobError): Promise<void> {
    const ref = this.ref(jobId);
    await this.db.runTransaction(async (tx) => {
      const doc = (await tx.get(ref)).data() as JobDoc | undefined;
      this.assertOwned(doc, owner);
      const ts = now();
      tx.update(ref, {
        status: 'pending',
        error: reason,
        leaseOwner: null,
        leaseExpiresAt: null,
        availableAt,
        attempts: Math.max(0, doc.attempts - 1),
        updatedAt: ts,
      });
    });
  }

  /** Merge `patch` into a running job's payload (e.g., saving `apifyRunId` for retry resume). */
  async setPayloadPatch(jobId: string, owner: string, patch: Record<string, unknown>): Promise<void> {
    const ref = this.ref(jobId);
    await this.db.runTransaction(async (tx) => {
      const doc = (await tx.get(ref)).data() as JobDoc | undefined;
      this.assertOwned(doc, owner);
      tx.update(ref, {
        payload: { ...doc.payload, ...patch },
        updatedAt: now(),
      });
    });
  }

  /** Cancels a pending job the tenant owns. Running jobs cannot be cancelled. */
  async cancel(tenantId: string, jobId: string): Promise<void> {
    const ref = this.ref(jobId);
    await this.db.runTransaction(async (tx) => {
      const doc = (await tx.get(ref)).data() as JobDoc | undefined;
      if (!doc || doc.tenantId !== tenantId) throw new StoreError('Job not found', 'NOT_FOUND');
      if (doc.status !== 'pending') throw new StoreError(`Job is ${doc.status}`, 'INVALID_STATE');
      const ts = now();
      tx.update(ref, {
        status: 'failed',
        error: { code: 'CANCELLED', message: 'Cancelled by caller' },
        finishedAt: ts,
        updatedAt: ts,
        expiresAt: Timestamp.fromMillis(ts + finishedTtlFor(doc.type)),
      });
    });
  }

  /** Cancel all pending jobs belonging to an account being disconnected/deleted. */
  async cancelPendingForAccount(accountId: string): Promise<number> {
    const snap = await this.db
      .collection(collections.jobs)
      .where('accountId', '==', accountId)
      .where('status', '==', 'pending')
      .get();
    if (snap.empty) return 0;

    let cancelled = 0;
    for (const d of snap.docs) {
      const didCancel = await this.db.runTransaction(async (tx) => {
        const cur = (await tx.get(d.ref)).data() as JobDoc | undefined;
        if (!cur || cur.status !== 'pending') return false;
        const ts = now();
        tx.update(d.ref, {
          status: 'failed',
          error: { code: 'CANCELLED', message: 'Account disconnected' },
          finishedAt: ts,
          updatedAt: ts,
          expiresAt: Timestamp.fromMillis(ts + finishedTtlFor(cur.type)),
        });
        return true;
      });
      if (didCancel) cancelled += 1;
    }
    return cancelled;
  }

  /**
   * Maintenance: returns running jobs whose lease expired to pending. A job
   * that has exhausted its attempts is failed instead. Returns counts.
   */
  async requeueExpired(limit = 100): Promise<{ requeued: number; failed: number }> {
    const ts = now();
    const snap = await this.db
      .collection(collections.jobs)
      .where('status', '==', 'running')
      .where('leaseExpiresAt', '<', ts)
      .limit(limit)
      .get();
    let requeued = 0;
    let failed = 0;
    for (const d of snap.docs) {
      const outcome = await this.db.runTransaction(async (tx) => {
        const doc = (await tx.get(d.ref)).data() as JobDoc | undefined;
        if (!doc || doc.status !== 'running' || doc.leaseExpiresAt === null || doc.leaseExpiresAt >= now()) {
          return null;
        }
        const t = now();
        if (doc.attempts >= doc.maxAttempts) {
          tx.update(d.ref, {
            status: 'failed',
            error: { code: 'LEASE_EXPIRED', message: `Lease expired after ${doc.attempts} attempts` },
            leaseOwner: null,
            leaseExpiresAt: null,
            finishedAt: t,
            updatedAt: t,
            expiresAt: Timestamp.fromMillis(t + finishedTtlFor(doc.type)),
          });
          return 'failed' as const;
        }
        tx.update(d.ref, {
          status: 'pending',
          error: { code: 'LEASE_EXPIRED', message: 'Lease expired; requeued' },
          leaseOwner: null,
          leaseExpiresAt: null,
          availableAt: t,
          updatedAt: t,
        });
        return 'requeued' as const;
      });
      if (outcome === 'requeued') requeued += 1;
      if (outcome === 'failed') failed += 1;
    }
    return { requeued, failed };
  }

  /**
   * Maintenance: deletes finished jobs past their `expiresAt`. Firestore's
   * native TTL policy needs a billing-enabled project, so on the free tier
   * this sweep does the same work from the maintenance loop.
   */
  async purgeFinished(limit = 200): Promise<number> {
    const snap = await this.db
      .collection(collections.jobs)
      .where('expiresAt', '<', Timestamp.fromMillis(now()))
      .limit(limit)
      .get();
    if (snap.empty) return 0;
    const batch = this.db.batch();
    for (const d of snap.docs) batch.delete(d.ref);
    await batch.commit();
    return snap.size;
  }

  /**
   * Maintenance helper: list failed `leads.discover` jobs whose reserved quota
   * or provider USD budget has not yet been reconciled (e.g. worker crash).
   */
  async listUnreconciledDiscoverFailures(limit = 100): Promise<WithId<JobDoc>[]> {
    const snap = await this.db
      .collection(collections.jobs)
      .where('type', '==', 'leads.discover')
      .where('status', '==', 'failed')
      .where('payload.discoverReserved.reconciled', '==', false)
      .limit(limit)
      .get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as JobDoc) }));
  }

  /**
   * Live subscription to pending jobs. Reads bill only on change, which is
   * what keeps the dispatcher inside the free quota. The callback receives
   * the current pending set (up to `limit`) every time it changes.
   */
  watchPending(
    args: { accountId?: string; types?: JobType[]; limit?: number },
    onChange: (jobs: WithId<JobDoc>[]) => void,
    onError?: (err: Error) => void,
  ): () => void {
    return this.pendingQuery({ accountId: args.accountId, types: args.types })
      .limit(args.limit ?? CLAIM_CANDIDATES)
      .onSnapshot(
        (snap) => onChange(snap.docs.map((d) => ({ id: d.id, ...(d.data() as JobDoc) }))),
        (err) => onError?.(err),
      );
  }

  private assertOwned(doc: JobDoc | undefined, owner: string): asserts doc is JobDoc {
    if (!doc) throw new StoreError('Job not found', 'NOT_FOUND');
    if (doc.status !== 'running' || doc.leaseOwner !== owner) {
      throw new StoreError(`Job is ${doc.status} and owned by ${doc.leaseOwner ?? 'nobody'}`, 'INVALID_STATE');
    }
  }
}
