import { FieldValue } from 'firebase-admin/firestore';
import { localDay } from '../dispatcher/window.js';
import { collections, now, Repository } from './base.js';
import type { DailyUsageDoc, UsageKind } from './types.js';

/**
 * The usage day for an instant, in the account's time zone (YYYYMMDD).
 * Quotas reset at the account's local midnight, so an account in Sydney
 * and one in New York never share a day boundary.
 */
export function usageDay(at: number = now(), timeZone = 'UTC'): string {
  return localDay(at, timeZone);
}

export function usageDocId(accountId: string, day: string): string {
  return `${accountId}_${day}`;
}

const EMPTY: Omit<DailyUsageDoc, 'tenantId' | 'accountId' | 'day' | 'updatedAt'> = {
  dm: 0,
  follow: 0,
  scrape: 0,
  lookup: 0,
  discover: 0,
};

/**
 * Per-account, per-local-day counters. `reserve` is the quota gate: it only
 * increments when the result stays within the limit, inside a transaction,
 * so two workers cannot both take the last slot. Every method takes the
 * account's time zone so "today" means the account's today.
 */
export class DailyUsageRepo extends Repository {
  async get(accountId: string, timeZone = 'UTC', at: number = now()): Promise<DailyUsageDoc | null> {
    const snap = await this.db.collection(collections.dailyUsage).doc(usageDocId(accountId, usageDay(at, timeZone))).get();
    return (snap.data() as DailyUsageDoc | undefined) ?? null;
  }

  /** Unconditional increment for counters that are informational (lookups, scrapes). */
  async increment(args: { tenantId: string; accountId: string; kind: UsageKind; by?: number; timeZone?: string }): Promise<void> {
    const day = usageDay(now(), args.timeZone ?? 'UTC');
    const ref = this.db.collection(collections.dailyUsage).doc(usageDocId(args.accountId, day));
    await ref.set(
      {
        ...EMPTY,
        tenantId: args.tenantId,
        accountId: args.accountId,
        day,
        [args.kind]: FieldValue.increment(args.by ?? 1),
        updatedAt: now(),
      },
      { mergeFields: ['tenantId', 'accountId', 'day', args.kind, 'updatedAt'] },
    );
  }

  /**
   * Gives back one unit taken by `reserve` when the action it was reserved
   * for did not happen (X refused it, the recipient was unavailable, the
   * request failed). Never goes below zero.
   */
  async release(args: { tenantId: string; accountId: string; kind: UsageKind; timeZone?: string }): Promise<void> {
    const day = usageDay(now(), args.timeZone ?? 'UTC');
    const ref = this.db.collection(collections.dailyUsage).doc(usageDocId(args.accountId, day));
    await this.db.runTransaction(async (tx) => {
      const current = (await tx.get(ref)).data() as DailyUsageDoc | undefined;
      const used = current?.[args.kind] ?? 0;
      if (!current || used <= 0) return;
      tx.update(ref, { [args.kind]: used - 1, updatedAt: now() });
    });
  }

  /**
   * Take `amount` units of `kind` if `used + amount <= limit`. Returns new
   * total on success or null when the daily quota is exhausted.
   */
  async reserveAmount(args: {
    tenantId: string;
    accountId: string;
    kind: UsageKind;
    amount: number;
    limit: number;
    timeZone?: string;
  }): Promise<number | null> {
    const day = usageDay(now(), args.timeZone ?? 'UTC');
    const ref = this.db.collection(collections.dailyUsage).doc(usageDocId(args.accountId, day));
    return this.db.runTransaction(async (tx) => {
      const current = (await tx.get(ref)).data() as DailyUsageDoc | undefined;
      const used = current?.[args.kind] ?? 0;
      if (used + args.amount > args.limit) return null;
      const doc: DailyUsageDoc = {
        ...EMPTY,
        ...(current ?? {}),
        tenantId: args.tenantId,
        accountId: args.accountId,
        day,
        [args.kind]: used + args.amount,
        updatedAt: now(),
      };
      tx.set(ref, doc);
      return used + args.amount;
    });
  }

  /** Give back `amount` unused units (clamped at zero). */
  async releaseAmount(args: {
    tenantId: string;
    accountId: string;
    kind: UsageKind;
    amount: number;
    timeZone?: string;
  }): Promise<void> {
    if (args.amount <= 0) return;
    const day = usageDay(now(), args.timeZone ?? 'UTC');
    const ref = this.db.collection(collections.dailyUsage).doc(usageDocId(args.accountId, day));
    await this.db.runTransaction(async (tx) => {
      const current = (await tx.get(ref)).data() as DailyUsageDoc | undefined;
      const used = current?.[args.kind] ?? 0;
      if (!current || used <= 0) return;
      tx.update(ref, { [args.kind]: Math.max(0, used - args.amount), updatedAt: now() });
    });
  }

  /**
   * Take one unit of `kind` if `used + 1 <= limit`. Returns the new count on
   * success or null when the quota is exhausted.
   */
  async reserve(args: {
    tenantId: string;
    accountId: string;
    kind: UsageKind;
    limit: number;
    timeZone?: string;
  }): Promise<number | null> {
    return this.reserveAmount({ ...args, amount: 1 });
  }
}
