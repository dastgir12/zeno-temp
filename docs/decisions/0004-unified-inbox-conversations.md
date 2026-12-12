# 0004: Unified inbox conversations projection

**Status:** accepted, 2026-12-08

## Context

Xeno supports two mutually incompatible X DM transports: cookie-authenticated private endpoints (`dm.send` / `getInboxConversations`) and the Official X OAuth 2.0 API (`GET /2/dm_events` / `POST /2/dm_conversations/:id/messages`, capped at 15 reads per 15 minutes per account). Operators expect a single Gmail-like triage queue across all accounts owned by a tenant, filterable by account, unread state, and CRM lead status, sorted newest-first without burning live X rate limits or stalling on per-account browser/proxy requests.

Reconstructing conversation summaries on every `GET /v1/inbox` request by fanning out to X or scanning raw `messages` documents does not scale, mixes transport error semantics, and cannot sort cleanly across accounts with cursor pagination.

## Decision

Materialize a dedicated `conversations/{accountId}_{conversationId}` Firestore projection updated transactionally whenever inbound messages are ingested (`inbox.sync`, `/official-dms`, or `/accounts/:id/inbox`), outbound replies/DMs succeed, CRM lead fields change, or an operator marks a thread read (`POST /v1/inbox/:id/read`).

## Rules that follow

- `ConversationRepo.upsert` guards message previews and unread counters monotonically (`lastMessageAt >= existing.lastMessageAt`) so stale sync passes never overwrite newer replies or re-mark answered threads unread.
- Operator read state wins: when the stored `lastReadEventId` equals the latest inbound message, `upsert` keeps the thread read regardless of the unread counters a sync replays (cookie syncs copy X's own counters). Only a newer inbound message makes it unread again.
- `upsert` reads the owning account inside its transaction and refuses (`NOT_FOUND`) once the account is deleted, so a sync job already running during `DELETE /v1/accounts/:id` cannot recreate conversations; `GET /v1/inbox` also drops items whose account is gone.
- Official sync walks `GET /2/dm_events` against a per-account high-water mark (`accounts.officialDmSync`), checkpointing a resume token after each page. It never stops merely because it met an already-stored event, which would skip older unseen events (including STOP replies).
- Accounts created before `lastInboxSyncAt` existed are backfilled to `0` by the dispatcher on its first scheduling pass; skipped accounts (no inbox channel, job in flight) still advance `lastInboxSyncAt` so they cannot block the due queue.
- Cookie sync walks each cookie inbox (`trusted`, `untrusted`) with its cursor against a per-inbox high-water mark (`accounts.cookieInboxSync`), the same way as official sync. A failed `untrusted` read fails the job and leaves that inbox's walk state unchanged; it is never treated as an empty inbox.
- `optOuts/{tenantId}_{xUserId}` remains the canonical compliance record across both modes and independent of CRM lead deletion. A STOP upgrades an existing `manual` row to `stop_reply` (which DELETE cannot clear); a manual call never downgrades a STOP.
- `conversations.optedOut` is a display mirror derived inside the `upsert` transaction from the `optOuts` row (and the CRM flag that sends also check), never OR-ed with its old value, so clearing an opt-out heals the badge.
- Clearing a manual opt-out deletes the `optOuts` row first, then mirrors `optedOut: false` onto CRM and conversations, then re-reads the row and restores the mirrors if a STOP landed in between.
- Replies route by the conversation's stored `mode` (body `mode` overrides; the account's preferred mode is only the fallback for a thread with no projection yet). Cookie and official replies share the per-recipient reply lock, carry the STOP footer, and scan stored messages for a missed STOP first.
- An official reply claims its inbound event (`idempotencyKeys`, scope `official.reply`) before calling X and frees the claim only when X refuses. If the outbound row cannot be written after X accepted the DM, the claim keeps a retry from sending a second DM.
- Background official sync reads at most 3 pages a pass and leaves 3 of the 15/15-minute reads for live `GET /official-dms`. An `inbox.sync` scheduled for an official-only account (`payload.mode: 'official'`) runs on its own dispatcher lane without the cookie account lock.
- New opt-outs fire `optOutHooks` once per person. Nothing subscribes yet: cancelling `campaignEnrollments` on opt-out is still open and belongs to #11 (campaign engine), which will subscribe to this hook.
- `inbox.sync` background jobs run periodically inside the dispatcher using a due-account index (`status`, `lastInboxSyncAt`), deterministic per-slot job IDs, and a shared 15/15-minute official DM read limiter so automated polling cooperates with live operator requests.
- `firestore.rules` keeps `conversations`, `optOuts`, `oauthTokens`, and `rateLimits` locked down from direct client access in keeping with ADR 0003.

## Consequences

Hard to reverse without rebuilding inbox pagination and sync handlers: read paths depend on `conversations` staying eventually consistent with `messages` and `crmLeads`, and deployments must keep the `conversations` and `accounts` composite indexes in `firestore.indexes.json` synchronized with Firebase.
