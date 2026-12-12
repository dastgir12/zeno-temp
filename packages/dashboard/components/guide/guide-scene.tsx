import type { RefObject } from 'react'
import { Bookmark, Check, MapPin, Search, UserCheck } from 'lucide-react'

type GuideSceneProps = { stepIndex: number; targetRef: RefObject<HTMLDivElement | null> }

export function GuideScene({ stepIndex, targetRef }: GuideSceneProps) {
  if (stepIndex === 0) return <div className="dm-guide-scene">
    <div className="dm-guide-scene-heading"><div><h3>Outreach account</h3><p>Your connected X profile and network connections.</p></div><span className="dm-guide-scene-button"><UserCheck style={{ width: 12, height: 12, marginRight: 5 }} /> Connect outreach account</span></div>
    <div className="dm-guide-scene-panel dm-guide-scene-empty">
      <span className="dm-guide-scene-empty-badge"><UserCheck style={{ width: 16, height: 16 }} /></span>
      <strong>No outreach account connected</strong>
      <p>Connect your primary X profile in one click with the Xeno Chrome extension.</p>
      <div ref={targetRef} className="dm-guide-target" style={{ display: 'inline-block', marginTop: 12 }}>
        <span className="dm-guide-scene-button"><UserCheck style={{ width: 12, height: 12, marginRight: 5 }} /> Connect profile now</span>
      </div>
    </div>
  </div>

  if (stepIndex === 1) return <div className="dm-guide-scene">
    <div className="dm-guide-scene-heading"><div><h3>Find your next great conversation</h3><p>Discover relevant people by keywords or X follower graphs.</p></div></div>
    <div className="dm-guide-scene-panel"><strong>Select a discovery mode</strong><p>Keywords run via Apify; Followers and Following use your connected X account.</p><div className="dm-guide-scene-modes"><span className="is-selected">Keywords</span><span>Followers</span><span>Following</span></div><div className="dm-guide-scene-search"><div><Search /> saas founder</div><div ref={targetRef} className="dm-guide-target"><span className="dm-guide-scene-button">Search leads</span></div></div></div>
  </div>

  if (stepIndex === 2) return <div className="dm-guide-scene">
    <div className="dm-guide-scene-heading"><div><h3>Your matches</h3><p>42 matching profiles</p></div><div ref={targetRef} className="dm-guide-target"><span className="dm-guide-scene-outline">Save all (42) to Lead manager</span></div></div>
    <div className="dm-guide-scene-cards">
      <div className="dm-guide-scene-card">
        <div className="dm-guide-scene-card-head"><span className="dm-guide-scene-avatar">SP</span><span><b>Sarah Park</b><small>@sarahpark</small></span><span className="dm-guide-scene-outline"><Bookmark style={{ width: 11, height: 11, marginRight: 4 }} /> Save</span></div>
        <p className="dm-guide-scene-card-bio">Founder @Layercraft. Writing about early design partnerships.</p>
        <div className="dm-guide-scene-card-foot"><span><MapPin style={{ width: 11, height: 11, display: 'inline', marginRight: 3 }} />New York</span><span>8.2K · 412</span></div>
      </div>
      <div className="dm-guide-scene-card">
        <div className="dm-guide-scene-card-head"><span className="dm-guide-scene-avatar is-blue">JW</span><span><b>James Wilson</b><small>@jwilsonbuilds</small></span><em>Saved</em></div>
        <p className="dm-guide-scene-card-bio">Head of Growth helping B2B teams scale founder-led sales.</p>
        <div className="dm-guide-scene-card-foot"><span><MapPin style={{ width: 11, height: 11, display: 'inline', marginRight: 3 }} />Austin</span><span>4.8K · 310</span></div>
      </div>
    </div>
  </div>

  if (stepIndex === 3) return <div className="dm-guide-scene">
    <div className="dm-guide-scene-heading"><div><h3>Lead manager</h3><p>Keep every prospect organized — click any lead to open their full profile.</p></div><div ref={targetRef} className="dm-guide-target"><span className="dm-guide-scene-button">+ Add / import leads</span></div></div>
    <div className="dm-guide-scene-kpis"><div><span>All leads</span><strong>188</strong></div><div><span>New</span><strong>142</strong></div><div><span>Interested</span><strong>24</strong></div><div><span>DM reachable</span><strong>118</strong></div></div>
    <div className="dm-guide-scene-panel"><div className="dm-guide-scene-table-head" style={{ marginTop: 0 }}><span>LEAD</span><span>FOLLOWERS / FOLLOWING</span><span>STATUS</span></div><div className="dm-guide-scene-lead"><span><span className="dm-guide-scene-avatar">SP</span><b>Sarah Park <small>@sarahpark</small></b></span><span>8.2K / 412</span><em>Interested</em></div><div className="dm-guide-scene-lead"><span><span className="dm-guide-scene-avatar is-blue">JW</span><b>James Wilson <small>@jwilsonbuilds</small></b></span><span>4.8K / 310</span><span className="dm-guide-scene-outline">New</span></div></div>
  </div>

  if (stepIndex === 4) return <div className="dm-guide-scene">
    <div className="dm-guide-scene-heading"><div><h3>Campaigns</h3><p>Launch DM sequences via the wizard modal from Overview or Campaigns.</p></div><div ref={targetRef} className="dm-guide-target"><span className="dm-guide-scene-button">+ New campaign</span></div></div>
    <div className="dm-guide-scene-panel"><strong>All campaigns</strong><p>Manage your active outreach sequences in one place.</p><div className="dm-guide-scene-campaign"><span><b>SaaS founders — Q4</b><small>Product-minded founders</small></span><em>Active</em></div><div className="dm-guide-scene-campaign"><span><b>Design partners outreach</b><small>Design teams</small></span><em>Active</em></div></div>
  </div>

  if (stepIndex === 5) return <div className="dm-guide-scene">
    <div className="dm-guide-scene-heading"><div><h3>Create a campaign</h3><p>Personalize your opening DM, follow-ups, and daily cap.</p></div></div>
    <div className="dm-guide-scene-panel dm-guide-scene-builder"><div className="dm-guide-scene-stepper"><span>1 Details</span><span>2 Audience</span><span className="is-selected">3 Message</span><span>4 Follow-ups</span><span>5 Review</span></div><strong>Personalize your opener &amp; launch</strong><p>Auto-pauses follow-ups as soon as a prospect replies.</p><div className="dm-guide-scene-choice"><span className="dm-guide-scene-check"><Check /></span><span className="dm-guide-scene-avatar">OC</span><span><b>Hey {'{{first_name}}'}, loved what you&apos;re building at {'{{company}}'}...</b><small>Sender · @oliviabuilds</small></span><em>Ready</em></div><div className="dm-guide-scene-builder-bottom"><span>Safe daily pacing · 25 / day</span><div ref={targetRef} className="dm-guide-target"><span className="dm-guide-scene-button">Launch campaign →</span></div></div></div>
  </div>

  if (stepIndex === 6) return <div className="dm-guide-scene">
    <div className="dm-guide-scene-heading"><div><h3>Inbox</h3><p>Every conversation, thoughtfully organized in one place.</p></div></div>
    <div className="dm-guide-scene-inbox"><div className="dm-guide-scene-threads"><strong>Conversations</strong><span className="is-selected"><b>Sarah Park</b><small>Can you share a little more?</small></span><span><b>James Wilson</b><small>Thanks for reaching out!</small></span></div><div className="dm-guide-scene-thread"><strong>Sarah Park <small>@sarahpark</small></strong><div className="dm-guide-scene-bubble">Can you share a little more?</div><div ref={targetRef} className="dm-guide-target dm-guide-scene-composer"><span>Write a thoughtful reply...</span><span className="dm-guide-scene-button">Send →</span></div></div></div>
  </div>

  return <div className="dm-guide-scene">
    <div className="dm-guide-scene-heading"><div><h3>Analytics</h3><p>Understand how your outreach is performing across Xeno.</p></div></div>
    <div ref={targetRef} className="dm-guide-target dm-guide-scene-metrics"><div><small>DMs sent</small><strong>2,846</strong><span>Across your campaigns</span></div><div><small>Replies received</small><strong>421</strong><span>Conversations started</span></div><div><small>Reply rate</small><strong>14.8%</strong><span>Across campaigns</span></div></div><div className="dm-guide-scene-panel dm-guide-scene-insight"><strong>Review your results</strong><p>Compare delivery, seen rate, and reply metrics to refine your next campaign.</p></div>
  </div>
}
