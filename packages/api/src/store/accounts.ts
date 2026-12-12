import { FieldPath } from 'firebase-admin/firestore';
import { isValidTimeZone } from '../dispatcher/window.js';
import { collections, newId, now, Repository, StoreError, withId } from './base.js';
import type {
  AccountDoc,
  AccountStatus,
  CookieInboxKind,
  CookieInboxSyncState,
  OfficialDmSyncState,
  TenantDoc,
  WithId,
} from './types.js';

/** Upper-case two-letter country or null; anything else is rejected. */
export function normalizeCountry(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  const cc = value.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) throw new StoreError(`Invalid country code: ${value}`, 'VALIDATION');
  return cc;
}

/** An IANA zone name the runtime knows, or null. */
export function normalizeTimeZone(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.trim() === '') return null;
  const tz = value.trim();
  if (!isValidTimeZone(tz)) {
    throw new StoreError(`Unknown time zone: ${value}. Use an IANA name such as Australia/Sydney`, 'VALIDATION');
  }
  return tz;
}

/** A local HH:MM window, or null for the service default. */
export function normalizeSendWindow(
  value: { start: string; end: string } | null | undefined,
): { start: string; end: string } | null {
  if (value === null || value === undefined) return null;
  const ok = (s: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
  if (!ok(value.start) || !ok(value.end)) {
    throw new StoreError('sendWindow start and end must be HH:MM (24-hour)', 'VALIDATION');
  }
  return { start: value.start, end: value.end };
}

export interface AccountSettingsPatch {
  displayName?: string;
  dmPerDay?: number | null;
  followPerDay?: number | null;
  country?: string | null;
  timezone?: string | null;
  sendWindow?: { start: string; end: string } | null;
}

export class AccountRepo extends Repository {
  /** Per-account settings a caller may change after connecting. */
  async updateSettings(accountId: string, patch: AccountSettingsPatch): Promise<void> {
    const update: Record<string, unknown> = { updatedAt: now() };
    if (patch.displayName !== undefined) update.displayName = patch.displayName;
    if (patch.dmPerDay !== undefined) update.dmPerDay = patch.dmPerDay;
    if (patch.followPerDay !== undefined) update.followPerDay = patch.followPerDay;
    if (patch.country !== undefined) update.country = normalizeCountry(patch.country);
    if (patch.timezone !== undefined) update.timezone = normalizeTimeZone(patch.timezone);
    if (patch.sendWindow !== undefined) update.sendWindow = normalizeSendWindow(patch.sendWindow);
    await this.db.collection(collections.accounts).doc(accountId).update(update);
  }

  /**
   * Creates an account for a tenant, enforcing the tenant's account limit in
   * a transaction so two concurrent imports cannot both slip under it.
   */
  async create(args: {
    tenantId: string;
    xUserId: string;
    screenName: string;
    displayName?: string;
    country?: string | null;
    timezone?: string | null;
    sendWindow?: { start: string; end: string } | null;
  }): Promise<WithId<AccountDoc>> {
    const tenantRef = this.db.collection(collections.tenants).doc(args.tenantId);
    const accounts = this.db.collection(collections.accounts);
    const id = newId();
    const ts = now();
    const doc: AccountDoc = {
      tenantId: args.tenantId,
      xUserId: args.xUserId,
      screenName: args.screenName,
      displayName: args.displayName ?? args.screenName,
      status: 'active',
      dmPerDay: null,
      followPerDay: null,
      country: normalizeCountry(args.country),
      timezone: normalizeTimeZone(args.timezone),
      sendWindow: normalizeSendWindow(args.sendWindow),
      createdAt: ts,
      updatedAt: ts,
      lastVerifiedAt: ts,
      lastInboxSyncAt: 0,
      lastError: null,
    };

    await this.db.runTransaction(async (tx) => {
      const tenant = (await tx.get(tenantRef)).data() as TenantDoc | undefined;
      if (!tenant) throw new StoreError('Tenant not found', 'NOT_FOUND');
      if (tenant.status !== 'active') throw new StoreError('Tenant is suspended', 'FORBIDDEN');

      const existing = await tx.get(
        accounts.where('tenantId', '==', args.tenantId).where('xUserId', '==', args.xUserId).limit(1),
      );
      if (!existing.empty) {
        throw new StoreError(`X account @${args.screenName} is already connected`, 'CONFLICT');
      }
      const count = await tx.get(accounts.where('tenantId', '==', args.tenantId).count());
      if (count.data().count >= tenant.limits.accounts) {
        throw new StoreError(`Account limit of ${tenant.limits.accounts} reached`, 'LIMIT_EXCEEDED');
      }
      tx.set(accounts.doc(id), doc);
    });
    return { id, ...doc };
  }

  /** Tenant-scoped read: a foreign account id reads as not found. */
  async get(tenantId: string, accountId: string): Promise<WithId<AccountDoc> | null> {
    const doc = withId<AccountDoc>(await this.db.collection(collections.accounts).doc(accountId).get());
    return doc && doc.tenantId === tenantId ? doc : null;
  }

  /** Unscoped read for the worker path, which is keyed by job, not caller. */
  async getUnscoped(accountId: string): Promise<WithId<AccountDoc> | null> {
    return withId<AccountDoc>(await this.db.collection(collections.accounts).doc(accountId).get());
  }

  async list(tenantId: string): Promise<WithId<AccountDoc>[]> {
    const snap = await this.db.collection(collections.accounts).where('tenantId', '==', tenantId).get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as AccountDoc) }));
  }

  /** Unscoped list of active accounts ordered oldest-synced first for background inbox sync scheduling. */
  async listDueForInboxSync(cutoff: number, limit = 200): Promise<WithId<AccountDoc>[]> {
    const snap = await this.db
      .collection(collections.accounts)
      .where('status', '==', 'active')
      .where('lastInboxSyncAt', '<=', cutoff)
      .orderBy('lastInboxSyncAt', 'asc')
      .limit(limit)
      .get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as AccountDoc) }));
  }

  /** Unscoped list of active accounts across tenants for background sync scheduling. */
  async listActive(limit = 200): Promise<WithId<AccountDoc>[]> {
    const snap = await this.db
      .collection(collections.accounts)
      .where('status', '==', 'active')
      .limit(limit)
      .get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as AccountDoc) }));
  }

  /**
   * One-off repair for accounts created before background inbox sync existed. Firestore range
   * filters skip documents where `lastInboxSyncAt` is missing or null, so `listDueForInboxSync`
   * could never return them. Walks every account in id order and sets the field to 0
   * (meaning "never synced, due now"). Idempotent; returns how many documents were repaired.
   */
  async backfillInboxSyncCursor(pageSize = 300): Promise<number> {
    let repaired = 0;
    let lastId: string | null = null;
    for (;;) {
      let pageQuery = this.db.collection(collections.accounts).orderBy('__name__').limit(pageSize);
      if (lastId) pageQuery = pageQuery.startAfter(lastId);
      const snap = await pageQuery.get();
      if (snap.empty) break;

      const batch = this.db.batch();
      let pending = 0;
      for (const accountSnap of snap.docs) {
        const value = (accountSnap.data() as AccountDoc).lastInboxSyncAt;
        if (typeof value !== 'number') {
          batch.update(accountSnap.ref, { lastInboxSyncAt: 0 });
          pending += 1;
        }
      }
      if (pending > 0) await batch.commit();
      repaired += pending;

      if (snap.size < pageSize) break;
      lastId = snap.docs[snap.docs.length - 1]!.id;
    }
    return repaired;
  }

  /** Persist official DM sync progress (high-water mark and optional resume page) for one account. */
  async setOfficialDmSyncState(accountId: string, state: OfficialDmSyncState): Promise<void> {
    await this.db.collection(collections.accounts).doc(accountId).update({ officialDmSync: state });
  }

  /** Persist cookie inbox sync progress for one inbox kind (trusted or untrusted) of one account. */
  async setCookieInboxSyncState(accountId: string, kind: CookieInboxKind, state: CookieInboxSyncState): Promise<void> {
    await this.db
      .collection(collections.accounts)
      .doc(accountId)
      .update(new FieldPath('cookieInboxSync', kind), state);
  }

  /** Record when this account's inbox was last synced cleanly. */
  async touchInboxSynced(accountId: string, syncedAt = now()): Promise<void> {
    await this.db.collection(collections.accounts).doc(accountId).update({
      lastInboxSyncAt: syncedAt,
      updatedAt: syncedAt,
    });
  }

  async setStatus(accountId: string, status: AccountStatus, lastError: string | null = null): Promise<void> {
    await this.db.collection(collections.accounts).doc(accountId).update({ status, lastError, updatedAt: now() });
  }

  /**
   * A cheap "the session just proved itself" refresh for the worker path: a
   * completed cookie job means X accepted the session, so bump lastVerifiedAt
   * and clear any stale error, without touching screenName or status. Only
   * meaningful for an already-active account.
   */
  async touchVerified(accountId: string): Promise<void> {
    const ts = now();
    await this.db
      .collection(collections.accounts)
      .doc(accountId)
      .update({ lastVerifiedAt: ts, lastError: null, updatedAt: ts });
  }

  async markVerified(accountId: string, screenName?: string): Promise<void> {
    const ts = now();
    await this.db
      .collection(collections.accounts)
      .doc(accountId)
      .update({
        status: 'active',
        lastError: null,
        lastVerifiedAt: ts,
        updatedAt: ts,
        ...(screenName ? { screenName } : {}),
      });
  }

  async delete(tenantId: string, accountId: string): Promise<void> {
    const ref = this.db.collection(collections.accounts).doc(accountId);
    await this.db.runTransaction(async (tx) => {
      const doc = (await tx.get(ref)).data() as AccountDoc | undefined;
      if (!doc || doc.tenantId !== tenantId) throw new StoreError('Account not found', 'NOT_FOUND');
      tx.delete(ref);
      tx.delete(this.db.collection(collections.sessions).doc(accountId));
      tx.delete(this.db.collection(collections.oauthTokens).doc(accountId));
      tx.delete(this.db.collection(collections.proxyAssignments).doc(accountId));
      tx.delete(this.db.collection(collections.accountLocks).doc(accountId));
    });
  }
}
