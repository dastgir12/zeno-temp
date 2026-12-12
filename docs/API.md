# Xeno API reference

Base path `/v1`. Protected routes require `Authorization: Bearer <token>` — either a customer access JWT or a `xeno_live_...` API key. Public auth endpoints (`/v1/auth/providers`, `/v1/auth/register`, `/v1/auth/login`, `/v1/auth/google`, `/v1/auth/refresh`) do not require a bearer token.
Errors always look like `{ "error": { "code": "...", "message": "..." } }`.
The generated OpenAPI document at `/openapi.json` (Swagger UI at `/docs`)
is the authoritative schema; this page is the map.

> **CORS note:** `CORS_ORIGINS` restricts browser cross-origin access only. Non-browser callers without an `Origin` header (`curl`, server-to-server API key scripts) are not blocked by CORS and still require valid Bearer authentication.

## Model

- A **tenant** owns API keys and X accounts and has plan limits.
- An **account** is one X login. Connect it by importing its browser
  cookies through `POST /v1/accounts`: paste the raw `Cookie` request
  header from DevTools or the Cookie-Editor JSON export, as is. Xeno picks
  out `auth_token`, `ct0` and `twid`, keeps the rest of the jar (X expects
  a full browser jar on every request), stores everything encrypted and
  refreshes it as X rotates cookies. `POST /v1/accounts/login` runs X's own
  username-and-password flow, but X now refuses that flow to non-browser
  clients, so cookie import is the supported path.
- Anything that talks to X on its own schedule is a **job**: DM sends,
  follows and scrapes. You queue it, get a job back, and poll it. Jobs are
  paced per account, held inside the daily send window and the account's
  daily limits, and retried on transient X failures.
- Inbox reads, thread reads, user lookups and media uploads are
  **synchronous**: one X round trip, answered inline.

## Scopes

Keys carry scopes: `accounts`, `dm`, `inbox`, `follow`, `scrape`, `leads`, `post`, `keys`, `templates`.
Keys created before `templates` existed do not have it; create a new key to manage templates.
A key without a scope gets `403 FORBIDDEN` on that route.

## Routes

| Method | Path | Scope | What it does |
|---|---|---|---|
| GET | `/v1/auth/providers` | public | Enabled customer sign-in providers (Google client ID / availability) |
| POST | `/v1/auth/register` | public | Register a customer account (creates a starter Tenant) and return JWT + refresh token |
| POST | `/v1/auth/login` | public | Sign in with email and password |
| POST | `/v1/auth/google` | public | Sign in or register with a verified Google ID token |
| POST | `/v1/auth/refresh` | public | Rotate a refresh token and issue a fresh access JWT |
| POST | `/v1/auth/logout` | public / JWT | Revoke current refresh family, or all sessions (`allSessions: true`, requires customer JWT) |
| GET | `/v1/me` | any | Caller auth type (`api_key` or `user`), tenant, plan limits, key/user, account count, and `accountsHealth` |
| GET | `/v1/keys` | keys | List keys (hashes only) |
| POST | `/v1/keys` | keys | Create a key; plaintext returned once |
| DELETE | `/v1/keys/{id}` | keys | Revoke |
| GET | `/v1/accounts` | accounts | Accounts with today's usage, each with a `health`, plus a fleet `summary` |
| POST | `/v1/accounts/login` | accounts | Deprecated, see below |
| POST | `/v1/accounts/login/{loginId}` | accounts | Deprecated, see below |
| POST | `/v1/accounts` | accounts | Connect an account from `{ cookies, country? }` where `cookies` is the raw Cookie header string, the Cookie-Editor export array, or `{ authToken, ct0, twid, jar? }` |
| GET | `/v1/accounts/{id}` | accounts | One account |
| PATCH | `/v1/accounts/{id}` | accounts | Change `country`, `timezone`, `sendWindow`, `displayName`, `dmPerDay`, `followPerDay` |
| DELETE | `/v1/accounts/{id}` | accounts | Disconnect and delete the session |
| POST | `/v1/accounts/{id}/verify` | accounts | Re-check the session; flips status on expiry |
| GET | `/v1/accounts/{id}/users/{screenName}` | accounts | Look up an X user, including `canDm` |
| POST | `/v1/accounts/{id}/dms` | dm | Queue a DM: `{ recipient, text, mediaId? }` (`409 OPTED_OUT` when a numeric recipient id has opted out across the tenant) |
| POST | `/v1/accounts/{id}/media` | dm | Upload base64 media for a DM; returns `mediaId` |
| GET | `/v1/inbox` | inbox | Unified cross-account inbox across cookie-auth and official accounts (`accountId`, `unread`, `leadStatus`, `limit`, `after`); keep paging while `nextCursor` is non-null even if `items` is empty on sparse filtered scans |
| POST | `/v1/inbox/{id}/read` | inbox | Mark a unified inbox conversation read and advance its `lastReadEventId` |
| POST | `/v1/accounts/{id}/inbox/{xUserId}/reply` | dm | Reply from the unified inbox. Routes by the thread's stored `mode` (the account's preferred mode only when the thread has no conversation yet); `mode` `'cookie' \| 'official'` overrides. `201` synchronous on `official`, `202` queued `dm.send` on `cookie` with optional `Idempotency-Key`. Both modes append the STOP footer. Blocks `409 OPTED_OUT`, `ALREADY_REPLIED`, `REPLY_IN_PROGRESS`, `NO_CHANNEL`, `NO_SESSION` |
| GET | `/v1/accounts/{id}/inbox` | inbox | Trusted inbox, or `?kind=untrusted` for message requests |
| GET | `/v1/accounts/{id}/conversations/{xUserId}` | inbox | The one-to-one thread with a user |
| POST | `/v1/accounts/{id}/follows` | follow | Queue a follow: `{ target }` |
| POST | `/v1/accounts/{id}/scrapes` | scrape | Queue a scrape: `{ kind, target, maxLeads }` |
| GET | `/v1/scrapes/{jobId}/leads` | scrape | Page the scrape's leads (`limit`, `after`) |
| GET | `/v1/leads` | leads | List deduplicated CRM leads (`status`, `canDm`, `optedOut`, `tag`, `source`, `q`, `limit`, `after`); keep paging while `nextCursor` is non-null even if `items` is empty on sparse filtered scans |
| GET | `/v1/leads/summary` | leads | Aggregate CRM lead counts by status, `optedOut`, and `canDm` |
| GET | `/v1/leads/providers` | leads | Discovery providers, configuration state, supported modes, and circuit breaker status |
| POST | `/v1/leads/discover` | leads | Queue async discovery (`Idempotency-Key` supported; `409 IDEMPOTENCY_IN_PROGRESS` means the same key is still being processed—retry with the SAME key, not a new one; cookie-less by default, `saveToCrm` defaults `false`, `x-client` opt-in) |
| GET | `/v1/leads/discover/{id}` | leads | Poll discovery job status and page resolved + unresolved leads |
| POST | `/v1/leads/discover/{id}/save` | leads | Idempotently save resolved leads from a discovery job into CRM |
| GET | `/v1/leads/{id}` | leads | Get one CRM lead (by numeric `xUserId`) and its workspace notes |
| PATCH | `/v1/leads/{id}` | leads | Update status, tags, or manual opt-out (`stop_reply` opt-outs cannot be cleared) |
| PATCH | `/v1/leads` | leads | Bulk update up to 100 CRM leads with per-ID results (`addTags` + `removeTags` supported) |
| DELETE | `/v1/leads/{id}` | leads | Permanently delete a CRM lead and its workspace notes (preserves tenant-wide `optOuts` records) |
| POST | `/v1/opt-outs` | leads | Record a manual tenant-wide opt-out for a numeric `xUserId` without requiring a CRM lead |
| DELETE | `/v1/opt-outs/{xUserId}` | leads | Clear a `manual` tenant-wide opt-out (`403 FORBIDDEN` on permanent `stop_reply` opt-outs; a STOP after a manual opt-out upgrades it to `stop_reply`). Returns `optedOut: true` if a STOP was recorded while clearing |
| POST | `/v1/leads/{id}/notes` | leads | Add a timestamped workspace note |
| DELETE | `/v1/leads/{id}/notes/{noteId}` | leads | Delete a workspace note |
| GET | `/v1/templates` | templates | List message templates, most recently edited first (`limit`, `after`) |
| POST | `/v1/templates` | templates | Create a template: `{ title, body, category?, tone? }`; `variables` is derived from `body` |
| GET | `/v1/templates/{id}` | templates | One template |
| PATCH | `/v1/templates/{id}` | templates | Change `title`, `body`, `category`, or `tone` |
| DELETE | `/v1/templates/{id}` | templates | Delete a template |
| POST | `/v1/templates/{id}/preview` | templates (+ leads with `leadId`) | Render with `{ leadId?, values? }`; returns `{ text, missing, variables }` and does not count as a use |
| POST | `/v1/oauth/x/authorize-url` | post | Begin official-API authorization (posting and DM replies): `{ accountId? }` returns a consent URL |
| POST | `/v1/accounts/{id}/tweets` | post | Queue a tweet: `{ text, replyToTweetId?, quoteTweetId?, mediaIds?, scheduledAt? }` |
| GET | `/v1/accounts/{id}/official-dms` | inbox | Read DMs on the official API (`conversationId`, `paginationToken`, `maxResults`); records inbound messages as consent |
| POST | `/v1/accounts/{id}/official-dms/replies` | dm | Reply to one inbound message on the official API: `{ inReplyToEventId, text, mediaId? }` |
| GET | `/oauth/x/callback` | none | OAuth redirect target (browser); not under `/v1`, no key |
| GET | `/v1/jobs` | any | List jobs (`accountId`, `status`, `type`, `limit`); background `inbox.sync` jobs are excluded unless `?type=inbox.sync` |
| POST | `/v1/admin/tenants` | admin key | Create a tenant |
| GET, PATCH | `/v1/admin/tenants/{id}` | admin key | Read, or change limits and status |
| GET, POST | `/v1/admin/tenants/{id}/keys` | admin key | List keys, or create one (plaintext returned once) |
| DELETE | `/v1/admin/tenants/{id}/keys/{keyId}` | admin key | Revoke |
| GET | `/v1/jobs/{id}` | any | One job |
| DELETE | `/v1/jobs/{id}` | any | Cancel a pending job |

`recipient` and `target` accept a screen name (with or without `@`) or a
numeric X user id. `kind` for scrapes is one of `followers`, `following`,
`search`, `repliers` (replies to a tweet id), `community`.

## Template variables

A template `body` uses `{{name}}` or `{{name|fallback}}`. Names are
lowercase snake_case (`first_name`, `recent_post`); anything else in
`{{...}}`, such as `{{First Name}}`, and any nested or unclosed `{{`
(`{{name|{{other}}}}`, `{{name`) is rejected with `400 VALIDATION`.
A workspace can hold at most 500 templates (`429 LIMIT_EXCEEDED` after that).
A CRM lead fills `first_name`, `name`, `username` and `location`; other
variables (`company`, `topic`, ...) come from `values` or the fallback.
A variable with neither stays in the text as `{{name}}` and is listed in
`missing`, so a sender can refuse to send an unfinished message.

## Connecting an account by login (deprecated)

**Do not build on this.** X refuses its username-and-password flow to
non-browser clients: the flow start answers error 131 whatever the
credentials, so these routes fail for every account. Cookie import
(`POST /v1/accounts`) is the supported path, and the one the original
DMpro product used exclusively. The routes stay for now so callers get a
clear error and a `Deprecation: true` header; they may be removed.

```text
POST /v1/accounts/login
  201 account                      done
  202 { loginId, state, expects }  X wants more: answer on the second route
POST /v1/accounts/login/{loginId}
  201 account | 202 next challenge
```

| `state` | X is asking for | Send |
|---|---|---|
| `two_factor` | the authenticator code | `{ "code": "123456" }` |
| `email_code` | the confirmation code X emailed | `{ "code": "..." }` |
| `alternate_identifier` | the email, phone or username on the account | `{ "identifier": "..." }` |

A pending login lives ten minutes and allows five answers. Supplying
`totpSecret` (the base32 secret behind the authenticator QR) answers
`two_factor` without a round trip; supplying `email` answers
`alternate_identifier` the same way. The login runs through the proxy the
account is then pinned to, so the session is born on the IP that will use it.

| Error `code` | Status | Meaning |
|---|---|---|
| `LOGIN_BAD_CREDENTIALS` | 401 | X rejected the username or password |
| `LOGIN_BAD_CODE` | 401 | Wrong code; the pending login survives, try again |
| `LOGIN_DENIED` | 401 | X refused the attempt outright |
| `LOGIN_PASSWORD_NOT_SET` | 422 | The account signs in with Google or Apple and has no password. Set one on x.com via "Forgot password", or connect by cookie import. |
| `LOGIN_CAPTCHA` | 422 | X wants a captcha; connect by cookie import |
| `LOGIN_UNSUPPORTED_SUBTASK` | 422 | X asked for a step Xeno cannot answer |
| `LOGIN_EXPIRED` | 410 | The pending login timed out; start again |
| `NO_PROXY` | 503 | No proxy has a free slot for a new account |

Google and Apple sign-in cannot be driven headlessly. Those users set a
password once (X's password-reset email does this without breaking the
Google link) and then log in normally, or import cookies.

## Where an account appears from

Every account has a `country` (upper-case ISO code, or null for any). With
residential proxies (`PROXY_MODE=residential`) the account gets its own
sticky proxy session that exits in that country, and keeps it across jobs;
a different account never shares the session. Pass `country` when
connecting if you know where the person normally uses X. When you leave it
out, a login takes the country X keeps on the account itself and the first
job moves the session there; a cookie import without a country exits from
anywhere until you set one with `PATCH /v1/accounts/{id}`. Changing the
country takes effect from the next job.

With a fixed proxy list (`PROXY_MODE=list`) the country only steers which
proxy is picked: one in that country when the pool has one, otherwise any
proxy with a free slot.

## Posting tweets (official API)

Tweet posting is the one thing Xeno does on X's **official** API, not the
cookie-driven private endpoints. It needs no proxy and carries no ban risk,
because posting is sanctioned. It uses OAuth 2.0, so the account owner
authorizes once:

1. `POST /v1/oauth/x/authorize-url` (with `accountId` to authorize a
   connected account, or without to connect a new one) returns a consent
   URL. Send the account owner there.
2. They approve on x.com. X redirects to `GET /oauth/x/callback`, which
   stores the tokens and connects the account for posting.
3. `POST /v1/accounts/{id}/tweets` queues a tweet, optionally scheduled with
   `scheduledAt` (epoch ms). Replies and quotes take a tweet id; up to four
   `mediaIds` attach media.

The server needs an X developer app with "Read and write and Direct
message" permissions: set `X_OAUTH_CLIENT_ID`, `X_OAUTH_REDIRECT_URI`
(matching the app's callback), and, for a confidential app,
`X_OAUTH_CLIENT_SECRET`. Without them the official-API routes answer
`503 OAUTH_NOT_CONFIGURED`. Tokens are refreshed automatically;
`OAUTH_REQUIRED` means the account must authorize again. The consent URL
asks for `tweet.write`, `dm.read`, `dm.write` and `offline.access` in one
grant, so an account authorized before DM support was added must approve
once more before the DM routes work.

## Replying to direct messages (official API)

X prohibits automated cold or bulk DMs at every tier. What it allows is
replying to someone who wrote to you first, with an easy way to opt out.
The official-API DM routes are built so that nothing else is possible:

1. `GET /v1/accounts/{id}/official-dms` reads recent messages via
   `GET /2/dm_events`. Every inbound message it sees is recorded; that
   record is the consent that later permits a reply. Each event says whether
   it is still `replyable`. X allows 15 reads per 15 minutes per account,
   so poll sparingly.
2. `POST /v1/accounts/{id}/official-dms/replies` with
   `{ inReplyToEventId, text }` sends one reply into that conversation via
   `POST /2/dm_conversations/{id}/messages`. If the text has no opt-out
   line, `Reply STOP to opt out.` is appended.

The route refuses with `409` when the rules would be broken:

| Code | Meaning |
|---|---|
| `NO_CONSENT` | The message was never seen arriving on the official API, or was sent by us |
| `ALREADY_REPLIED` | That inbound message has an answer already; wait for them to write again |
| `OPTED_OUT` | The other party said STOP (or unsubscribe, opt out) at any point; permanent and enforced tenant-wide across both official and cookie DM paths |
| `REPLY_IN_PROGRESS` | Another reply request to the same account and recipient is currently in flight; retry shortly |
| `NO_CHANNEL` | The account has neither a connected cookie session nor an official OAuth DM grant |
| `NO_SESSION` | Cookie reply mode was selected or resolved, but the account has no cookie session connected |
| `OAUTH_REQUIRED` | No grant, or one without `dm.read` / `dm.write`; authorize again |

There is no endpoint to open a conversation with someone who has not
messaged first, and no automated follow-back. The cookie-driven DM engine
is a separate surface and is not involved here.

## When an account sends

DMs only go out inside the account's daily send window, judged in the
account's own time zone, never in UTC. Every account view reports what is
in force and where it came from:

| Field | Value | Comes from |
|---|---|---|
| `timezone` | an IANA name such as `Australia/Sydney` | the account's own `timezone` if set (`timezoneSource: account`), else the main zone of its `country` (`country`), else `UTC` (`default`) |
| `sendWindow` | `{ start, end }` in local `HH:MM` | the account's own if set (`sendWindowSource: account`), else the service default, 08:00 to 22:00 (`default`) |

Set either on connect or with `PATCH /v1/accounts/{id}`; send `null` to fall
back. A window may wrap past midnight (`22:00` to `06:00`), and equal start
and end means always open. A DM queued outside the window is not lost: it is
deferred to the next opening and the job says so, for example
`DM window 08:00-22:00 Australia/Sydney opens at 2026-09-10T22:00:00.000Z`.

The daily caps (`dmPerDay`, `followPerDay`, the tenant's scrape cap) count
against the account's local calendar day and reset at its local midnight,
so `usageToday` on the account view is today where the account lives.

## Admin provisioning

Routes under `/v1/admin` take the operator's `ADMIN_API_KEY` as the bearer
token instead of a tenant key. The admin key cannot call tenant routes and
tenant keys cannot call admin routes. With the key unset the admin routes
answer 401 to everything.

## Account health

Every account view carries a derived `health` object, so you do not have to
read raw status codes to know what to do:

| `health.state` | Meaning | What to do |
|---|---|---|
| `healthy` | Active and confirmed with X recently | Nothing |
| `stale` | Active but not confirmed in the last 24h | Re-checked on its next job, or call `/v1/accounts/{id}/verify` |
| `needs_reauth` | The X session was rejected (status `session_expired`) | Reconnect: re-import cookies or use the connector extension |
| `suspended` | X locked or restricted the account | Resolve it with X; reconnecting will not help |
| `disabled` | Turned off locally | Re-enable to resume |

`health.action` is a plain-language version of the same, and `health.detail`
carries the last recorded error. A session re-proves itself on every completed
job (the worker refreshes `lastVerifiedAt`), so an actively working account
never drifts to `stale`. `GET /v1/accounts` returns a fleet `summary` counting
these states, and `GET /v1/me` the same as `accountsHealth`.

## Job lifecycle

```text
pending --claim--> running --done--> succeeded
                     |  \--defer--> pending (availableAt later, attempt not spent)
                     \---fail----> pending (retryAt) or failed
```

| Job `error.code` | Meaning | What happens |
|---|---|---|
| `OUTSIDE_SEND_WINDOW` | Outside the account's send window (local time) | Deferred to the window opening |
| `DAILY_DM_LIMIT`, `DAILY_FOLLOW_LIMIT`, `DAILY_SCRAPE_LIMIT` | Account quota reached | Deferred to the account's next local midnight |
| `X_X_RATE_LIMITED` | X rate limited the account | Retried after X's reset time |
| `X_PROXY_ERROR` | Proxy failed | Retried in two minutes on another proxy (residential: a fresh session in the same country) |
| `X_SESSION_EXPIRED` | Cookies rejected | Failed; account becomes `session_expired` |
| `X_ACCOUNT_SUSPENDED` | X locked the account | Failed; account becomes `suspended` |
| `X_DMS_CLOSED`, `X_USER_NOT_FOUND` | Recipient problem | Failed |
| `X_SENDER_NOT_VERIFIED` | The recipient does not follow the sender and the sender is not Premium, so X refuses the message request | Failed. Have the recipient follow the account, or upgrade it |
| `LEASE_EXPIRED` | The worker died mid-job | Requeued by maintenance |
| `OPTED_OUT` | The recipient opted out tenant-wide before send | Failed permanently; quota slot released |
| `CANCELLED` | You cancelled it | Failed |

## Quick start

```bash
KEY=xeno_live_...
BASE=http://localhost:3002/v1

curl -s -H "Authorization: Bearer $KEY" $BASE/me

# Connect an account: paste the Cookie header from DevTools as is
COOKIES='guest_id=v1%3A...; auth_token=...; ct0=...; twid=u%3D123; kdt=...'
ACCOUNT=$(curl -s -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"cookies\":$(jq -Rn --arg c "$COOKIES" '$c')}" $BASE/accounts | jq -r .id)

# Queue a DM and poll it
JOB=$(curl -s -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"recipient":"@someone","text":"hello"}' $BASE/accounts/$ACCOUNT/dms | jq -r .id)
curl -s -H "Authorization: Bearer $KEY" $BASE/jobs/$JOB
```

## Rate limit

Each key gets 120 requests per minute by default (`API_RATE_LIMIT_PER_MINUTE`).
Over the limit returns `429 RATE_LIMITED` with a `retry-after` header.
