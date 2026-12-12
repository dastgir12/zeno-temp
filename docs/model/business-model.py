"""Unit economics for the Xeno inbound-engagement product.

Every number the business case quotes comes out of this file. Prices are USD.
AI prices: platform.claude.com/docs/en/about-claude/pricing, fetched 2026-09-11.
X API prices are parameters (filled from the research agent's report).
"""
from dataclasses import dataclass

# ---------- AI prices per million tokens (input, cache read, output) ----------
AI = {
    "haiku45":  dict(inp=1.00, cache=0.10, out=5.00),
    "sonnet5":  dict(inp=2.00, cache=0.20, out=10.00),
    "opus5":    dict(inp=5.00, cache=0.50, out=25.00),
}

def ai_cost(model, fresh_in, cached_in, out):
    p = AI[model]
    return (fresh_in * p["inp"] + cached_in * p["cache"] + out * p["out"]) / 1e6

# ---------- X API prices (USD per unit). FILL FROM RESEARCH ----------
# Source: docs.x.com/x-api/getting-started/pricing, fetched 2026-09-11 (pay-per-use rate card).
X = dict(
    post_create=0.015,     # POST /2/tweets, text or media, no URL in text
    post_with_url=0.200,   # POST /2/tweets when the text contains a link
    media_upload=0.0,      # no line item on the rate card; unpriced, not proven free
    dm_event_read=0.010,   # per DM event returned by GET /2/dm_events (deduped per UTC day)
    dm_send=0.015,         # POST /2/dm_conversations/.../messages
    user_lookup=0.010,     # per user object
    monthly_min=0.0,       # none: no contracts, no minimum spend
)
LINK_SHARE = 0.10          # share of posts that carry a URL (most CTA posts say "DM us", no link)
APP_DM_CAP_PER_DAY = 1440  # per developer app, POST dm messages, 24 h
USER_DM_CAP_PER_DAY = 1440 # per authorizing user via the API; non-Premium accounts also capped at 500 DMs/day

# ---------- Infra ----------
FIRESTORE_READ = 0.06 / 100_000
FIRESTORE_WRITE = 0.18 / 100_000
EMAIL_PER_MSG = 0.0004    # transactional email at volume (Resend/SendGrid tier pricing, ~$20 per 50k)
SHARED_INFRA_PER_MONTH = 60.0   # one small VM + Cloud Build + logging once past free tier; shared by all accounts

@dataclass
class Segment:
    name: str
    followers: int
    tweets_per_day: float
    inbound_dms_per_month: int      # people who write in
    turns_per_conversation: float   # inbound messages per conversation on average
    media_share: float              # share of tweets with a photo or video
    handoff_share: float            # share of conversations escalated by email
    drafts_per_posted_tweet: float  # AI drafts generated per tweet the human approves

SEGMENTS = [
    Segment("Starter creator", 10_000, 3.5, 60, 2.0, 0.4, 0.15, 2.0),
    Segment("Established creator / SMB", 100_000, 3.5, 400, 2.2, 0.5, 0.10, 2.0),
    Segment("Large account / brand / campaign", 1_000_000, 4.0, 2_500, 2.5, 0.5, 0.08, 2.5),
]

DAYS = 30

def segment_costs(s: Segment, draft_model="sonnet5", reply_model="sonnet5", triage_model="haiku45"):
    tweets = s.tweets_per_day * DAYS
    drafts = tweets * s.drafts_per_posted_tweet
    # Drafting: brand voice + product brief + last 50 tweets sit in a cached prefix (~4k tokens),
    # per-draft instructions fresh (~400), output ~120 tokens.
    draft_ai = drafts * ai_cost(draft_model, 400, 4_000, 120)

    conversations = s.inbound_dms_per_month
    inbound_msgs = conversations * s.turns_per_conversation
    # Triage each inbound message against the user's rules: rules cached (~2k), thread fresh (~600), out ~60.
    triage_ai = inbound_msgs * ai_cost(triage_model, 600, 2_000, 60)
    # Draft a reply for each inbound message that gets one (all of them except opt-outs, ~3%).
    replies = inbound_msgs * 0.97
    reply_ai = replies * ai_cost(reply_model, 800, 4_000, 180)
    ai_total = draft_ai + triage_ai + reply_ai

    # X API usage
    media = tweets * s.media_share
    # Inbox polling: one read per 15 min per account = 2,880 calls a month, but X bills per event
    # returned, so the cost tracks message volume, not poll count. Count every message twice
    # (our own replies come back as events too).
    dm_events = (inbound_msgs + replies) * 1.0
    linked = tweets * LINK_SHARE
    x_total = ((tweets - linked) * X["post_create"] + linked * X["post_with_url"] + media * X["media_upload"]
               + dm_events * X["dm_event_read"] + replies * X["dm_send"]
               + conversations * X["user_lookup"])

    # Infra per account: ~40 Firestore ops per message and per tweet, plus emails.
    fs_ops = (inbound_msgs + replies + tweets) * 40
    infra = fs_ops * 0.5 * FIRESTORE_READ + fs_ops * 0.5 * FIRESTORE_WRITE
    emails = conversations * s.handoff_share
    infra += emails * EMAIL_PER_MSG

    return dict(
        tweets=tweets, drafts=drafts, conversations=conversations, inbound_msgs=inbound_msgs,
        replies=replies, handoffs=emails,
        draft_ai=draft_ai, triage_ai=triage_ai, reply_ai=reply_ai, ai_total=ai_total,
        x_total=x_total, infra=infra, total=ai_total + x_total + infra,
    )

def fmt(x):
    return f"${x:,.2f}"

def report(draft_model="sonnet5", reply_model="sonnet5", triage_model="haiku45"):
    print(f"\n== Per account per month  (draft {draft_model}, reply {reply_model}, triage {triage_model}) ==")
    print(f"{'segment':34} {'tweets':>7} {'convos':>7} {'inbound':>8} {'AI':>9} {'X API':>9} {'infra':>7} {'TOTAL':>9}")
    out = {}
    for s in SEGMENTS:
        c = segment_costs(s, draft_model, reply_model, triage_model)
        out[s.name] = c
        print(f"{s.name:34} {c['tweets']:7.0f} {c['conversations']:7.0f} {c['inbound_msgs']:8.0f} "
              f"{fmt(c['ai_total']):>9} {fmt(c['x_total']):>9} {fmt(c['infra']):>7} {fmt(c['total']):>9}")
    return out

if __name__ == "__main__":
    import json, sys
    if len(sys.argv) > 1:
        X.update(json.loads(sys.argv[1]))
    print("X prices:", X)
    base = report()
    prem = report("opus5", "opus5", "sonnet5")
    print("\n== AI cost split (Sonnet plan) ==")
    for name, c in base.items():
        print(f"{name:34} drafting {fmt(c['draft_ai']):>8}  triage {fmt(c['triage_ai']):>8}  replies {fmt(c['reply_ai']):>8}")


# ---------- Pricing and margins ----------
PAYMENT_FEES = 0.03   # card processing share of revenue
TIERS = [  # (segment name, plan name, monthly price, included conversations)
    ("Starter creator", "Starter", 39, 60),
    ("Established creator / SMB", "Growth", 149, 400),
    ("Large account / brand / campaign", "Scale", 699, 2500),
]

def per_conversation_cost(s: Segment, reply_model="sonnet5", triage_model="haiku45"):
    """Marginal cost of one extra inbound conversation (AI + X), used to price overage."""
    inbound = s.turns_per_conversation
    replies = inbound * 0.97
    ai = inbound * ai_cost(triage_model, 600, 2_000, 60) + replies * ai_cost(reply_model, 800, 4_000, 180)
    x = (inbound + replies) * X["dm_event_read"] + replies * X["dm_send"] + X["user_lookup"]
    return ai + x

def pricing_table(mix=(0.6, 0.3, 0.1), fixed_costs=(10_000, 25_000, 50_000)):
    print("\n== Pricing tiers (Sonnet plan) ==")
    print(f"{'plan':8} {'price':>6} {'cost':>8} {'fees':>6} {'gross':>8} {'margin':>7} {'overage/conv cost':>18}")
    rows = []
    for (seg_name, plan, price, incl) in TIERS:
        s = next(x for x in SEGMENTS if x.name == seg_name)
        c = segment_costs(s)
        fees = price * PAYMENT_FEES
        gross = price - c["total"] - fees
        rows.append((plan, price, c["total"], gross))
        print(f"{plan:8} {fmt(price):>6} {fmt(c['total']):>8} {fmt(fees):>6} {fmt(gross):>8} {gross/price:7.0%} {fmt(per_conversation_cost(s)):>18}")
    arpu = sum(m * r[1] for m, r in zip(mix, rows))
    cost = sum(m * r[2] for m, r in zip(mix, rows))
    gm = sum(m * r[3] for m, r in zip(mix, rows))
    print(f"\nBlended (mix {mix}): revenue {fmt(arpu)}  cost {fmt(cost)}  gross profit {fmt(gm)} per account per month ({gm/arpu:.0%})")
    for f in fixed_costs:
        n = (f + SHARED_INFRA_PER_MONTH) / gm
        print(f"  break-even at fixed costs {fmt(f)}/mo: {n:,.0f} paying accounts  (revenue {fmt(n*arpu)}/mo)")
    print("\n== Revenue and profit at scale (same mix) ==")
    for n in (100, 500, 1000, 3000):
        rev = n * arpu; gp = n * gm
        # developer apps needed given the 1,440 sends/day cap
        sends_per_day = sum(m * segment_costs(next(x for x in SEGMENTS if x.name == t[0]))['replies'] / DAYS for m, t in zip(mix, TIERS)) * n
        apps = -(-sends_per_day // APP_DM_CAP_PER_DAY)
        print(f"  {n:5} accounts: revenue {fmt(rev):>11}/mo  gross profit {fmt(gp):>11}/mo  DM sends/day {sends_per_day:7.0f}  developer apps needed {apps:.0f}")

if __name__ == "__main__":
    pricing_table()
