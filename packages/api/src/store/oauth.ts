import type { Firestore } from 'firebase-admin/firestore';
import type { OAuthTokens } from '@xeno/x-client';
import type { Cipher } from '../crypto.js';
import { collections, now, Repository } from './base.js';
import type { OAuthStateDoc, OAuthTokenDoc } from './types.js';

/** How long a pending authorization (PKCE state) is valid. */
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/**
 * Per-account OAuth 2.0 user tokens for the official X API (tweet posting),
 * and the short-lived PKCE state that ties an authorize request to its
 * callback. Tokens and the code verifier are encrypted at rest like cookies.
 */
export class OAuthRepo extends Repository {
  constructor(
    db: Firestore,
    private readonly cipher: Cipher,
  ) {
    super(db);
  }

  async saveTokens(args: { tenantId: string; accountId: string; xUserId: string; tokens: OAuthTokens }): Promise<void> {
    const ref = this.db.collection(collections.oauthTokens).doc(args.accountId);
    const ts = now();
    const existing = (await ref.get()).data() as OAuthTokenDoc | undefined;
    const doc: OAuthTokenDoc = {
      tenantId: args.tenantId,
      accountId: args.accountId,
      xUserId: args.xUserId,
      tokensEnc: this.cipher.encryptJson(args.tokens),
      scope: args.tokens.scope,
      createdAt: existing?.createdAt ?? ts,
      updatedAt: ts,
    };
    await ref.set(doc);
  }

  async loadTokens(accountId: string): Promise<OAuthTokens | null> {
    const snap = await this.db.collection(collections.oauthTokens).doc(accountId).get();
    const doc = snap.data() as OAuthTokenDoc | undefined;
    return doc ? this.cipher.decryptJson<OAuthTokens>(doc.tokensEnc) : null;
  }

  async hasTokens(accountId: string): Promise<boolean> {
    return (await this.db.collection(collections.oauthTokens).doc(accountId).get()).exists;
  }

  async deleteTokens(accountId: string): Promise<void> {
    await this.db.collection(collections.oauthTokens).doc(accountId).delete();
  }

  async createState(args: { state: string; tenantId: string; codeVerifier: string; accountId: string | null }): Promise<void> {
    const ts = now();
    const doc: OAuthStateDoc = {
      tenantId: args.tenantId,
      codeVerifierEnc: this.cipher.encryptJson({ v: args.codeVerifier }),
      accountId: args.accountId,
      createdAt: ts,
      expiresAt: ts + OAUTH_STATE_TTL_MS,
    };
    await this.db.collection(collections.oauthStates).doc(args.state).set(doc);
  }

  /** Consumes a state exactly once; returns null if unknown or expired. */
  async takeState(state: string): Promise<{ tenantId: string; codeVerifier: string; accountId: string | null } | null> {
    const ref = this.db.collection(collections.oauthStates).doc(state);
    return this.db.runTransaction(async (tx) => {
      const doc = (await tx.get(ref)).data() as OAuthStateDoc | undefined;
      if (!doc) return null;
      tx.delete(ref);
      if (doc.expiresAt < now()) return null;
      const { v } = this.cipher.decryptJson<{ v: string }>(doc.codeVerifierEnc);
      return { tenantId: doc.tenantId, codeVerifier: v, accountId: doc.accountId };
    });
  }

  /** Removes states past their expiry. Returns how many were deleted. */
  async purgeExpiredStates(limit = 200): Promise<number> {
    const snap = await this.db
      .collection(collections.oauthStates)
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
