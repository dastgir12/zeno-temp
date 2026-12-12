import { createHash, randomBytes } from 'node:crypto';
import { collections, newId, now, Repository } from './base.js';
import type { RefreshTokenDoc, TenantDoc, UserDoc, WithId } from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_GRACE_WINDOW_MS = 15_000;

/** Hash an opaque refresh token for Firestore document storage/lookup. */
export function hashRefreshToken(plaintext: string): string {
  return createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

export interface IssueRefreshTokenArgs {
  userId: string;
  tenantId: string;
  tokenVersion: number;
  ttlDays: number;
  familyId?: string;
}

export interface IssuedRefreshToken {
  token: string;
  record: WithId<RefreshTokenDoc>;
}

export type RotateRefreshResult =
  | { status: 'rotated'; token: string; record: WithId<RefreshTokenDoc>; user: WithId<UserDoc>; tenant: WithId<TenantDoc> }
  | { status: 'grace_conflict' }
  | { status: 'reuse_detected'; userId: string; familyId: string }
  | { status: 'invalid' | 'expired' | 'revoked' };

/**
 * Opaque refresh token store with per-login token families, transactional
 * rotation, a short concurrency grace window, and family-wide reuse revocation.
 */
export class RefreshTokenRepo extends Repository {
  async issue(args: IssueRefreshTokenArgs): Promise<IssuedRefreshToken> {
    const token = randomBytes(32).toString('base64url');
    const id = hashRefreshToken(token);
    const ts = now();
    const doc: RefreshTokenDoc = {
      userId: args.userId,
      tenantId: args.tenantId,
      familyId: args.familyId ?? newId(),
      tokenVersion: args.tokenVersion,
      createdAt: ts,
      expiresAt: ts + args.ttlDays * DAY_MS,
      replacedAt: null,
      replacedByHash: null,
      revokedAt: null,
    };
    await this.db.collection(collections.refreshTokens).doc(id).set(doc);
    return { token, record: { id, ...doc } };
  }

  /**
   * Rotate a refresh token inside a transaction.
   * - Concurrent second requests inside `graceWindowMs` fail safely without
   *   revoking the family.
   * - Reusing an already-rotated token outside the grace window revokes the
   *   entire `familyId`.
   */
  async rotate(args: {
    token: string;
    ttlDays: number;
    graceWindowMs?: number;
  }): Promise<RotateRefreshResult> {
    const tokenHash = hashRefreshToken(args.token);
    const graceWindowMs = args.graceWindowMs ?? DEFAULT_GRACE_WINDOW_MS;
    const tokensCol = this.db.collection(collections.refreshTokens);
    const tokenRef = tokensCol.doc(tokenHash);
    const ts = now();

    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(tokenRef);
      if (!snap.exists) {
        return { status: 'invalid' };
      }
      const doc = snap.data() as RefreshTokenDoc;
      if (doc.revokedAt !== null) {
        return { status: 'revoked' };
      }
      if (doc.expiresAt <= ts) {
        return { status: 'expired' };
      }

      if (doc.replacedByHash !== null) {
        if (doc.replacedAt !== null && ts - doc.replacedAt <= graceWindowMs) {
          return { status: 'grace_conflict' };
        }
        const familySnap = await tx.get(tokensCol.where('familyId', '==', doc.familyId));
        for (const member of familySnap.docs) {
          const data = member.data() as RefreshTokenDoc;
          if (data.revokedAt === null) {
            tx.update(member.ref, { revokedAt: ts });
          }
        }
        return { status: 'reuse_detected', userId: doc.userId, familyId: doc.familyId };
      }

      const userRef = this.db.collection(collections.users).doc(doc.userId);
      const tenantRef = this.db.collection(collections.tenants).doc(doc.tenantId);
      const [userSnap, tenantSnap] = await Promise.all([tx.get(userRef), tx.get(tenantRef)]);
      if (!userSnap.exists || !tenantSnap.exists) {
        tx.update(tokenRef, { revokedAt: ts });
        return { status: 'revoked' };
      }

      const user = { id: userSnap.id, ...(userSnap.data() as UserDoc) };
      const tenant = { id: tenantSnap.id, ...(tenantSnap.data() as TenantDoc) };
      if (user.status !== 'active' || tenant.status !== 'active' || user.tokenVersion !== doc.tokenVersion) {
        tx.update(tokenRef, { revokedAt: ts });
        return { status: 'revoked' };
      }

      const nextToken = randomBytes(32).toString('base64url');
      const nextHash = hashRefreshToken(nextToken);
      const nextDoc: RefreshTokenDoc = {
        userId: doc.userId,
        tenantId: doc.tenantId,
        familyId: doc.familyId,
        tokenVersion: user.tokenVersion,
        createdAt: ts,
        expiresAt: ts + args.ttlDays * DAY_MS,
        replacedAt: null,
        replacedByHash: null,
        revokedAt: null,
      };

      tx.update(tokenRef, { replacedAt: ts, replacedByHash: nextHash });
      tx.set(tokensCol.doc(nextHash), nextDoc);
      return {
        status: 'rotated',
        token: nextToken,
        record: { id: nextHash, ...nextDoc },
        user,
        tenant,
      };
    });
  }

  /** Revoke the token (and its active family) if present. */
  async revokeByToken(token: string): Promise<boolean> {
    const tokenHash = hashRefreshToken(token);
    const tokensCol = this.db.collection(collections.refreshTokens);
    const snap = await tokensCol.doc(tokenHash).get();
    if (!snap.exists) return false;
    const doc = snap.data() as RefreshTokenDoc;
    const ts = now();
    const familySnap = await tokensCol.where('familyId', '==', doc.familyId).get();
    const batch = this.db.batch();
    let updated = 0;
    for (const member of familySnap.docs) {
      const data = member.data() as RefreshTokenDoc;
      if (data.revokedAt === null) {
        batch.update(member.ref, { revokedAt: ts });
        updated += 1;
      }
    }
    if (updated > 0) await batch.commit();
    return true;
  }

  /** Revoke every active refresh token belonging to a user. */
  async revokeAllForUser(userId: string): Promise<number> {
    const ts = now();
    const snap = await this.db.collection(collections.refreshTokens).where('userId', '==', userId).get();
    const batch = this.db.batch();
    let count = 0;
    for (const doc of snap.docs) {
      const data = doc.data() as RefreshTokenDoc;
      if (data.revokedAt === null) {
        batch.update(doc.ref, { revokedAt: ts });
        count += 1;
      }
    }
    if (count > 0) await batch.commit();
    return count;
  }

  /** Delete expired refresh tokens (needed on free-tier Firestore without native TTL). */
  async purgeExpired(limit = 200): Promise<number> {
    const ts = now();
    const snap = await this.db
      .collection(collections.refreshTokens)
      .where('expiresAt', '<=', ts)
      .limit(limit)
      .get();
    if (snap.empty) return 0;
    const batch = this.db.batch();
    for (const doc of snap.docs) {
      batch.delete(doc.ref);
    }
    await batch.commit();
    return snap.size;
  }
}
