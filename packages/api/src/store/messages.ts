import type { Query } from 'firebase-admin/firestore';
import { collections, newId, now, Repository } from './base.js';
import type { MessageDoc, WithId } from './types.js';

/**
 * Outbound DMs are recorded at send time so a caller can reconcile what
 * went out even if the job result is lost; inbound ones are recorded by
 * inbox sync. The id is deterministic per X message so re-syncs are
 * idempotent.
 */
export class MessageRepo extends Repository {
  static idFor(accountId: string, xMessageId: string): string {
    return `${accountId}_${xMessageId}`;
  }

  async record(args: Omit<MessageDoc, 'createdAt'>): Promise<WithId<MessageDoc>> {
    const id = args.xMessageId ? MessageRepo.idFor(args.accountId, args.xMessageId) : newId();
    const doc: MessageDoc = { ...args, createdAt: now() };
    await this.db.collection(collections.messages).doc(id).set(doc, { merge: true });
    return { id, ...doc };
  }

  /** One recorded message by its X id, or null if this account never saw it. */
  async get(accountId: string, xMessageId: string): Promise<WithId<MessageDoc> | null> {
    const id = MessageRepo.idFor(accountId, xMessageId);
    const snap = await this.db.collection(collections.messages).doc(id).get();
    return snap.exists ? { id, ...(snap.data() as MessageDoc) } : null;
  }

  /**
   * Upgrade an existing message record's `channel` to `'official'` when the
   * official X DM API observes the same event after cookie ingest already stored it.
   */
  async markOfficialChannel(accountId: string, xMessageId: string): Promise<void> {
    const id = MessageRepo.idFor(accountId, xMessageId);
    await this.db.collection(collections.messages).doc(id).update({ channel: 'official' });
  }

  /** Newest-first history of one conversation as this account saw it. */
  async listConversation(accountId: string, conversationId: string, limit = 200): Promise<WithId<MessageDoc>[]> {
    const snap = await this.db
      .collection(collections.messages)
      .where('accountId', '==', accountId)
      .where('conversationId', '==', conversationId)
      .orderBy('sentAt', 'desc')
      .limit(limit)
      .get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as MessageDoc) }));
  }

  async list(
    tenantId: string,
    args: { accountId?: string; conversationId?: string; limit?: number } = {},
  ): Promise<WithId<MessageDoc>[]> {
    let q: Query = this.db.collection(collections.messages).where('tenantId', '==', tenantId);
    if (args.accountId) q = q.where('accountId', '==', args.accountId);
    if (args.conversationId) q = q.where('conversationId', '==', args.conversationId);
    const snap = await q.orderBy('sentAt', 'desc').limit(args.limit ?? 100).get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as MessageDoc) }));
  }
}
