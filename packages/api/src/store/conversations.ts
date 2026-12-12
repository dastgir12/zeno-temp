import type { Query } from 'firebase-admin/firestore';
import { collections, now, Repository, StoreError, withId } from './base.js';
import { CrmLeadRepo } from './crm-leads.js';
import { OptOutRepo } from './opt-outs.js';
import type { ConversationDoc, CrmLeadDoc, InboxMode, LeadStatus, OptOutDoc, WithId } from './types.js';

/** Numeric X user id: only one-to-one threads with a person can carry an opt-out. */
const X_USER_ID_RE = /^\d+$/;

const MAX_SCAN_BATCHES = 10;
const PREVIEW_MAX_LEN = 280;

function truncatePreview(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null;
  return text.length > PREVIEW_MAX_LEN ? `${text.slice(0, PREVIEW_MAX_LEN - 1)}…` : text;
}

interface EncodedCursor {
  lastMessageAt: number;
  id: string;
}

function encodeCursor(cursor: EncodedCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): EncodedCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<EncodedCursor>;
    if (
      typeof parsed.lastMessageAt !== 'number' ||
      !Number.isFinite(parsed.lastMessageAt) ||
      typeof parsed.id !== 'string' ||
      !parsed.id ||
      parsed.id.includes('/') ||
      /\s/.test(parsed.id)
    ) {
      throw new Error('invalid inbox cursor');
    }
    return { lastMessageAt: parsed.lastMessageAt, id: parsed.id };
  } catch {
    throw new StoreError('Invalid inbox pagination cursor', 'VALIDATION');
  }
}

/** Input to idempotently project or update one unified inbox conversation. */
export interface UpsertConversationArgs {
  tenantId: string;
  accountId: string;
  conversationId: string;
  counterpartyId: string;
  counterpartyScreenName?: string | null;
  counterpartyDisplayName?: string | null;
  isGroup?: boolean;
  mode: InboxMode;
  lastMessageId?: string | null;
  lastMessageText?: string | null;
  lastMessageDirection?: 'inbound' | 'outbound' | null;
  lastMessageAt: number;
  latestInboundMessageId?: string | null;
  latestInboundMessageAt?: number | null;
  lastReadEventId?: string | null;
  unreadCount: number;
  isUnread: boolean;
  leadStatus?: LeadStatus | null;
}

/** Query filters and pagination arguments for unified inbox listing. */
export interface ListConversationsArgs {
  accountId?: string;
  unread?: boolean;
  leadStatus?: LeadStatus;
  limit?: number;
  after?: string;
}

/**
 * Tenant-scoped unified conversation projection (`conversations/{accountId}_{conversationId}`).
 * Stores normalized thread metadata across cookie-auth and Official OAuth X accounts.
 */
export class ConversationRepo extends Repository {
  /** Deterministic document ID per account + X conversation. */
  static idFor(accountId: string, conversationId: string): string {
    return `${accountId}_${conversationId}`;
  }

  /** Fetch one conversation projection scoped to the tenant, or null if missing. */
  async get(tenantId: string, accountId: string, conversationId: string): Promise<WithId<ConversationDoc> | null> {
    const doc = withId<ConversationDoc>(
      await this.db.collection(collections.conversations).doc(ConversationRepo.idFor(accountId, conversationId)).get(),
    );
    return doc && doc.tenantId === tenantId ? doc : null;
  }

  /**
   * Transactionally upsert a conversation projection, preserving older monotonic timestamps,
   * operator read state, and non-null participant identity metadata.
   * `optedOut` is not taken from the caller: it is read from the canonical `optOuts` row (and
   * the CRM lead flag, which sends also check) inside this transaction. A value sampled by a
   * sync before DELETE /v1/opt-outs can therefore not stick on the badge.
   * Throws `NOT_FOUND` when the owning account no longer exists, so a sync job that was
   * already running when the account was deleted cannot recreate its conversations.
   */
  async upsert(args: UpsertConversationArgs): Promise<WithId<ConversationDoc>> {
    const id = ConversationRepo.idFor(args.accountId, args.conversationId);
    const ref = this.db.collection(collections.conversations).doc(id);
    const accountRef = this.db.collection(collections.accounts).doc(args.accountId);
    // Group conversation ids are numeric too, so the group flag decides, not the id shape.
    const isPersonThread = args.isGroup !== true && X_USER_ID_RE.test(args.counterpartyId);
    const optOutRef = this.db.collection(collections.optOuts).doc(OptOutRepo.idFor(args.tenantId, args.counterpartyId));
    const crmLeadRef = this.db.collection(collections.crmLeads).doc(CrmLeadRepo.idFor(args.tenantId, args.counterpartyId));

    return this.db.runTransaction(async (tx) => {
      const [snap, accountSnap, optOutSnap, crmLeadSnap] = await Promise.all([
        tx.get(ref),
        tx.get(accountRef),
        isPersonThread ? tx.get(optOutRef) : Promise.resolve(null),
        isPersonThread ? tx.get(crmLeadRef) : Promise.resolve(null),
      ]);
      const optOutRow = optOutSnap?.data() as OptOutDoc | undefined;
      const crmLead = crmLeadSnap?.data() as CrmLeadDoc | undefined;
      const optedOut =
        (optOutRow !== undefined && optOutRow.tenantId === args.tenantId) ||
        (crmLead !== undefined && crmLead.tenantId === args.tenantId && crmLead.optedOut === true);
      const account = accountSnap.data() as { tenantId?: string } | undefined;
      if (!account || account.tenantId !== args.tenantId) {
        throw new StoreError('Account no longer exists; conversation not projected', 'NOT_FOUND');
      }
      const existing = snap.data() as ConversationDoc | undefined;
      if (existing && existing.tenantId !== args.tenantId) {
        throw new StoreError('Conversation belongs to another tenant', 'FORBIDDEN');
      }
      const ts = now();

      const useIncomingLast = !existing || args.lastMessageAt >= existing.lastMessageAt;
      const incomingInboundAt = args.latestInboundMessageAt ?? null;
      const existingInboundAt = existing?.latestInboundMessageAt ?? null;
      const useIncomingInbound =
        incomingInboundAt !== null && (existingInboundAt === null || incomingInboundAt >= existingInboundAt);

      const latestInboundMessageId = useIncomingInbound
        ? (args.latestInboundMessageId ?? existing?.latestInboundMessageId ?? null)
        : existingInboundAt !== null
          ? existing!.latestInboundMessageId
          : (args.latestInboundMessageId ?? null);

      // Operator read state wins over a sync pass that has nothing newer to say. Cookie syncs
      // copy X's own unread counters, and official syncs compute them from a read marker taken
      // outside this transaction; both would otherwise undo POST /v1/inbox/:id/read. The
      // thread only becomes unread again when an inbound message newer than the read marker arrives.
      const operatorReadLatest =
        existing?.lastReadEventId != null && existing.lastReadEventId === latestInboundMessageId;

      const lastReadEventId = operatorReadLatest
        ? existing!.lastReadEventId
        : useIncomingLast
          ? args.lastReadEventId !== undefined
            ? args.lastReadEventId
            : (existing?.lastReadEventId ?? null)
          : (existing?.lastReadEventId ?? null);
      const unreadCount = operatorReadLatest
        ? 0
        : useIncomingLast
          ? Math.max(0, args.unreadCount)
          : existing.unreadCount;
      const isUnread = operatorReadLatest ? false : useIncomingLast ? args.isUnread : existing.isUnread;

      const doc: ConversationDoc = {
        tenantId: args.tenantId,
        accountId: args.accountId,
        conversationId: args.conversationId,
        counterpartyId: args.counterpartyId,
        counterpartyScreenName: args.counterpartyScreenName ?? existing?.counterpartyScreenName ?? null,
        counterpartyDisplayName: args.counterpartyDisplayName ?? existing?.counterpartyDisplayName ?? null,
        isGroup: args.isGroup ?? existing?.isGroup ?? false,
        mode: useIncomingLast ? args.mode : existing.mode,
        lastMessageId: useIncomingLast ? (args.lastMessageId ?? existing?.lastMessageId ?? null) : existing.lastMessageId,
        lastMessageText: useIncomingLast
          ? truncatePreview(args.lastMessageText ?? existing?.lastMessageText ?? null)
          : truncatePreview(existing.lastMessageText),
        lastMessageDirection: useIncomingLast
          ? (args.lastMessageDirection ?? existing?.lastMessageDirection ?? null)
          : existing.lastMessageDirection,
        lastMessageAt: useIncomingLast ? args.lastMessageAt : existing.lastMessageAt,
        latestInboundMessageId,
        latestInboundMessageAt: useIncomingInbound ? incomingInboundAt : existingInboundAt,
        lastReadEventId,
        unreadCount,
        isUnread,
        leadStatus: args.leadStatus !== undefined ? args.leadStatus : (existing?.leadStatus ?? null),
        optedOut,
        createdAt: existing?.createdAt ?? ts,
        updatedAt: ts,
      };

      tx.set(ref, doc);
      return { id, ...doc };
    });
  }

  /**
   * Paginated cross-account inbox listing ordered newest-first (`lastMessageAt desc`).
   * Uses one indexed secondary predicate in Firestore plus bounded memory filtering.
   */
  async list(
    tenantId: string,
    args: ListConversationsArgs = {},
  ): Promise<{ conversations: WithId<ConversationDoc>[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
    const decodedCursor = args.after ? decodeCursor(args.after) : null;

    let q: Query = this.db.collection(collections.conversations).where('tenantId', '==', tenantId);
    let appliedSecondary: 'accountId' | 'unread' | 'leadStatus' | null = null;

    if (args.accountId) {
      q = q.where('accountId', '==', args.accountId);
      appliedSecondary = 'accountId';
    } else if (args.unread !== undefined) {
      q = q.where('isUnread', '==', args.unread);
      appliedSecondary = 'unread';
    } else if (args.leadStatus) {
      q = q.where('leadStatus', '==', args.leadStatus);
      appliedSecondary = 'leadStatus';
    }
    q = q.orderBy('lastMessageAt', 'desc').orderBy('__name__', 'desc');

    const matchesRemaining = (doc: ConversationDoc): boolean => {
      if (appliedSecondary !== 'accountId' && args.accountId && doc.accountId !== args.accountId) return false;
      if (appliedSecondary !== 'unread' && args.unread !== undefined && doc.isUnread !== args.unread) return false;
      if (appliedSecondary !== 'leadStatus' && args.leadStatus && doc.leadStatus !== args.leadStatus) return false;
      return true;
    };

    const collected: WithId<ConversationDoc>[] = [];
    let scanCursor = decodedCursor;
    let exhausted = false;
    const scanBatch = Math.min(200, Math.max(limit * 2, 50));
    let batchesScanned = 0;

    while (collected.length < limit + 1 && !exhausted && batchesScanned < MAX_SCAN_BATCHES) {
      batchesScanned += 1;
      let pageQuery = q.limit(scanBatch);
      if (scanCursor) {
        pageQuery = pageQuery.startAfter(scanCursor.lastMessageAt, scanCursor.id);
      }
      const snap = await pageQuery.get();
      if (snap.empty) {
        exhausted = true;
        break;
      }
      for (const conversationSnap of snap.docs) {
        const item: WithId<ConversationDoc> = { id: conversationSnap.id, ...(conversationSnap.data() as ConversationDoc) };
        if (matchesRemaining(item)) {
          collected.push(item);
          if (collected.length >= limit + 1) break;
        }
      }
      if (snap.size < scanBatch) {
        exhausted = true;
      } else {
        const lastRaw = snap.docs[snap.docs.length - 1]!;
        const lastData = lastRaw.data() as ConversationDoc;
        scanCursor = { lastMessageAt: lastData.lastMessageAt, id: lastRaw.id };
      }
    }

    const page = collected.slice(0, limit);
    const hitBatchCap = !exhausted && collected.length <= limit && batchesScanned >= MAX_SCAN_BATCHES;
    const hasMore = collected.length > limit || hitBatchCap;
    const nextCursor =
      hasMore && (page.length > 0 || scanCursor)
        ? encodeCursor(
            collected.length > limit && page.length > 0
              ? { lastMessageAt: page[page.length - 1]!.lastMessageAt, id: page[page.length - 1]!.id }
              : scanCursor!,
          )
        : null;

    return { conversations: page, nextCursor };
  }

  /** Propagate CRM lead status, opt-out, or identity changes onto matching conversations. */
  async updateCounterpartyLeadState(
    tenantId: string,
    counterpartyId: string,
    patch: {
      leadStatus?: LeadStatus | null;
      optedOut?: boolean;
      screenName?: string | null;
      displayName?: string | null;
    },
  ): Promise<number> {
    const snap = await this.db
      .collection(collections.conversations)
      .where('tenantId', '==', tenantId)
      .where('counterpartyId', '==', counterpartyId)
      .get();
    if (snap.empty) return 0;

    const ts = now();
    const update: Record<string, unknown> = { updatedAt: ts };
    if (patch.leadStatus !== undefined) update.leadStatus = patch.leadStatus;
    if (patch.optedOut !== undefined) update.optedOut = patch.optedOut;
    if (patch.screenName) update.counterpartyScreenName = patch.screenName;
    if (patch.displayName) update.counterpartyDisplayName = patch.displayName;

    const BATCH_LIMIT = 450;
    for (let i = 0; i < snap.docs.length; i += BATCH_LIMIT) {
      const batch = this.db.batch();
      for (const doc of snap.docs.slice(i, i + BATCH_LIMIT)) {
        batch.update(doc.ref, update);
      }
      await batch.commit();
    }
    return snap.size;
  }

  /**
   * Mark a conversation read for the tenant and advance `lastReadEventId` to the
   * latest known inbound message so subsequent syncs stay in sync with operator read state.
   */
  async markRead(tenantId: string, conversationDocId: string): Promise<WithId<ConversationDoc> | null> {
    const ref = this.db.collection(collections.conversations).doc(conversationDocId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const existing = snap.data() as ConversationDoc;
      if (existing.tenantId !== tenantId) return null;
      const ts = now();
      const nextReadId = existing.latestInboundMessageId ?? existing.lastReadEventId ?? null;
      const updated: ConversationDoc = {
        ...existing,
        isUnread: false,
        unreadCount: 0,
        lastReadEventId: nextReadId,
        updatedAt: ts,
      };
      tx.update(ref, {
        isUnread: false,
        unreadCount: 0,
        lastReadEventId: nextReadId,
        updatedAt: ts,
      });
      return { id: conversationDocId, ...updated };
    });
  }

  /** Delete all conversation projections belonging to a disconnected/deleted account. */
  async deleteForAccount(accountId: string): Promise<number> {
    const snap = await this.db.collection(collections.conversations).where('accountId', '==', accountId).get();
    if (snap.empty) return 0;
    const BATCH_LIMIT = 450;
    for (let i = 0; i < snap.docs.length; i += BATCH_LIMIT) {
      const batch = this.db.batch();
      for (const doc of snap.docs.slice(i, i + BATCH_LIMIT)) {
        batch.delete(doc.ref);
      }
      await batch.commit();
    }
    return snap.size;
  }
}
