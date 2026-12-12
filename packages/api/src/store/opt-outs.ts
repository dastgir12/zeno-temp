import { collections, now, Repository, StoreError, withId } from './base.js';
import type { OptOutDoc, OptOutSource, WithId } from './types.js';

const X_USER_ID_RE = /^\d+$/;

/** Outcome of {@link OptOutRepo.recordOrUpgrade}. */
export interface RecordOptOutResult {
  /** True when this call created the row. */
  created: boolean;
  /** True when an existing `manual` row was upgraded to `stop_reply`. */
  upgraded: boolean;
}

/** Arguments for creating an opt-out record or upgrading a manual one to a STOP reply. */
export interface RecordOptOutDocArgs {
  tenantId: string;
  xUserId: string;
  source: OptOutSource;
  accountId?: string | null;
  messageId?: string | null;
  createdAt?: number;
}

/**
 * Tenant-scoped DM opt-out store (`optOuts/{tenantId}_{xUserId}`).
 * Covers both CRM leads and non-CRM X users across all accounts in a tenant.
 */
export class OptOutRepo extends Repository {
  /** Deterministic document ID for a tenant + X user pair. */
  static idFor(tenantId: string, xUserId: string): string {
    return `${tenantId}_${xUserId}`;
  }

  /** Fetch an opt-out record scoped to the tenant, or null if absent or malformed. */
  async get(tenantId: string, xUserId: string): Promise<WithId<OptOutDoc> | null> {
    if (!X_USER_ID_RE.test(xUserId)) return null;
    const doc = withId<OptOutDoc>(
      await this.db.collection(collections.optOuts).doc(OptOutRepo.idFor(tenantId, xUserId)).get(),
    );
    return doc && doc.tenantId === tenantId ? doc : null;
  }

  /** True when the X user has an active opt-out record for this tenant. */
  async isOptedOut(tenantId: string, xUserId: string): Promise<boolean> {
    return (await this.get(tenantId, xUserId)) !== null;
  }

  /**
   * Atomically create the opt-out record, or upgrade a `manual` record to `stop_reply`.
   *
   * A STOP from the person outranks an operator's manual opt-out: `manual` rows can be cleared
   * with DELETE /v1/opt-outs/:xUserId, `stop_reply` rows cannot. If a STOP that arrived after a
   * manual opt-out left the row `manual`, an operator could delete it and the STOP would be lost
   * for good, because the sync high-water mark has already moved past that message. So a
   * `stop_reply` call on a `manual` row rewrites source, messageId and accountId. Any other
   * existing row is left untouched (a manual call never downgrades a STOP).
   */
  async recordOrUpgrade(args: RecordOptOutDocArgs): Promise<RecordOptOutResult> {
    if (!X_USER_ID_RE.test(args.xUserId)) {
      throw new StoreError('Invalid numeric X user id', 'VALIDATION');
    }
    const ref = this.db.collection(collections.optOuts).doc(OptOutRepo.idFor(args.tenantId, args.xUserId));
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) {
        const existing = snap.data() as OptOutDoc;
        if (existing.tenantId !== args.tenantId) {
          throw new StoreError('Opt-out belongs to another tenant', 'FORBIDDEN');
        }
        if (existing.source === 'manual' && args.source === 'stop_reply') {
          const upgrade: Partial<OptOutDoc> = {
            source: 'stop_reply',
            accountId: args.accountId ?? null,
            messageId: args.messageId ?? null,
            upgradedAt: args.createdAt ?? now(),
          };
          tx.update(ref, upgrade);
          return { created: false, upgraded: true };
        }
        return { created: false, upgraded: false };
      }
      const doc: OptOutDoc = {
        tenantId: args.tenantId,
        xUserId: args.xUserId,
        source: args.source,
        accountId: args.accountId ?? null,
        messageId: args.messageId ?? null,
        createdAt: args.createdAt ?? now(),
      };
      tx.set(ref, doc);
      return { created: true, upgraded: false };
    });
  }

  /**
   * Remove a manually added opt-out record (`source === 'manual'`).
   * Throws FORBIDDEN if the opt-out originated from a `stop_reply` so regulatory blocks cannot be undone.
   */
  async removeManual(tenantId: string, xUserId: string): Promise<boolean> {
    if (!X_USER_ID_RE.test(xUserId)) {
      throw new StoreError('Invalid numeric X user id', 'VALIDATION');
    }
    const ref = this.db.collection(collections.optOuts).doc(OptOutRepo.idFor(tenantId, xUserId));
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      const existing = snap.data() as OptOutDoc;
      if (existing.tenantId !== tenantId) {
        throw new StoreError('Opt-out belongs to another tenant', 'FORBIDDEN');
      }
      if (existing.source !== 'manual') {
        throw new StoreError('Permanent STOP reply opt-outs cannot be cleared', 'FORBIDDEN');
      }
      tx.delete(ref);
      return true;
    });
  }
}
