import { FieldValue, type Query } from 'firebase-admin/firestore';
import { parseTemplate } from '../templates/interpolate.js';
import { collections, newId, now, Repository, StoreError, withId } from './base.js';
import type { TemplateCounterDoc, TemplateDoc, WithId } from './types.js';

/** Hard cap on templates per tenant, enforced with a transactional counter. */
export const MAX_TEMPLATES_PER_TENANT = 500;
/** Longest template body; X allows 10,000 characters per DM. */
export const MAX_TEMPLATE_BODY_LENGTH = 10_000;
/** Most distinct `{{variables}}` one template may use. */
export const MAX_TEMPLATE_VARIABLES = 30;
export const DEFAULT_TEMPLATE_CATEGORY = 'General';
export const DEFAULT_TEMPLATE_TONE = 'Neutral';

/** Fields accepted when creating a template. */
export interface CreateTemplateArgs {
  title: string;
  body: string;
  category?: string;
  tone?: string;
}

/** Fields accepted when updating a template; at least one should be set. */
export interface UpdateTemplateArgs {
  title?: string;
  body?: string;
  category?: string;
  tone?: string;
}

/** Options for `TemplateRepo.list`. */
export interface ListTemplatesArgs {
  limit?: number;
  after?: string;
}

/**
 * True for ids that can name a document in `templates`: URL-safe characters
 * only (what `newId()` produces), and not a Firestore-reserved `__name__` form.
 * Anything else (e.g. `a/b` from an encoded `%2F` in the URL) would make
 * Firestore throw and the route answer 500, so callers treat it as not found.
 */
export function isValidTemplateId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) && !/^__.*__$/.test(id);
}

interface TemplateCursor {
  updatedAt: number;
  id: string;
}

function encodeCursor(cursor: TemplateCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): TemplateCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<TemplateCursor>;
    if (typeof parsed.updatedAt !== 'number' || typeof parsed.id !== 'string' || !isValidTemplateId(parsed.id)) {
      throw new Error('malformed template cursor');
    }
    return { updatedAt: parsed.updatedAt, id: parsed.id };
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'unreadable';
    throw new StoreError(`Invalid pagination cursor (${reason})`, 'VALIDATION');
  }
}

/** Validates `{{variable}}` syntax in a body and returns its variable names. */
function deriveVariables(body: string): string[] {
  const { variables, invalid } = parseTemplate(body);
  if (invalid.length > 0) {
    throw new StoreError(
      `Invalid template variable ${invalid[0]}: use {{name}} or {{name|fallback}} with a lowercase snake_case name`,
      'VALIDATION',
    );
  }
  if (variables.length > MAX_TEMPLATE_VARIABLES) {
    throw new StoreError(`A template may use at most ${MAX_TEMPLATE_VARIABLES} distinct variables`, 'VALIDATION');
  }
  return variables;
}

/**
 * Tenant-scoped message templates (`templates/{id}`). Every read and write
 * checks `tenantId`, so a template id from another tenant behaves as not found.
 */
export class TemplateRepo extends Repository {
  private get col() {
    return this.db.collection(collections.templates);
  }

  /** Document reference for a well-formed id; throws NOT_FOUND for any other id. */
  private refFor(id: string) {
    if (!isValidTemplateId(id)) {
      throw new StoreError('Template not found', 'NOT_FOUND');
    }
    return this.col.doc(id);
  }

  private counterRef(tenantId: string) {
    return this.db.collection(collections.templateCounters).doc(tenantId);
  }

  /**
   * Creates a template after validating its variables. The cap check, the
   * insert, and the counter bump share one transaction: two creates that both
   * read 499 conflict, Firestore retries one, and the retry sees 500 and fails.
   */
  async create(tenantId: string, args: CreateTemplateArgs): Promise<WithId<TemplateDoc>> {
    const variables = deriveVariables(args.body);
    const id = newId();
    const ref = this.col.doc(id);
    const counterRef = this.counterRef(tenantId);

    return this.db.runTransaction(async (tx) => {
      const counterSnap = await tx.get(counterRef);
      // No counter yet (first create, or templates written before counters existed): count once.
      const current = counterSnap.exists
        ? (counterSnap.data() as TemplateCounterDoc).count
        : (await tx.get(this.col.where('tenantId', '==', tenantId).count())).data().count;
      if (current >= MAX_TEMPLATES_PER_TENANT) {
        throw new StoreError(`A workspace may have at most ${MAX_TEMPLATES_PER_TENANT} templates`, 'LIMIT_EXCEEDED');
      }

      const ts = now();
      const doc: TemplateDoc = {
        tenantId,
        title: args.title,
        category: args.category ?? DEFAULT_TEMPLATE_CATEGORY,
        tone: args.tone ?? DEFAULT_TEMPLATE_TONE,
        body: args.body,
        variables,
        uses: 0,
        lastUsedAt: null,
        createdAt: ts,
        updatedAt: ts,
      };
      const counter: TemplateCounterDoc = { tenantId, count: current + 1, updatedAt: ts };
      tx.set(ref, doc);
      tx.set(counterRef, counter);
      return { id, ...doc };
    });
  }

  /** One template, or null when it does not exist or belongs to another tenant. */
  async get(tenantId: string, id: string): Promise<WithId<TemplateDoc> | null> {
    if (!isValidTemplateId(id)) return null;
    const doc = withId<TemplateDoc>(await this.col.doc(id).get());
    return doc && doc.tenantId === tenantId ? doc : null;
  }

  /** Templates newest-edited first, with an opaque `nextCursor` for the next page. */
  async list(
    tenantId: string,
    args: ListTemplatesArgs = {},
  ): Promise<{ templates: WithId<TemplateDoc>[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
    let query: Query = this.col
      .where('tenantId', '==', tenantId)
      .orderBy('updatedAt', 'desc')
      .orderBy('__name__', 'desc');
    if (args.after) {
      const cursor = decodeCursor(args.after);
      query = query.startAfter(cursor.updatedAt, cursor.id);
    }
    const snap = await query.limit(limit + 1).get();
    const docs = snap.docs.map((d) => ({ id: d.id, ...(d.data() as TemplateDoc) }));
    const page = docs.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor = docs.length > limit && last ? encodeCursor({ updatedAt: last.updatedAt, id: last.id }) : null;
    return { templates: page, nextCursor };
  }

  /** Updates the given fields; re-derives `variables` when `body` changes. */
  async update(tenantId: string, id: string, patch: UpdateTemplateArgs): Promise<WithId<TemplateDoc>> {
    const ref = this.refFor(id);
    const update: Partial<TemplateDoc> = {};
    if (patch.title !== undefined) update.title = patch.title;
    if (patch.category !== undefined) update.category = patch.category;
    if (patch.tone !== undefined) update.tone = patch.tone;
    if (patch.body !== undefined) {
      update.variables = deriveVariables(patch.body);
      update.body = patch.body;
    }

    return this.db.runTransaction(async (tx) => {
      const existing = withId<TemplateDoc>(await tx.get(ref));
      if (!existing || existing.tenantId !== tenantId) {
        throw new StoreError('Template not found', 'NOT_FOUND');
      }
      const withTimestamp: Partial<TemplateDoc> = { ...update, updatedAt: now() };
      tx.update(ref, withTimestamp);
      return { ...existing, ...withTimestamp };
    });
  }

  /** Deletes a template and lowers the tenant's counter; throws NOT_FOUND for missing or foreign ids. */
  async delete(tenantId: string, id: string): Promise<void> {
    const ref = this.refFor(id);
    const counterRef = this.counterRef(tenantId);
    await this.db.runTransaction(async (tx) => {
      // Firestore transactions need every read before the first write.
      const [snap, counterSnap] = await Promise.all([tx.get(ref), tx.get(counterRef)]);
      const existing = withId<TemplateDoc>(snap);
      if (!existing || existing.tenantId !== tenantId) {
        throw new StoreError('Template not found', 'NOT_FOUND');
      }
      tx.delete(ref);
      // A missing counter is rebuilt by the next create's count, so there is nothing to lower.
      if (counterSnap.exists) {
        const counter = counterSnap.data() as TemplateCounterDoc;
        tx.update(counterRef, { count: Math.max(0, counter.count - 1), updatedAt: now() });
      }
    });
  }

  /**
   * Counts one real use (a sent or queued message), for usage tracking.
   * Leaves `updatedAt` alone so list order still reflects edits. Previews do not call this.
   */
  async recordUse(tenantId: string, id: string): Promise<void> {
    const ref = this.refFor(id);
    await this.db.runTransaction(async (tx) => {
      const existing = withId<TemplateDoc>(await tx.get(ref));
      if (!existing || existing.tenantId !== tenantId) {
        throw new StoreError('Template not found', 'NOT_FOUND');
      }
      tx.update(ref, { uses: FieldValue.increment(1), lastUsedAt: now() });
    });
  }
}
