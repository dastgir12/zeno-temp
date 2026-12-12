import { randomBytes } from 'node:crypto';
import type { DocumentSnapshot, Firestore } from 'firebase-admin/firestore';
import type { WithId } from './types.js';

export const collections = {
  tenants: 'tenants',
  users: 'users',
  refreshTokens: 'refreshTokens',
  apiKeys: 'apiKeys',
  accounts: 'accounts',
  sessions: 'sessions',
  jobs: 'jobs',
  accountLocks: 'accountLocks',
  dailyUsage: 'dailyUsage',
  proxies: 'proxies',
  proxyAssignments: 'proxyAssignments',
  messages: 'messages',
  conversations: 'conversations',
  leads: 'leads',
  crmLeads: 'crmLeads',
  discoverUnresolved: 'discoverUnresolved',
  providerUsage: 'providerUsage',
  idempotencyKeys: 'idempotencyKeys',
  optOuts: 'optOuts',
  logins: 'logins',
  oauthTokens: 'oauthTokens',
  oauthStates: 'oauthStates',
  templates: 'templates',
  templateCounters: 'templateCounters',
} as const;

export type CollectionName = (typeof collections)[keyof typeof collections];

/** 20 URL-safe characters, 120 bits of entropy. */
export function newId(): string {
  return randomBytes(15).toString('base64url');
}

export function now(): number {
  return Date.now();
}

export function withId<T>(snap: DocumentSnapshot): WithId<T> | null {
  if (!snap.exists) return null;
  return { id: snap.id, ...(snap.data() as T) };
}

export class StoreError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'NOT_FOUND'
      | 'CONFLICT'
      | 'FORBIDDEN'
      | 'OPTED_OUT'
      | 'LIMIT_EXCEEDED'
      | 'INVALID_STATE'
      | 'NO_PROXY'
      | 'ACCOUNT_BUSY'
      | 'VALIDATION',
  ) {
    super(message);
    this.name = 'StoreError';
  }
}

export abstract class Repository {
  constructor(protected readonly db: Firestore) {}
}
