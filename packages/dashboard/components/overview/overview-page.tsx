'use client'

import { useEffect, useMemo, useState } from 'react'
import {
  ArrowRight,
  CheckCircle2,
  Eye,
  MessageCircle,
  Plus,
  Reply,
  Search,
  ShieldCheck,
} from 'lucide-react'
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { useXenoAuth } from '@/lib/auth-client'
import {
  usePrimarySender,
  useXenoCampaigns,
  useXenoLeads,
  useXenoLeadSummary,
} from '@/lib/use-xeno-queries'
import { outreachSeries, senderProfile, type NavigationContext, type PageId } from '../mock-data'
import { CampaignWizardModal, useCampaignWizard } from '../campaigns/campaign-wizard-modal'
import { Avatar, Badge, Button, Panel } from '../ui'

export function OverviewPage({
  onNavigate,
  onToast,
}: {
  onNavigate: (page: PageId, context?: NavigationContext) => void
  onToast?: (message: string) => void
}) {
  const auth = useXenoAuth()
  const { account: liveAccount } = usePrimarySender()
  const { data: campaigns = [] } = useXenoCampaigns()
  const { data: leads = [] } = useXenoLeads()
  const summaryQuery = useXenoLeadSummary()
  const [range, setRange] = useState<'7D' | '14D' | '30D'>('14D')
  const [now, setNow] = useState<Date | null>(null)
  const { wizardOpen, startWizard, wizardProps } = useCampaignWizard({
    onToast,
    onOpenAiStudio: () => onNavigate('writer'),
  })

  useEffect(() => {
    setNow(new Date())
  }, [])

  const firstName =
    auth.user?.name?.trim().split(/\s+/)[0] ||
    auth.user?.email?.split('@')[0] ||
    'there'

  const formattedDate = useMemo(() => {
    if (!now) return 'Today'
    return now.toLocaleDateString('en-US', {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
    })
  }, [now])

  const activeHandle = liveAccount
    ? `@${liveAccount.screenName}`
    : auth.isAuthenticated
      ? 'No X account connected'
      : senderProfile.handle
  const hasSender = Boolean(liveAccount) || !auth.isAuthenticated

  const dmSentToday = liveAccount?.usageToday?.dm ?? 0
  const dmDailyLimit = liveAccount?.limits?.dmPerDay ?? senderProfile.dailyLimit
  const dmPct = Math.min(100, Math.round((dmSentToday / Math.max(1, dmDailyLimit)) * 100))

  const followSentToday = liveAccount?.usageToday?.follow ?? 0
  const followLimit = liveAccount?.limits?.followPerDay ?? senderProfile.dailyFollowLimit

  const totalLeads = summaryQuery.data?.total ?? leads.length
  const newCount = summaryQuery.data?.byStatus.new ?? leads.filter((l) => l.status === 'New').length
  const interestedCount = summaryQuery.data?.byStatus.interested ?? leads.filter((l) => l.status === 'Interested').length
  const dmReachableCount = summaryQuery.data?.canDm ?? leads.filter((l) => l.canDm === true).length
  const interestedRate = totalLeads > 0 ? ((interestedCount / totalLeads) * 100).toFixed(1) : '0.0'

  const healthState = liveAccount?.health.state
  const readyCount = healthState === 'healthy' ? 1 : 0
  const staleCount = healthState === 'stale' ? 1 : 0
  const expiredCount = healthState && healthState !== 'healthy' && healthState !== 'stale' ? 1 : 0

  const chartData = useMemo(() => {
    if (range === '7D') return outreachSeries.slice(-5)
    if (range === '30D') {
      return outreachSeries.map((point) => ({
        ...point,
        sent: Math.round(point.sent * 1.6),
        replies: Math.round(point.replies * 1.6),
      }))
    }
    return outreachSeries
  }, [range])

  const activeCampaigns = useMemo(
    () => campaigns.filter((c) => c.status === 'Active'),
    [campaigns],
  )

  return (
    <div className="dm-page-stack">
      {!hasSender && (
        <div className="dm-status-bar">
          <div className="dm-status-bar-left">
            <span className="dm-live-dot" aria-hidden="true" />
            <span className="dm-status-bar-meta">
              <strong>No X account connected</strong>
              {' · Connect an outreach account to send DMs'}
            </span>
          </div>
          <button type="button" className="dm-status-bar-action" onClick={() => onNavigate('accounts')}>
            Connect X <ArrowRight aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="dm-greeting-row">
        <div>
          <p className="dm-eyebrow">OVERVIEW</p>
          <h1>Hey, {firstName}</h1>
          <p className="dm-page-description">{formattedDate}</p>
        </div>
        <div className="dm-heading-actions">
          <Button icon={Plus} onClick={() => startWizard()}>New campaign</Button>
        </div>
      </div>

      <div className="dm-ov-kpis">
        <div className="dm-ov-stat-card">
          <div className="dm-ov-stat-top">
            <span>DMs sent today</span>
            <MessageCircle size={15} aria-hidden="true" />
          </div>
          <strong>{dmSentToday.toLocaleString()}</strong>
          <small className="dm-positive">
            {Math.max(0, dmDailyLimit - dmSentToday).toLocaleString()} remaining today
          </small>
        </div>

        <div className="dm-ov-stat-card">
          <div className="dm-ov-stat-top">
            <span>DM reachable</span>
            <Eye size={15} aria-hidden="true" />
          </div>
          <strong>{dmReachableCount.toLocaleString()}</strong>
          <small>of {totalLeads.toLocaleString()} saved prospects</small>
        </div>

        <div className="dm-ov-stat-card">
          <div className="dm-ov-stat-top">
            <span>Interested replies</span>
            <Reply size={15} aria-hidden="true" />
          </div>
          <strong>{interestedCount.toLocaleString()}</strong>
          <small>{interestedRate}% of prospects</small>
        </div>

        <div className="dm-ov-stat-card">
          <div className="dm-ov-stat-top">
            <span>Total prospects</span>
            <Search size={15} aria-hidden="true" />
          </div>
          <strong>{totalLeads.toLocaleString()}</strong>
          <small className="dm-positive">{newCount.toLocaleString()} new in Lead manager</small>
        </div>
      </div>

      <div className="dm-ov-main-grid">
        <Panel
          title="Outreach volume"
          description="DMs sent and replies per day"
          className="dm-chart-panel"
          action={
            <div className="dm-ov-range-tabs" role="tablist" aria-label="Chart range">
              {(['7D', '14D', '30D'] as const).map((opt) => (
                <button
                  key={opt}
                  type="button"
                  role="tab"
                  aria-selected={range === opt}
                  className={range === opt ? 'is-active' : ''}
                  onClick={() => setRange(opt)}
                >
                  {opt}
                </button>
              ))}
            </div>
          }
        >
          <div className="dm-chart-wrap dm-chart-wrap--overview">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData} margin={{ top: 8, right: 4, bottom: 0, left: -20 }}>
                <defs>
                  <linearGradient id="sentFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.22} />
                    <stop offset="95%" stopColor="var(--primary)" stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="replyFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#22c55e" stopOpacity={0.18} />
                    <stop offset="95%" stopColor="#22c55e" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid vertical={false} stroke="#eff0f4" strokeDasharray="3 5" />
                <XAxis dataKey="day" axisLine={false} tickLine={false} tick={{ fill: '#9699a8', fontSize: 11 }} dy={10} />
                <YAxis axisLine={false} tickLine={false} tick={{ fill: '#9699a8', fontSize: 11 }} />
                <Tooltip contentStyle={{ border: '1px solid #ececf1', borderRadius: 10, boxShadow: '0 8px 28px #19202b12', fontSize: 12 }} />
                <Area type="monotone" dataKey="sent" name="DMs sent" stroke="var(--primary)" strokeWidth={2.5} fill="url(#sentFill)" activeDot={{ r: 5, strokeWidth: 0 }} />
                <Area type="monotone" dataKey="replies" name="Replies" stroke="#22c55e" strokeWidth={2.2} fill="url(#replyFill)" activeDot={{ r: 4, strokeWidth: 0 }} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
          <div className="dm-chart-foot">
            <div className="dm-chart-legend">
              <span><i className="dm-dot dm-dot--violet" /> DMs sent</span>
              <span><i className="dm-dot dm-dot--mint" /> Replies</span>
            </div>
            <span>last {range === '7D' ? '7' : range === '14D' ? '14' : '30'} days</span>
          </div>
        </Panel>

        <div className="dm-ov-side-stack">
          <div className="dm-panel dm-ov-volume-card">
            <div className="dm-ov-volume-head">
              <span className="dm-eyebrow">DAILY VOLUME</span>
              <span className="dm-ov-cap-pill">{dmPct}% of capacity</span>
            </div>
            <div className="dm-ov-volume-nums">
              <strong>{dmSentToday.toLocaleString()}</strong>
              <span>of {dmDailyLimit.toLocaleString()} DMs today</span>
            </div>
            <div className="dm-pipeline-track" aria-hidden="true">
              <div className="dm-pipeline-bar" style={{ width: `${Math.max(dmSentToday > 0 ? 4 : 0, dmPct)}%`, background: 'var(--primary)' }} />
            </div>
            <small className="dm-ov-volume-foot">
              {(auth.tenant?.plan ?? 'starter').replace(/^\w/, (c) => c.toUpperCase())} plan · {dmDailyLimit.toLocaleString()} DMs/day
            </small>
          </div>

          <div className="dm-panel dm-ov-health-card">
            <div className="dm-ov-volume-head">
              <span className="dm-eyebrow">ACCOUNT HEALTH</span>
              <button type="button" className="dm-inline-link" onClick={() => onNavigate('accounts')}>
                Manage <ArrowRight size={13} aria-hidden="true" />
              </button>
            </div>
            <div className="dm-ov-health-grid">
              <div className="dm-ov-health-tile">
                <span><i className="is-green" /> READY</span>
                <strong>{readyCount}</strong>
              </div>
              <div className="dm-ov-health-tile">
                <span><i className="is-amber" /> STALE</span>
                <strong>{staleCount}</strong>
              </div>
              <div className="dm-ov-health-tile">
                <span><i className="is-blue" /> FOLLOWS TODAY</span>
                <strong>{followSentToday}</strong>
              </div>
              <div className="dm-ov-health-tile">
                <span><i className="is-red" /> ATTENTION</span>
                <strong>{expiredCount}</strong>
              </div>
            </div>
            <div className="dm-ov-slots-row">
              <span>Follow quota used</span>
              <strong>{followSentToday} / {followLimit}</strong>
            </div>
            <div className="dm-pipeline-track" aria-hidden="true">
              <div
                className="dm-pipeline-bar"
                style={{
                  width: `${Math.min(100, Math.round((followSentToday / Math.max(1, followLimit)) * 100))}%`,
                  background: 'var(--primary)',
                }}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="dm-overview-grid dm-overview-grid--bottom">
        <Panel
          title="Active Campaigns"
          description={`${activeCampaigns.length} running · ${activeCampaigns.reduce((acc, c) => acc + c.sent, 0).toLocaleString()} DMs sent`}
          action={
            <button type="button" className="dm-inline-link" onClick={() => onNavigate('analytics')}>
              Analytics <ArrowRight aria-hidden="true" />
            </button>
          }
        >
          <div className="dm-campaign-list">
            {activeCampaigns.length > 0 ? (
              activeCampaigns.map((campaign, index) => (
                <button
                  className="dm-campaign-mini"
                  key={campaign.id}
                  onClick={() => onNavigate('campaigns', { campaignId: campaign.id })}
                >
                  <span className={`dm-campaign-symbol dm-campaign-symbol--${campaign.color}`}>{index === 0 ? 'S' : 'D'}</span>
                  <span className="dm-campaign-mini-main">
                    <strong>{campaign.name}</strong>
                    <span>{campaign.sent.toLocaleString()} sent · {campaign.replies} replies</span>
                  </span>
                  <Badge tone="Active">ACTIVE</Badge>
                </button>
              ))
            ) : (
              <p className="dm-subcell">No active campaigns yet.</p>
            )}
          </div>
        </Panel>

        <Panel
          title="Recent Prospects"
          description="Latest saved profiles in Lead manager"
          action={
            <button type="button" className="dm-inline-link" onClick={() => onNavigate('leads')}>
              View all <ArrowRight aria-hidden="true" />
            </button>
          }
        >
          <div className="dm-lead-list">
            {leads.length > 0 ? (
              leads.slice(0, 4).map((lead) => (
                <button className="dm-lead-row" key={lead.id} onClick={() => onNavigate('leads', { leadId: lead.id })}>
                  <Avatar initials={lead.initials} color={lead.color} src={lead.avatar} alt={lead.name} />
                  <span className="dm-lead-person">
                    <strong>{lead.name}</strong>
                    <span>{lead.handle} · {lead.followerCount.toLocaleString()} followers</span>
                  </span>
                  <Badge tone={lead.status}>{lead.status}</Badge>
                </button>
              ))
            ) : (
              <p className="dm-subcell">No prospects saved yet — run a search in Discover leads.</p>
            )}
          </div>
        </Panel>
      </div>

      <div className="dm-dashboard-footer">
        <span><CheckCircle2 size={14} aria-hidden="true" /> {liveAccount ? `Connected as ${activeHandle}` : 'No X account connected'}</span>
        <span><ShieldCheck size={14} aria-hidden="true" /> {totalLeads.toLocaleString()} prospects in Lead manager</span>
      </div>

      {wizardOpen && <CampaignWizardModal {...wizardProps} />}
    </div>
  )
}
