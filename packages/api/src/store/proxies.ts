import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import type { Cipher } from '../crypto.js';
import { collections, newId, now, Repository, StoreError } from './base.js';
import type { ProxyAssignmentDoc, ProxyDoc, ProxyProvider, WithId } from './types.js';

export interface ProxySpec {
  provider: ProxyProvider;
  address: string;
  port: number;
  username?: string;
  password?: string;
  country?: string;
}

interface ProxyCredentials {
  username: string;
  password: string;
}

/**
 * A rotating residential gateway (Webshare's `p.webshare.io`). The exit IP,
 * its country and session stickiness are all chosen by the proxy username:
 * `{username}-{cc}-{session}` keeps one IP for the session, `{username}-rotate`
 * takes a fresh IP per request.
 */
export interface ProxyGateway {
  provider: 'webshare';
  host: string;
  port: number;
  username: string;
  password: string;
}

export interface ProxyChoice {
  proxyId: string;
  url: string;
}

export interface AssignOptions {
  /** Upper-case ISO country the exit should be in; null or undefined for any. */
  country?: string | null;
}

export function proxyKey(address: string, port: number): string {
  return `${address}:${port}`;
}

const GATEWAY_PREFIX = 'gw:';

/** Residential session key: `gw:{country|-}:{session}`. */
export function isGatewayProxyId(proxyId: string): boolean {
  return proxyId.startsWith(GATEWAY_PREFIX);
}

export function parseGatewayProxyId(proxyId: string): { country: string | null; session: string } | null {
  if (!isGatewayProxyId(proxyId)) return null;
  const [, country, session] = proxyId.split(':');
  if (!session || !/^\d+$/.test(session)) return null;
  return { country: country && country !== '-' ? country.toUpperCase() : null, session };
}

function gatewayProxyId(country: string | null, session: string): string {
  return `${GATEWAY_PREFIX}${country ? country.toUpperCase() : '-'}:${session}`;
}

function newSession(): string {
  // Webshare wants a numeric session id; 9 digits gives ample room.
  return String(Math.floor(Math.random() * 1_000_000_000) + 1);
}

/** `http://user-cc-session:pass@host:port` for a sticky session on the gateway. */
export function gatewaySessionUrl(gw: ProxyGateway, country: string | null, session: string | 'rotate'): string {
  const parts = [gw.username];
  if (country) parts.push(country.toLowerCase());
  parts.push(session);
  return `http://${encodeURIComponent(parts.join('-'))}:${encodeURIComponent(gw.password)}@${gw.host}:${gw.port}`;
}

/**
 * Proxy assignment for X accounts, in one of two modes.
 *
 * List mode: a pool of fixed proxies (`proxies/`), least-loaded assignment,
 * at most `maxAccountsPerProxy` accounts per IP, credentials encrypted like
 * cookies. Residential mode: a gateway set at boot (`setGateway`), where each
 * account gets its own sticky session in its own country and the assignment
 * document holds the session key. Either way the account keeps its proxy
 * across jobs so X sees one IP per session.
 */
export interface ProxyRepoOptions {
  /** Accounts allowed per proxy in list mode. Default 1: one IP per X account. */
  maxAccountsPerProxy?: number;
}

export class ProxyRepo extends Repository {
  private readonly maxAccountsPerProxy: number;
  private gateway: ProxyGateway | null = null;

  constructor(
    db: Firestore,
    private readonly cipher: Cipher,
    options: ProxyRepoOptions = {},
  ) {
    super(db);
    this.maxAccountsPerProxy = Math.max(1, options.maxAccountsPerProxy ?? 1);
  }

  /** Switches to residential mode (or back to list mode with null). */
  setGateway(gateway: ProxyGateway | null): void {
    this.gateway = gateway;
  }

  getGateway(): ProxyGateway | null {
    return this.gateway;
  }

  /**
   * Reconciles the stored pool against the provider's current list. New
   * proxies are added, missing ones are marked unhealthy so their accounts
   * move on the next assignment. Returns ids keyed by address:port.
   */
  async upsertPool(specs: ProxySpec[]): Promise<Map<string, string>> {
    const col = this.db.collection(collections.proxies);
    const existing = await col.get();
    const byKey = new Map<string, WithId<ProxyDoc>>();
    for (const d of existing.docs) {
      const doc = d.data() as ProxyDoc;
      byKey.set(proxyKey(doc.address, doc.port), { id: d.id, ...doc });
    }
    const seen = new Set<string>();
    const ids = new Map<string, string>();
    const batch = this.db.batch();
    const ts = now();

    for (const spec of specs) {
      const key = proxyKey(spec.address, spec.port);
      seen.add(key);
      const credentialsEnc =
        spec.username && spec.password
          ? this.cipher.encryptJson({ username: spec.username, password: spec.password } satisfies ProxyCredentials)
          : null;
      const current = byKey.get(key);
      if (current) {
        batch.update(col.doc(current.id), {
          provider: spec.provider,
          credentialsEnc,
          country: spec.country ?? current.country,
          updatedAt: ts,
        });
        ids.set(key, current.id);
      } else {
        const id = newId();
        const doc: ProxyDoc = {
          provider: spec.provider,
          address: spec.address,
          port: spec.port,
          credentialsEnc,
          country: spec.country ?? null,
          healthy: true,
          bannedUntil: null,
          failureCount: 0,
          assignedCount: 0,
          lastCheckedAt: null,
          createdAt: ts,
          updatedAt: ts,
        };
        batch.set(col.doc(id), doc);
        ids.set(key, id);
      }
    }
    for (const [key, current] of byKey) {
      if (!seen.has(key) && current.healthy) {
        batch.update(col.doc(current.id), { healthy: false, updatedAt: ts });
      }
    }
    await batch.commit();
    return ids;
  }

  /** Adds or refreshes a single proxy without touching the rest of the pool. */
  async addOne(spec: ProxySpec): Promise<Map<string, string>> {
    const key = proxyKey(spec.address, spec.port);
    const existing = (await this.list()).filter((p) => proxyKey(p.address, p.port) !== key);
    return this.upsertPool([...existing.map((p) => this.specOf(p)), spec]);
  }

  /** The provider spec for a stored proxy, credentials decrypted. */
  private specOf(doc: ProxyDoc): ProxySpec {
    const creds = doc.credentialsEnc ? this.cipher.decryptJson<ProxyCredentials>(doc.credentialsEnc) : null;
    return {
      provider: doc.provider,
      address: doc.address,
      port: doc.port,
      ...(creds ? { username: creds.username, password: creds.password } : {}),
      ...(doc.country ? { country: doc.country } : {}),
    };
  }

  async list(): Promise<WithId<ProxyDoc>[]> {
    const snap = await this.db.collection(collections.proxies).get();
    return snap.docs.map((d) => ({ id: d.id, ...(d.data() as ProxyDoc) }));
  }

  async get(proxyId: string): Promise<WithId<ProxyDoc> | null> {
    if (isGatewayProxyId(proxyId)) return null;
    const snap = await this.db.collection(collections.proxies).doc(proxyId).get();
    return snap.exists ? { id: snap.id, ...(snap.data() as ProxyDoc) } : null;
  }

  private isUsable(doc: ProxyDoc, at: number): boolean {
    return doc.healthy && (doc.bannedUntil === null || doc.bannedUntil <= at);
  }

  /** `http://user:pass@host:port` for the client and the transaction-id bootstrap. */
  proxyUrl(doc: ProxyDoc): string {
    const creds = doc.credentialsEnc ? this.cipher.decryptJson<ProxyCredentials>(doc.credentialsEnc) : null;
    const auth = creds ? `${encodeURIComponent(creds.username)}:${encodeURIComponent(creds.password)}@` : '';
    return `http://${auth}${doc.address}:${doc.port}`;
  }

  /** The URL behind a proxy id of either kind, or null if it no longer resolves. */
  async resolve(proxyId: string): Promise<ProxyChoice | null> {
    const parsed = parseGatewayProxyId(proxyId);
    if (parsed) {
      if (!this.gateway) return null;
      return { proxyId, url: gatewaySessionUrl(this.gateway, parsed.country, parsed.session) };
    }
    const doc = await this.get(proxyId);
    return doc && this.isUsable(doc, now()) ? { proxyId, url: this.proxyUrl(doc) } : null;
  }

  /**
   * URLs for the transaction-id bootstrap. In residential mode that is one
   * rotating endpoint (a fresh IP per request is exactly right there).
   */
  async usableUrls(): Promise<string[]> {
    if (this.gateway) return [gatewaySessionUrl(this.gateway, null, 'rotate')];
    const ts = now();
    return (await this.list()).filter((p) => this.isUsable(p, ts)).map((p) => this.proxyUrl(p));
  }

  /**
   * Returns the account's proxy, assigning one if it has none or its current
   * proxy is no longer usable.
   *
   * Residential mode: the assignment is a sticky session in the requested
   * country. A different country than the one on file rotates the session.
   *
   * List mode: a proxy already serving `maxAccountsPerProxy` accounts is
   * never chosen, so with the default of 1 every account keeps its own IP;
   * a proxy in the requested country is preferred. Throws NO_PROXY when no
   * proxy has room; the dispatcher defers the job rather than doubling up.
   */
  async assign(tenantId: string, accountId: string, options: AssignOptions = {}): Promise<ProxyChoice> {
    const assignmentRef = this.db.collection(collections.proxyAssignments).doc(accountId);
    const col = this.db.collection(collections.proxies);
    const wanted = options.country ? options.country.toUpperCase() : null;
    const gateway = this.gateway;

    return this.db.runTransaction(async (tx) => {
      const ts = now();
      const assignment = (await tx.get(assignmentRef)).data() as ProxyAssignmentDoc | undefined;
      const currentGateway = assignment ? parseGatewayProxyId(assignment.proxyId) : null;

      if (gateway) {
        if (assignment && currentGateway && currentGateway.country === wanted) {
          return { proxyId: assignment.proxyId, url: gatewaySessionUrl(gateway, currentGateway.country, currentGateway.session) };
        }
        if (assignment && !currentGateway) {
          // Moving from list mode: give the old proxy its slot back.
          tx.update(col.doc(assignment.proxyId), { assignedCount: FieldValue.increment(-1), updatedAt: ts });
        }
        const session = newSession();
        const proxyId = gatewayProxyId(wanted, session);
        const doc: ProxyAssignmentDoc = { tenantId, proxyId, assignedAt: ts };
        tx.set(assignmentRef, doc);
        return { proxyId, url: gatewaySessionUrl(gateway, wanted, session) };
      }

      if (assignment && !currentGateway) {
        const current = (await tx.get(col.doc(assignment.proxyId))).data() as ProxyDoc | undefined;
        if (current && this.isUsable(current, ts)) {
          return { proxyId: assignment.proxyId, url: this.proxyUrl(current) };
        }
      }

      const pool = await tx.get(col.where('healthy', '==', true));
      const usable = pool.docs.map((d) => ({ id: d.id, ...(d.data() as ProxyDoc) })).filter((p) => this.isUsable(p, ts));
      const candidates = usable
        .filter((p) => p.assignedCount < this.maxAccountsPerProxy)
        .sort((a, b) => {
          const aMatch = wanted && a.country?.toUpperCase() === wanted ? 0 : 1;
          const bMatch = wanted && b.country?.toUpperCase() === wanted ? 0 : 1;
          return aMatch - bMatch || a.assignedCount - b.assignedCount;
        });
      const chosen = candidates[0];
      if (!chosen) {
        throw new StoreError(
          usable.length === 0
            ? 'No healthy proxy available'
            : `Every healthy proxy already serves ${this.maxAccountsPerProxy} account(s); add proxies or raise PROXY_MAX_ACCOUNTS`,
          'NO_PROXY',
        );
      }

      if (assignment && !currentGateway) {
        tx.update(col.doc(assignment.proxyId), { assignedCount: FieldValue.increment(-1), updatedAt: ts });
      }
      tx.update(col.doc(chosen.id), { assignedCount: FieldValue.increment(1), updatedAt: ts });
      const doc: ProxyAssignmentDoc = { tenantId, proxyId: chosen.id, assignedAt: ts };
      tx.set(assignmentRef, doc);
      return { proxyId: chosen.id, url: this.proxyUrl(chosen) };
    });
  }

  /**
   * A proxy for an account that does not exist yet, without assigning it.
   * Used to run a login through the IP the account will then be pinned to.
   * Residential mode mints a fresh session; list mode picks a proxy with room.
   */
  async pickAvailable(options: AssignOptions = {}): Promise<ProxyChoice | null> {
    const wanted = options.country ? options.country.toUpperCase() : null;
    if (this.gateway) {
      const session = newSession();
      return { proxyId: gatewayProxyId(wanted, session), url: gatewaySessionUrl(this.gateway, wanted, session) };
    }
    const ts = now();
    const candidates = (await this.list())
      .filter((p) => this.isUsable(p, ts) && p.assignedCount < this.maxAccountsPerProxy)
      .sort((a, b) => {
        const aMatch = wanted && a.country?.toUpperCase() === wanted ? 0 : 1;
        const bMatch = wanted && b.country?.toUpperCase() === wanted ? 0 : 1;
        return aMatch - bMatch || a.assignedCount - b.assignedCount;
      });
    const chosen = candidates[0];
    return chosen ? { proxyId: chosen.id, url: this.proxyUrl(chosen) } : null;
  }

  /**
   * Pins an account to a specific proxy (the one its login ran through).
   * Falls back to a normal assignment when that proxy filled up meanwhile
   * or the mode changed under it.
   */
  async assignSpecific(tenantId: string, accountId: string, proxyId: string, options: AssignOptions = {}): Promise<ProxyChoice> {
    const assignmentRef = this.db.collection(collections.proxyAssignments).doc(accountId);
    const parsed = parseGatewayProxyId(proxyId);
    if (parsed) {
      const gateway = this.gateway;
      if (!gateway) return this.assign(tenantId, accountId, options);
      const pinned = await this.db.runTransaction(async (tx) => {
        const existing = (await tx.get(assignmentRef)).data() as ProxyAssignmentDoc | undefined;
        if (existing) return null;
        const doc: ProxyAssignmentDoc = { tenantId, proxyId, assignedAt: now() };
        tx.set(assignmentRef, doc);
        return { proxyId, url: gatewaySessionUrl(gateway, parsed.country, parsed.session) };
      });
      return pinned ?? this.assign(tenantId, accountId, { country: parsed.country });
    }

    const proxyRef = this.db.collection(collections.proxies).doc(proxyId);
    const pinned = await this.db.runTransaction(async (tx) => {
      const ts = now();
      const existing = (await tx.get(assignmentRef)).data() as ProxyAssignmentDoc | undefined;
      if (existing) return null;
      const proxy = (await tx.get(proxyRef)).data() as ProxyDoc | undefined;
      if (!proxy || !this.isUsable(proxy, ts) || proxy.assignedCount >= this.maxAccountsPerProxy) return null;
      tx.update(proxyRef, { assignedCount: FieldValue.increment(1), updatedAt: ts });
      const doc: ProxyAssignmentDoc = { tenantId, proxyId, assignedAt: ts };
      tx.set(assignmentRef, doc);
      return { proxyId, url: this.proxyUrl(proxy) };
    });
    return pinned ?? this.assign(tenantId, accountId, options);
  }

  async release(accountId: string): Promise<void> {
    const assignmentRef = this.db.collection(collections.proxyAssignments).doc(accountId);
    await this.db.runTransaction(async (tx) => {
      const assignment = (await tx.get(assignmentRef)).data() as ProxyAssignmentDoc | undefined;
      if (!assignment) return;
      if (!isGatewayProxyId(assignment.proxyId)) {
        tx.update(this.db.collection(collections.proxies).doc(assignment.proxyId), {
          assignedCount: FieldValue.increment(-1),
          updatedAt: now(),
        });
      }
      tx.delete(assignmentRef);
    });
  }

  /**
   * Records a health-check result. Marking a residential session unhealthy
   * drops its assignment so the account's next job gets a fresh exit IP in
   * the same country.
   */
  async markHealth(proxyId: string, healthy: boolean): Promise<void> {
    if (isGatewayProxyId(proxyId)) {
      if (healthy) return;
      const stale = await this.db.collection(collections.proxyAssignments).where('proxyId', '==', proxyId).get();
      const batch = this.db.batch();
      for (const d of stale.docs) batch.delete(d.ref);
      await batch.commit();
      return;
    }
    const ref = this.db.collection(collections.proxies).doc(proxyId);
    const ts = now();
    await ref.update(
      healthy
        ? { healthy: true, failureCount: 0, lastCheckedAt: ts, updatedAt: ts }
        : { healthy: false, failureCount: FieldValue.increment(1), lastCheckedAt: ts, updatedAt: ts },
    );
  }

  /** Temporarily takes a list-mode proxy out of rotation without marking it dead. */
  async ban(proxyId: string, untilMs: number): Promise<void> {
    if (isGatewayProxyId(proxyId)) return this.markHealth(proxyId, false);
    await this.db.collection(collections.proxies).doc(proxyId).update({ bannedUntil: untilMs, updatedAt: now() });
  }
}
