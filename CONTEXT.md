# Domain Glossary

Canonical terms for Xeno's domain. Keep this file strictly about domain concepts and boundaries, without implementation details.

## Core Terms

- **Tenant**: A customer workspace that owns connected X accounts, leads, messages, templates, and API keys, and holds the subscription plan and daily usage limits.
- **User**: A human customer login identity (authenticated via email/password or Google) that belongs to a Tenant. Signing up creates a new Tenant for the User unless joining an existing one.
- **Account**: A connected X (Twitter) profile owned by a Tenant, used to send DMs, read inboxes, follow users, post tweets, and run scrapes.
- **API Key**: A programmatic credential scoped to a single Tenant, allowing external scripts or services to act on that Tenant's behalf with restricted permissions.
- **Lead**: A tenant-owned CRM contact identified by a numeric X user ID, carrying outreach status (`new`, `contacted`, `interested`, `not_interested`), tags, workspace notes, and which connected Accounts have contacted them.
- **Conversation**: A normalized DM thread between one connected Account and an X counterparty (or group) materialized across transport modes so operators view and answer every inbox thread from a single queue.
- **Mode**: The delivery and sync channel (`cookie` via browser session or `official` via OAuth 2.0 DM API) determined for an Account's inbox reads and replies.
- **Opt-out**: A permanent, tenant-wide refusal by an X user to receive further direct messages from any account owned by that Tenant, triggered either by a STOP-style reply or an operator action.
