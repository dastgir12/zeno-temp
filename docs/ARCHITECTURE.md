# Architecture

## Runtime

```text
Caller (script, agent, another service)
  -> Xeno API (Fastify, Node 22)      Bearer API key per tenant
       -> Firestore (Admin SDK)        tenants, keys, accounts, sessions, jobs,
                                       locks, quotas, proxies, messages, leads
       -> @xeno/x-client               cookie-auth X calls through cycletls
            -> Webshare residential proxy -> x.com
```

One process is one "machine". Machines claim jobs from Firestore under a
lease, hold a per-account lock while they work, and heartbeat the lease. A
machine that dies loses its lease and its jobs are requeued by the next
maintenance pass.

## Request paths

**Synchronous** (answer inline, one X round trip or none): profile lookup,
session verify, inbox read, thread read, account listing.

**Asynchronous** (enqueue, return a job id, poll): DM send, follow, scrape
(followers, following, search, community). These are paced per account and
must never block an HTTP request on X's rate limits.

## Firestore model

| Collection | Document | Notes |
|---|---|---|
| `tenants/{tenantId}` | plan, limits, createdAt | |
| `users/{userId}` | tenantId, email, passwordHash, googleSub, tokenVersion, status | Customer login identities; unique email and Google `sub` enforced transactionally. |
| `refreshTokens/{tokenHash}` | userId, tenantId, familyId, tokenVersion, expiresAt, replacedAt, replacedByHash, revokedAt | SHA-256 keyed opaque refresh tokens with family reuse detection. |
| `apiKeys/{keyHash}` | tenantId, scopes, lastUsedAt, revokedAt | Key stored as SHA-256; plaintext shown once. |
| `accounts/{accountId}` | tenantId, xUserId, screenName, status, dailyLimits | |
| `sessions/{accountId}` | encrypted cookies, ct0, rotatedAt | AES-256-GCM with `COOKIE_ENCRYPTION_KEY`. |
| `jobs/{jobId}` | tenantId, accountId, type, payload, status, priority, leaseOwner, leaseExpiresAt, attempts, result | Claimed inside a transaction. |
| `accountLocks/{accountId}` | owner, expiresAt | One machine works an account at a time. |
| `dailyUsage/{accountId}_{yyyymmdd}` | dm, follow, scrape counters | `FieldValue.increment` inside the job transaction. |
| `proxies/{proxyId}` | address, health, bannedUntil | List mode only. Reconciled against the Webshare proxy list on boot. |
| `proxyAssignments/{accountId}` | proxyId, assignedAt | Sticky per account. List mode: at most `PROXY_MAX_ACCOUNTS` (default 1) accounts per proxy, so each account keeps its own IP, and a job with no proxy available is deferred, never doubled up. Residential mode (`PROXY_MODE=residential`): `proxyId` is a session key `gw:{country}:{session}` for the rotating gateway, one per account, encoded into the proxy username so the exit IP stays put for the session and sits in the account's country. A proxy failure drops the session and the next job mints a new one. |
| `messages/{messageId}` | tenantId, accountId, conversationId, direction, text, xMessageId | Outbound recorded at send; inbound at sync. |
| `leads/{leadId}` | tenantId, xUserId, screenName, canDm, source | Scrape output. |
| `crmLeads/{tenantId}_{xUserId}` | tenantId, xUserId, status, tags, optedOut, optOutSource, sources, seenCount | Deduplicated tenant CRM leads with sticky opt-out and `notes` subcollection. |
| `discoverUnresolved/{jobId}_{i}` | tenantId, jobId, username, provider | Discovery results missing numeric `xUserId` (kept out of CRM). |
| `providerUsage/{provider}_{yyyymm}` | reservedUsd, spentUsd, leadsFetched, runs | Atomic monthly spend cap (`APIFY_MONTHLY_BUDGET_USD`). |
| `idempotencyKeys/{tenantId}_{hash}` | jobId, expiresAt | Prevents duplicate async discovery runs on double-click. |

Every document that a tenant can read carries `tenantId`, and every query
filters on it. Ownership is enforced in the data layer, not in route handlers.

## Queue mechanics

- **Listen, do not poll.** Each machine holds one `onSnapshot` on
  `jobs where status == pending order by priority desc, createdAt asc limit N`.
  Reads bill only on change, which keeps the free quota intact.
- **Claim in a transaction.** Re-read the job, require `status == pending`,
  write `status = running, leaseOwner, leaseExpiresAt`. A collision aborts and
  the loser moves on.
- **Renew the lease** every 30 seconds while working. **Maintenance** every
  60 seconds requeues jobs whose lease expired and releases stale locks.
- **Retry policy** lives on the job type: terminal X errors fail the job at
  once, rate limits reschedule it to `retryAt`, transport errors back off.
- **Finished jobs** carry `expiresAt` seven days out. Firestore's native TTL
  needs a billing-enabled project, so on the free tier the maintenance loop
  deletes them with `purgeFinished`.

## What was deliberately left out

- The campaign and workflow engine (DMpro `workflow/*`, ~4,000 lines). It is
  orchestration on top of the primitives Xeno exposes and can be rebuilt
  later by a caller.
- Browser login. DMpro's Playwright flow was already dead code; accounts are
  onboarded by cookie import only. Xeno's API-driven password login (phase 3b)
  turned out the same way: X refuses the flow to non-browser clients, so it is
  deprecated.
- Any client-facing Firebase SDK. See decision 0003.
