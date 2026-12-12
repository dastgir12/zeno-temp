'use client'

import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { ColumnDef } from '@tanstack/react-table'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Download,
  Edit3,
  Eye,
  Pause,
  Pencil,
  Play,
  Plus,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react'
import { createXenoClient, getApiErrorMessage } from '@/lib/api-client'
import {
  usePrimarySender,
  useXenoCampaigns,
  useXenoFollowups,
  useXenoLeads,
  type CampaignItem as Campaign,
  type CampaignStatus,
  type LeadItem,
} from '@/lib/use-xeno-queries'
import {
  senderProfile,
  type NavigationContext,
  type PageId,
} from '../mock-data'
import { DataTable } from '../data-table'
import { CampaignWizardModal, useCampaignWizard } from './campaign-wizard-modal'
import {
  ActionMenu,
  Avatar,
  Badge,
  Button,
  ConfirmModal,
  EmptyState,
  Modal,
  PageHeading,
  Panel,
  ProgressBar,
  SubpageHeader,
} from '../ui'

const statuses = ['All campaigns', 'Active', 'Paused', 'Completed']

export function CampaignsPage({
  onToast,
  onNavigate,
  initialCampaignId,
  onClearInitialCampaign,
}: {
  onToast: (message: string) => void
  onNavigate: (page: PageId, context?: NavigationContext) => void
  initialCampaignId?: string
  onClearInitialCampaign?: () => void
}) {
  const queryClient = useQueryClient()
  const { account: liveAccount, apiKey } = usePrimarySender()
  const { data: rows = [], isLoading: campaignsLoading, updateCampaigns: setRows } = useXenoCampaigns()
  const { data: leads = [] } = useXenoLeads()
  const { data: followUpSteps = [] } = useXenoFollowups()
  const [filter, setFilter] = useState('All campaigns')
  const [detailId, setDetailId] = useState<string | null>(initialCampaignId ?? null)
  const [detailTab, setDetailTab] = useState<'overview' | 'leads' | 'sequence' | 'settings'>('overview')

  // Campaign sending schedule & limits (moved from Settings)
  const [dailyLimit, setDailyLimit] = useState(String(senderProfile.dailyLimit))
  const [dailyFollowLimit, setDailyFollowLimit] = useState(String(senderProfile.dailyFollowLimit))
  const [windowStart, setWindowStart] = useState(senderProfile.windowStart)
  const [windowEnd, setWindowEnd] = useState(senderProfile.windowEnd)
  const [pauseOnReply, setPauseOnReply] = useState(true)
  const [weekendPause, setWeekendPause] = useState(true)
  const [sendingModalOpen, setSendingModalOpen] = useState(false)
  const [sendingError, setSendingError] = useState<string | null>(null)
  const activeSenderHandle = liveAccount ? `@${liveAccount.screenName}` : senderProfile.handle

  useEffect(() => {
    if (!liveAccount) return
    if (liveAccount.limits?.dmPerDay != null) setDailyLimit(String(liveAccount.limits.dmPerDay))
    if (liveAccount.limits?.followPerDay != null) setDailyFollowLimit(String(liveAccount.limits.followPerDay))
    if (liveAccount.sendWindow?.start) setWindowStart(liveAccount.sendWindow.start)
    if (liveAccount.sendWindow?.end) setWindowEnd(liveAccount.sendWindow.end)
  }, [liveAccount])

  const updateSendingMutation = useMutation({
    mutationFn: async () => {
      if (!apiKey || !liveAccount) return null
      const client = createXenoClient(apiKey)
      const { data, error } = await client.PATCH('/v1/accounts/{id}', {
        params: { path: { id: liveAccount.id } },
        body: {
          dmPerDay: Number(dailyLimit),
          followPerDay: Number(dailyFollowLimit),
          sendWindow: { start: windowStart, end: windowEnd },
        },
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to update sending limits'))
      }
      return data
    },
    onSuccess: (data) => {
      setSendingModalOpen(false)
      setSendingError(null)
      if (data) {
        void queryClient.invalidateQueries({ queryKey: ['xeno-accounts'] })
        onToast('Campaign sending limits & window updated')
      } else {
        onToast('Sending limits saved (demo)')
      }
    },
    onError: (err: Error) => {
      setSendingError(err.message)
      onToast(err.message)
    },
  })

  const openSendingModal = () => {
    setSendingError(null)
    setSendingModalOpen(true)
  }

  // Wizard state
  const { wizardOpen, startWizard, wizardProps } = useCampaignWizard({
    onToast,
    onOpenAiStudio: () => onNavigate('writer'),
  })

  // Modals
  const [exportModalOpen, setExportModalOpen] = useState(false)
  const [enrollModalOpen, setEnrollModalOpen] = useState(false)
  const [viewModalCampaign, setViewModalCampaign] = useState<Campaign | null>(null)
  const [deleteModalCampaign, setDeleteModalCampaign] = useState<Campaign | null>(null)

  useEffect(() => {
    if (initialCampaignId) {
      setDetailId(initialCampaignId)
      setDetailTab('overview')
      onClearInitialCampaign?.()
    }
  }, [initialCampaignId, onClearInitialCampaign])

  const filtered = rows.filter((row) => filter === 'All campaigns' || row.status === filter)
  const activeCampaign = rows.find((c) => c.id === detailId) ?? null

  const toggleCampaignStatus = (campaign: Campaign) => {
    const nextStatus: CampaignStatus = campaign.status === 'Active' ? 'Paused' : 'Active'
    setRows((current) =>
      current.map((item) =>
        item.id === campaign.id
          ? { ...item, status: nextStatus, updated: nextStatus === 'Active' ? 'Resumed just now' : 'Paused just now' }
          : item,
      ),
    )
    onToast(`Campaign ${nextStatus === 'Active' ? 'resumed' : 'paused'}`)
  }

  const runAction = (campaign: Campaign, action: string) => {
    if (action === 'View') {
      setViewModalCampaign(campaign)
      return
    }
    if (action === 'Edit') {
      startWizard(campaign)
      return
    }
    if (action === 'Delete') {
      setDeleteModalCampaign(campaign)
      return
    }
    toggleCampaignStatus(campaign)
  }

  // Internal Page: Campaign Detail Workspace
  const runActionRef = useRef<(campaign: Campaign, action: string) => void>(() => {})
  runActionRef.current = runAction

  const campaignColumns = useMemo<ColumnDef<Campaign, unknown>[]>(
    () => [
      {
        accessorKey: 'name',
        header: 'CAMPAIGN',
        cell: ({ row }) => {
          const campaign = row.original
          return (
            <button
              type="button"
              className="dm-row-link-btn"
              onClick={() => {
                setDetailId(campaign.id)
                setDetailTab('overview')
              }}
            >
              <div className="dm-campaign-name-cell">
                <span className={`dm-campaign-symbol dm-campaign-symbol--${campaign.color}`}>{campaign.name.charAt(0)}</span>
                <span><strong>{campaign.name}</strong><span>{campaign.leadCount} leads enrolled</span></span>
              </div>
            </button>
          )
        },
      },
      {
        accessorKey: 'status',
        header: 'STATUS',
        cell: ({ row }) => <Badge tone={row.original.status}>{row.original.status}</Badge>,
      },
      {
        accessorKey: 'audience',
        header: 'AUDIENCE',
        cell: ({ row }) => <span className="dm-account-handle">{row.original.audience}</span>,
      },
      {
        accessorKey: 'sent',
        header: 'MESSAGES',
        cell: ({ row }) => {
          const campaign = row.original
          return (
            <>
              <strong className="dm-table-number">{campaign.sent.toLocaleString()}</strong>
              <span className="dm-subcell">{campaign.replies} replies</span>
            </>
          )
        },
      },
      {
        accessorKey: 'rate',
        header: 'REPLY RATE',
        sortingFn: (rowA, rowB) =>
          (parseFloat(rowA.original.rate) || 0) - (parseFloat(rowB.original.rate) || 0),
        cell: ({ row }) => (
          <>
            <strong className="dm-table-number">{row.original.rate}</strong>
            <span className="dm-subcell">reply rate</span>
          </>
        ),
      },
      {
        accessorKey: 'updated',
        header: 'LAST UPDATED',
        cell: ({ row }) => <span className="dm-last-activity">{row.original.updated}</span>,
      },
      {
        id: 'actions',
        enableSorting: false,
        header: 'ACTIONS',
        meta: { headerClassName: 'dm-th-right', cellClassName: 'dm-row-menu-cell' },
        cell: ({ row }) => {
          const campaign = row.original
          return (
            <ActionMenu
              label={`Campaign actions: ${campaign.name}`}
              items={[
                {
                  label: 'View campaign details',
                  icon: Eye,
                  onClick: () => runActionRef.current(campaign, 'View'),
                },
                {
                  label: 'Edit campaign',
                  icon: Pencil,
                  onClick: () => runActionRef.current(campaign, 'Edit'),
                },
                {
                  label: campaign.status === 'Active' ? 'Pause campaign' : 'Resume campaign',
                  icon: campaign.status === 'Active' ? Pause : Play,
                  onClick: () => runActionRef.current(campaign, campaign.status === 'Active' ? 'Pause' : 'Resume'),
                },
                {
                  label: 'Delete campaign',
                  icon: Trash2,
                  tone: 'danger',
                  onClick: () => runActionRef.current(campaign, 'Delete'),
                },
              ]}
            />
          )
        },
      },
    ],
    [],
  )

  const campaignLeadColumns = useMemo<ColumnDef<LeadItem, unknown>[]>(
    () => [
      {
        accessorKey: 'name',
        header: 'LEAD',
        cell: ({ row }) => {
          const lead = row.original
          return (
            <div className="dm-table-person">
              <Avatar initials={lead.initials} color={lead.color} src={lead.avatar} alt={lead.name} />
              <span><strong>{lead.name}</strong><span>{lead.handle}</span></span>
            </div>
          )
        },
      },
      {
        accessorKey: 'company',
        header: 'COMPANY',
        cell: ({ row }) => `${row.original.role} · ${row.original.company}`,
      },
      {
        accessorKey: 'status',
        header: 'STATUS',
        cell: ({ row }) => <Badge tone={row.original.status}>{row.original.status}</Badge>,
      },
      {
        accessorKey: 'lastActivity',
        header: 'LAST ACTIVITY',
        cell: ({ row }) => <span className="dm-last-activity">{row.original.lastActivity}</span>,
      },
      {
        id: 'open',
        enableSorting: false,
        header: () => <span className="sr-only">Open</span>,
        cell: ({ row }) => (
          <Button variant="ghost" className="dm-small-action" onClick={() => onNavigate('leads', { leadId: row.original.id })}>
            Open lead →
          </Button>
        ),
      },
    ],
    [onNavigate],
  )

  if (activeCampaign) {
    const campaignLeads = leads.filter((l) => l.campaign === activeCampaign.name || activeCampaign.id === 'camp-1').slice(0, 5)
    return (
      <div className="dm-page-stack">
        <SubpageHeader
          parentLabel="Campaigns"
          currentLabel={activeCampaign.name}
          title={activeCampaign.name}
          subtitle={`Audience: ${activeCampaign.audience} · Paced via ${senderProfile.handle} · ${activeCampaign.updated}`}
          badge={<Badge tone={activeCampaign.status}>{activeCampaign.status}</Badge>}
          onBack={() => setDetailId(null)}
          actions={
            <>
              <Button
                variant="outline"
                icon={activeCampaign.status === 'Active' ? Pause : Play}
                onClick={() => toggleCampaignStatus(activeCampaign)}
              >
                {activeCampaign.status === 'Active' ? 'Pause' : 'Resume'}
              </Button>
              <Button icon={Edit3} onClick={() => startWizard(activeCampaign)}>
                Edit campaign
              </Button>
            </>
          }
        />

        <div className="dm-campaign-stats">
          <div><span>Enrolled leads</span><strong>{activeCampaign.leadCount}</strong><small>Target: {activeCampaign.audience}</small></div>
          <div><span>Messages sent</span><strong>{activeCampaign.sent.toLocaleString()}</strong><small>{activeCampaign.dailyCap}/day cap</small></div>
          <div><span>Replies received</span><strong>{activeCampaign.replies}</strong><small className="dm-positive">{activeCampaign.rate} reply rate</small></div>
          <div><span>Positive replies</span><strong>{activeCampaign.positive}</strong><small>High-intent conversations</small></div>
        </div>

        <Panel className="dm-campaign-table-panel">
          <div className="dm-campaign-tabs" role="tablist">
            {(
              [
                { id: 'overview', label: 'Overview' },
                { id: 'leads', label: `Enrolled leads (${campaignLeads.length})` },
                { id: 'sequence', label: 'Message sequence' },
                { id: 'settings', label: 'Schedule & sender' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                role="tab"
                aria-selected={detailTab === tab.id}
                className={detailTab === tab.id ? 'is-active' : ''}
                onClick={() => setDetailTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="dm-subpage-tab-body">
            {detailTab === 'overview' && (
              <div className="dm-overview-grid">
                <div>
                  <h3 className="dm-subheading">Opening message</h3>
                  <div className="dm-generated-message">{activeCampaign.opener}</div>
                  <div className="dm-panel-foot-actions">
                    <Button variant="outline" icon={Sparkles} onClick={() => onNavigate('writer')}>
                      Refine in AI Studio
                    </Button>
                    <Button variant="outline" icon={UserPlus} onClick={() => setEnrollModalOpen(true)}>
                      Enroll more leads
                    </Button>
                  </div>
                </div>
                <div>
                  <h3 className="dm-subheading">Delivery progress</h3>
                  <div className="dm-sender-quotas">
                    <div className="dm-quota-row">
                      <div className="dm-quota-head">
                        <span>Audience contacted</span>
                        <strong>{Math.min(100, Math.round((activeCampaign.sent / Math.max(1, activeCampaign.leadCount)) * 35))}%</strong>
                      </div>
                      <ProgressBar value={Math.min(100, Math.round((activeCampaign.sent / Math.max(1, activeCampaign.leadCount)) * 35))} />
                    </div>
                    <div className="dm-quota-row">
                      <div className="dm-quota-head">
                        <span>Positive reply share</span>
                        <strong>{activeCampaign.replies ? Math.round((activeCampaign.positive / activeCampaign.replies) * 100) : 0}%</strong>
                      </div>
                      <ProgressBar value={activeCampaign.replies ? Math.round((activeCampaign.positive / activeCampaign.replies) * 100) : 0} />
                    </div>
                  </div>
                </div>
              </div>
            )}

            {detailTab === 'leads' && (
              <>
                <div className="dm-subpage-bar">
                  <span>Prospects enrolled in {activeCampaign.name}</span>
                  <Button variant="secondary" icon={UserPlus} onClick={() => setEnrollModalOpen(true)}>
                    Enroll leads
                  </Button>
                </div>
                <DataTable
                  data={campaignLeads}
                  columns={campaignLeadColumns}
                  getRowId={(lead) => lead.id}
                />
              </>
            )}

            {detailTab === 'sequence' && (
              <div className="dm-modal-stack">
                {followUpSteps.map((s, idx) => (
                  <div key={s.id} className="dm-note-card">
                    <div className="dm-quota-head">
                      <strong>Step {idx + 1} · {s.type}</strong>
                      <Badge tone={idx === 0 ? 'violet' : 'neutral'}>{s.delay}</Badge>
                    </div>
                    <p style={{ marginTop: 6 }}>{idx === 0 ? activeCampaign.opener : s.template}</p>
                  </div>
                ))}
                <div>
                  <Button variant="outline" onClick={() => onNavigate('followups')}>
                    Open full sequence builder <ArrowRight aria-hidden="true" data-icon="inline-end" />
                  </Button>
                </div>
              </div>
            )}

            {detailTab === 'settings' && (
              <div className="dm-modal-stack">
                <div className="dm-review-card">
                  <div><span>Sender profile</span><strong>{activeSenderHandle}</strong></div>
                  <div><span>Campaign daily cap</span><strong>{activeCampaign.dailyCap} messages / day</strong></div>
                  <div><span>Daily limits</span><strong>{dailyLimit} DMs · {dailyFollowLimit} follows / day</strong></div>
                  <div><span>Active window</span><strong>{windowStart} – {windowEnd}</strong></div>
                  <div><span>Pause on reply</span><Badge tone={pauseOnReply ? 'Connected' : 'neutral'}>{pauseOnReply ? 'Enabled' : 'Disabled'}</Badge></div>
                  <div><span>Pause on weekends</span><Badge tone={weekendPause ? 'Connected' : 'neutral'}>{weekendPause ? 'Enabled' : 'Disabled'}</Badge></div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <Button variant="secondary" icon={ShieldCheck} onClick={openSendingModal}>
                    Configure sending limits
                  </Button>
                </div>
              </div>
            )}
          </div>
        </Panel>

        <Modal
          open={enrollModalOpen}
          onClose={() => setEnrollModalOpen(false)}
          icon={UserPlus}
          eyebrow="ENROLL AUDIENCE"
          title={`Add leads to ${activeCampaign.name}`}
          description="Select a saved lead segment to queue into this campaign."
          footer={
            <>
              <Button variant="outline" onClick={() => setEnrollModalOpen(false)}>Cancel</Button>
              <Button
                icon={Check}
                onClick={() => {
                  setRows((prev) =>
                    prev.map((c) => (c.id === activeCampaign.id ? { ...c, leadCount: c.leadCount + 24 } : c)),
                  )
                  setEnrollModalOpen(false)
                  onToast('24 new leads enrolled in campaign')
                }}
              >
                Enroll 24 leads
              </Button>
            </>
          }
        >
          <label className="dm-field">
            <span>Lead segment</span>
            <select defaultValue="new">
              <option value="new">All uncontacted “New” leads (24 leads)</option>
              <option value="ph">Product Hunt discovery matches (48 leads)</option>
              <option value="kw">Keyword search matches (32 leads)</option>
            </select>
          </label>
        </Modal>

        {wizardOpen && <CampaignWizardModal {...wizardProps} />}
        <SendingLimitsModal
          open={sendingModalOpen}
          onClose={() => setSendingModalOpen(false)}
          senderHandle={activeSenderHandle}
          campaign={activeCampaign}
          onUpdateCampaignCap={(nextCap) =>
            setRows((current) =>
              current.map((c) =>
                c.id === activeCampaign.id ? { ...c, dailyCap: nextCap, updated: 'Updated just now' } : c,
              ),
            )
          }
          dailyLimit={dailyLimit}
          setDailyLimit={setDailyLimit}
          dailyFollowLimit={dailyFollowLimit}
          setDailyFollowLimit={setDailyFollowLimit}
          windowStart={windowStart}
          setWindowStart={setWindowStart}
          windowEnd={windowEnd}
          setWindowEnd={setWindowEnd}
          pauseOnReply={pauseOnReply}
          setPauseOnReply={setPauseOnReply}
          weekendPause={weekendPause}
          setWeekendPause={setWeekendPause}
          error={sendingError}
          setError={setSendingError}
          isSaving={updateSendingMutation.isPending}
          onSave={() => updateSendingMutation.mutate()}
        />
      </div>
    )
  }

  return (
    <div className="dm-page-stack">
      <PageHeading
        title="Campaigns"
        description="Plan a considered sequence, reach the right people, and click any campaign to open its workspace."
        actions={
          <>
            <Button variant="outline" icon={ShieldCheck} onClick={openSendingModal}>
              Sending limits
            </Button>
            <Button variant="outline" icon={Download} onClick={() => setExportModalOpen(true)}>
              Export report
            </Button>
            <Button icon={Plus} onClick={() => startWizard()}>
              New campaign
            </Button>
          </>
        }
      />

      <div className="dm-sending-spotlight">
        <div className="dm-sending-spotlight-copy">
          <span className="dm-sending-spotlight-icon"><ShieldCheck aria-hidden="true" /></span>
          <div>
            <strong>Sending limits &amp; schedule ({activeSenderHandle})</strong>
            <p>
              {dailyLimit} DMs/day · {dailyFollowLimit} follows/day · Window {windowStart} – {windowEnd} ·{' '}
              {pauseOnReply ? 'Auto-pause on reply' : 'Manual pause'} ·{' '}
              {weekendPause ? 'Weekdays only' : '7 days/week'}
            </p>
          </div>
        </div>
        <Button variant="secondary" icon={ShieldCheck} onClick={openSendingModal}>
          Set sending limits
        </Button>
      </div>

      <div className="dm-campaign-stats">
        <div><span>Active campaigns</span><strong>{rows.filter((row) => row.status === 'Active').length}</strong><small>Sending via {senderProfile.handle}</small></div>
        <div><span>Messages sent this month</span><strong>2,846</strong><small className="dm-positive">+18.6% from last month</small></div>
        <div><span>Average reply rate</span><strong>14.8%</strong><small className="dm-positive">+2.4% from last month</small></div>
        <div><span>Interested conversations</span><strong>186</strong><small>Across all campaigns</small></div>
      </div>

      <Panel className="dm-campaign-table-panel">
        <div className="dm-campaign-tabs" role="tablist" aria-label="Campaign status">
          {statuses.map((status) => (
            <button
              role="tab"
              aria-selected={filter === status}
              className={filter === status ? 'is-active' : ''}
              key={status}
              onClick={() => setFilter(status)}
            >
              {status}
              <span>{status === 'All campaigns' ? rows.length : rows.filter((row) => row.status === status).length}</span>
            </button>
          ))}
        </div>

        {campaignsLoading || filtered.length ? (
          <DataTable
            data={filtered}
            columns={campaignColumns}
            getRowId={(campaign) => campaign.id}
            defaultPageSize={5}
            isLoading={campaignsLoading}
          />
        ) : (
          <EmptyState
            title="No campaigns in this view"
            description="Switch status tabs or create a new campaign to get started."
            action={<Button icon={Plus} onClick={() => startWizard()}>Create a campaign</Button>}
          />
        )}
      </Panel>

      <Modal
        open={exportModalOpen}
        onClose={() => setExportModalOpen(false)}
        icon={Download}
        eyebrow="EXPORT CAMPAIGNS"
        title="Export campaign performance"
        description="Download delivery, reply rate, and positive conversation counts."
        footer={
          <>
            <Button variant="outline" onClick={() => setExportModalOpen(false)}>Cancel</Button>
            <Button icon={Download} onClick={() => { setExportModalOpen(false); onToast('Campaign performance report downloaded (CSV)') }}>
              Download CSV
            </Button>
          </>
        }
      >
        <div className="dm-modal-stack">
          <label className="dm-field">
            <span>Export format</span>
            <select defaultValue="csv">
              <option value="csv">CSV spreadsheet (.csv)</option>
              <option value="json">JSON dataset (.json)</option>
            </select>
          </label>
          <label className="dm-field">
            <span>Scope</span>
            <select defaultValue="all">
              <option value="all">All {rows.length} campaigns</option>
              <option value="active">Active campaigns only</option>
            </select>
          </label>
        </div>
      </Modal>

      {/* View Campaign Details Modal */}
      <Modal
        open={Boolean(viewModalCampaign)}
        onClose={() => setViewModalCampaign(null)}
        icon={Eye}
        eyebrow="CAMPAIGN DETAILS"
        title={viewModalCampaign?.name ?? 'Campaign details'}
        description={
          viewModalCampaign
            ? `${viewModalCampaign.audience} · Updated ${viewModalCampaign.updated}`
            : undefined
        }
        size="wide"
        footer={
          viewModalCampaign && (
            <>
              <Button
                variant="outline"
                icon={Pencil}
                onClick={() => {
                  const camp = viewModalCampaign
                  setViewModalCampaign(null)
                  startWizard(camp)
                }}
              >
                Edit campaign
              </Button>
              <Button
                icon={ArrowRight}
                onClick={() => {
                  const camp = viewModalCampaign
                  setViewModalCampaign(null)
                  setDetailId(camp.id)
                  setDetailTab('overview')
                }}
              >
                Open workspace
              </Button>
            </>
          )
        }
      >
        {viewModalCampaign && (
          <div className="dm-inspect-stack">
            <div className="dm-inspect-metrics">
              <div>
                <span>Status</span>
                <Badge tone={viewModalCampaign.status}>{viewModalCampaign.status}</Badge>
              </div>
              <div>
                <span>Enrolled leads</span>
                <strong>{viewModalCampaign.leadCount}</strong>
              </div>
              <div>
                <span>Messages sent</span>
                <strong>{viewModalCampaign.sent.toLocaleString()}</strong>
              </div>
              <div>
                <span>Reply rate</span>
                <strong>{viewModalCampaign.rate} ({viewModalCampaign.replies} replies)</strong>
              </div>
            </div>
            <div className="dm-inspect-section">
              <strong>Opening message</strong>
              <div className="dm-inspect-card dm-inspect-card--accent">{viewModalCampaign.opener}</div>
            </div>
          </div>
        )}
      </Modal>

      {/* Delete Campaign Confirmation Modal */}
      <ConfirmModal
        open={Boolean(deleteModalCampaign)}
        onClose={() => setDeleteModalCampaign(null)}
        title={deleteModalCampaign ? `Delete "${deleteModalCampaign.name}"?` : 'Delete campaign'}
        eyebrow="DELETE CAMPAIGN"
        description={
          deleteModalCampaign
            ? `This will permanently remove "${deleteModalCampaign.name}" and stop any queued follow-ups.`
            : undefined
        }
        confirmLabel="Delete campaign"
        onConfirm={() => {
          if (!deleteModalCampaign) return
          const removed = deleteModalCampaign
          setRows((current) => current.filter((item) => item.id !== removed.id))
          if (detailId === removed.id) setDetailId(null)
          onToast('Campaign removed from workspace')
        }}
      />

      {wizardOpen && <CampaignWizardModal {...wizardProps} />}
      <SendingLimitsModal
        open={sendingModalOpen}
        onClose={() => setSendingModalOpen(false)}
        senderHandle={activeSenderHandle}
        campaign={null}
        dailyLimit={dailyLimit}
        setDailyLimit={setDailyLimit}
        dailyFollowLimit={dailyFollowLimit}
        setDailyFollowLimit={setDailyFollowLimit}
        windowStart={windowStart}
        setWindowStart={setWindowStart}
        windowEnd={windowEnd}
        setWindowEnd={setWindowEnd}
        pauseOnReply={pauseOnReply}
        setPauseOnReply={setPauseOnReply}
        weekendPause={weekendPause}
        setWeekendPause={setWeekendPause}
        error={sendingError}
        setError={setSendingError}
        isSaving={updateSendingMutation.isPending}
        onSave={() => updateSendingMutation.mutate()}
      />
    </div>
  )
}

function SendingLimitsModal({
  open,
  onClose,
  senderHandle,
  campaign,
  onUpdateCampaignCap,
  dailyLimit,
  setDailyLimit,
  dailyFollowLimit,
  setDailyFollowLimit,
  windowStart,
  setWindowStart,
  windowEnd,
  setWindowEnd,
  pauseOnReply,
  setPauseOnReply,
  weekendPause,
  setWeekendPause,
  error,
  setError,
  isSaving,
  onSave,
}: {
  open: boolean
  onClose: () => void
  senderHandle: string
  campaign: Campaign | null
  onUpdateCampaignCap?: (cap: number) => void
  dailyLimit: string
  setDailyLimit: (value: string) => void
  dailyFollowLimit: string
  setDailyFollowLimit: (value: string) => void
  windowStart: string
  setWindowStart: (value: string) => void
  windowEnd: string
  setWindowEnd: (value: string) => void
  pauseOnReply: boolean
  setPauseOnReply: (updater: (prev: boolean) => boolean) => void
  weekendPause: boolean
  setWeekendPause: (updater: (prev: boolean) => boolean) => void
  error: string | null
  setError: (value: string | null) => void
  isSaving: boolean
  onSave: () => void
}) {
  const [campaignCap, setCampaignCap] = useState(String(campaign?.dailyCap ?? 25))

  useEffect(() => {
    if (open && campaign) {
      setCampaignCap(String(campaign.dailyCap))
    }
  }, [open, campaign])

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    const dmNum = Number(dailyLimit)
    const followNum = Number(dailyFollowLimit)
    if (!Number.isFinite(dmNum) || dmNum < 1 || dmNum > 500) {
      setError('Daily DM limit is required and must be between 1 and 500.')
      return
    }
    if (!Number.isFinite(followNum) || followNum < 1 || followNum > 500) {
      setError('Daily follow limit is required and must be between 1 and 500.')
      return
    }
    if (!windowStart || !windowEnd) {
      setError('Both window start and window end times are required.')
      return
    }
    if (campaign) {
      const capNum = Number(campaignCap)
      if (!Number.isFinite(capNum) || capNum < 1 || capNum > 500) {
        setError('Campaign daily cap is required and must be between 1 and 500.')
        return
      }
      onUpdateCampaignCap?.(Math.round(capNum))
    }
    setError(null)
    onSave()
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={ShieldCheck}
      eyebrow="OUTREACH PACING"
      title={campaign ? `Sending limits · ${campaign.name}` : 'Sending limits & schedule'}
      description={`Set required daily outreach caps and active sending window for ${senderHandle}.`}
      size="wide"
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="submit" form="dm-sending-limits-form" icon={Check} disabled={isSaving}>
            {isSaving ? 'Saving…' : 'Save sending limits'}
          </Button>
        </>
      }
    >
      <form id="dm-sending-limits-form" className="dm-modal-stack" onSubmit={handleSubmit}>
        <div className="dm-settings-callout">
          <ShieldCheck aria-hidden="true" />
          <div>
            <strong>We recommend starting low and increasing gradually.</strong>
            <p>Xeno paces campaign messages naturally inside your active sending window.</p>
          </div>
        </div>

        {campaign && (
          <label className="dm-field">
            <span>Campaign daily cap *</span>
            <input
              type="number"
              min={1}
              max={500}
              required
              value={campaignCap}
              onChange={(event) => {
                setCampaignCap(event.target.value)
                if (error) setError(null)
              }}
            />
          </label>
        )}

        <div className="dm-form-grid-2">
          <label className="dm-field">
            <span>Daily DM limit ({senderHandle}) *</span>
            <input
              type="number"
              min={1}
              max={500}
              required
              value={dailyLimit}
              onChange={(event) => {
                setDailyLimit(event.target.value)
                if (error) setError(null)
              }}
            />
          </label>
          <label className="dm-field">
            <span>Daily follow limit *</span>
            <input
              type="number"
              min={1}
              max={500}
              required
              value={dailyFollowLimit}
              onChange={(event) => {
                setDailyFollowLimit(event.target.value)
                if (error) setError(null)
              }}
            />
          </label>
        </div>

        <div className="dm-form-grid-2">
          <label className="dm-field">
            <span>Window start (local) *</span>
            <input
              type="time"
              required
              value={windowStart}
              onChange={(event) => {
                setWindowStart(event.target.value)
                if (error) setError(null)
              }}
            />
          </label>
          <label className="dm-field">
            <span>Window end (local) *</span>
            <input
              type="time"
              required
              value={windowEnd}
              onChange={(event) => {
                setWindowEnd(event.target.value)
                if (error) setError(null)
              }}
            />
          </label>
        </div>

        <div className="dm-setting-line">
          <div>
            <strong>Pause campaigns when someone replies</strong>
            <p>Make space for a human response before follow-ups continue.</p>
          </div>
          <button
            type="button"
            className={`dm-toggle ${pauseOnReply ? 'is-on' : ''}`}
            role="switch"
            aria-checked={pauseOnReply}
            onClick={() => setPauseOnReply((v) => !v)}
          >
            <span />
          </button>
        </div>

        <div className="dm-setting-line">
          <div>
            <strong>Pause sending on weekends</strong>
            <p>Only send messages during your work week.</p>
          </div>
          <button
            type="button"
            className={`dm-toggle ${weekendPause ? 'is-on' : ''}`}
            role="switch"
            aria-checked={weekendPause}
            onClick={() => setWeekendPause((v) => !v)}
          >
            <span />
          </button>
        </div>

        {error && <p className="dm-error-text">{error}</p>}
      </form>
    </Modal>
  )
}
