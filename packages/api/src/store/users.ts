import { collections, newId, now, Repository, StoreError, withId } from './base.js';
import { DEFAULT_LIMITS } from './tenants.js';
import type { TenantDoc, TenantPlan, UserDoc, WithId } from './types.js';

/** Normalize email addresses consistently before storage or lookup. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface CreateUserWithTenantArgs {
  email: string;
  name?: string;
  firebaseUid?: string | null;
  passwordHash?: string | null;
  googleSub?: string | null;
  plan?: TenantPlan;
}

export interface FindOrCreateGoogleUserArgs {
  googleSub: string;
  email: string;
  name?: string;
}

export interface UserWithTenant {
  user: WithId<UserDoc>;
  tenant: WithId<TenantDoc>;
}

/**
 * Customer user identities and their Tenant bootstrap / Google account linking.
 * Enforces unique email and Google `sub` inside Firestore transactions.
 */
export class UserRepo extends Repository {
  /** Create a new User together with a fresh Tenant inside one transaction. */
  async createWithTenant(args: CreateUserWithTenantArgs): Promise<UserWithTenant> {
    const email = normalizeEmail(args.email);
    const displayName = args.name?.trim() || email.split('@')[0] || 'Workspace';
    const plan: TenantPlan = args.plan ?? 'starter';
    const ts = now();

    const tenantId = newId();
    const userId = newId();
    const tenantDoc: TenantDoc = {
      name: displayName,
      plan,
      status: 'active',
      limits: { ...DEFAULT_LIMITS[plan] },
      createdAt: ts,
      updatedAt: ts,
    };
    const userDoc: UserDoc = {
      tenantId,
      email,
      name: displayName,
      firebaseUid: args.firebaseUid ?? null,
      passwordHash: args.passwordHash ?? null,
      googleSub: args.googleSub ?? null,
      tokenVersion: 1,
      status: 'active',
      createdAt: ts,
      updatedAt: ts,
      lastLoginAt: ts,
    };

    const users = this.db.collection(collections.users);
    const tenants = this.db.collection(collections.tenants);

    await this.db.runTransaction(async (tx) => {
      const byEmail = await tx.get(users.where('email', '==', email).limit(1));
      if (!byEmail.empty) {
        throw new StoreError('An account with this email already exists', 'CONFLICT');
      }
      if (args.googleSub) {
        const bySub = await tx.get(users.where('googleSub', '==', args.googleSub).limit(1));
        if (!bySub.empty) {
          throw new StoreError('This Google account is already registered', 'CONFLICT');
        }
      }
      tx.set(tenants.doc(tenantId), tenantDoc);
      tx.set(users.doc(userId), userDoc);
    });

    return {
      user: { id: userId, ...userDoc },
      tenant: { id: tenantId, ...tenantDoc },
    };
  }

  /**
   * Look up a verified Google user by `sub`, link an existing email-matched
   * account if verified, or create a new User + Tenant atomically.
   */
  async findOrCreateWithGoogle(
    args: FindOrCreateGoogleUserArgs,
  ): Promise<UserWithTenant & { created: boolean }> {
    const email = normalizeEmail(args.email);
    const displayName = args.name?.trim() || email.split('@')[0] || 'Workspace';
    const ts = now();
    const users = this.db.collection(collections.users);
    const tenants = this.db.collection(collections.tenants);

    return this.db.runTransaction(async (tx) => {
      const bySub = await tx.get(users.where('googleSub', '==', args.googleSub).limit(1));
      const matchedBySub = bySub.docs[0];
      if (matchedBySub) {
        const existing = { id: matchedBySub.id, ...(matchedBySub.data() as UserDoc) };
        const tenantSnap = await tx.get(tenants.doc(existing.tenantId));
        const tenant = withId<TenantDoc>(tenantSnap);
        if (!tenant) {
          throw new StoreError('Tenant for user no longer exists', 'NOT_FOUND');
        }
        if (existing.status !== 'active' || tenant.status !== 'active') {
          return { user: existing, tenant, created: false };
        }
        tx.update(matchedBySub.ref, { lastLoginAt: ts, updatedAt: ts });
        return {
          user: { ...existing, lastLoginAt: ts, updatedAt: ts },
          tenant,
          created: false,
        };
      }

      const byEmail = await tx.get(users.where('email', '==', email).limit(1));
      const matchedByEmail = byEmail.docs[0];
      if (matchedByEmail) {
        const existing = { id: matchedByEmail.id, ...(matchedByEmail.data() as UserDoc) };
        if (existing.passwordHash !== null) {
          throw new StoreError('An account with this email already exists; sign in with password', 'CONFLICT');
        }
        if (existing.googleSub && existing.googleSub !== args.googleSub) {
          throw new StoreError('This email is already linked to another Google account', 'CONFLICT');
        }
        const tenantSnap = await tx.get(tenants.doc(existing.tenantId));
        const tenant = withId<TenantDoc>(tenantSnap);
        if (!tenant) {
          throw new StoreError('Tenant for user no longer exists', 'NOT_FOUND');
        }
        if (existing.status !== 'active' || tenant.status !== 'active') {
          return { user: existing, tenant, created: false };
        }
        tx.update(matchedByEmail.ref, {
          googleSub: args.googleSub,
          lastLoginAt: ts,
          updatedAt: ts,
        });
        return {
          user: { ...existing, googleSub: args.googleSub, lastLoginAt: ts, updatedAt: ts },
          tenant,
          created: false,
        };
      }

      const tenantId = newId();
      const userId = newId();
      const tenantDoc: TenantDoc = {
        name: displayName,
        plan: 'starter',
        status: 'active',
        limits: { ...DEFAULT_LIMITS.starter },
        createdAt: ts,
        updatedAt: ts,
      };
      const userDoc: UserDoc = {
        tenantId,
        email,
        name: displayName,
        firebaseUid: null,
        passwordHash: null,
        googleSub: args.googleSub,
        tokenVersion: 1,
        status: 'active',
        createdAt: ts,
        updatedAt: ts,
        lastLoginAt: ts,
      };
      tx.set(tenants.doc(tenantId), tenantDoc);
      tx.set(users.doc(userId), userDoc);
      return {
        user: { id: userId, ...userDoc },
        tenant: { id: tenantId, ...tenantDoc },
        created: true,
      };
    });
  }

  async get(userId: string): Promise<WithId<UserDoc> | null> {
    return withId<UserDoc>(await this.db.collection(collections.users).doc(userId).get());
  }

  async getByFirebaseUid(firebaseUid: string): Promise<WithId<UserDoc> | null> {
    const snap = await this.db
      .collection(collections.users)
      .where('firebaseUid', '==', firebaseUid)
      .limit(1)
      .get();
    const doc = snap.docs[0];
    return doc ? { id: doc.id, ...(doc.data() as UserDoc) } : null;
  }

  async setFirebaseUid(userId: string, firebaseUid: string): Promise<void> {
    const ref = this.db.collection(collections.users).doc(userId);
    await this.db.runTransaction(async (tx) => {
      const taken = await tx.get(
        this.db.collection(collections.users).where('firebaseUid', '==', firebaseUid).limit(1),
      );
      const other = taken.docs.find((doc) => doc.id !== userId);
      if (other) {
        throw new StoreError('Firebase user is already linked', 'CONFLICT');
      }
      const snap = await tx.get(ref);
      const current = snap.data() as UserDoc | undefined;
      if (!current) throw new StoreError('User not found', 'NOT_FOUND');
      if (current.firebaseUid && current.firebaseUid !== firebaseUid) {
        throw new StoreError('User is linked to a different Firebase account', 'CONFLICT');
      }
      tx.update(ref, { firebaseUid, updatedAt: now() });
    });
  }

  async getByEmail(email: string): Promise<WithId<UserDoc> | null> {
    const normalized = normalizeEmail(email);
    const snap = await this.db
      .collection(collections.users)
      .where('email', '==', normalized)
      .limit(1)
      .get();
    const doc = snap.docs[0];
    return doc ? { id: doc.id, ...(doc.data() as UserDoc) } : null;
  }

  async touchLastLogin(userId: string): Promise<void> {
    const ts = now();
    await this.db.collection(collections.users).doc(userId).update({ lastLoginAt: ts, updatedAt: ts });
  }

  async updatePasswordHash(userId: string, passwordHash: string): Promise<void> {
    await this.db
      .collection(collections.users)
      .doc(userId)
      .update({ passwordHash, updatedAt: now() });
  }

  /** Increment `tokenVersion` atomically so all prior tokens fail refresh & sensitive checks. */
  async incrementTokenVersion(userId: string): Promise<number> {
    const ref = this.db.collection(collections.users).doc(userId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.data() as UserDoc | undefined;
      if (!current) {
        throw new StoreError('User not found', 'NOT_FOUND');
      }
      const nextVersion = current.tokenVersion + 1;
      tx.update(ref, { tokenVersion: nextVersion, updatedAt: now() });
      return nextVersion;
    });
  }
}
