import type { Firestore } from 'firebase-admin/firestore';
import type { XAuthCookies } from '@xeno/x-client';
import type { Cipher } from '../crypto.js';
import { collections, now, Repository } from './base.js';
import type { SessionDoc } from './types.js';

/**
 * Encrypted X sessions, one per account. The three auth cookies plus the full
 * exported jar are kept (see XAuthCookies): X's bot-fight flags three-cookie
 * requests, so the whole jar is forwarded. IP-bound Cloudflare cookies are
 * dropped by the client when building the header, not here.
 */
export class SessionRepo extends Repository {
  constructor(
    db: Firestore,
    private readonly cipher: Cipher,
  ) {
    super(db);
  }

  async save(args: { tenantId: string; accountId: string; cookies: XAuthCookies }): Promise<void> {
    const ref = this.db.collection(collections.sessions).doc(args.accountId);
    const cookiesEnc = this.cipher.encryptJson({
      authToken: args.cookies.authToken,
      ct0: args.cookies.ct0,
      twid: args.cookies.twid ?? null,
      jar: args.cookies.jar ?? null,
    });
    const ts = now();
    await this.db.runTransaction(async (tx) => {
      const existing = (await tx.get(ref)).data() as SessionDoc | undefined;
      const doc: SessionDoc = {
        tenantId: args.tenantId,
        accountId: args.accountId,
        cookiesEnc,
        rotations: existing ? existing.rotations + 1 : 0,
        createdAt: existing?.createdAt ?? ts,
        updatedAt: ts,
      };
      tx.set(ref, doc);
    });
  }

  async load(accountId: string): Promise<XAuthCookies | null> {
    const snap = await this.db.collection(collections.sessions).doc(accountId).get();
    const doc = snap.data() as SessionDoc | undefined;
    if (!doc) return null;
    const raw = this.cipher.decryptJson<{
      authToken: string;
      ct0: string;
      twid: string | null;
      jar?: { name: string; value: string }[] | null;
    }>(doc.cookiesEnc);
    return {
      authToken: raw.authToken,
      ct0: raw.ct0,
      ...(raw.twid ? { twid: raw.twid } : {}),
      ...(raw.jar && raw.jar.length > 0 ? { jar: raw.jar } : {}),
    };
  }

  async exists(accountId: string): Promise<boolean> {
    return (await this.db.collection(collections.sessions).doc(accountId).get()).exists;
  }

  async clear(accountId: string): Promise<void> {
    await this.db.collection(collections.sessions).doc(accountId).delete();
  }
}
