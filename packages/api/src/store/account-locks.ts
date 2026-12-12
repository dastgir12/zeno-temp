import { collections, now, Repository } from './base.js';
import type { AccountLockDoc } from './types.js';

/**
 * One machine works one X account at a time. The lock is a document with an
 * expiry, acquired and renewed in transactions; a dead machine's lock simply
 * lapses.
 */
export class AccountLockRepo extends Repository {
  async acquire(accountId: string, owner: string, ttlMs: number): Promise<boolean> {
    const ref = this.db.collection(collections.accountLocks).doc(accountId);
    return this.db.runTransaction(async (tx) => {
      const existing = (await tx.get(ref)).data() as AccountLockDoc | undefined;
      const ts = now();
      if (existing && existing.owner !== owner && existing.expiresAt > ts) {
        return false;
      }
      const doc: AccountLockDoc = {
        owner,
        expiresAt: ts + ttlMs,
        acquiredAt: existing?.owner === owner ? existing.acquiredAt : ts,
      };
      tx.set(ref, doc);
      return true;
    });
  }

  /** Same semantics as acquire for the current owner; false if someone else holds it. */
  async renew(accountId: string, owner: string, ttlMs: number): Promise<boolean> {
    return this.acquire(accountId, owner, ttlMs);
  }

  async release(accountId: string, owner: string): Promise<void> {
    const ref = this.db.collection(collections.accountLocks).doc(accountId);
    await this.db.runTransaction(async (tx) => {
      const existing = (await tx.get(ref)).data() as AccountLockDoc | undefined;
      if (existing && existing.owner === owner) {
        tx.delete(ref);
      }
    });
  }

  async owner(accountId: string): Promise<string | null> {
    const doc = (await this.db.collection(collections.accountLocks).doc(accountId).get()).data() as
      | AccountLockDoc
      | undefined;
    if (!doc || doc.expiresAt <= now()) return null;
    return doc.owner;
  }

  /** Maintenance: delete lapsed locks so the collection does not grow. */
  async sweepExpired(limit = 200): Promise<number> {
    const snap = await this.db
      .collection(collections.accountLocks)
      .where('expiresAt', '<', now())
      .limit(limit)
      .get();
    if (snap.empty) return 0;
    const batch = this.db.batch();
    for (const d of snap.docs) batch.delete(d.ref);
    await batch.commit();
    return snap.size;
  }
}
