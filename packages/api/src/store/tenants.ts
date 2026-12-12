import { collections, newId, now, Repository, withId } from './base.js';
import type { TenantDoc, TenantLimits, TenantPlan, WithId } from './types.js';

export const DEFAULT_LIMITS: Record<TenantPlan, TenantLimits> = {
  internal: {
    accounts: 50,
    dmPerAccountPerDay: 40,
    followPerAccountPerDay: 30,
    scrapePerAccountPerDay: 2000,
    discoverLeadsPerDay: 10000,
    maxLeadsPerDiscover: 5000,
  },
  starter: {
    accounts: 2,
    dmPerAccountPerDay: 20,
    followPerAccountPerDay: 15,
    scrapePerAccountPerDay: 500,
    discoverLeadsPerDay: 5000,
    maxLeadsPerDiscover: 200,
  },
  pro: {
    accounts: 10,
    dmPerAccountPerDay: 40,
    followPerAccountPerDay: 30,
    scrapePerAccountPerDay: 2000,
    discoverLeadsPerDay: 3000,
    maxLeadsPerDiscover: 1000,
  },
};

/** Resolve discovery quotas with safe defaults for legacy tenant documents. */
export function resolveDiscoverLimits(tenant: Pick<TenantDoc, 'plan' | 'limits'>): {
  discoverLeadsPerDay: number;
  maxLeadsPerDiscover: number;
} {
  const defaults = DEFAULT_LIMITS[tenant.plan];
  return {
    discoverLeadsPerDay: tenant.limits.discoverLeadsPerDay ?? defaults.discoverLeadsPerDay ?? 500,
    maxLeadsPerDiscover: tenant.limits.maxLeadsPerDiscover ?? defaults.maxLeadsPerDiscover ?? 200,
  };
}

export class TenantRepo extends Repository {
  async create(args: { name: string; plan?: TenantPlan; limits?: Partial<TenantLimits> }): Promise<WithId<TenantDoc>> {
    const plan = args.plan ?? 'starter';
    const ts = now();
    const doc: TenantDoc = {
      name: args.name,
      plan,
      status: 'active',
      limits: { ...DEFAULT_LIMITS[plan], ...(args.limits ?? {}) },
      createdAt: ts,
      updatedAt: ts,
    };
    const id = newId();
    await this.db.collection(collections.tenants).doc(id).set(doc);
    return { id, ...doc };
  }

  async list(): Promise<WithId<TenantDoc>[]> {
    const snap = await this.db.collection(collections.tenants).orderBy('createdAt', 'desc').limit(200).get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as TenantDoc) }));
  }

  async get(tenantId: string): Promise<WithId<TenantDoc> | null> {
    return withId<TenantDoc>(await this.db.collection(collections.tenants).doc(tenantId).get());
  }

  async setStatus(tenantId: string, status: TenantDoc['status']): Promise<void> {
    await this.db.collection(collections.tenants).doc(tenantId).update({ status, updatedAt: now() });
  }

  async updateLimits(tenantId: string, limits: Partial<TenantLimits>): Promise<void> {
    const ref = this.db.collection(collections.tenants).doc(tenantId);
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.data() as TenantDoc | undefined;
      if (!current) return;
      tx.update(ref, { limits: { ...current.limits, ...limits }, updatedAt: now() });
    });
  }
}
