# Business case: Xeno for X audiences

Status: draft for the owner, 2026-09-11. Every figure has a source at the
bottom or comes from the cost model in `docs/model/business-model.py`.
Estimates are marked as such.

## The case in one paragraph

Anyone who has built a following on X has the same problem: keeping it
engaged is daily work, and the DMs that following sends are where the value
is, but nobody wants to sit in the inbox. Xeno posts three or four times a
day on the account owner's behalf (a mix of approved AI drafts with the
owner's photos and video, and invitations to DM), then reads the inbox,
sorts what came in against rules the owner set, answers what can be
answered, and emails the owner when a conversation needs a person. On X
this is an empty market: the tools that do this well on Instagram do not
support X at all, the mainstream schedulers support X but do not answer
DMs, and the tools that do touch X DMs are cold-outreach spammers that X's
rules forbid. The cost side is favourable. X's pay-per-use API and the AI
together cost about $9 a month for a small creator and about $43 for an
account with 100,000 followers, against plans we can price at $39 and $149.
Two rules set by X shape the product and are the main risks: an AI that
replies on its own needs X's written approval, and each developer app may
send at most 1,440 DMs a day.

## What we sell

For an account owner:

1. **Posting.** A pool of AI-drafted posts in the owner's voice, each one
   approved by the owner, scheduled ahead, with their own photos and video
   attached. Three to four a day. Some of the posts invite followers to DM.
2. **Inbox handling.** Every inbound DM is read, sorted by the owner's rules
   (answer, offer, ignore, escalate), and answered with a reply drafted
   from the owner's approved material. Opt-outs are honoured automatically
   and for good. Nobody is ever messaged first.
3. **Hand-off.** When a rule says a conversation needs a person (a sale, a
   complaint, a journalist, anything the owner flags), the owner gets an
   email with the thread and a link to take over.

Two design decisions follow from X's rules and are not optional:

- **Replies ship in "approve and send" mode first.** X's automation rules
  say that operating an AI reply bot requires prior written approval, and
  no channel to request it has been found. A reply the owner taps to send
  is not a bot. Fully automatic replies are a later mode, switched on per
  account once approval exists, or offered through X's own sanctioned bot
  accounts (launched August 2026), which carry an "Automated by" label.
- **The daily reply volume is capped by X, not by us.** One developer app
  can send 1,440 DMs a day. That is plenty for hundreds of small accounts
  and about seven large ones. Beyond that we run more apps, ask large
  customers to bring their own developer app, or go to X Enterprise.

## The market

### Who needs this

| Segment | What we know | Source quality |
|---|---|---|
| Adult-content promoters (OnlyFans and similar) | 2.5 million active creators; creator payouts $6.3 billion in the year to Nov 2025. X is the only major network whose policy allows labelled adult content, and agencies rank it first or second for traffic. For many creators DM chat is over half of revenue, which is why a chatter industry exists at 20 to 50 percent of net. | Company accounts (hard); channel share is agency anecdote |
| Influencers and creators | About 2 million full-time professional creators worldwide. 82 percent of top US news influencers keep an X account. 13 percent of monetising creators name X as their top income platform. | Industry reports; the 13 percent is a secondary citation |
| Politicians and campaigns | 431 of 720 MEPs posted on X in one month; 593 of 650 UK MPs have accounts; about 1,360 US congressional accounts at last count. Every one has staff doing this by hand. | Hard but partly dated |
| Small businesses | X does not appear in any of the three main 2025 US small-business social surveys. | Hard, and it is a negative finding |
| Brands and companies | The buyers of Hootsuite and Sprout Social at $99 to $399 a seat. They will want the inbox and the hand-off, not the posting. | Vendor pricing (hard) |

X itself reports 550 million monthly users (SpaceX filing, March 2026). No
current data exists on how many accounts have more than 10,000 followers.
So the honest sizing is bottom-up:

| Sizing step | Accounts | Basis |
|---|---|---|
| Active OnlyFans creators | 2,500,000 | company accounts |
| of which promote on X in earnest (estimate) | 500,000 | 20 percent; agencies put X first or second |
| Full-time creators with X as a main channel | 260,000 | 2 million x 13 percent |
| Elected officials and campaigns in US, UK, EU | 3,000 | counts above, plus candidates |
| **Serviceable market (accounts that post daily and get DMs)** | **about 750,000** | sum, rounded down |
| Obtainable in 24 months at 0.4 percent | 3,000 | see scenarios below |

Small businesses are left out of the sizing on purpose. The data says they
are not on X.

### Why the space is empty

- **Manychat, Chatfuel and Inflact**, the tools that made DM automation a
  category on Instagram (Manychat claims over a million creators), do not
  support X at all.
- **Buffer, Hootsuite, Sprout Social, SocialBee, Publer and Metricool**
  post to X but none answers X DMs by rule. Metricool charges $10 a month
  extra per X account and says openly that it is passing X's API cost on.
- **Hypefury**, once the best-known X growth tool, no longer supports X.
  BlackMagic shut down in July 2026. The exits were caused by API pricing,
  and they leave the field to whoever is prepared to pay per use.
- **Tweet Hunter, Drippi, OpenTweet and XAutoDM** do touch X DMs, but as
  cold outbound campaigns, which X's rules prohibit and which X's spam
  enforcement in 2026 targets. They are not competitors for a compliant
  product; they are the reason customers will want one.
- **Supercreator** ($99 a month plus 5 percent of AI-assisted sales) shows
  that adult creators pay for AI chat help. It works on OnlyFans only. The
  X side of that funnel is unserved.

No tool found does inbound AI triage of X DMs with a human hand-off.

## What it costs to run

### The X API

X moved to pay-per-use in 2026. There is no free tier, no minimum, and no
subscription. Prices from the rate card (docs.x.com, read 2026-09-11):

| Action | Price |
|---|---|
| Create a post (text or media, no link in the text) | $0.015 |
| Create a post whose text contains a link | $0.20 |
| Send a DM | $0.015 |
| Read a DM event (each message coming back from the inbox) | $0.010 |
| Look up a user | $0.010 |
| Upload media | not on the rate card; unpriced, not proven free |

Two prices matter more than they look. A link in a post costs thirteen
times a plain post, so "DM us for details" is not only the compliant call
to action, it is the cheap one. And every message read from the inbox is
billed, so the inbox side costs more than the sending side.

### The AI

Claude prices (platform.claude.com, read 2026-09-11): Sonnet 5 at $2 per
million input tokens and $10 per million output; Haiku 4.5 at $1 and $5;
Opus 5 at $5 and $25. Repeated context (the owner's voice guide, product
material, rules) is cached and billed at a tenth of the input price. The
model assumes Sonnet 5 for drafting and replies and Haiku 4.5 for sorting.

### Per account, per month

Three representative accounts. Volumes are assumptions and are the biggest
lever in the whole model; they should be replaced with measured numbers
from the first customers.

| | Small creator | Established account | Large account |
|---|---|---|---|
| Followers | 10,000 | 100,000 | 1,000,000 |
| Posts a month | 105 | 105 | 120 |
| Conversations a month | 60 | 400 | 2,500 |
| Inbound messages a month | 120 | 880 | 6,250 |
| AI (drafting, sorting, replies) | $1.21 | $5.14 | $33.18 |
| X API | $8.23 | $37.66 | $243.08 |
| Database, email | $0.02 | $0.10 | $0.68 |
| **Cost to serve** | **$9.46** | **$42.90** | **$276.94** |

The X API is 80 to 90 percent of the cost to serve. Switching every model
to Opus 5 raises the large account to $323, so the AI choice moves the
total by a sixth at most. Shared infrastructure (one small VM, builds,
logging) is about $60 a month in total once past the free tier.

One extra conversation costs about $0.09 to $0.11 in AI and X charges.
That is the basis for overage pricing.

## Pricing and margins

Anchors: a social media manager costs $750 to $5,000 a month; a solo
freelancer $500 to $2,500; a creator's tool stack $45 to $60; Hootsuite
$99 to $399 a seat; Supercreator $99 plus a revenue share; OnlyFans chat
agencies 20 to 50 percent of net. A product that replaces the inbox shift
and the posting calendar can price well above a scheduler and well below a
person.

| Plan | Price a month | Included conversations | Cost to serve | Gross margin |
|---|---|---|---|---|
| Starter | $39 | 60 | $9.46 | 73 percent |
| Growth | $149 | 400 | $42.90 | 68 percent |
| Scale | $699 | 2,500 | $276.94 | 57 percent |

Card fees of 3 percent are inside the margin. Overage above the included
conversations at $0.25 per conversation covers the marginal cost twice over.
Posts with links can be billed at cost plus margin ($0.50 each) or capped
per plan, because at $0.20 each they would otherwise erode Starter.

At a customer mix of 60 percent Starter, 30 percent Growth, 10 percent
Scale, the blended figures per account per month are $138 revenue, $46
cost and $88 gross profit, a 63 percent gross margin.

## Break-even and scale

| Fixed costs a month | Accounts to break even | Revenue at break-even |
|---|---|---|
| $10,000 (one part-time engineer, no marketing) | 115 | $15,800 |
| $25,000 (one engineer, one growth person) | 286 | $39,500 |
| $50,000 (small team) | 571 | $78,800 |

| Paying accounts | Revenue a month | Gross profit a month | DM sends a day | Developer apps needed |
|---|---|---|---|---|
| 100 | $13,800 | $8,800 | 3,100 | 3 |
| 500 | $69,000 | $43,800 | 15,500 | 11 |
| 1,000 | $138,000 | $87,600 | 31,100 | 22 |
| 3,000 | $414,000 | $262,900 | 93,200 | 65 |

The last column is the per-app cap made visible. Running dozens of
developer apps under one company is possible but conspicuous. The cleaner
answers, in order, are: Scale customers bring their own developer app (this
also moves the X bill to them), then an X Enterprise agreement, which third
parties put at around $42,000 a month and which becomes sensible somewhere
past 1,000 accounts.

## Risks, in order of weight

1. **AI replies need X's written approval.** The automation rules are
   explicit and no request channel exists. Mitigation: launch in approve
   and send mode; pursue approval through the developer forum and any
   partner contact; watch X's bot-account programme as the sanctioned
   alternative. If approval never comes, the product is still a posting
   tool with a triaged inbox and one-tap replies, which is most of the
   value at the same price.
2. **The inbox goes dark for encrypted chats.** When either party upgrades
   a conversation to X's encrypted Chat, the classic DM API stops seeing
   it. X released a Chat API and toolkit in July 2026, free for a limited
   time, price unpublished. Phase 2 must build on it and keys must be held
   per customer.
3. **X changes the price again.** Prices rose in April 2026 and the
   ecosystem has already lost tools twice. Mitigation: usage-based
   overage in every plan, and the right in the terms to reprice with 30
   days' notice.
4. **Volumes are guesses.** The conversations-per-month assumptions drive
   the cost to serve. Measure them in the first month and re-run the
   model before publishing prices.
5. **Adult-content concentration.** The clearest early segment brings
   payment-processor and reputational constraints. Keep a mainstream
   creator and political segment in the mix from day one and use a
   processor that accepts the category.
6. **Account-level caps.** Non-Premium X accounts are limited to 500 DMs
   a day; Premium costs $8 a month. Recommend Premium in onboarding for
   any account above Starter.

## Recommendation

Proceed, in this order:

1. **Now to week 4.** Register the developer app, authorise the spare
   account, run the loop by hand, and measure real conversation volumes
   on two or three friendly accounts, one of them an adult-content
   promoter and one a mainstream creator or a campaign.
2. **Weeks 4 to 12.** Build the product loop: campaign setup and approved
   post pool, scheduler, official inbox sync, rules, approve-and-send
   replies, opt-out register, email hand-off, Stripe billing on the three
   plans above. Ship to a paid pilot of 20 to 30 accounts.
3. **In parallel.** File for X's AI-reply approval, prototype the
   encrypted Chat path, and decide the Enterprise question once the pilot
   shows real volumes.

Success at the end of the pilot looks like 25 paying accounts, measured
cost to serve within 25 percent of this model, and at least one account
whose owner says the inbox is handled.

## Sources

X API pricing and rules: docs.x.com/x-api/getting-started/pricing;
docs.x.com/x-api/fundamentals/rate-limits; docs.x.com/developer-guidelines;
help.x.com/en/rules-and-policies/x-automation (updated April 2026);
docs.x.com/changelog (2026-04-16, 2026-09-01);
devcommunity.x.com announcements of 2026-02-06, 2026-05-21, 2026-08-14 and
2026-07-30 (X Chat API); devcommunity thread 259751 (staff, 2026-03-13, on
encrypted DMs being invisible to the API); docs.x.com/xchat/bots.

AI pricing: platform.claude.com/docs/en/about-claude/pricing (2026-09-11).

Market: SpaceX S-1 as summarised by digitalapplied.com (2026-05-21);
Goldman Sachs Research (2023); SignalFire creator economy report (2024);
Fenix International accounts FY2025 via desirely.co (Aug 2026) and Variety;
Fortune on OnlyFans chatters (2024-04-05); Pew Research on news influencers
(2025-05-29); EU Matrix MEP index (Apr 2025); Motive PR on UK MPs (2024);
Pew on Congress (2020); SBE Council, LocaliQ and Verizon small-business
surveys (2025); Influencer Marketing Hub benchmark (2025).

Competitors: pricing pages of Buffer, Hootsuite, Sprout Social, SocialBee,
Publer, Metricool, Tweet Hunter, Hypefury, Later, Chatfuel, Inflact,
Supercreator (all read 2026-09-11); Manychat via blotato.com (2026-09-03);
eden.so on X tool exits (2026-08-21); Publer on Enterprise API cost.

Willingness to pay: newmedia.com, solidgigs.com, wishup.co, contentstudio.io
(2026); desirely.co on agency commissions (2026-08-13).
