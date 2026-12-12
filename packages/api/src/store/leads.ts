import type { XLead } from '@xeno/x-client';
import { collections, now, Repository } from './base.js';
import type { LeadDoc, WithId } from './types.js';

const BATCH_LIMIT = 400;

/** Scrape output. One document per (scrape job, X user), so re-runs are idempotent. */
export class LeadRepo extends Repository {
  static idFor(scrapeJobId: string, xUserId: string): string {
    return `${scrapeJobId}_${xUserId}`;
  }

  /** Writes a page of leads in batches. Returns how many were written. */
  async addMany(args: { tenantId: string; scrapeJobId: string; leads: XLead[] }): Promise<number> {
    const col = this.db.collection(collections.leads);
    const ts = now();
    let written = 0;
    for (let i = 0; i < args.leads.length; i += BATCH_LIMIT) {
      const batch = this.db.batch();
      for (const lead of args.leads.slice(i, i + BATCH_LIMIT)) {
        const doc: LeadDoc = {
          tenantId: args.tenantId,
          scrapeJobId: args.scrapeJobId,
          xUserId: lead.xUserId,
          username: lead.username,
          displayName: lead.displayName,
          bio: lead.bio ?? null,
          location: lead.location ?? null,
          followerCount: lead.followerCount,
          followingCount: lead.followingCount,
          isVerified: lead.isVerified,
          canDm: lead.canDm ?? null,
          profileImageUrl: lead.profileImageUrl ?? null,
          createdAt: ts,
        };
        batch.set(col.doc(LeadRepo.idFor(args.scrapeJobId, lead.xUserId)), doc);
        written += 1;
      }
      await batch.commit();
    }
    return written;
  }

  /** Tenant-scoped page of a scrape's leads, ordered by insertion. */
  async listForScrape(
    tenantId: string,
    scrapeJobId: string,
    args: { limit?: number; after?: string } = {},
  ): Promise<{ leads: WithId<LeadDoc>[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(args.limit ?? 100, 1), 500);
    let q = this.db
      .collection(collections.leads)
      .where('tenantId', '==', tenantId)
      .where('scrapeJobId', '==', scrapeJobId)
      .orderBy('__name__')
      .limit(limit + 1);
    if (args.after) {
      q = q.startAfter(this.db.collection(collections.leads).doc(args.after));
    }
    const snap = await q.get();
    const docs = snap.docs.map((d) => ({ id: d.id, ...(d.data() as LeadDoc) }));
    const page = docs.slice(0, limit);
    const last = page[page.length - 1];
    return { leads: page, nextCursor: docs.length > limit && last ? last.id : null };
  }
}
