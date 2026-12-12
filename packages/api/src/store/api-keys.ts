import { createHash, randomBytes } from 'node:crypto';
import { collections, now, Repository, StoreError } from './base.js';
import { ALL_SCOPES, type ApiKeyDoc, type ApiScope, type WithId } from './types.js';

const KEY_PREFIX = 'xeno_live_';
const LAST_USED_WRITE_INTERVAL_MS = 5 * 60 * 1000;

export function hashApiKey(plaintext: string): string {
  return createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

export interface VerifiedKey {
  keyId: string;
  tenantId: string;
  scopes: ApiScope[];
}

/**
 * API keys are stored only as SHA-256 hashes; the plaintext is returned once
 * at creation. Lookup is a single document read by hash, so verification is
 * one round trip and the free quota is not spent on auth.
 */
export class ApiKeyRepo extends Repository {
  async create(args: {
    tenantId: string;
    label?: string;
    scopes?: ApiScope[];
  }): Promise<{ key: string; record: WithId<ApiKeyDoc> }> {
    const key = KEY_PREFIX + randomBytes(24).toString('base64url');
    const id = hashApiKey(key);
    const doc: ApiKeyDoc = {
      tenantId: args.tenantId,
      prefix: key.slice(0, KEY_PREFIX.length + 6),
      label: args.label ?? '',
      scopes: [...(args.scopes ?? ALL_SCOPES)],
      createdAt: now(),
      lastUsedAt: null,
      revokedAt: null,
    };
    await this.db.collection(collections.apiKeys).doc(id).set(doc);
    return { key, record: { id, ...doc } };
  }

  /** Returns the key's tenant and scopes, or null for unknown or revoked keys. */
  async verify(plaintext: string): Promise<VerifiedKey | null> {
    if (!plaintext.startsWith(KEY_PREFIX)) return null;
    const id = hashApiKey(plaintext);
    const ref = this.db.collection(collections.apiKeys).doc(id);
    const snap = await ref.get();
    const doc = snap.data() as ApiKeyDoc | undefined;
    if (!doc || doc.revokedAt !== null) return null;

    const ts = now();
    if (doc.lastUsedAt === null || ts - doc.lastUsedAt > LAST_USED_WRITE_INTERVAL_MS) {
      // Fire and forget; a failed bookkeeping write must not fail the request.
      void ref.update({ lastUsedAt: ts }).catch(() => undefined);
    }
    return { keyId: id, tenantId: doc.tenantId, scopes: doc.scopes };
  }

  async list(tenantId: string): Promise<WithId<ApiKeyDoc>[]> {
    const snap = await this.db.collection(collections.apiKeys).where('tenantId', '==', tenantId).get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as ApiKeyDoc) }));
  }

  /**
   * Rotation: a new key with the same label and scopes, then the old one
   * revoked. Callers get one window where both work, which is the point:
   * update the consumer, then the old key dies.
   */
  async rotate(tenantId: string, keyId: string): Promise<{ key: string; record: WithId<ApiKeyDoc> }> {
    const old = (await this.db.collection(collections.apiKeys).doc(keyId).get()).data() as ApiKeyDoc | undefined;
    if (!old || old.tenantId !== tenantId) throw new StoreError('API key not found', 'NOT_FOUND');
    if (old.revokedAt !== null) throw new StoreError('API key is already revoked', 'INVALID_STATE');
    const created = await this.create({ tenantId, label: old.label, scopes: old.scopes });
    await this.revoke(tenantId, keyId);
    return created;
  }

  /** Revokes a key the tenant owns. Throws NOT_FOUND for a foreign or unknown id. */
  async revoke(tenantId: string, keyId: string): Promise<void> {
    const ref = this.db.collection(collections.apiKeys).doc(keyId);
    await this.db.runTransaction(async (tx) => {
      const doc = (await tx.get(ref)).data() as ApiKeyDoc | undefined;
      if (!doc || doc.tenantId !== tenantId) {
        throw new StoreError('API key not found', 'NOT_FOUND');
      }
      if (doc.revokedAt === null) {
        tx.update(ref, { revokedAt: now() });
      }
    });
  }
}
