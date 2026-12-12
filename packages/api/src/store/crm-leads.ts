import type { XLead } from '@xeno/x-client';
import type { Query } from 'firebase-admin/firestore';
import { collections, newId, now, Repository, StoreError, withId } from './base.js';
import type { CrmLeadDoc, LeadDoc, LeadNoteDoc, LeadStatus, WithId } from './types.js';

export const MAX_TAGS_PER_LEAD = 20;
export const MAX_TAG_LENGTH = 32;
export const MAX_SCAN_BATCHES = 10;
const MAX_SOURCES_PER_LEAD = 16;
const UPSERT_CHUNK_SIZE = 50;
const BATCH_CHUNK_SIZE = 25;

export function isNumericXUserId(value: string): boolean {
  return /^\d+$/.test(value);
}

/** Normalize and validate a CRM tag (trimmed, lowercased, max 32 chars). */
export function normalizeTag(raw: string): string {
  const tag = raw.trim().toLowerCase();
  if (!tag) {
    throw new StoreError('Tags cannot be empty', 'VALIDATION');
  }
  if (tag.length > MAX_TAG_LENGTH) {
    throw new StoreError(`Tag '${tag.slice(0, 16)}...' exceeds ${MAX_TAG_LENGTH} characters`, 'VALIDATION');
  }
  return tag;
}

/** Normalize, deduplicate, and enforce per-lead tag limits. */
export function normalizeTagList(tags: string[]): string[] {
  const out = [...new Set(tags.map(normalizeTag))];
  if (out.length > MAX_TAGS_PER_LEAD) {
    throw new StoreError(`A lead may have at most ${MAX_TAGS_PER_LEAD} tags`, 'VALIDATION');
  }
  return out;
}

interface EncodedCursor {
  mode: 'q' | 'recent';
  id: string;
  lastSeenAt?: number;
  usernameLower?: string;
}

function encodeCursor(cursor: EncodedCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string, expectedMode: 'q' | 'recent'): EncodedCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<EncodedCursor>;
    if (
      parsed.mode !== expectedMode ||
      typeof parsed.id !== 'string' ||
      !parsed.id ||
      parsed.id.includes('/') ||
      /\s/.test(parsed.id)
    ) {
      throw new Error('invalid cursor mode');
    }
    if (expectedMode === 'recent' && typeof parsed.lastSeenAt !== 'number') {
      throw new Error('missing lastSeenAt');
    }
    if (expectedMode === 'q' && typeof parsed.usernameLower !== 'string') {
      throw new Error('missing usernameLower');
    }
    return parsed as EncodedCursor;
  } catch {
    throw new StoreError('Invalid pagination cursor for the current query', 'VALIDATION');
  }
}

export interface UpsertCrmLeadsArgs {
  tenantId: string;
  leads: XLead[];
  source: string;
  scrapeJobId?: string | null;
  /** Backfill mode avoids bumping `seenCount`/`lastSeenAt` on leads already in CRM. */
  isBackfill?: boolean;
  /** Optional creation timestamps keyed by `xUserId` (used for historical backfill). */
  createdAtByUserId?: ReadonlyMap<string, number>;
}

export interface ListCrmLeadsArgs {
  statuses?: LeadStatus[];
  canDm?: boolean;
  optedOut?: boolean;
  tag?: string;
  source?: string;
  q?: string;
  limit?: number;
  after?: string;
  /** Cap on filtered Firestore scan batches per call (default `MAX_SCAN_BATCHES`). */
  maxScanBatches?: number;
  /** Page size per scan iteration (defaults to heuristic up to 200). */
  scanBatchSize?: number;
}

export interface PatchCrmLeadArgs {
  status?: LeadStatus;
  tags?: string[];
  addTags?: string[];
  removeTags?: string[];
  optedOut?: boolean;
  actor?: 'user' | 'system';
}

export type BulkPatchItemResult =
  | { id: string; ok: true }
  | { id: string; ok: false; error: 'not_found' | 'forbidden' | 'validation'; message: string };

export interface CrmLeadSummary {
  total: number;
  byStatus: Record<LeadStatus, number>;
  optedOut: number;
  canDm: number;
}

/**
 * Deduplicated tenant CRM lead repository (`crmLeads/{tenantId}_{xUserId}`).
 * Separates immutable-on-create CRM fields from refreshable profile fields
 * inside transactions, and enforces sticky `stop_reply` opt-outs.
 */
export class CrmLeadRepo extends Repository {
  static idFor(tenantId: string, xUserId: string): string {
    return `${tenantId}_${xUserId}`;
  }

  /**
   * Idempotently upsert normalized leads into the tenant CRM in bounded
   * transactional chunks. Preserves existing CRM status, tags, notes, and
   * sticky opt-out state.
   */
  async upsertMany(args: UpsertCrmLeadsArgs): Promise<{ created: number; updated: number; skippedInvalid: number }> {
    const normalizedSource = args.source.trim().toLowerCase().slice(0, 48) || 'unknown';
    const byId = new Map<string, XLead>();
    let skippedInvalid = 0;
    for (const lead of args.leads) {
      if (!isNumericXUserId(lead.xUserId)) {
        skippedInvalid += 1;
        continue;
      }
      byId.set(lead.xUserId, lead);
    }

    const unique = [...byId.values()];
    const col = this.db.collection(collections.crmLeads);
    let created = 0;
    let updated = 0;

    for (let i = 0; i < unique.length; i += UPSERT_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + UPSERT_CHUNK_SIZE);
      const chunkCounts = await this.db.runTransaction(async (tx) => {
        const ts = now();
        const refs = chunk.map((l) => col.doc(CrmLeadRepo.idFor(args.tenantId, l.xUserId)));
        const snaps = await tx.getAll(...refs);
        let chunkCreated = 0;
        let chunkUpdated = 0;

        for (let idx = 0; idx < chunk.length; idx += 1) {
          const lead = chunk[idx]!;
          const snap = snaps[idx]!;
          const ref = refs[idx]!;
          const seenAt = args.createdAtByUserId?.get(lead.xUserId) ?? ts;

          if (!snap.exists) {
            const doc: CrmLeadDoc = {
              tenantId: args.tenantId,
              xUserId: lead.xUserId,
              username: lead.username,
              usernameLower: lead.username.trim().toLowerCase(),
              displayName: lead.displayName,
              bio: lead.bio ?? null,
              location: lead.location ?? null,
              followerCount: lead.followerCount,
              followingCount: lead.followingCount,
              isVerified: lead.isVerified,
              canDm: lead.canDm ?? null,
              profileImageUrl: lead.profileImageUrl ?? null,
              status: 'new',
              statusUpdatedAt: ts,
              statusUpdatedBy: 'system',
              tags: [],
              optedOut: false,
              optOutSource: null,
              optedOutAt: null,
              sources: [normalizedSource],
              lastScrapeJobId: args.scrapeJobId ?? null,
              seenCount: 1,
              firstSeenAt: seenAt,
              lastSeenAt: seenAt,
              contactedByAccountIds: [],
              noteCount: 0,
              createdAt: ts,
              updatedAt: ts,
            };
            tx.set(ref, doc);
            chunkCreated += 1;
          } else {
            const existing = snap.data() as CrmLeadDoc;
            if (args.isBackfill) {
              continue;
            }
            const sameJob = Boolean(args.scrapeJobId && existing.lastScrapeJobId === args.scrapeJobId);
            const nextSources =
              sameJob || existing.sources.includes(normalizedSource)
                ? existing.sources
                : existing.sources.length < MAX_SOURCES_PER_LEAD
                  ? [...existing.sources, normalizedSource]
                  : existing.sources;
            tx.update(ref, {
              username: lead.username,
              usernameLower: lead.username.trim().toLowerCase(),
              displayName: lead.displayName,
              ...(lead.bio !== undefined && lead.bio !== null ? { bio: lead.bio } : {}),
              ...(lead.location !== undefined && lead.location !== null ? { location: lead.location } : {}),
              ...(lead.followerCount > 0 || existing.followerCount === 0
                ? { followerCount: lead.followerCount }
                : {}),
              ...(lead.followingCount > 0 || existing.followingCount === 0
                ? { followingCount: lead.followingCount }
                : {}),
              isVerified: lead.isVerified || existing.isVerified,
              ...(lead.canDm !== undefined && lead.canDm !== null ? { canDm: lead.canDm } : {}),
              ...(lead.profileImageUrl !== undefined && lead.profileImageUrl !== null
                ? { profileImageUrl: lead.profileImageUrl }
                : {}),
              sources: nextSources,
              ...(args.scrapeJobId !== undefined && !args.isBackfill ? { lastScrapeJobId: args.scrapeJobId } : {}),
              ...(args.isBackfill || sameJob
                ? {}
                : { seenCount: existing.seenCount + 1, lastSeenAt: ts }),
              updatedAt: ts,
            });
            chunkUpdated += 1;
          }
        }
        return { chunkCreated, chunkUpdated };
      });
      created += chunkCounts.chunkCreated;
      updated += chunkCounts.chunkUpdated;
    }

    return { created, updated, skippedInvalid };
  }

  /** Tenant-scoped single lead read by numeric `xUserId`. */
  async get(tenantId: string, xUserId: string): Promise<WithId<CrmLeadDoc> | null> {
    if (!isNumericXUserId(xUserId)) return null;
    const doc = withId<CrmLeadDoc>(
      await this.db.collection(collections.crmLeads).doc(CrmLeadRepo.idFor(tenantId, xUserId)).get(),
    );
    return doc && doc.tenantId === tenantId ? doc : null;
  }

  /**
   * Tenant-scoped paginated CRM listing with indexed sorting and opaque cursor.
   * - With `q`: prefix search on `usernameLower`, ordered by `usernameLower asc`.
   * - Without `q`: ordered by `lastSeenAt desc`.
   */
  async list(
    tenantId: string,
    args: ListCrmLeadsArgs = {},
  ): Promise<{ leads: WithId<CrmLeadDoc>[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
    const rawQ = args.q?.trim().replace(/^@/, '').toLowerCase();
    const mode: 'q' | 'recent' = rawQ ? 'q' : 'recent';
    const decodedCursor = args.after ? decodeCursor(args.after, mode) : null;
    const normalizedTag = args.tag ? normalizeTag(args.tag) : undefined;
    const normalizedSource = args.source?.trim().toLowerCase() || undefined;

    const col = this.db.collection(collections.crmLeads);
    let q: Query = col.where('tenantId', '==', tenantId);

    // Choose at most one indexed secondary predicate to match firestore.indexes.json,
    // and evaluate any remaining filters deterministically while paging.
    let appliedSecondary: 'statuses' | 'canDm' | 'optedOut' | 'tag' | 'source' | null = null;
    if (mode === 'recent') {
      if (args.statuses && args.statuses.length === 1) {
        q = q.where('status', '==', args.statuses[0]);
        appliedSecondary = 'statuses';
      } else if (args.statuses && args.statuses.length > 1) {
        q = q.where('status', 'in', args.statuses);
        appliedSecondary = 'statuses';
      } else if (args.canDm !== undefined) {
        q = q.where('canDm', '==', args.canDm);
        appliedSecondary = 'canDm';
      } else if (args.optedOut !== undefined) {
        q = q.where('optedOut', '==', args.optedOut);
        appliedSecondary = 'optedOut';
      } else if (normalizedTag) {
        q = q.where('tags', 'array-contains', normalizedTag);
        appliedSecondary = 'tag';
      } else if (normalizedSource) {
        q = q.where('sources', 'array-contains', normalizedSource);
        appliedSecondary = 'source';
      }
      q = q.orderBy('lastSeenAt', 'desc').orderBy('__name__', 'desc');
    } else {
      q = q
        .where('usernameLower', '>=', rawQ)
        .where('usernameLower', '<', `${rawQ}\uf8ff`)
        .orderBy('usernameLower', 'asc')
        .orderBy('__name__', 'asc');
    }

    const matchesRemaining = (lead: CrmLeadDoc): boolean => {
      if (appliedSecondary !== 'statuses' && args.statuses && args.statuses.length > 0) {
        if (!args.statuses.includes(lead.status)) return false;
      }
      if (appliedSecondary !== 'canDm' && args.canDm !== undefined && lead.canDm !== args.canDm) {
        return false;
      }
      if (appliedSecondary !== 'optedOut' && args.optedOut !== undefined && lead.optedOut !== args.optedOut) {
        return false;
      }
      if (appliedSecondary !== 'tag' && normalizedTag && !lead.tags.includes(normalizedTag)) {
        return false;
      }
      if (appliedSecondary !== 'source' && normalizedSource && !lead.sources.includes(normalizedSource)) {
        return false;
      }
      return true;
    };

    const collected: WithId<CrmLeadDoc>[] = [];
    let scanCursor = decodedCursor;
    let exhausted = false;
    const scanBatch = Math.min(200, Math.max(args.scanBatchSize ?? Math.max(limit * 2, 50), 1));
    const maxBatches = Math.max(1, args.maxScanBatches ?? MAX_SCAN_BATCHES);
    let batchesScanned = 0;

    while (collected.length < limit + 1 && !exhausted && batchesScanned < maxBatches) {
      batchesScanned += 1;
      let pageQuery = q.limit(scanBatch);
      if (scanCursor) {
        pageQuery =
          mode === 'recent'
            ? pageQuery.startAfter(scanCursor.lastSeenAt, scanCursor.id)
            : pageQuery.startAfter(scanCursor.usernameLower, scanCursor.id);
      }
      const snap = await pageQuery.get();
      if (snap.empty) {
        exhausted = true;
        break;
      }
      for (const d of snap.docs) {
        const item: WithId<CrmLeadDoc> = { id: d.id, ...(d.data() as CrmLeadDoc) };
        if (matchesRemaining(item)) {
          collected.push(item);
          if (collected.length >= limit + 1) break;
        }
      }
      if (snap.size < scanBatch) {
        exhausted = true;
      } else {
        const lastRaw = snap.docs[snap.docs.length - 1]!;
        const lastData = lastRaw.data() as CrmLeadDoc;
        scanCursor =
          mode === 'recent'
            ? { mode: 'recent', lastSeenAt: lastData.lastSeenAt, id: lastRaw.id }
            : { mode: 'q', usernameLower: lastData.usernameLower, id: lastRaw.id };
      }
    }

    const page = collected.slice(0, limit);
    const hitBatchCap = !exhausted && collected.length <= limit && batchesScanned >= maxBatches;
    const hasMore = collected.length > limit || hitBatchCap;
    const nextCursor =
      hasMore && (page.length > 0 || scanCursor)
        ? encodeCursor(
          collected.length > limit && page.length > 0
            ? (mode === 'recent'
              ? { mode: 'recent', lastSeenAt: page[page.length - 1]!.lastSeenAt, id: page[page.length - 1]!.id }
              : { mode: 'q', usernameLower: page[page.length - 1]!.usernameLower, id: page[page.length - 1]!.id })
            : scanCursor!,
        )
        : null;

    return { leads: page, nextCursor };
  }

  /** Aggregate CRM lead counts using Firestore count() queries. */
  async summary(tenantId: string): Promise<CrmLeadSummary> {
    const col = this.db.collection(collections.crmLeads).where('tenantId', '==', tenantId);
    const statuses: LeadStatus[] = ['new', 'contacted', 'interested', 'not_interested'];
    const [totalSnap, optedOutSnap, canDmSnap, ...statusSnaps] = await Promise.all([
      col.count().get(),
      col.where('optedOut', '==', true).count().get(),
      col.where('canDm', '==', true).count().get(),
      ...statuses.map((s) => col.where('status', '==', s).count().get()),
    ]);

    return {
      total: totalSnap.data().count,
      byStatus: {
        new: statusSnaps[0]!.data().count,
        contacted: statusSnaps[1]!.data().count,
        interested: statusSnaps[2]!.data().count,
        not_interested: statusSnaps[3]!.data().count,
      },
      optedOut: optedOutSnap.data().count,
      canDm: canDmSnap.data().count,
    };
  }

  private applyPatchToDoc(
    existing: CrmLeadDoc,
    patch: PatchCrmLeadArgs,
    ts: number,
  ): Partial<CrmLeadDoc> {
    const actor = patch.actor ?? 'user';
    const update: Partial<CrmLeadDoc> = { updatedAt: ts };

    if (patch.status !== undefined) {
      const systemBlocked = actor === 'system' && existing.status !== 'new' && patch.status === 'contacted';
      if (!systemBlocked && existing.status !== patch.status) {
        update.status = patch.status;
        update.statusUpdatedAt = ts;
        update.statusUpdatedBy = actor;
      }
    }

    if (patch.optedOut !== undefined) {
      if (patch.optedOut) {
        update.optedOut = true;
        update.optOutSource =
          existing.optOutSource === 'stop_reply' ? 'stop_reply' : actor === 'system' ? 'stop_reply' : 'manual';
        update.optedOutAt = existing.optedOutAt ?? ts;
      } else {
        if (existing.optedOut && existing.optOutSource === 'stop_reply') {
          throw new StoreError('Cannot re-enable a lead that opted out via STOP reply', 'FORBIDDEN');
        }
        update.optedOut = false;
        update.optOutSource = null;
        update.optedOutAt = null;
      }
    }

    if (patch.tags !== undefined) {
      update.tags = normalizeTagList(patch.tags);
    } else if (patch.addTags !== undefined || patch.removeTags !== undefined) {
      const addSet = new Set((patch.addTags ?? []).map(normalizeTag));
      const removeSet = new Set((patch.removeTags ?? []).map(normalizeTag));
      for (const t of addSet) {
        if (removeSet.has(t)) {
          throw new StoreError(`Tag '${t}' cannot be in both addTags and removeTags`, 'VALIDATION');
        }
      }
      const nextTags = existing.tags.filter((t) => !removeSet.has(t));
      for (const t of addSet) {
        if (!nextTags.includes(t)) nextTags.push(t);
      }
      if (nextTags.length > MAX_TAGS_PER_LEAD) {
        throw new StoreError(`A lead may have at most ${MAX_TAGS_PER_LEAD} tags`, 'VALIDATION');
      }
      update.tags = nextTags;
    }

    return update;
  }

  /** Transactionally update one CRM lead (validating sticky STOP and tag caps). */
  async patchOne(tenantId: string, xUserId: string, patch: PatchCrmLeadArgs): Promise<WithId<CrmLeadDoc>> {
    if (!isNumericXUserId(xUserId)) {
      throw new StoreError('Lead not found', 'NOT_FOUND');
    }
    const docId = CrmLeadRepo.idFor(tenantId, xUserId);
    const ref = this.db.collection(collections.crmLeads).doc(docId);

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.data() as CrmLeadDoc | undefined;
      if (!existing || existing.tenantId !== tenantId) {
        throw new StoreError('Lead not found', 'NOT_FOUND');
      }
      const ts = now();
      const update = this.applyPatchToDoc(existing, patch, ts);
      tx.update(ref, update);
      return { id: docId, ...existing, ...update };
    });
  }

  /**
   * Bulk transactional patch returning per-ID results so missing or foreign
   * IDs never leak across tenants and `addTags` + `removeTags` work together.
   */
  async patchMany(
    tenantId: string,
    ids: string[],
    patch: Omit<PatchCrmLeadArgs, 'tags'>,
  ): Promise<{ updated: number; results: BulkPatchItemResult[] }> {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length > 100) {
      throw new StoreError('Bulk update accepts at most 100 unique lead IDs', 'VALIDATION');
    }

    // Pre-validate tag syntax & overlap before touching Firestore.
    if (patch.addTags || patch.removeTags) {
      const addSet = new Set((patch.addTags ?? []).map(normalizeTag));
      const removeSet = new Set((patch.removeTags ?? []).map(normalizeTag));
      for (const t of addSet) {
        if (removeSet.has(t)) {
          throw new StoreError(`Tag '${t}' cannot be in both addTags and removeTags`, 'VALIDATION');
        }
      }
    }

    const col = this.db.collection(collections.crmLeads);
    const results: BulkPatchItemResult[] = [];
    let updated = 0;

    for (let i = 0; i < uniqueIds.length; i += BATCH_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + BATCH_CHUNK_SIZE);
      const chunkOut = await this.db.runTransaction(async (tx) => {
        const ts = now();
        const chunkResults: BulkPatchItemResult[] = [];
        let chunkUpdated = 0;
        const validEntries = chunk.map((id) => ({
          id,
          ref: isNumericXUserId(id) ? col.doc(CrmLeadRepo.idFor(tenantId, id)) : null,
        }));
        const refs = validEntries.flatMap((e) => (e.ref ? [e.ref] : []));
        const snaps = refs.length > 0 ? await tx.getAll(...refs) : [];
        let snapIdx = 0;

        for (const entry of validEntries) {
          if (!entry.ref) {
            chunkResults.push({ id: entry.id, ok: false, error: 'not_found', message: 'Lead not found' });
            continue;
          }
          const snap = snaps[snapIdx++]!;
          const existing = snap.data() as CrmLeadDoc | undefined;
          if (!snap.exists || !existing || existing.tenantId !== tenantId) {
            chunkResults.push({ id: entry.id, ok: false, error: 'not_found', message: 'Lead not found' });
            continue;
          }
          try {
            const update = this.applyPatchToDoc(existing, patch, ts);
            tx.update(entry.ref, update);
            chunkResults.push({ id: entry.id, ok: true });
            chunkUpdated += 1;
          } catch (err) {
            const code = err instanceof StoreError ? err.code : 'VALIDATION';
            const mapped =
              code === 'FORBIDDEN' ? 'forbidden' : code === 'NOT_FOUND' ? 'not_found' : 'validation';
            chunkResults.push({
              id: entry.id,
              ok: false,
              error: mapped,
              message: err instanceof Error ? err.message : 'Update failed',
            });
          }
        }
        return { chunkResults, chunkUpdated };
      });
      results.push(...chunkOut.chunkResults);
      updated += chunkOut.chunkUpdated;
    }

    return { updated, results };
  }

  /** Record a system DM contact on a CRM lead (only upgrades `new -> contacted`). */
  async markContactedByAccount(tenantId: string, xUserId: string, accountId: string): Promise<void> {
    if (!isNumericXUserId(xUserId)) return;
    const ref = this.db.collection(collections.crmLeads).doc(CrmLeadRepo.idFor(tenantId, xUserId));
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.data() as CrmLeadDoc | undefined;
      if (!existing || existing.tenantId !== tenantId) return;
      const ts = now();
      const contacted = existing.contactedByAccountIds.includes(accountId)
        ? existing.contactedByAccountIds
        : [...existing.contactedByAccountIds, accountId];
      const statusPatch =
        existing.status === 'new'
          ? { status: 'contacted' as const, statusUpdatedAt: ts, statusUpdatedBy: 'system' as const }
          : {};
      tx.update(ref, { ...statusPatch, contactedByAccountIds: contacted, updatedAt: ts });
    });
  }

  async addNote(
    tenantId: string,
    xUserId: string,
    args: { body: string; authorId: string; authorName: string },
  ): Promise<WithId<LeadNoteDoc>> {
    if (!isNumericXUserId(xUserId)) throw new StoreError('Lead not found', 'NOT_FOUND');
    const docId = CrmLeadRepo.idFor(tenantId, xUserId);
    const leadRef = this.db.collection(collections.crmLeads).doc(docId);
    const noteId = newId();
    const noteRef = leadRef.collection('notes').doc(noteId);
    const ts = now();
    const noteDoc: LeadNoteDoc = {
      tenantId,
      xUserId,
      body: args.body.trim(),
      authorId: args.authorId,
      authorName: args.authorName,
      createdAt: ts,
    };

    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(leadRef);
      const lead = snap.data() as CrmLeadDoc | undefined;
      if (!lead || lead.tenantId !== tenantId) {
        throw new StoreError('Lead not found', 'NOT_FOUND');
      }
      tx.set(noteRef, noteDoc);
      tx.update(leadRef, { noteCount: lead.noteCount + 1, updatedAt: ts });
    });

    return { id: noteId, ...noteDoc };
  }

  async listNotes(tenantId: string, xUserId: string, limit = 50): Promise<WithId<LeadNoteDoc>[]> {
    if (!isNumericXUserId(xUserId)) return [];
    const leadRef = this.db.collection(collections.crmLeads).doc(CrmLeadRepo.idFor(tenantId, xUserId));
    const snap = await leadRef.collection('notes').orderBy('createdAt', 'desc').limit(limit).get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as LeadNoteDoc) }));
  }

  async deleteNote(tenantId: string, xUserId: string, noteId: string): Promise<void> {
    if (!isNumericXUserId(xUserId)) throw new StoreError('Lead not found', 'NOT_FOUND');
    const leadRef = this.db.collection(collections.crmLeads).doc(CrmLeadRepo.idFor(tenantId, xUserId));
    const noteRef = leadRef.collection('notes').doc(noteId);

    await this.db.runTransaction(async (tx) => {
      const [leadSnap, noteSnap] = await Promise.all([tx.get(leadRef), tx.get(noteRef)]);
      const lead = leadSnap.data() as CrmLeadDoc | undefined;
      if (!lead || lead.tenantId !== tenantId || !noteSnap.exists) {
        throw new StoreError('Note not found', 'NOT_FOUND');
      }
      tx.delete(noteRef);
      tx.update(leadRef, { noteCount: Math.max(0, lead.noteCount - 1), updatedAt: now() });
    });
  }

  async delete(tenantId: string, xUserId: string): Promise<void> {
    if (!isNumericXUserId(xUserId)) throw new StoreError('Lead not found', 'NOT_FOUND');
    const leadRef = this.db.collection(collections.crmLeads).doc(CrmLeadRepo.idFor(tenantId, xUserId));
    const snap = await leadRef.get();
    const lead = snap.data() as CrmLeadDoc | undefined;
    if (!snap.exists || !lead || lead.tenantId !== tenantId) {
      throw new StoreError('Lead not found', 'NOT_FOUND');
    }

    const notesSnap = await leadRef.collection('notes').get();
    if (!notesSnap.empty) {
      const batch = this.db.batch();
      for (const noteDoc of notesSnap.docs) {
        batch.delete(noteDoc.ref);
      }
      batch.delete(leadRef);
      await batch.commit();
      return;
    }

    await leadRef.delete();
  }

  /**
   * Idempotently backfill historical `leads` documents into `crmLeads`.
   * Safe to re-run; preserves any CRM status/tags/notes already set.
   */
  async backfillFromScrapes(tenantId?: string, pageSize = 200): Promise<{ scanned: number; created: number }> {
    let q: Query = this.db.collection(collections.leads);
    if (tenantId) q = q.where('tenantId', '==', tenantId);
    q = q.orderBy('__name__').limit(pageSize);

    let scanned = 0;
    let created = 0;
    let lastId: string | null = null;

    for (; ;) {
      const pageQuery: Query = lastId ? q.startAfter(this.db.collection(collections.leads).doc(lastId)) : q;
      const snap = await pageQuery.get();
      if (snap.empty) break;

      const byTenant = new Map<string, { scrapeJobId: string; leads: XLead[]; createdAtByUserId: Map<string, number> }>();
      for (const doc of snap.docs) {
        const d = doc.data() as LeadDoc;
        scanned += 1;
        const entry = byTenant.get(d.tenantId) ?? {
          scrapeJobId: d.scrapeJobId,
          leads: [],
          createdAtByUserId: new Map<string, number>(),
        };
        entry.leads.push({
          xUserId: d.xUserId,
          username: d.username,
          displayName: d.displayName,
          ...(d.bio !== null ? { bio: d.bio } : {}),
          ...(d.location !== null ? { location: d.location } : {}),
          followerCount: d.followerCount,
          followingCount: d.followingCount,
          isVerified: d.isVerified,
          ...(d.canDm !== null ? { canDm: d.canDm } : {}),
          ...(d.profileImageUrl !== null ? { profileImageUrl: d.profileImageUrl } : {}),
        });
        entry.createdAtByUserId.set(d.xUserId, d.createdAt);
        byTenant.set(d.tenantId, entry);
      }

      for (const [tid, group] of byTenant) {
        const res = await this.upsertMany({
          tenantId: tid,
          leads: group.leads,
          source: 'backfill',
          scrapeJobId: group.scrapeJobId,
          isBackfill: true,
          createdAtByUserId: group.createdAtByUserId,
        });
        created += res.created;
      }

      if (snap.size < pageSize) break;
      lastId = snap.docs[snap.docs.length - 1]!.id;
    }

    return { scanned, created };
  }
}
