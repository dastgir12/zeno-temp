import { createHash } from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';
import { collections, now, Repository, StoreError, withId } from './base.js';
import type {
  DiscoverUnresolvedDoc,
  IdempotencyKeyDoc,
  JobDoc,
  LeadProviderName,
  ProviderMonthlyUsageDoc,
  WithId,
} from './types.js';

const BATCH_LIMIT = 400;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export function usageMonth(at: number = now()): string {
  const d = new Date(at);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}${m}`;
}

export interface UnresolvedLeadInput {
  username: string;
  displayName: string;
  bio?: string | null;
  location?: string | null;
  followerCount: number;
  followingCount: number;
  isVerified: boolean;
  canDm?: boolean | null;
  profileImageUrl?: string | null;
}

/**
 * Tracks monthly paid discovery budget (`APIFY_MONTHLY_BUDGET_USD`) via
 * atomic reserve-then-reconcile transactions.
 */
export class ProviderUsageRepo extends Repository {
  static docId(provider: LeadProviderName, month: string): string {
    return `${provider}_${month}`;
  }

  async getMonthly(provider: LeadProviderName, month: string = usageMonth()): Promise<ProviderMonthlyUsageDoc | null> {
    const snap = await this.db
      .collection(collections.providerUsage)
      .doc(ProviderUsageRepo.docId(provider, month))
      .get();
    return (snap.data() as ProviderMonthlyUsageDoc | undefined) ?? null;
  }

  /** Atomically reserve `estimatedUsd` if within `monthlyBudgetUsd`. */
  async reserveBudget(args: {
    provider: LeadProviderName;
    estimatedUsd: number;
    monthlyBudgetUsd: number;
    month?: string;
  }): Promise<{ ok: boolean; remainingUsd: number; month: string }> {
    const month = args.month ?? usageMonth();
    const ref = this.db.collection(collections.providerUsage).doc(ProviderUsageRepo.docId(args.provider, month));
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = (snap.data() as ProviderMonthlyUsageDoc | undefined) ?? {
        provider: args.provider,
        month,
        reservedUsd: 0,
        spentUsd: 0,
        leadsFetched: 0,
        runs: 0,
        updatedAt: 0,
      };
      const committed = current.spentUsd + current.reservedUsd;
      if (committed + args.estimatedUsd > args.monthlyBudgetUsd) {
        return {
          ok: false,
          remainingUsd: Math.max(0, Number((args.monthlyBudgetUsd - committed).toFixed(4))),
          month,
        };
      }
      const next: ProviderMonthlyUsageDoc = {
        ...current,
        reservedUsd: Number((current.reservedUsd + args.estimatedUsd).toFixed(4)),
        updatedAt: now(),
      };
      tx.set(ref, next);
      return {
        ok: true,
        remainingUsd: Math.max(0, Number((args.monthlyBudgetUsd - (next.spentUsd + next.reservedUsd)).toFixed(4))),
        month,
      };
    });
  }

  /** Release `reservedUsd` and commit `actualUsd` after a run finishes or fails. */
  async reconcileBudget(args: {
    provider: LeadProviderName;
    month: string;
    reservedUsd: number;
    actualUsd: number;
    leadsFetched: number;
  }): Promise<void> {
    const ref = this.db
      .collection(collections.providerUsage)
      .doc(ProviderUsageRepo.docId(args.provider, args.month));
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = (snap.data() as ProviderMonthlyUsageDoc | undefined) ?? {
        provider: args.provider,
        month: args.month,
        reservedUsd: 0,
        spentUsd: 0,
        leadsFetched: 0,
        runs: 0,
        updatedAt: 0,
      };
      const next: ProviderMonthlyUsageDoc = {
        ...current,
        reservedUsd: Math.max(0, Number((current.reservedUsd - args.reservedUsd).toFixed(4))),
        spentUsd: Number((current.spentUsd + args.actualUsd).toFixed(4)),
        leadsFetched: current.leadsFetched + args.leadsFetched,
        runs: current.runs + 1,
        updatedAt: now(),
      };
      tx.set(ref, next);
    });
  }

  /**
   * Atomically reconcile `providerUsage` AND mark `job.payload.discoverReserved.reconciled = true`
   * in a single Firestore transaction so a crash cannot double-count spend or lose reservations.
   */
  async reconcileJobReservation(args: {
    jobId: string;
    provider: LeadProviderName;
    month: string;
    reservedUsd: number;
    actualUsd: number;
    leadsFetched: number;
    /** When set, verifies the job is running under `owner`; when omitted, verifies `status === 'failed'`. */
    requireRunningOwner?: string;
    /** Skip updating `providerUsage` counters when no USD was reserved or spent. */
    updateUsage?: boolean;
  }): Promise<boolean> {
    const jobRef = this.db.collection(collections.jobs).doc(args.jobId);
    const usageRef = this.db
      .collection(collections.providerUsage)
      .doc(ProviderUsageRepo.docId(args.provider, args.month));

    return this.db.runTransaction(async (tx) => {
      const [jobSnap, usageSnap] = await Promise.all([tx.get(jobRef), tx.get(usageRef)]);
      const job = jobSnap.data() as JobDoc | undefined;
      if (!job) return false;

      if (args.requireRunningOwner !== undefined) {
        if (job.status !== 'running' || job.leaseOwner !== args.requireRunningOwner) {
          return false;
        }
      } else if (job.status !== 'failed') {
        return false;
      }

      const reserved = job.payload.discoverReserved as Record<string, unknown> | undefined;
      if (reserved?.reconciled === true) return false;

      const ts = now();
      if (args.updateUsage !== false) {
        const current = (usageSnap.data() as ProviderMonthlyUsageDoc | undefined) ?? {
          provider: args.provider,
          month: args.month,
          reservedUsd: 0,
          spentUsd: 0,
          leadsFetched: 0,
          runs: 0,
          updatedAt: 0,
        };
        const next: ProviderMonthlyUsageDoc = {
          ...current,
          reservedUsd: Math.max(0, Number((current.reservedUsd - args.reservedUsd).toFixed(4))),
          spentUsd: Number((current.spentUsd + args.actualUsd).toFixed(4)),
          leadsFetched: current.leadsFetched + args.leadsFetched,
          runs: current.runs + 1,
          updatedAt: ts,
        };
        tx.set(usageRef, next);
      }

      tx.update(jobRef, {
        payload: {
          ...job.payload,
          discoverReserved: {
            ...(reserved ?? { rows: 0, usd: args.reservedUsd, month: args.month }),
            reconciled: true,
          },
        },
        updatedAt: ts,
      });
      return true;
    });
  }
}

/** Stores discovered profiles that lack a numeric `xUserId` separately from CRM. */
export class DiscoverUnresolvedRepo extends Repository {
  async addMany(args: {
    tenantId: string;
    jobId: string;
    provider: LeadProviderName;
    leads: UnresolvedLeadInput[];
  }): Promise<number> {
    const col = this.db.collection(collections.discoverUnresolved);
    const ts = now();
    let written = 0;
    for (let i = 0; i < args.leads.length; i += BATCH_LIMIT) {
      const batch = this.db.batch();
      const slice = args.leads.slice(i, i + BATCH_LIMIT);
      for (let j = 0; j < slice.length; j += 1) {
        const lead = slice[j]!;
        const idx = i + j;
        const doc: DiscoverUnresolvedDoc = {
          tenantId: args.tenantId,
          jobId: args.jobId,
          username: lead.username,
          displayName: lead.displayName,
          bio: lead.bio ?? null,
          location: lead.location ?? null,
          followerCount: lead.followerCount,
          followingCount: lead.followingCount,
          isVerified: lead.isVerified,
          canDm: lead.canDm ?? null,
          profileImageUrl: lead.profileImageUrl ?? null,
          provider: args.provider,
          createdAt: ts,
        };
        batch.set(col.doc(`${args.jobId}_${idx}`), doc);
        written += 1;
      }
      await batch.commit();
    }
    return written;
  }

  async listForJob(
    tenantId: string,
    jobId: string,
    args: { limit?: number; after?: string } = {},
  ): Promise<{ leads: WithId<DiscoverUnresolvedDoc>[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(args.limit ?? 100, 1), 500);
    let q = this.db
      .collection(collections.discoverUnresolved)
      .where('tenantId', '==', tenantId)
      .where('jobId', '==', jobId)
      .orderBy('__name__')
      .limit(limit + 1);
    if (args.after) {
      q = q.startAfter(this.db.collection(collections.discoverUnresolved).doc(args.after));
    }
    const snap = await q.get();
    const docs = snap.docs.map((d) => ({ id: d.id, ...(d.data() as DiscoverUnresolvedDoc) }));
    const page = docs.slice(0, limit);
    const last = page[page.length - 1];
    return { leads: page, nextCursor: docs.length > limit && last ? last.id : null };
  }
}

/** Prevents duplicate async job enqueues when a client retries or double-clicks. */
export class IdempotencyRepo extends Repository {
  static idFor(tenantId: string, scope: string, key: string): string {
    const hash = createHash('sha256').update(`${scope}:${key}`, 'utf8').digest('hex').slice(0, 32);
    return `${tenantId}_${hash}`;
  }

  async getJobId(
    tenantId: string,
    scope: string,
    key: string,
    payloadHash?: string,
  ): Promise<string | null> {
    const doc = withId<IdempotencyKeyDoc>(
      await this.db
        .collection(collections.idempotencyKeys)
        .doc(IdempotencyRepo.idFor(tenantId, scope, key))
        .get(),
    );
    if (!doc || doc.tenantId !== tenantId) return null;
    if (doc.expiresAt.toMillis() <= now()) return null;
    if (payloadHash && doc.payloadHash && doc.payloadHash !== payloadHash) {
      throw new StoreError('Idempotency-Key was already used with a different request payload', 'CONFLICT');
    }
    return doc.jobId;
  }

  /** Atomically record `jobId` for `key`, returning the winning `jobId` if raced. */
  async claimOrGet(
    tenantId: string,
    scope: string,
    key: string,
    jobId: string,
    payloadHash?: string,
  ): Promise<string> {
    const ref = this.db
      .collection(collections.idempotencyKeys)
      .doc(IdempotencyRepo.idFor(tenantId, scope, key));
    const ts = now();
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.data() as IdempotencyKeyDoc | undefined;
      if (snap.exists && existing && existing.expiresAt.toMillis() > ts) {
        if (payloadHash && existing.payloadHash && existing.payloadHash !== payloadHash) {
          throw new StoreError('Idempotency-Key was already used with a different request payload', 'CONFLICT');
        }
        return existing.jobId;
      }
      const doc: IdempotencyKeyDoc = {
        tenantId,
        scope,
        jobId,
        ...(payloadHash ? { payloadHash } : {}),
        createdAt: ts,
        expiresAt: Timestamp.fromMillis(ts + IDEMPOTENCY_TTL_MS),
      };
      tx.set(ref, doc);
      return jobId;
    });
  }

  /** Delete an idempotency record only if it still points to `expectedJobId` (e.g. failed enqueue). */
  async release(tenantId: string, scope: string, key: string, expectedJobId: string): Promise<void> {
    const ref = this.db
      .collection(collections.idempotencyKeys)
      .doc(IdempotencyRepo.idFor(tenantId, scope, key));
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const doc = snap.data() as IdempotencyKeyDoc | undefined;
      if (!snap.exists || !doc || doc.tenantId !== tenantId || doc.jobId !== expectedJobId) return;
      tx.delete(ref);
    });
  }
}
