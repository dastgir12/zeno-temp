import type { Firestore } from 'firebase-admin/firestore';
import type { Cipher } from '../crypto.js';
import { AccountLockRepo } from './account-locks.js';
import { AccountRepo } from './accounts.js';
import { ApiKeyRepo } from './api-keys.js';
import { ConversationRepo } from './conversations.js';
import { CrmLeadRepo } from './crm-leads.js';
import { DailyUsageRepo } from './daily-usage.js';
import { JobRepo } from './jobs.js';
import { LeadRepo } from './leads.js';
import { LoginRepo } from './logins.js';
import { MessageRepo } from './messages.js';
import { OAuthRepo } from './oauth.js';
import { OptOutRepo } from './opt-outs.js';
import { DiscoverUnresolvedRepo, IdempotencyRepo, ProviderUsageRepo } from './provider-usage.js';
import { ProxyRepo } from './proxies.js';
import { RefreshTokenRepo } from './refresh-tokens.js';
import { SessionRepo } from './sessions.js';
import { TemplateRepo } from './templates.js';
import { TenantRepo } from './tenants.js';
import { UserRepo } from './users.js';

export interface Store {
  db: Firestore;
  tenants: TenantRepo;
  users: UserRepo;
  refreshTokens: RefreshTokenRepo;
  apiKeys: ApiKeyRepo;
  accounts: AccountRepo;
  sessions: SessionRepo;
  jobs: JobRepo;
  locks: AccountLockRepo;
  usage: DailyUsageRepo;
  proxies: ProxyRepo;
  messages: MessageRepo;
  conversations: ConversationRepo;
  leads: LeadRepo;
  crmLeads: CrmLeadRepo;
  discoverUnresolved: DiscoverUnresolvedRepo;
  providerUsage: ProviderUsageRepo;
  idempotency: IdempotencyRepo;
  logins: LoginRepo;
  oauth: OAuthRepo;
  optOuts: OptOutRepo;
  templates: TemplateRepo;
}

export interface StoreOptions {
  /** Accounts allowed per proxy IP. Default 1. */
  maxAccountsPerProxy?: number;
}

export function createStore(db: Firestore, cipher: Cipher, options: StoreOptions = {}): Store {
  return {
    db,
    tenants: new TenantRepo(db),
    users: new UserRepo(db),
    refreshTokens: new RefreshTokenRepo(db),
    apiKeys: new ApiKeyRepo(db),
    accounts: new AccountRepo(db),
    sessions: new SessionRepo(db, cipher),
    jobs: new JobRepo(db),
    locks: new AccountLockRepo(db),
    usage: new DailyUsageRepo(db),
    proxies: new ProxyRepo(db, cipher, {
      ...(options.maxAccountsPerProxy !== undefined ? { maxAccountsPerProxy: options.maxAccountsPerProxy } : {}),
    }),
    messages: new MessageRepo(db),
    conversations: new ConversationRepo(db),
    leads: new LeadRepo(db),
    crmLeads: new CrmLeadRepo(db),
    discoverUnresolved: new DiscoverUnresolvedRepo(db),
    providerUsage: new ProviderUsageRepo(db),
    idempotency: new IdempotencyRepo(db),
    logins: new LoginRepo(db, cipher),
    oauth: new OAuthRepo(db, cipher),
    optOuts: new OptOutRepo(db),
    templates: new TemplateRepo(db),
  };
}

export { StoreError, collections } from './base.js';
export { DEFAULT_LIMITS, resolveDiscoverLimits } from './tenants.js';
export { normalizeEmail, type CreateUserWithTenantArgs, type FindOrCreateGoogleUserArgs, type UserWithTenant } from './users.js';
export { hashRefreshToken, type IssueRefreshTokenArgs, type IssuedRefreshToken, type RotateRefreshResult } from './refresh-tokens.js';
export {
  CrmLeadRepo,
  isNumericXUserId,
  MAX_TAG_LENGTH,
  MAX_TAGS_PER_LEAD,
  normalizeTag,
  normalizeTagList,
  type BulkPatchItemResult,
  type CrmLeadSummary,
  type ListCrmLeadsArgs,
  type PatchCrmLeadArgs,
  type UpsertCrmLeadsArgs,
} from './crm-leads.js';
export {
  DiscoverUnresolvedRepo,
  IdempotencyRepo,
  ProviderUsageRepo,
  usageMonth,
  type UnresolvedLeadInput,
} from './provider-usage.js';
export {
  DEFAULT_TEMPLATE_CATEGORY,
  DEFAULT_TEMPLATE_TONE,
  MAX_TEMPLATE_BODY_LENGTH,
  MAX_TEMPLATE_VARIABLES,
  MAX_TEMPLATES_PER_TENANT,
  TemplateRepo,
  type CreateTemplateArgs,
  type ListTemplatesArgs,
  type UpdateTemplateArgs,
} from './templates.js';
export { hashApiKey, type VerifiedKey } from './api-keys.js';
export { usageDay, usageDocId } from './daily-usage.js';
export {
  gatewaySessionUrl,
  isGatewayProxyId,
  parseGatewayProxyId,
  proxyKey,
  type AssignOptions,
  type ProxyChoice,
  type ProxyGateway,
  type ProxySpec,
} from './proxies.js';
export { normalizeCountry } from './accounts.js';
export { LOGIN_TTL_MS, type PendingLoginDoc } from './logins.js';
export { OptOutRepo, type RecordOptOutDocArgs } from './opt-outs.js';
export {
  ConversationRepo,
  type ListConversationsArgs,
  type UpsertConversationArgs,
} from './conversations.js';
export type { ClaimArgs, EnqueueArgs } from './jobs.js';
export * from './types.js';
