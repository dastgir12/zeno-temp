# Plan: X-sanctioned inbound marketing on Xeno

Status: agreed 2026-09-11. Phase 1 code shipped the same day (commit d04e358);
the live proof waits on the X developer app.
Owner: Bjarne (Outbound Group). Engineering: Xeno.

## The idea in one paragraph

Run a campaign of varied, product-focused tweets from a customer's X account.
Every tweet ends with a call to action such as "Follow us and DM us for
details". Never message anyone first. When a person sends a DM, reply with
useful detail and, in that same reply, offer a conversation with a specialist
and an easy opt-out. Log the inbound message as the consent record. That is
the whole loop, and it stays inside X's published rules because every message
we send is a reply to someone who wrote to us.

## Why this is allowed and cold outreach is not

X's developer guidelines (docs.x.com/developer-guidelines, pulled 2026-09-11):

| Allowed | Prohibited |
|---|---|
| Responding to DMs with helpful information after the user DMs first | Bulk or automated DMs to people who have not messaged first, at every tier including Enterprise |
| A support-style "how can I help" after the user DMs | Auto-DM on follow |
| Auto-reply to an @mention asking for help | Auto-reply to anyone mentioning a keyword |
| Posting tweets (`POST /2/tweets`) | Bulk or near-duplicate posting; "follow me for more" spam |

Enforcement is app suspension, API revocation, and account bans. Consent is a
data requirement: keep, per reply, the inbound message that opened it. The
rule that makes this plan work, quoted from X: "Only after user DMs you
first. Easy opt-out required."

## The flow, step by step

1. **Campaign setup.** A customer defines a product, its benefits, target
   themes, and a cadence. AI drafts a pool of tweets; a human approves them.
   Each tweet is distinct in wording. Cadence is human-like (a few a day, not
   bursts). Every tweet carries the CTA.
2. **Posting.** Tweets go out through the official API on the account's own
   OAuth authorization (already built: `POST /v1/accounts/{id}/tweets`).
3. **Waiting.** The system never initiates a DM and never auto-follows.
4. **Inbound.** A person DMs the account. The inbound message is recorded
   with its id and timestamp: this is the consent record.
5. **Reply.** Within the send window, one reply goes out: the requested
   detail, the specialist offer ("would you like a conversation with one of
   our specialists?"), and an opt-out line ("reply STOP to opt out").
   Drafted by AI from the campaign's approved material, optionally reviewed.
6. **Conversation.** Further replies only in response to further inbound
   messages. A STOP is honored automatically and permanently. A yes to the
   specialist offer becomes a lead handed to a human.
7. **No re-engagement.** If the person goes quiet, nothing is sent. A
   standalone "did this answer your question?" later is an unsolicited
   message and is out.

## Decisions already made

- **No automated follow-back.** It unlocks nothing (you can always reply to
  someone who messaged you) and bulk automated following is the most
  policed automation on X. The CTA may ask people to follow; we do not
  automate the reciprocal follow. Revisit only as a slow, capped, manual-ish
  courtesy, never as a bulk action.
- **The specialist offer lives inside the informative reply**, not in a
  later nudge.
- **Opt-out on every reply**, enforced by the system, not by the customer.
- **Human approval of AI content** before posting; varied wording; no
  near-duplicates; disclosure where affiliate links are involved.
- **Build on the official API end to end.** Posting already is. The inbox
  read and the DM reply for this product move to the official DM v2 API
  (`GET /2/dm_events`, `POST /2/dm_conversations/.../messages`) rather than
  the cookie engine. That is what makes it ban-proof and durable. The cookie
  DM engine stays for what it does today and is not part of this product.

## What Xeno already has and what is new

Already in the repo:

- Tenancy, API keys with scopes, job queue with scheduling, per-account send
  windows in local time, daily caps, operator console.
- Official-API tweet posting with OAuth 2.0 consent flow (commit 4a9ba92).
- Inbound message recording and inbox reading (on the cookie path today).

New for this product:

| Piece | Notes |
|---|---|
| Campaign model | product, benefits, themes, CTA, cadence, approved tweet pool, status |
| Tweet generation + approval | AI drafts into the pool; a human approves; a scheduler drains the pool through `tweet.post` |
| Official DM inbox sync | `GET /2/dm_events` via the account's OAuth token (needs `dm.read`), polled within the 15/15 min limit or fed by webhooks |
| Consent log | per conversation: inbound message id, time, campaign; a reply is refused without one |
| Reply engine | one reply per inbound message, AI-drafted from approved material, with specialist offer and opt-out; sent via official DM API (`dm.write`) |
| Opt-out register | STOP (and variants) marks the counterparty; all future replies are suppressed |
| Lead hand-off | a yes to the specialist offer creates a lead with the transcript for a human |
| Scopes | OAuth scopes grow to `tweet.write dm.read dm.write users.read offline.access` |

## Limits that shape the product

- DM sends: 15 per 15 minutes and 1,440 per day per account; the per-app
  cap reads as 1,440 per day too and may only lift on Enterprise. Confirm
  before scaling beyond one or two customers.
- DM reads: 15 calls per 15 minutes per account. Poll sparingly or use
  webhooks.
- Pricing is pay-per-usage credits; the DM write price is not published.
  Get it from the developer console before committing to a price list.

## Open questions

1. Register the X developer app (client id, secret, callback
   `https://34-56-68-142.sslip.io/oauth/x/callback`). Needed before any of
   this runs. Same one-time step as the Google console client.
2. Per-app DM cap and DM write price (developer console or Enterprise sales).
3. Whether replies from accounts with X Chat encryption enabled arrive
   readable on the DM v2 API, or need the Chat XDK. The Chat XDK is the
   official answer if not.
4. Done 2026-09-11: tweet posting and the DM reply routes are deployed.

## Phases

1. **Prove the loop by hand (1 week).** Register the app, post a handful of
   approved tweets from the spare account, reply to inbound DMs through
   `GET /v1/accounts/{id}/official-dms` and
   `POST /v1/accounts/{id}/official-dms/replies` (shipped 2026-09-11; see
   docs/API.md "Replying to direct messages"). The routes already enforce
   the consent record, one reply per inbound message, the permanent STOP,
   and the opt-out line. Goal: one real inbound reply answered via the
   official API from the spare account.
2. **Product the loop (2 to 3 weeks).** Campaign model, approval UI in the
   console, scheduler, official inbox sync, reply engine, opt-out register,
   lead hand-off. Tests at every layer.
3. **Operate it (ongoing).** Canary account and kill switch, per-account
   caps, monitoring of X refusals, and a written policy page customers
   agree to.

## Success looks like

A customer's account posts varied, approved tweets on a human cadence; every
inbound DM gets one helpful reply with an offer and an opt-out; opt-outs are
honored; leads reach a person; no message is ever sent to someone who did not
write first; and nothing in the system can be configured to do otherwise.
