import type { Firestore } from 'firebase-admin/firestore';
import type { LoginChallengeKind, LoginFlowState } from '@xeno/x-client';
import type { Cipher } from '../crypto.js';
import { collections, newId, now, Repository, StoreError } from './base.js';
import type { WithId } from './types.js';

export const LOGIN_TTL_MS = 10 * 60 * 1000;
const MAX_CONTINUES = 5;

/** A login that stopped at a challenge and is waiting for the caller. */
export interface PendingLoginDoc {
  tenantId: string;
  username: string;
  proxyId: string | null;
  /** Country the caller asked for on the first step; carried to the account. */
  country: string | null;
  challenge: LoginChallengeKind;
  prompt: string;
  /** Ciphertext of the LoginFlowState (cookies, flow token, possibly the password). */
  stateEnc: string;
  continues: number;
  createdAt: number;
  expiresAt: number;
}

export class LoginRepo extends Repository {
  constructor(
    db: Firestore,
    private readonly cipher: Cipher,
  ) {
    super(db);
  }

  async create(args: {
    tenantId: string;
    username: string;
    proxyId: string | null;
    country?: string | null;
    challenge: LoginChallengeKind;
    prompt: string;
    state: LoginFlowState;
  }): Promise<WithId<PendingLoginDoc>> {
    const ts = now();
    const doc: PendingLoginDoc = {
      tenantId: args.tenantId,
      username: args.username,
      proxyId: args.proxyId,
      country: args.country ?? null,
      challenge: args.challenge,
      prompt: args.prompt,
      stateEnc: this.cipher.encryptJson(args.state),
      continues: 0,
      createdAt: ts,
      expiresAt: ts + LOGIN_TTL_MS,
    };
    const id = newId();
    await this.db.collection(collections.logins).doc(id).set(doc);
    return { id, ...doc };
  }

  /**
   * Loads a pending login the tenant owns and counts the attempt, all in a
   * transaction so a burst of retries cannot exceed the continue budget.
   */
  async take(tenantId: string, loginId: string): Promise<{ doc: WithId<PendingLoginDoc>; state: LoginFlowState }> {
    const ref = this.db.collection(collections.logins).doc(loginId);
    // A throw inside runTransaction rolls the transaction back, so the
    // delete of a dead attempt must be committed first and thrown after.
    type Outcome = { kind: 'ok'; doc: WithId<PendingLoginDoc> } | { kind: 'missing' } | { kind: 'dead'; why: string };
    const outcome = await this.db.runTransaction(async (tx): Promise<Outcome> => {
      const snap = await tx.get(ref);
      const current = snap.data() as PendingLoginDoc | undefined;
      if (!current || current.tenantId !== tenantId) return { kind: 'missing' };
      if (current.expiresAt <= now()) {
        tx.delete(ref);
        return { kind: 'dead', why: 'Login attempt expired; start again' };
      }
      if (current.continues >= MAX_CONTINUES) {
        tx.delete(ref);
        return { kind: 'dead', why: 'Too many attempts for this login; start again' };
      }
      tx.update(ref, { continues: current.continues + 1 });
      return { kind: 'ok', doc: { id: snap.id, ...current, continues: current.continues + 1 } };
    });
    if (outcome.kind === 'missing') throw new StoreError('Login attempt not found', 'NOT_FOUND');
    if (outcome.kind === 'dead') throw new StoreError(outcome.why, 'INVALID_STATE');
    return { doc: outcome.doc, state: this.cipher.decryptJson<LoginFlowState>(outcome.doc.stateEnc) };
  }

  /** Replaces the stored state after X moved to a different challenge. */
  async advance(loginId: string, args: { challenge: LoginChallengeKind; prompt: string; state: LoginFlowState }): Promise<void> {
    await this.db.collection(collections.logins).doc(loginId).update({
      challenge: args.challenge,
      prompt: args.prompt,
      stateEnc: this.cipher.encryptJson(args.state),
    });
  }

  async delete(loginId: string): Promise<void> {
    await this.db.collection(collections.logins).doc(loginId).delete();
  }

  /** Maintenance: drop expired attempts so no password ciphertext lingers. */
  async purgeExpired(limit = 200): Promise<number> {
    const snap = await this.db.collection(collections.logins).where('expiresAt', '<', now()).limit(limit).get();
    if (snap.empty) return 0;
    const batch = this.db.batch();
    for (const d of snap.docs) batch.delete(d.ref);
    await batch.commit();
    return snap.size;
  }
}
