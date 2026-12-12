const fs = require("fs");
const {
  Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell,
  WidthType, AlignmentType, BorderStyle, ShadingType, LevelFormat, TabStopType,
  Footer, PageNumber,
} = require("docx");

const OUT = process.argv[2] || "business-case.docx";

// ---------- palette and type ----------
const INK = "17221C", INK2 = "4A5852", MUTED = "7A8781", LEDGER = "0F6E56", COPPER = "9A4F14";
const RULE = "D6DDD7", SOFT = "E3F1EA", SOFT_COPPER = "F7EBDF";
const FONT = "Calibri";
const PAGE_W = 11906, MARGIN = 1440, CONTENT_W = PAGE_W - 2 * MARGIN; // A4 in DXA

// ---------- helpers ----------
const run = (text, opts = {}) => new TextRun({ text, font: FONT, size: 22, color: INK, ...opts });
const bold = (text, opts = {}) => run(text, { bold: true, ...opts });

function p(parts, opts = {}) {
  const children = typeof parts === "string" ? [run(parts)] : parts;
  return new Paragraph({ children, spacing: { after: 160, line: 300 }, ...opts });
}
function h1(text) { return new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun({ text, font: FONT })], spacing: { before: 420, after: 160 } }); }
function h2(text) { return new Paragraph({ heading: HeadingLevel.HEADING_2, children: [new TextRun({ text, font: FONT })], spacing: { before: 280, after: 120 } }); }
function bullet(parts, level = 0) { return new Paragraph({ children: typeof parts === "string" ? [run(parts)] : parts, numbering: { reference: "bullets", level }, spacing: { after: 100, line: 300 } }); }
function numbered(parts, ref = "numbers") { return new Paragraph({ children: typeof parts === "string" ? [run(parts)] : parts, numbering: { reference: ref, level: 0 }, spacing: { after: 100, line: 300 } }); }
function callout(title, paras, color, fill) {
  const border = { style: BorderStyle.SINGLE, size: 18, color };
  const cell = new TableCell({
    width: { size: CONTENT_W, type: WidthType.DXA },
    shading: { type: ShadingType.CLEAR, fill, color: "auto" },
    borders: { top: { style: BorderStyle.NONE, size: 0, color: fill }, bottom: { style: BorderStyle.NONE, size: 0, color: fill }, right: { style: BorderStyle.NONE, size: 0, color: fill }, left: border },
    margins: { top: 160, bottom: 120, left: 220, right: 220 },
    children: [
      new Paragraph({ children: [run(title.toUpperCase(), { size: 16, bold: true, color, characterSpacing: 20 })], spacing: { after: 100 } }),
      ...paras.map((parts) => p(parts, { spacing: { after: 120, line: 290 } })),
    ],
  });
  return new Table({ width: { size: CONTENT_W, type: WidthType.DXA }, columnWidths: [CONTENT_W], rows: [new TableRow({ children: [cell] })] });
}
function spacer(after = 160) { return new Paragraph({ children: [], spacing: { after } }); }

// Generic table. cols: [{w, align}] ; rows: array of arrays of strings; opts: {header:true, totalRow:index}
function table(cols, rows, opts = {}) {
  const widths = cols.map((c) => c.w);
  const thin = { style: BorderStyle.SINGLE, size: 4, color: RULE };
  const strong = { style: BorderStyle.SINGLE, size: 8, color: INK };
  const none = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
  const mk = (cells, kind) => new TableRow({
    tableHeader: kind === "head",
    children: cells.map((text, i) => new TableCell({
      width: { size: widths[i], type: WidthType.DXA },
      borders: {
        top: kind === "total" ? strong : none, bottom: kind === "head" ? strong : kind === "total" ? strong : thin,
        left: none, right: none,
      },
      margins: { top: 90, bottom: 90, left: 100, right: 100 },
      children: [new Paragraph({
        alignment: cols[i].align === "right" ? AlignmentType.RIGHT : AlignmentType.LEFT,
        children: [run(text, {
          size: kind === "head" ? 18 : 20,
          bold: kind === "head" || kind === "total",
          color: kind === "head" ? INK2 : INK,
          font: cols[i].align === "right" && kind !== "head" ? "Consolas" : FONT,
        })],
      })],
    })),
  });
  const body = rows.map((r, idx) => mk(r, idx === opts.totalRow ? "total" : "body"));
  return new Table({ width: { size: CONTENT_W, type: WidthType.DXA }, columnWidths: widths, rows: [mk(opts.head, "head"), ...body] });
}
function caption(text) { return new Paragraph({ children: [run(text.toUpperCase(), { size: 16, bold: true, color: MUTED, characterSpacing: 16 })], spacing: { before: 200, after: 80 } }); }

// ---------- content ----------
const W = CONTENT_W;
const children = [];

// Title block
children.push(new Paragraph({ children: [run("BUSINESS CASE, DRAFT FOR THE OWNER", { size: 16, bold: true, color: LEDGER, characterSpacing: 24 })], spacing: { after: 120 } }));
children.push(new Paragraph({ children: [new TextRun({ text: "Xeno for X audiences", font: "Georgia", size: 64, color: INK })], spacing: { after: 80 } }));
children.push(new Paragraph({
  children: [run("11 September 2026.  Every figure has a source at the end or comes from the cost model in the repository (docs/model/business-model.py). Estimates are marked as such.", { size: 20, color: INK2 })],
  border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: INK, space: 8 } }, spacing: { after: 280 },
}));

// Key figures strip
const kf = [["$9.46", "Cost to serve a 10,000-follower creator, per month"], ["$42.90", "Cost to serve a 100,000-follower account, per month"], ["63%", "Blended gross margin at $39, $149 and $699 plans"], ["286", "Paying accounts to break even on $25,000 a month of fixed costs"], ["1,440", "DM sends a day allowed per developer app by X"]];
const kw = Math.floor(W / 5);
children.push(new Table({
  width: { size: kw * 5, type: WidthType.DXA }, columnWidths: [kw, kw, kw, kw, kw],
  rows: [new TableRow({ children: kf.map(([n, l]) => new TableCell({
    width: { size: kw, type: WidthType.DXA },
    borders: { top: { style: BorderStyle.SINGLE, size: 4, color: RULE }, bottom: { style: BorderStyle.SINGLE, size: 4, color: RULE }, left: { style: BorderStyle.SINGLE, size: 4, color: RULE }, right: { style: BorderStyle.SINGLE, size: 4, color: RULE } },
    margins: { top: 140, bottom: 140, left: 140, right: 120 },
    children: [
      new Paragraph({ children: [run(n, { font: "Consolas", size: 34, bold: true })], spacing: { after: 60 } }),
      new Paragraph({ children: [run(l, { size: 17, color: INK2 })], spacing: { after: 0, line: 250 } }),
    ],
  })) })],
}));
children.push(spacer(240));

// 1 The case
children.push(h1("The case in one paragraph"));
children.push(p("Anyone who has built a following on X has the same problem: keeping it engaged is daily work, and the DMs that following sends are where the value is, but nobody wants to sit in the inbox. Xeno posts three or four times a day on the owner's behalf, a mix of approved AI drafts with the owner's own photos and video and invitations to DM. It then reads the inbox, sorts what came in against rules the owner set, answers what can be answered, and emails the owner when a conversation needs a person."));
children.push(p("On X this is an empty market. The tools that do this well on Instagram do not support X at all. The mainstream schedulers support X but do not answer DMs. The tools that do touch X DMs are cold-outreach senders that X's rules forbid. The cost side is favourable: X's pay-per-use API and the AI together cost about $9 a month for a small creator and about $43 for an account with 100,000 followers, against plans priced at $39 and $149."));
children.push(p("Two rules set by X shape the product and are the main risks. An AI that replies on its own needs X's written approval. And each developer app may send at most 1,440 DMs a day."));

// 2 What we sell
children.push(h1("What we sell"));
children.push(numbered([bold("Posting. "), run("A pool of AI-drafted posts in the owner's voice, each approved by the owner, scheduled ahead, with their own photos and video attached. Three to four a day. Some of the posts invite followers to DM.")], "sell"));
children.push(numbered([bold("Inbox handling. "), run("Every inbound DM is read, sorted by the owner's rules (answer, offer, ignore, escalate) and answered with a reply drafted from the owner's approved material. Opt-outs are honoured automatically and for good. Nobody is ever messaged first.")], "sell"));
children.push(numbered([bold("Hand-off. "), run("When a rule says a conversation needs a person, the owner gets an email with the thread and a link to take over.")], "sell"));
children.push(spacer(80));
children.push(callout("Forced by X's rules", [
  [bold("Replies ship in \"approve and send\" mode first. "), run("X's automation rules say that operating an AI reply bot requires prior written approval, and no channel to request it has been found. A reply the owner taps to send is not a bot. Fully automatic replies become a later mode, switched on per account once approval exists, or offered through X's own sanctioned bot accounts, launched August 2026, which carry an \"Automated by\" label.")],
  [bold("The daily reply volume is capped by X, not by us. "), run("One developer app can send 1,440 DMs a day. That serves hundreds of small accounts, or about seven large ones. Beyond that: more apps, large customers bringing their own developer app, or X Enterprise.")],
], COPPER, SOFT_COPPER));
children.push(spacer(120));

// 3 Market
children.push(h1("The market"));
children.push(p("X reports 550 million monthly users in its March 2026 filing. No current data exists on how many accounts have more than 10,000 followers, so the sizing below is built bottom-up from the segments that plainly need this."));
children.push(caption("Who needs it"));
children.push(table(
  [{ w: 1900 }, { w: 5300 }, { w: W - 7200 }],
  [
    ["Adult-content promoters", "2.5 million active OnlyFans creators; $6.3 billion paid to creators in the year to November 2025. X is the only major network whose policy allows labelled adult content, and agencies rank it first or second for traffic. For many creators DM chat is over half of revenue, which is why a chatter industry exists at 20 to 50 percent of net.", "Company accounts: hard. Channel share: agency anecdote."],
    ["Influencers and creators", "About 2 million full-time professional creators worldwide. 82 percent of top US news influencers keep an X account. 13 percent of monetising creators name X as their top income platform.", "Industry reports: hard. The 13 percent: secondary."],
    ["Politicians and campaigns", "431 of 720 MEPs posted on X in one month; 593 of 650 UK MPs have accounts; about 1,360 US congressional accounts at last count. Every one has staff doing this by hand.", "Hard, partly dated."],
    ["Small businesses", "X does not appear in any of the three main 2025 US small-business social surveys. Left out of the sizing on purpose.", "Hard, and a negative finding."],
    ["Brands and companies", "The buyers of Hootsuite and Sprout Social at $99 to $399 a seat. They will want the inbox and the hand-off more than the posting.", "Vendor pricing: hard."],
  ],
  { head: ["Segment", "What we know", "Evidence"] },
));
children.push(caption("Bottom-up sizing"));
children.push(table(
  [{ w: 4600 }, { w: 1500, align: "right" }, { w: W - 6100 }],
  [
    ["Active OnlyFans creators", "2,500,000", "company accounts"],
    ["of which promote on X in earnest (estimate)", "500,000", "20 percent; agencies put X first or second"],
    ["Full-time creators with X as a main channel", "260,000", "2 million x 13 percent"],
    ["Elected officials and campaigns, US, UK, EU", "3,000", "counts above, plus candidates"],
    ["Serviceable market: accounts that post daily and get DMs", "750,000", "sum, rounded down"],
    ["Obtainable in 24 months at 0.4 percent", "3,000", "see scale scenarios"],
  ],
  { head: ["Step", "Accounts", "Basis"], totalRow: 4 },
));

// 4 Why empty
children.push(h1("Why the space is empty"));
children.push(bullet([bold("Manychat, Chatfuel and Inflact"), run(", the tools that made DM automation a category on Instagram (Manychat claims over a million creators), do not support X at all.")]));
children.push(bullet([bold("Buffer, Hootsuite, Sprout Social, SocialBee, Publer and Metricool"), run(" post to X but none answers X DMs by rule. Metricool charges $10 a month extra per X account and says openly that it is passing X's API cost on.")]));
children.push(bullet([bold("Hypefury"), run(", once the best-known X growth tool, no longer supports X. BlackMagic shut down in July 2026. Both exits were caused by API pricing, and they leave the field to whoever will pay per use.")]));
children.push(bullet([bold("Tweet Hunter, Drippi, OpenTweet and XAutoDM"), run(" do touch X DMs, but as cold outbound campaigns, which X's rules prohibit and which X's 2026 spam enforcement targets. They are the reason customers will want a compliant product.")]));
children.push(bullet([bold("Supercreator"), run(", at $99 a month plus 5 percent of AI-assisted sales, shows that adult creators pay for AI chat help. It works on OnlyFans only. The X side of that funnel is unserved.")]));
children.push(spacer(80));
children.push(callout("Finding", [[run("No tool found does inbound AI triage of X DMs with a human hand-off.")]], LEDGER, SOFT));
children.push(spacer(120));

// 5 Costs
children.push(h1("What it costs to run"));
children.push(h2("The X API"));
children.push(p("X moved to pay-per-use in 2026. There is no free tier, no minimum and no subscription. Prices from the rate card, read 11 September 2026:"));
children.push(table(
  [{ w: W - 1800 }, { w: 1800, align: "right" }],
  [
    ["Create a post, text or media, no link in the text", "$0.015"],
    ["Create a post whose text contains a link", "$0.200"],
    ["Send a DM", "$0.015"],
    ["Read a DM event (each message coming back from the inbox)", "$0.010"],
    ["Look up a user", "$0.010"],
    ["Upload media", "not priced"],
  ],
  { head: ["Action", "Price"] },
));
children.push(spacer(120));
children.push(p("Two prices matter more than they look. A link in a post costs thirteen times a plain post, so \"DM us for details\" is not only the compliant call to action, it is the cheap one. And every message read from the inbox is billed, so the inbox side costs more than the sending side."));
children.push(h2("The AI"));
children.push(p("Claude prices, read 11 September 2026: Sonnet 5 at $2 per million input tokens and $10 per million output; Haiku 4.5 at $1 and $5; Opus 5 at $5 and $25. Repeated context (the owner's voice guide, product material, rules) is cached and billed at a tenth of the input price. The model uses Sonnet 5 for drafting and replies and Haiku 4.5 for sorting."));
children.push(h2("Per account, per month"));
children.push(p("Three representative accounts. The volumes are assumptions and the biggest lever in the whole model; they must be replaced with measured numbers from the first customers."));
const c4 = Math.floor((W - 3400) / 3);
children.push(table(
  [{ w: 3400 }, { w: c4, align: "right" }, { w: c4, align: "right" }, { w: W - 3400 - 2 * c4, align: "right" }],
  [
    ["Followers", "10,000", "100,000", "1,000,000"],
    ["Posts a month", "105", "105", "120"],
    ["Conversations a month", "60", "400", "2,500"],
    ["Inbound messages a month", "120", "880", "6,250"],
    ["AI: drafting, sorting, replies", "$1.21", "$5.14", "$33.18"],
    ["X API", "$8.23", "$37.66", "$243.08"],
    ["Database and email", "$0.02", "$0.10", "$0.68"],
    ["Cost to serve", "$9.46", "$42.90", "$276.94"],
  ],
  { head: ["", "Small creator", "Established account", "Large account"], totalRow: 7 },
));
children.push(spacer(120));
children.push(p("The X API is 80 to 90 percent of the cost to serve. Switching every model to Opus 5 raises the large account to $323, so the AI choice moves the total by a sixth at most. Shared infrastructure (one small VM, builds, logging) is about $60 a month in total once past the free tier. One extra conversation costs $0.09 to $0.11 in AI and X charges, which is the basis for overage pricing."));

// 6 Pricing
children.push(h1("Pricing and margins"));
children.push(p("Anchors: a social media manager costs $750 to $5,000 a month; a solo freelancer $500 to $2,500; a creator's tool stack $45 to $60; Hootsuite $99 to $399 a seat; Supercreator $99 plus a revenue share; OnlyFans chat agencies 20 to 50 percent of net. A product that replaces the inbox shift and the posting calendar can price well above a scheduler and well below a person."));
const c5 = Math.floor((W - 1800) / 4);
children.push(table(
  [{ w: 1800 }, { w: c5, align: "right" }, { w: c5, align: "right" }, { w: c5, align: "right" }, { w: W - 1800 - 3 * c5, align: "right" }],
  [
    ["Starter", "$39", "60", "$9.46", "73%"],
    ["Growth", "$149", "400", "$42.90", "68%"],
    ["Scale", "$699", "2,500", "$276.94", "57%"],
  ],
  { head: ["Plan", "Price a month", "Included conversations", "Cost to serve", "Gross margin"] },
));
children.push(spacer(120));
children.push(p("Card fees of 3 percent are inside the margin. Overage above the included conversations at $0.25 per conversation covers the marginal cost twice over. Posts with links are billed at $0.50 each or capped per plan, because at $0.20 of X cost each they would otherwise erode Starter."));
children.push(p("At a customer mix of 60 percent Starter, 30 percent Growth and 10 percent Scale, the blended figures per account per month are $138 revenue, $46 cost and $88 gross profit: a 63 percent gross margin."));

// 7 Break-even
children.push(h1("Break-even and scale"));
children.push(caption("Break-even at the blended mix"));
children.push(table(
  [{ w: W - 4400 }, { w: 2200, align: "right" }, { w: 2200, align: "right" }],
  [
    ["$10,000: one part-time engineer, no marketing", "115", "$15,800"],
    ["$25,000: one engineer, one growth person", "286", "$39,500"],
    ["$50,000: small team", "571", "$78,800"],
  ],
  { head: ["Fixed costs a month", "Accounts to break even", "Revenue at break-even"] },
));
children.push(caption("Scale scenarios, same mix"));
const c6 = Math.floor(W / 5);
children.push(table(
  [{ w: c6, align: "right" }, { w: c6, align: "right" }, { w: c6, align: "right" }, { w: c6, align: "right" }, { w: W - 4 * c6, align: "right" }],
  [
    ["100", "$13,800", "$8,800", "3,100", "3"],
    ["500", "$69,000", "$43,800", "15,500", "11"],
    ["1,000", "$138,000", "$87,600", "31,100", "22"],
    ["3,000", "$414,000", "$262,900", "93,200", "65"],
  ],
  { head: ["Paying accounts", "Revenue a month", "Gross profit a month", "DM sends a day", "Developer apps needed"] },
));
children.push(spacer(120));
children.push(p("The last column is the per-app cap made visible. Running dozens of developer apps under one company is possible but conspicuous. The cleaner answers, in order: Scale customers bring their own developer app, which also moves the X bill to them; then an X Enterprise agreement, which third parties put at around $42,000 a month and which becomes sensible somewhere past 1,000 accounts."));

// 8 Risks
children.push(h1("Risks, in order of weight"));
const risks = [
  ["AI replies need X's written approval.", "The automation rules are explicit and no request channel exists. Launch in approve-and-send mode; pursue approval through the developer forum and any partner contact; watch X's bot-account programme as the sanctioned alternative. If approval never comes, the product is still a posting tool with a triaged inbox and one-tap replies, which is most of the value at the same price."],
  ["The inbox goes dark for encrypted chats.", "When either party upgrades a conversation to X's encrypted Chat, the classic DM API stops seeing it. X released a Chat API and toolkit in July 2026, free for a limited time, price unpublished. Phase 2 must build on it, with keys held per customer."],
  ["X changes the price again.", "Prices rose in April 2026 and the ecosystem has lost tools twice. Usage-based overage in every plan, and the right in the terms to reprice with 30 days' notice."],
  ["The volumes are guesses.", "Conversations per month drive the cost to serve. Measure them in the first month and re-run the model before publishing prices."],
  ["Adult-content concentration.", "The clearest early segment brings payment-processor and reputational constraints. Keep a mainstream creator and a political segment in the mix from day one, and use a processor that accepts the category."],
  ["Account-level caps.", "Non-Premium X accounts are limited to 500 DMs a day; Premium costs $8 a month. Recommend Premium in onboarding for any account above Starter."],
];
for (const [t, d] of risks) children.push(numbered([bold(t + " "), run(d)], "risks"));

// 9 Recommendation
children.push(h1("Recommendation"));
children.push(p("Proceed, in this order."));
children.push(numbered([bold("Now to week 4. "), run("Register the developer app, authorise the spare account, run the loop by hand, and measure real conversation volumes on two or three friendly accounts: one adult-content promoter, one mainstream creator or campaign.")], "plan"));
children.push(numbered([bold("Weeks 4 to 12. "), run("Build the product loop: campaign setup and approved post pool, scheduler, official inbox sync, rules, approve-and-send replies, opt-out register, email hand-off, Stripe billing on the three plans. Ship to a paid pilot of 20 to 30 accounts.")], "plan"));
children.push(numbered([bold("In parallel. "), run("File for X's AI-reply approval, prototype the encrypted Chat path, and decide the Enterprise question once the pilot shows real volumes.")], "plan"));
children.push(p("Success at the end of the pilot: 25 paying accounts, measured cost to serve within 25 percent of this model, and at least one owner who says the inbox is handled."));

// 10 Sources
children.push(h1("Sources"));
const src = (t, b) => p([bold(t + " ", { size: 19 }), run(b, { size: 19, color: INK2 })], { spacing: { after: 120, line: 270 } });
children.push(src("X API pricing and rules.", "docs.x.com/x-api/getting-started/pricing; docs.x.com/x-api/fundamentals/rate-limits; docs.x.com/developer-guidelines; help.x.com automation rules (updated April 2026); docs.x.com/changelog (16 April and 1 September 2026); devcommunity.x.com announcements of 6 February, 21 May, 14 August and 30 July 2026; devcommunity thread 259751 (staff, 13 March 2026, encrypted DMs invisible to the API); docs.x.com/xchat/bots."));
children.push(src("AI pricing.", "platform.claude.com/docs/en/about-claude/pricing, read 11 September 2026."));
children.push(src("Market.", "SpaceX S-1 as summarised by digitalapplied.com (21 May 2026); Goldman Sachs Research (2023); SignalFire creator economy report (2024); Fenix International accounts FY2025 via desirely.co (August 2026) and Variety; Fortune on OnlyFans chatters (5 April 2024); Pew Research on news influencers (29 May 2025); EU Matrix MEP index (April 2025); Motive PR on UK MPs (2024); Pew on Congress (2020); SBE Council, LocaliQ and Verizon small-business surveys (2025); Influencer Marketing Hub benchmark (2025)."));
children.push(src("Competitors.", "Pricing pages of Buffer, Hootsuite, Sprout Social, SocialBee, Publer, Metricool, Tweet Hunter, Hypefury, Later, Chatfuel, Inflact and Supercreator, all read 11 September 2026; Manychat via blotato.com (3 September 2026); eden.so on X tool exits (21 August 2026); Publer on Enterprise API cost."));
children.push(src("Willingness to pay.", "newmedia.com, solidgigs.com, wishup.co, contentstudio.io (2026); desirely.co on agency commissions (13 August 2026)."));
children.push(src("Cost model.", "docs/model/business-model.py in the Xeno repository; every dollar figure in this document is its output."));

// ---------- document ----------
const doc = new Document({
  creator: "Xeno",
  title: "Xeno for X audiences: business case",
  styles: {
    default: { document: { run: { font: FONT, size: 22, color: INK } } },
    paragraphStyles: [
      { id: "Heading1", name: "Heading 1", basedOn: "Normal", next: "Normal", quickFormat: true, run: { font: "Georgia", size: 34, color: INK }, paragraph: { spacing: { before: 420, after: 160 }, outlineLevel: 0 } },
      { id: "Heading2", name: "Heading 2", basedOn: "Normal", next: "Normal", quickFormat: true, run: { font: FONT, size: 23, bold: true, color: INK }, paragraph: { spacing: { before: 280, after: 120 }, outlineLevel: 1 } },
    ],
  },
  numbering: {
    config: [
      { reference: "bullets", levels: [{ level: 0, format: LevelFormat.BULLET, text: "•", alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 540, hanging: 300 } } } }] },
      ...["numbers", "sell", "risks", "plan"].map((ref) => ({ reference: ref, levels: [{ level: 0, format: LevelFormat.DECIMAL, text: "%1.", alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 540, hanging: 360 } }, run: { color: LEDGER, bold: true } } }] })),
    ],
  },
  sections: [{
    properties: { page: { size: { width: PAGE_W, height: 16838 }, margin: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN } } },
    footers: {
      default: new Footer({ children: [new Paragraph({
        tabStops: [{ type: TabStopType.RIGHT, position: CONTENT_W }],
        children: [run("Xeno for X audiences, business case draft, 11 September 2026", { size: 16, color: MUTED }), run("\t", { size: 16 }), new TextRun({ children: [PageNumber.CURRENT], font: FONT, size: 16, color: MUTED })],
      })] }),
    },
    children,
  }],
});

Packer.toBuffer(doc).then((buf) => { fs.writeFileSync(OUT, buf); console.log("wrote", OUT, buf.length, "bytes"); });
