'use client'

import { useMemo, useState } from 'react'

import {
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  Download,
  Sparkles,
  Users,
} from 'lucide-react'
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { usePrimarySender, useXenoCampaigns, useXenoJobs, useXenoLeadSummary, useXenoMe, useXenoTemplates } from '@/lib/use-xeno-queries'
import {
  campaignPerformance,
  outreachSeries,
  senderProfile,
  type NavigationContext,
  type PageId,
} from '../mock-data'
import {
  Badge,
  Button,
  MetricCard,
  Modal,
  PageHeading,
  Panel,
  SubpageHeader,
} from '../ui'

export function AnalyticsPage({
  onToast,
  onNavigate,
}: {
  onToast: (message: string) => void
  onNavigate: (page: PageId, context?: NavigationContext) => void
}) {
  const { data: templates = [] } = useXenoTemplates()
  const { data: campaigns = [] } = useXenoCampaigns()
  const { account: liveAccount } = usePrimarySender()
  const summaryQuery = useXenoLeadSummary()
  const jobsQuery = useXenoJobs()
  const meQuery = useXenoMe()
  const summary = summaryQuery.data
  const jobs = jobsQuery.data ?? []
  const succeededJobs = jobs.filter((j) => j.status === 'succeeded').length
  const dmToday = liveAccount?.usageToday?.dm ?? 0
  const dmLimit = liveAccount?.limits?.dmPerDay ?? 30
  const activeHandle = liveAccount ? `@${liveAccount.screenName}` : 'No account'
  const [period, setPeriod] = useState<'Last 7 days' | 'Last 30 days' | 'Last 90 days'>('Last 30 days')
  const [metric, setMetric] = useState('Replies')
  const [detailSection, setDetailSection] = useState<'funnel' | 'sources' | 'openers' | null>(null)
  const [exportOpen, setExportOpen] = useState(false)

  const liveCampaignBars = useMemo(
    () =>
      campaigns.length
        ? campaigns.map((c) => ({ name: c.name.split('—')[0].trim(), sent: c.sent, replies: c.replies, positive: c.positive }))
        : campaignPerformance,
    [campaigns],
  )

  const topSources = useMemo(
    () => [
      { name: 'Product Hunt', count: 428, replies: 76, rate: '17.8%', percent: 38, color: 'violet' },
      { name: 'Keyword search', count: 376, replies: 54, rate: '14.4%', percent: 32, color: 'blue' },
      { name: 'Follower graph', count: 214, replies: 31, rate: '14.5%', percent: 19, color: 'mint' },
      { name: 'Engagement search', count: 138, replies: 19, rate: '13.8%', percent: 11, color: 'amber' },
    ],
    [],
  )

  // Internal Page: Detailed Performance Breakdown
  if (detailSection) {
    return (
      <div className="dm-page-stack">
        <SubpageHeader
          parentLabel="Analytics"
          currentLabel="Detailed breakdown"
          title="Outreach performance breakdown"
          subtitle={`Granular funnel, source, and message cohort analysis for ${senderProfile.handle} (${period.toLowerCase()}).`}
          badge={<Badge tone="Connected">Live cohort</Badge>}
          onBack={() => setDetailSection(null)}
          actions={
            <Button variant="outline" icon={Download} onClick={() => setExportOpen(true)}>
              Export CSV
            </Button>
          }
        />

        <Panel className="dm-campaign-table-panel">
          <div className="dm-campaign-tabs" role="tablist">
            {(
              [
                { id: 'funnel', label: 'Conversion funnel' },
                { id: 'sources', label: 'Discovery sources' },
                { id: 'openers', label: 'Top performing openers' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                role="tab"
                aria-selected={detailSection === tab.id}
                className={detailSection === tab.id ? 'is-active' : ''}
                onClick={() => setDetailSection(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="dm-subpage-tab-body">
            {detailSection === 'funnel' && (
              <div className="dm-table-scroll">
                <table className="dm-table">
                  <thead>
                    <tr>
                      <th>STAGE</th>
                      <th>VOLUME</th>
                      <th>CONVERSION</th>
                      <th>MEDIAN TIME</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr><td><strong>1. Personalized opener sent</strong></td><td>2,846</td><td>100%</td><td>Within window</td></tr>
                    <tr><td><strong>2. Prospect replied</strong></td><td>421</td><td><Badge tone="Connected">14.8%</Badge></td><td>4h 18m</td></tr>
                    <tr><td><strong>3. Marked Interested</strong></td><td>186</td><td><Badge tone="Connected">44.2% of replies</Badge></td><td>1d 02h</td></tr>
                    <tr><td><strong>4. Meeting booked</strong></td><td>38</td><td><Badge tone="violet">20.4% of interested</Badge></td><td>2d 14h</td></tr>
                  </tbody>
                </table>
              </div>
            )}

            {detailSection === 'sources' && (
              <div className="dm-table-scroll">
                <table className="dm-table">
                  <thead>
                    <tr>
                      <th>SOURCE</th>
                      <th>LEADS DISCOVERED</th>
                      <th>REPLIES</th>
                      <th>REPLY RATE</th>
                    </tr>
                  </thead>
                  <tbody>
                    {topSources.map((src) => (
                      <tr key={src.name}>
                        <td><strong>{src.name}</strong></td>
                        <td>{src.count}</td>
                        <td>{src.replies}</td>
                        <td><Badge tone="Connected">{src.rate}</Badge></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {detailSection === 'openers' && (
              <div className="dm-modal-stack">
                {templates.slice(0, 3).map((tpl, idx) => (
                  <div key={tpl.id} className="dm-note-card">
                    <div className="dm-quota-head">
                      <strong>#{idx + 1} · {tpl.title}</strong>
                      <Badge tone="Connected">{19 - idx * 2}% reply rate</Badge>
                    </div>
                    <p style={{ marginTop: 6 }}>{tpl.text}</p>
                    <div style={{ marginTop: 8 }}>
                      <Button variant="ghost" className="dm-small-action" onClick={() => onNavigate('templates', { templateId: tpl.id })}>
                        Open in Templates →
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </Panel>

        <AnalyticsExportModal open={exportOpen} onClose={() => setExportOpen(false)} onToast={onToast} />
      </div>
    )
  }

  return (
    <div className="dm-page-stack">
      <PageHeading
        title="Analytics"
        description="Understand what’s working, where conversations start, and drill into any funnel or source breakdown."
        actions={
          <>
            <Button
              variant="outline"
              icon={ChevronDown}
              onClick={() =>
                setPeriod(period === 'Last 30 days' ? 'Last 7 days' : period === 'Last 7 days' ? 'Last 90 days' : 'Last 30 days')
              }
            >
              {period}
            </Button>
            <Button variant="outline" icon={Download} onClick={() => setExportOpen(true)}>Export report</Button>
          </>
        }
      />

      <div className="dm-metrics-grid dm-analytics-metrics">
        <MetricCard
          label="Lead manager"
          value={(summary?.total ?? 0).toLocaleString()}
          change={`${summary?.byStatus.new ?? 0} new`}
          detail={`${summary?.canDm ?? 0} DM reachable`}
          icon={Users}
          tone="violet"
        />
        <MetricCard
          label="Interested leads"
          value={(summary?.byStatus.interested ?? 0).toLocaleString()}
          change={`${summary?.byStatus.contacted ?? 0} contacted`}
          detail={`${summary?.optedOut ?? 0} opted out`}
          icon={Sparkles}
          tone="green"
        />
        <MetricCard
          label="Jobs completed"
          value={succeededJobs.toLocaleString()}
          change={`${jobs.length} total`}
          detail={`${meQuery.data?.accounts ?? 0} connected account(s)`}
          icon={ArrowUpRight}
          tone="blue"
        />
        <MetricCard
          label="DMs today"
          value={`${dmToday} / ${dmLimit}`}
          change={activeHandle}
          detail="Daily sender quota"
          icon={ArrowDownRight}
          tone="amber"
        />
      </div>

      <div className="dm-analytics-grid">
        <Panel
          title="Outreach over time"
          description="Compare messages sent, replies, and positive responses"
          className="dm-analytics-chart-main"
          action={<div className="dm-chart-legend"><span><i className="dm-dot dm-dot--violet" /> Sent</span><span><i className="dm-dot dm-dot--blue" /> Replies</span><span><i className="dm-dot dm-dot--mint" /> Positive</span></div>}
        >
          <div className="dm-chart-wrap dm-chart-wrap--analytics">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={outreachSeries} margin={{ top: 12, right: 12, bottom: 0, left: -20 }}>
                <CartesianGrid vertical={false} stroke="#eff0f4" strokeDasharray="3 5" />
                <XAxis dataKey="day" axisLine={false} tickLine={false} tick={{ fill: '#9699a8', fontSize: 11 }} dy={10} />
                <YAxis axisLine={false} tickLine={false} tick={{ fill: '#9699a8', fontSize: 11 }} />
                <Tooltip contentStyle={{ border: '1px solid #ececf1', borderRadius: 10, boxShadow: '0 8px 28px #19202b12', fontSize: 12 }} />
                <Line type="monotone" dataKey="sent" name="Sent" stroke="var(--primary)" strokeWidth={2.5} dot={false} activeDot={{ r: 5 }} />
                <Line type="monotone" dataKey="replies" name="Replies" stroke="#7297ed" strokeWidth={2.5} dot={false} activeDot={{ r: 5 }} />
                <Line type="monotone" dataKey="positive" name="Positive replies" stroke="#48b89a" strokeWidth={2.5} dot={false} activeDot={{ r: 5 }} />
              </LineChart>
            </ResponsiveContainer>
          </div>
          <div className="dm-chart-foot">
            <span><span className="dm-inbox-live" /> Data refreshes as conversations happen</span>
            <button onClick={() => setDetailSection('funnel')}>View full report <ArrowRight aria-hidden="true" /></button>
          </div>
        </Panel>

        <Panel title="Conversation funnel" description="From first touch to meaningful next steps" className="dm-funnel-panel">
          <div className="dm-funnel-list">
            <div className="dm-funnel-row"><div className="dm-funnel-head"><span>Messages sent</span><strong>2,846</strong></div><div className="dm-funnel-bar"><span style={{ width: '100%' }} /></div><small>100% of outreach</small></div>
            <div className="dm-funnel-row"><div className="dm-funnel-head"><span>Replies received</span><strong>421</strong></div><div className="dm-funnel-bar dm-funnel-bar--blue"><span style={{ width: '64%' }} /></div><small>14.8% reply rate</small></div>
            <div className="dm-funnel-row"><div className="dm-funnel-head"><span>Positive replies</span><strong>186</strong></div><div className="dm-funnel-bar dm-funnel-bar--mint"><span style={{ width: '42%' }} /></div><small>44% of replies</small></div>
            <div className="dm-funnel-row"><div className="dm-funnel-head"><span>Meetings booked</span><strong>38</strong></div><div className="dm-funnel-bar dm-funnel-bar--amber"><span style={{ width: '25%' }} /></div><small>20% of positive replies</small></div>
          </div>
          <button className="dm-inline-link" onClick={() => setDetailSection('funnel')}>
            Explore conversion insights <ArrowRight aria-hidden="true" />
          </button>
        </Panel>
      </div>

      <div className="dm-analytics-grid dm-analytics-grid--bottom">
        <Panel
          title="Campaign performance"
          description="Compare reply volume across your campaigns"
          action={
            <label className="dm-select-field dm-compact-select">
              <span className="sr-only">Choose performance metric</span>
              <select value={metric} onChange={(event) => setMetric(event.target.value)}>
                <option>Replies</option>
                <option>Sent</option>
                <option>Positive</option>
              </select>
              <ChevronDown aria-hidden="true" />
            </label>
          }
        >
          <div className="dm-chart-wrap dm-chart-wrap--bars">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={liveCampaignBars} margin={{ top: 8, right: 5, bottom: 0, left: -18 }}>
                <CartesianGrid vertical={false} stroke="#eff0f4" strokeDasharray="3 5" />
                <XAxis dataKey="name" axisLine={false} tickLine={false} tick={{ fill: '#9699a8', fontSize: 10 }} dy={9} />
                <YAxis axisLine={false} tickLine={false} tick={{ fill: '#9699a8', fontSize: 11 }} />
                <Tooltip cursor={{ fill: '#f6f5fc' }} contentStyle={{ border: '1px solid #ececf1', borderRadius: 10, boxShadow: '0 8px 28px #19202b12', fontSize: 12 }} />
                <Bar dataKey={metric === 'Replies' ? 'replies' : metric === 'Sent' ? 'sent' : 'positive'} name={metric} fill="var(--primary)" radius={[5, 5, 0, 0]} barSize={28}>
                  {liveCampaignBars.map((entry, index) => (
                    <Cell key={entry.name} fill={['var(--primary)', '#8b9deb', '#54b99a', '#f1ad6c'][index % 4]} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
          <div className="dm-campaign-performance-list">
            {liveCampaignBars.slice(0, 3).map((item, index) => (
              <div key={item.name}>
                <span className={`dm-ranking-dot dm-ranking-dot--${index}`} />
                {item.name}
                <strong>{item.replies} replies</strong>
                <span className="dm-positive">{item.sent ? Math.round((item.replies / item.sent) * 100) : 0}%</span>
              </div>
            ))}
          </div>
        </Panel>

        <Panel title="Where leads come from" description="Your most effective discovery sources">
          <div className="dm-source-list">
            {topSources.map((source) => (
              <div className="dm-source-row" key={source.name}>
                <div className="dm-source-head">
                  <span><i className={`dm-source-dot dm-source-dot--${source.color}`} />{source.name}</span>
                  <strong>{source.count}</strong>
                </div>
                <div className={`dm-source-progress dm-source-progress--${source.color}`}>
                  <span style={{ width: `${source.percent}%` }} />
                </div>
                <span className="dm-source-percent">{source.percent}% of new leads</span>
              </div>
            ))}
          </div>
          <Button variant="outline" className="dm-full-button" onClick={() => setDetailSection('sources')}>
            Explore lead sources <ArrowRight aria-hidden="true" data-icon="inline-end" />
          </Button>
        </Panel>
      </div>

      <div className="dm-insight-callout">
        <span><Sparkles aria-hidden="true" /></span>
        <div>
          <strong>Your best-performing opener has a 19% reply rate</strong>
          <p>Messages that mention a recent launch are getting 1.6× more responses in Xeno this month.</p>
        </div>
        <Button variant="outline" onClick={() => setDetailSection('openers')}>
          See what works <ArrowRight aria-hidden="true" data-icon="inline-end" />
        </Button>
      </div>

      <AnalyticsExportModal open={exportOpen} onClose={() => setExportOpen(false)} onToast={onToast} />
    </div>
  )
}

function AnalyticsExportModal({
  open,
  onClose,
  onToast,
}: {
  open: boolean
  onClose: () => void
  onToast: (m: string) => void
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={Download}
      eyebrow="ANALYTICS EXPORT"
      title="Export outreach report"
      description="Download time-series volume, conversion funnel, and campaign cohorts."
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button icon={Download} onClick={() => { onClose(); onToast('Xeno analytics report downloaded (CSV)') }}>
            Download report
          </Button>
        </>
      }
    >
      <div className="dm-modal-stack">
        <label className="dm-field">
          <span>Format</span>
          <select defaultValue="csv">
            <option value="csv">CSV spreadsheet (.csv)</option>
            <option value="json">Raw JSON metrics (.json)</option>
          </select>
        </label>
        <label className="dm-field">
          <span>Include breakdowns</span>
          <select defaultValue="all">
            <option value="all">Funnel + Campaigns + Discovery Sources</option>
            <option value="daily">Daily outreach series only</option>
          </select>
        </label>
      </div>
    </Modal>
  )
}
