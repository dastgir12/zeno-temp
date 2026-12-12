'use client'

import type { ColumnDef, RowSelectionState } from '@tanstack/react-table'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Check,
  ChevronDown,
  Download,
  Eye,
  FileSpreadsheet,
  Layers3,
  MapPin,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Send,
  Trash2,
  UserPlus,
} from 'lucide-react'
import {
  campaigns,
  senderProfile,
  type NavigationContext,
  type PageId,
} from '../mock-data'
import {
  formatCompactCount,
  resolveCampaignFromTags,
  toApiLeadStatus,
  useLeadsMutations,
  usePrimarySender,
  useXenoCampaigns,
  useXenoLeadDetail,
  useXenoLeads,
  useXenoLeadSummary,
  type CampaignItem,
  type LeadItem,
  type LeadStatus,
} from '@/lib/use-xeno-queries'
import { DataTable } from '../data-table'
import {
  ActionMenu,
  Avatar,
  Badge,
  Button,
  ConfirmModal,
  Drawer,
  EmptyState,
  Modal,
  PageHeading,
  Panel,
  SubpageHeader,
  TableSearch,
} from '../ui'

export function LeadsPage({
  onToast,
  onNavigate,
  initialLeadId,
  onClearInitialLead,
}: {
  onToast: (message: string, type?: 'success' | 'error') => void
  onNavigate: (page: PageId, context?: NavigationContext) => void
  initialLeadId?: string
  onClearInitialLead?: () => void
}) {
  const { account: liveAccount } = usePrimarySender()
  const leadsQuery = useXenoLeads()
  const summaryQuery = useXenoLeadSummary()
  const campaignsQuery = useXenoCampaigns()
  const availableCampaigns = campaignsQuery.data ?? campaigns
  const {
    updateLeads,
    patchLeadsMutation,
    addNoteMutation,
    deleteNoteMutation,
    deleteLeadMutation,
    sendDmMutation,
    followMutation,
  } = useLeadsMutations()
  const rows = leadsQuery.data ?? []
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('All leads')
  const [sourceFilter, setSourceFilter] = useState('All sources')
  const [campaignFilter, setCampaignFilter] = useState('All campaigns')
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({})
  const selected = useMemo(
    () => Object.keys(rowSelection).filter((id) => rowSelection[id]),
    [rowSelection],
  )
  const setSelected = useCallback((ids: string[]) => {
    setRowSelection(Object.fromEntries(ids.map((id) => [id, true])))
  }, [])
  const [detailId, setDetailId] = useState<string | null>(initialLeadId ?? null)
  const [followedIds, setFollowedIds] = useState<Record<string, boolean>>({})
  const detailQuery = useXenoLeadDetail(detailId)

  // Modals
  const [addModalOpen, setAddModalOpen] = useState(false)
  const [addTab, setAddTab] = useState<'single' | 'csv'>('single')
  const [newName, setNewName] = useState('')
  const [newHandle, setNewHandle] = useState('')
  const [newRole, setNewRole] = useState('Founder')
  const [newCompany, setNewCompany] = useState('')

  const [assignModalOpen, setAssignModalOpen] = useState(false)
  const [assignTargetLead, setAssignTargetLead] = useState<LeadItem | null>(null)
  const [targetCampaign, setTargetCampaign] = useState(campaigns[0].name)
  const [editingLead, setEditingLead] = useState(false)
  const [viewModalLead, setViewModalLead] = useState<LeadItem | null>(null)
  const [editModalLead, setEditModalLead] = useState<LeadItem | null>(null)
  const [editName, setEditName] = useState('')
  const [editRole, setEditRole] = useState('')
  const [editCompany, setEditCompany] = useState('')
  const [editStatus, setEditStatus] = useState<LeadStatus>('New')
  const [editBio, setEditBio] = useState('')
  const [deleteModalLead, setDeleteModalLead] = useState<LeadItem | null>(null)
  const [dmModalLead, setDmModalLead] = useState<LeadItem | null>(null)
  const [quickDmText, setQuickDmText] = useState('')
  const [noteInput, setNoteInput] = useState('')

  useEffect(() => {
    if (initialLeadId) {
      setDetailId(initialLeadId)
      onClearInitialLead?.()
    }
  }, [initialLeadId, onClearInitialLead])

  const resolveCampaignName = useCallback(
    (lead: LeadItem): string => {
      if (lead.tags.some((t) => t.startsWith('camp:'))) {
        return resolveCampaignFromTags(lead.tags, availableCampaigns)
      }
      return lead.campaign && lead.campaign !== 'Contacted' ? lead.campaign : 'Unassigned'
    },
    [availableCampaigns],
  )

  const openAssignModalForLead = useCallback(
    (lead: LeadItem) => {
      const currentCampaign = resolveCampaignName(lead)
      setAssignTargetLead(lead)
      setTargetCampaign(
        currentCampaign !== 'Unassigned'
          ? currentCampaign
          : (availableCampaigns[0]?.name ?? 'Unassigned'),
      )
      setAssignModalOpen(true)
    },
    [availableCampaigns, resolveCampaignName],
  )

  const filters = ['All leads', 'New', 'Contacted', 'Interested', 'Not Interested']
  const availableSources = useMemo(
    () => Array.from(new Set(rows.flatMap((l) => l.sources))).sort(),
    [rows],
  )
  const availableCampaignOptions = useMemo(() => {
    const names = new Set<string>(availableCampaigns.map((c) => c.name))
    for (const lead of rows) {
      const name = resolveCampaignName(lead)
      if (name !== 'Unassigned') names.add(name)
    }
    return Array.from(names)
  }, [availableCampaigns, resolveCampaignName, rows])
  const filteredRows = useMemo(
    () =>
      rows.filter((lead) => {
        const campaignName = resolveCampaignName(lead)
        const searchMatch = `${lead.name} ${lead.handle} ${lead.company} ${lead.role} ${campaignName}`
          .toLowerCase()
          .includes(search.toLowerCase())
        const statusMatch = filter === 'All leads' || lead.status === filter
        const srcMatch = sourceFilter === 'All sources' || lead.sources.includes(sourceFilter) || lead.source === sourceFilter
        const campMatch = campaignFilter === 'All campaigns' || campaignName === campaignFilter
        return searchMatch && statusMatch && srcMatch && campMatch
      }),
    [rows, search, filter, sourceFilter, campaignFilter, resolveCampaignName],
  )

  const activeLead = rows.find((item) => item.id === detailId) ?? null
  const activeNotes = detailQuery.data?.notes ?? []

  const updateStatus = useCallback((id: string, status: LeadStatus) => {
    updateLeads((current) => current.map((lead) => (lead.id === id ? { ...lead, status } : lead)))
    patchLeadsMutation.mutate(
      { ids: [id], status: toApiLeadStatus(status) },
      {
        onSuccess: () => onToast(`Lead status updated to ${status}`),
        onError: (err) => onToast(err instanceof Error ? err.message : 'Failed to update lead status'),
      },
    )
  }, [onToast, patchLeadsMutation, updateLeads])

  const openEditLeadModal = useCallback((lead: LeadItem) => {
    setEditName(lead.name)
    setEditRole(lead.role)
    setEditCompany(lead.company)
    setEditStatus(lead.status)
    setEditBio(lead.bio)
    setEditModalLead(lead)
  }, [])

  const leadColumns = useMemo<ColumnDef<LeadItem, unknown>[]>(
    () => [
      {
        id: 'select',
        enableSorting: false,
        header: ({ table }) => (
          <input
            aria-label="Select all visible leads"
            type="checkbox"
            checked={table.getIsAllRowsSelected()}
            onChange={table.getToggleAllRowsSelectedHandler()}
          />
        ),
        cell: ({ row }) => (
          <input
            aria-label={`Select ${row.original.name}`}
            type="checkbox"
            checked={row.getIsSelected()}
            onChange={row.getToggleSelectedHandler()}
          />
        ),
      },
      {
        accessorKey: 'name',
        header: 'LEAD',
        cell: ({ row }) => {
          const lead = row.original
          return (
            <button type="button" className="dm-row-link-btn" onClick={() => setDetailId(lead.id)}>
              <div className="dm-table-person">
                <Avatar initials={lead.initials} color={lead.color} src={lead.avatar} alt={lead.name} />
                <span><strong>{lead.name}</strong><span>{lead.handle}</span></span>
              </div>
            </button>
          )
        },
      },
      {
        accessorKey: 'location',
        header: 'LOCATION',
        cell: ({ row }) => {
          const loc = row.original.location?.trim()
          return loc && loc !== 'X' ? (
            <span className="dm-subcell" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <MapPin size={13} aria-hidden="true" /> {loc}
            </span>
          ) : (
            <span className="dm-subcell">—</span>
          )
        },
      },
      {
        accessorKey: 'followerCount',
        header: 'FOLLOWERS',
        sortingFn: (rowA, rowB) => rowA.original.followerCount - rowB.original.followerCount,
        cell: ({ row }) => (
          <span className="dm-table-number" title={row.original.followerCount.toLocaleString()}>
            {formatCompactCount(row.original.followerCount)}
          </span>
        ),
      },
      {
        accessorKey: 'followingCount',
        header: 'FOLLOWING',
        sortingFn: (rowA, rowB) => rowA.original.followingCount - rowB.original.followingCount,
        cell: ({ row }) => (
          <span className="dm-table-number" title={row.original.followingCount.toLocaleString()}>
            {formatCompactCount(row.original.followingCount)}
          </span>
        ),
      },
      {
        accessorKey: 'status',
        header: 'STATUS',
        cell: ({ row }) => {
          const lead = row.original
          return (
            <>
              <label className="sr-only" htmlFor={`status-${lead.id}`}>Change status for {lead.name}</label>
              <select
                className={`dm-status-select dm-status-select--${lead.status.toLowerCase().replaceAll(' ', '-')}`}
                id={`status-${lead.id}`}
                value={lead.status}
                onChange={(event) => updateStatus(lead.id, event.target.value as LeadStatus)}
              >
                <option>New</option>
                <option>Contacted</option>
                <option>Interested</option>
                <option>Not Interested</option>
              </select>
            </>
          )
        },
      },
      {
        id: 'campaign',
        accessorFn: (row) => resolveCampaignName(row),
        header: 'CAMPAIGN',
        cell: ({ row }) => {
          const lead = row.original
          const campaignName = resolveCampaignName(lead)
          const isAssigned = campaignName !== 'Unassigned'
          return (
            <button
              type="button"
              className="dm-row-link-btn"
              title={isAssigned ? `Campaign: ${campaignName} (click to change)` : 'Click to assign campaign'}
              onClick={() => openAssignModalForLead(lead)}
            >
              <Badge tone={isAssigned ? 'violet' : 'neutral'}>
                <Layers3 size={11} style={{ marginRight: 5 }} aria-hidden="true" />
                {campaignName}
              </Badge>
            </button>
          )
        },
      },
      {
        accessorKey: 'source',
        header: 'SOURCE',
        cell: ({ row }) => <Badge tone="neutral">{row.original.source}</Badge>,
      },
      {
        id: 'actions',
        enableSorting: false,
        header: 'ACTIONS',
        meta: { headerClassName: 'dm-th-right', cellClassName: 'dm-row-menu-cell' },
        cell: ({ row }) => {
          const lead = row.original
          return (
            <ActionMenu
              label={`Actions for ${lead.name}`}
              items={[
                {
                  label: 'View lead details',
                  icon: Eye,
                  onClick: () => setDetailId(lead.id),
                },
                {
                  label: 'Send DM',
                  icon: Send,
                  onClick: () => {
                    setQuickDmText(`Hi ${lead.name.split(' ')[0]}, loved seeing what you're building!`)
                    setDmModalLead(lead)
                  },
                },
                {
                  label: 'Add to campaign',
                  icon: Layers3,
                  onClick: () => openAssignModalForLead(lead),
                },
                {
                  label: followedIds[lead.id] ? 'Followed' : 'Follow on X',
                  icon: UserPlus,
                  onClick: () => {
                    if (followedIds[lead.id]) return
                    if (!liveAccount) {
                      onToast('Connect an outreach account first')
                      return
                    }
                    followMutation.mutate(
                      { accountId: liveAccount.id, screenName: lead.handle },
                      {
                        onSuccess: () => {
                          setFollowedIds((prev) => ({ ...prev, [lead.id]: true }))
                          onToast(`Queued follow for ${lead.handle}`)
                        },
                        onError: (err) => onToast(err instanceof Error ? err.message : 'Failed to queue follow'),
                      },
                    )
                  },
                },
                {
                  label: 'Delete lead',
                  icon: Trash2,
                  tone: 'danger',
                  onClick: () => setDeleteModalLead(lead),
                },
              ]}
            />
          )
        },
      },
    ],
    [followMutation, followedIds, liveAccount, onToast, openAssignModalForLead, resolveCampaignName, updateStatus],
  )

  const handleCreateLead = (event: React.FormEvent) => {
    event.preventDefault()
    setAddModalOpen(false)
    onToast('Use Lead discovery to find and save verified X prospects into Lead manager')
    onNavigate('discover')
  }

  const handleAssignCampaign = () => {
    const ids = assignTargetLead
      ? [assignTargetLead.id]
      : selected.length > 0
        ? selected
        : activeLead
          ? [activeLead.id]
          : []
    if (ids.length === 0) return

    const matchedCampaign =
      targetCampaign === 'Unassigned'
        ? null
        : availableCampaigns.find((c) => c.name === targetCampaign) ?? null
    const nextCampaignName = matchedCampaign ? matchedCampaign.name : 'Unassigned'
    const nextTag = matchedCampaign ? `camp:${matchedCampaign.id}` : null

    const targetLeads = rows.filter((l) => ids.includes(l.id))
    const oldCampTags = Array.from(
      new Set(targetLeads.flatMap((l) => l.tags.filter((t) => t.startsWith('camp:')))),
    )
      .filter((t) => t !== nextTag)
      .slice(0, 20)

    updateLeads((prev) =>
      prev.map((lead) => {
        if (!ids.includes(lead.id)) return lead
        const baseTags = lead.tags.filter((t) => !t.startsWith('camp:'))
        return {
          ...lead,
          campaign: nextCampaignName,
          tags: nextTag ? [...baseTags, nextTag] : baseTags,
        }
      }),
    )

    if (nextTag || oldCampTags.length > 0) {
      patchLeadsMutation.mutate(
        {
          ids,
          ...(nextTag ? { addTags: [nextTag] } : {}),
          ...(oldCampTags.length > 0 ? { removeTags: oldCampTags } : {}),
        },
        {
          onError: (err) => onToast(err instanceof Error ? err.message : 'Failed to update campaign assignment', 'error'),
        },
      )
    }

    setAssignModalOpen(false)
    if (!assignTargetLead) {
      setSelected([])
    }
    setAssignTargetLead(null)
    onToast(
      nextCampaignName === 'Unassigned'
        ? `Removed campaign assignment for ${assignTargetLead ? assignTargetLead.name : `${ids.length} lead(s)`}`
        : assignTargetLead
          ? `Added ${assignTargetLead.name} to ${nextCampaignName}`
          : `Assigned ${ids.length} lead(s) to ${nextCampaignName}`,
    )
  }

  const addNoteToLead = (event: React.FormEvent) => {
    event.preventDefault()
    if (!activeLead || !noteInput.trim()) return
    const body = noteInput.trim()
    addNoteMutation.mutate(
      { leadId: activeLead.id, body },
      {
        onSuccess: () => {
          setNoteInput('')
          onToast('Note saved to lead profile')
        },
        onError: (err) => onToast(err instanceof Error ? err.message : 'Failed to save note'),
      },
    )
  }

  return (
    <div className="dm-page-stack">
      <PageHeading
        title="Lead manager"
        description="Keep every prospect organized — click any lead to open their full profile, notes, and campaign history."
        actions={<Button icon={Plus} onClick={() => setAddModalOpen(true)}>Add / import leads</Button>}
      />

      <div className="dm-lead-kpis">
        <div><span>All leads</span><strong>{(summaryQuery.data?.total ?? rows.length).toLocaleString()}</strong><small>In Lead manager</small></div>
        <div><span>New</span><strong>{summaryQuery.data?.byStatus.new ?? rows.filter((l) => l.status === 'New').length}</strong><small>Uncontacted prospects</small></div>
        <div><span>Interested</span><strong>{summaryQuery.data?.byStatus.interested ?? rows.filter((l) => l.status === 'Interested').length}</strong><small>Ready for a conversation</small></div>
        <div><span>DM reachable</span><strong>{summaryQuery.data?.canDm ?? rows.filter((l) => l.canDm === true).length}</strong><small>{summaryQuery.data?.optedOut ?? 0} opted out</small></div>
      </div>

      <Panel className="dm-leads-panel">
        <div className="dm-lead-toolbar">
          <div className="dm-lead-toolbar-actions">
            <TableSearch value={search} onChange={setSearch} placeholder="Search leads..." />
          </div>
          <div className="dm-lead-toolbar-actions">
            <label className="dm-select-field">
              <span>Status</span>
              <select
                aria-label="Filter leads by status"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              >
                {filters.map((item) => {
                  const count = item === 'All leads' ? rows.length : rows.filter((lead) => lead.status === item).length
                  return (
                    <option key={item} value={item}>
                      {item} ({count})
                    </option>
                  )
                })}
              </select>
              <ChevronDown aria-hidden="true" />
            </label>
            <label className="dm-select-field">
              <span>Campaign</span>
              <select
                aria-label="Filter leads by campaign"
                value={campaignFilter}
                onChange={(event) => setCampaignFilter(event.target.value)}
              >
                <option value="All campaigns">All campaigns</option>
                <option value="Unassigned">Unassigned</option>
                {availableCampaignOptions.map((campName) => (
                  <option key={campName} value={campName}>{campName}</option>
                ))}
              </select>
              <ChevronDown aria-hidden="true" />
            </label>
            <label className="dm-select-field">
              <span>Source</span>
              <select
                aria-label="Filter leads by source"
                value={sourceFilter}
                onChange={(event) => setSourceFilter(event.target.value)}
              >
                <option value="All sources">All sources</option>
                {availableSources.map((src) => (
                  <option key={src} value={src}>{src}</option>
                ))}
              </select>
              <ChevronDown aria-hidden="true" />
            </label>
          </div>
        </div>

        {selected.length > 0 && (
          <div className="dm-bulk-toolbar">
            <span>{selected.length} selected</span>
            <Button variant="secondary" icon={Layers3} onClick={() => setAssignModalOpen(true)}>Assign to campaign</Button>
            <Button variant="ghost" onClick={() => { onToast(`${selected.length} leads exported as CSV`); setSelected([]) }}>Export CSV</Button>
            <Button variant="ghost" onClick={() => setSelected([])}>Clear</Button>
          </div>
        )}

        {!leadsQuery.isLoading && filteredRows.length === 0 ? (
          <EmptyState
            title={rows.length === 0 ? 'No leads in Lead manager yet' : 'No leads match this view'}
            description={
              rows.length === 0
                ? 'Use Lead discovery to find X prospects and save them to Lead manager.'
                : 'Try another status or clear your active search filters.'
            }
            action={
              rows.length === 0 ? (
                <Button icon={Search} onClick={() => onNavigate('discover')}>Find leads</Button>
              ) : (
                <Button variant="outline" onClick={() => { setSearch(''); setFilter('All leads'); setSourceFilter('All sources'); setCampaignFilter('All campaigns') }}>Clear filters</Button>
              )
            }
          />
        ) : (
          <DataTable
            data={filteredRows}
            columns={leadColumns}
            getRowId={(lead) => lead.id}
            rowSelection={rowSelection}
            onRowSelectionChange={setRowSelection}
            globalFilter={search}
            onGlobalFilterChange={setSearch}
            isLoading={leadsQuery.isLoading}
            defaultPageSize={10}
          />
        )}
      </Panel>

      {/* Add / Import Leads Modal */}
      <Modal
        open={addModalOpen}
        onClose={() => setAddModalOpen(false)}
        icon={UserPlus}
        eyebrow="ADD PROSPECTS"
        title="Add or import leads"
        description="Add an individual profile or upload a CSV prospect list into Xeno."
      >
        <div className="dm-modal-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={addTab === 'single'} className={addTab === 'single' ? 'is-active' : ''} onClick={() => setAddTab('single')}>
            Single profile
          </button>
          <button type="button" role="tab" aria-selected={addTab === 'csv'} className={addTab === 'csv' ? 'is-active' : ''} onClick={() => setAddTab('csv')}>
            Import CSV
          </button>
        </div>

        <form onSubmit={handleCreateLead}>
          {addTab === 'single' ? (
            <>
              <label className="dm-field">
                <span>Full name</span>
                <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="e.g. Elena Rostova" required />
              </label>
              <label className="dm-field">
                <span>Handle</span>
                <span className="dm-input-prefix">
                  <span>@</span>
                  <input value={newHandle} onChange={(e) => setNewHandle(e.target.value)} placeholder="elenabuilds" required />
                </span>
              </label>
              <div className="dm-form-grid-2">
                <label className="dm-field">
                  <span>Role</span>
                  <input value={newRole} onChange={(e) => setNewRole(e.target.value)} placeholder="Founder" />
                </label>
                <label className="dm-field">
                  <span>Company</span>
                  <input value={newCompany} onChange={(e) => setNewCompany(e.target.value)} placeholder="Acme Labs" />
                </label>
              </div>
            </>
          ) : (
            <div className="dm-upload-dropzone">
              <FileSpreadsheet aria-hidden="true" />
              <strong>Drop your CSV file here, or click Import</strong>
              <span>Supports columns: handle, name, role, company, notes</span>
            </div>
          )}
          <div className="dm-modal-actions">
            <Button variant="outline" onClick={() => setAddModalOpen(false)}>Cancel</Button>
            <Button type="submit" icon={Check}>{addTab === 'single' ? 'Save lead' : 'Import sample CSV'}</Button>
          </div>
        </form>
      </Modal>

      {/* Lead Profile Drawer */}
      <Drawer
        open={Boolean(activeLead)}
        onClose={() => { setDetailId(null); setEditingLead(false) }}
        eyebrow="LEAD PROFILE"
        title={activeLead?.name ?? 'Lead profile'}
        description={activeLead ? `${activeLead.handle} · ${activeLead.location}` : undefined}
        footer={
          activeLead && (
            <>
              <Button variant="outline" icon={Layers3} onClick={() => openAssignModalForLead(activeLead)}>
                Assign campaign
              </Button>
              <Button
                icon={Send}
                onClick={() => {
                  const lead = activeLead
                  setQuickDmText(`Hi ${lead.name.split(' ')[0]}, loved seeing what you're building!`)
                  setDmModalLead(lead)
                }}
              >
                Send DM
              </Button>
            </>
          )
        }
      >
        {activeLead && (
          <div className="dm-inspect-stack">
            <div className="dm-inspect-hero">
              <Avatar
                initials={activeLead.initials}
                color={activeLead.color}
                src={activeLead.avatar}
                size="large"
                alt={activeLead.name}
              />
              <div>
                <h3>{activeLead.name}</h3>
                <p className="dm-inspect-handle">
                  {activeLead.handle} · <MapPin className="dm-inline-svg" aria-hidden="true" /> {activeLead.location}
                </p>
                {activeLead.bio && <p className="dm-inspect-bio">{activeLead.bio}</p>}
              </div>
            </div>

            <div className="dm-form-grid-2">
              <label className="dm-field">
                <span>Lead status</span>
                <select
                  value={activeLead.status}
                  onChange={(e) => updateStatus(activeLead.id, e.target.value as LeadStatus)}
                >
                  <option>New</option>
                  <option>Contacted</option>
                  <option>Interested</option>
                  <option>Not Interested</option>
                </select>
              </label>
              <label className="dm-field">
                <span>Opt-out status</span>
                <select
                  value={activeLead.optedOut ? 'opted_out' : 'active'}
                  onChange={(e) => {
                    const nextOptOut = e.target.value === 'opted_out'
                    patchLeadsMutation.mutate(
                      { ids: [activeLead.id], optedOut: nextOptOut },
                      {
                        onSuccess: () => onToast(nextOptOut ? 'Lead opted out' : 'Lead re-enabled'),
                        onError: (err) => onToast(err instanceof Error ? err.message : 'Update failed'),
                      },
                    )
                  }}
                >
                  <option value="active">Active</option>
                  <option value="opted_out">Opted out</option>
                </select>
              </label>
            </div>

            <div className="dm-inspect-metrics">
              <div>
                <span>Followers</span>
                <strong>{activeLead.followers}</strong>
              </div>
              <div>
                <span>Source</span>
                <strong>{activeLead.source}</strong>
              </div>
              <div>
                <span>DM reachability</span>
                <strong>{activeLead.canDm === true ? 'Open' : activeLead.canDm === false ? 'Closed' : 'Unknown'}</strong>
              </div>
              <div>
                <span>Last active</span>
                <strong>{activeLead.lastActivity}</strong>
              </div>
              <div style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <div style={{ display: 'grid', gap: 3 }}>
                  <span>Campaign</span>
                  <strong>{resolveCampaignName(activeLead)}</strong>
                </div>
                <Button variant="outline" icon={Layers3} onClick={() => openAssignModalForLead(activeLead)}>
                  {resolveCampaignName(activeLead) === 'Unassigned' ? 'Assign' : 'Change'}
                </Button>
              </div>
            </div>

            <div className="dm-inspect-section">
              <strong>Workspace notes</strong>
              <form onSubmit={addNoteToLead} className="dm-note-form" style={{ marginTop: 8 }}>
                <input
                  value={noteInput}
                  onChange={(e) => setNoteInput(e.target.value)}
                  placeholder="Add a note..."
                />
                <Button type="submit" variant="secondary" icon={Plus} disabled={!noteInput.trim() || addNoteMutation.isPending}>
                  {addNoteMutation.isPending ? 'Adding…' : 'Add'}
                </Button>
              </form>
              <div className="dm-notes-stack">
                {activeNotes.length === 0 ? (
                  <p style={{ fontSize: 13, color: '#7d8494' }}>No notes yet.</p>
                ) : (
                  activeNotes.map((note) => (
                    <div key={note.id} className="dm-note-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
                      <div>
                        <p>{note.body}</p>
                        <span>Added by {note.authorName}</span>
                      </div>
                      <button
                        type="button"
                        className="dm-icon-action"
                        aria-label="Delete note"
                        onClick={() => deleteNoteMutation.mutate({ leadId: activeLead.id, noteId: note.id })}
                      >
                        <Trash2 aria-hidden="true" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </Drawer>

      {/* Edit Lead Modal */}
      <Modal
        open={Boolean(editModalLead)}
        onClose={() => setEditModalLead(null)}
        icon={Pencil}
        eyebrow="EDIT PROSPECT"
        title={editModalLead ? `Edit ${editModalLead.name}` : 'Edit lead'}
        description="Update contact details and qualification status."
      >
        {editModalLead && (
          <form
            onSubmit={(event) => {
              event.preventDefault()
              patchLeadsMutation.mutate(
                { ids: [editModalLead.id], status: toApiLeadStatus(editStatus) },
                {
                  onSuccess: () => {
                    onToast(`Updated ${editModalLead.name} status to ${editStatus}`)
                    setEditModalLead(null)
                  },
                  onError: (err) => onToast(err instanceof Error ? err.message : 'Failed to update lead'),
                },
              )
            }}
          >
            <label className="dm-field">
              <span>Full name</span>
              <input value={editName} onChange={(e) => setEditName(e.target.value)} required autoFocus />
            </label>
            <div className="dm-form-grid-2">
              <label className="dm-field">
                <span>Role</span>
                <input value={editRole} onChange={(e) => setEditRole(e.target.value)} />
              </label>
              <label className="dm-field">
                <span>Company</span>
                <input value={editCompany} onChange={(e) => setEditCompany(e.target.value)} />
              </label>
            </div>
            <label className="dm-field">
              <span>Status</span>
              <select value={editStatus} onChange={(e) => setEditStatus(e.target.value as LeadStatus)}>
                <option>New</option>
                <option>Contacted</option>
                <option>Interested</option>
                <option>Not Interested</option>
              </select>
            </label>
            <label className="dm-field">
              <span>Bio / notes</span>
              <textarea value={editBio} onChange={(e) => setEditBio(e.target.value)} />
            </label>
            <div className="dm-modal-actions">
              <Button variant="outline" onClick={() => setEditModalLead(null)}>Cancel</Button>
              <Button type="submit" icon={Check}>Save changes</Button>
            </div>
          </form>
        )}
      </Modal>

      {/* Delete Lead Confirmation Modal */}
      <ConfirmModal
        open={Boolean(deleteModalLead)}
        onClose={() => setDeleteModalLead(null)}
        title={deleteModalLead ? `Delete ${deleteModalLead.name}?` : 'Delete lead'}
        eyebrow="DELETE LEAD"
        description={
          deleteModalLead
            ? `This will permanently remove ${deleteModalLead.name} (${deleteModalLead.handle}) from your Lead manager.`
            : undefined
        }
        confirmLabel="Delete lead"
        onConfirm={() => {
          if (!deleteModalLead) return
          const removed = deleteModalLead
          deleteLeadMutation.mutate(removed.id, {
            onSuccess: () => {
              setRowSelection((current) => {
                const next = { ...current }
                delete next[removed.id]
                return next
              })
              if (detailId === removed.id) setDetailId(null)
              onToast(`${removed.name} deleted from Lead manager`)
            },
            onError: () => onToast('Something went wrong while deleting the lead. Please try again.', 'error'),
          })
          setDeleteModalLead(null)
        }}
      />

      <AssignModal
        open={assignModalOpen}
        onClose={() => {
          setAssignModalOpen(false)
          setAssignTargetLead(null)
        }}
        leadName={assignTargetLead?.name}
        senderHandle={liveAccount ? `@${liveAccount.screenName}` : senderProfile.handle}
        campaignsList={availableCampaigns}
        targetCampaign={targetCampaign}
        setTargetCampaign={setTargetCampaign}
        onConfirm={handleAssignCampaign}
      />

      <QuickDmModal
        lead={dmModalLead}
        senderHandle={liveAccount ? `@${liveAccount.screenName}` : senderProfile.handle}
        text={quickDmText}
        setText={setQuickDmText}
        onClose={() => setDmModalLead(null)}
        onSend={() => {
          if (!dmModalLead) return
          if (!liveAccount) {
            onToast('Connect an outreach account first to send DMs')
            return
          }
          sendDmMutation.mutate(
            { accountId: liveAccount.id, screenName: dmModalLead.handle, text: quickDmText },
            {
              onSuccess: () => {
                updateStatus(dmModalLead.id, 'Contacted')
                setDmModalLead(null)
                onToast(`Queued DM to ${dmModalLead.handle} via @${liveAccount.screenName}`)
              },
              onError: (err) => onToast(err instanceof Error ? err.message : 'Failed to queue DM'),
            },
          )
        }}
      />
    </div>
  )
}

function AssignModal({
  open,
  onClose,
  leadName,
  senderHandle,
  campaignsList,
  targetCampaign,
  setTargetCampaign,
  onConfirm,
}: {
  open: boolean
  onClose: () => void
  leadName?: string
  senderHandle: string
  campaignsList: CampaignItem[]
  targetCampaign: string
  setTargetCampaign: (v: string) => void
  onConfirm: () => void
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={Layers3}
      eyebrow="CAMPAIGN ENROLLMENT"
      title={leadName ? `Add ${leadName} to campaign` : 'Assign to campaign'}
      description={`Messages will be paced automatically from ${senderHandle}.`}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button icon={Check} onClick={onConfirm}>{leadName ? 'Add to campaign' : 'Enroll leads'}</Button>
        </>
      }
    >
      <label className="dm-field">
        <span>Select destination campaign</span>
        <select value={targetCampaign} onChange={(e) => setTargetCampaign(e.target.value)}>
          <option value="Unassigned">Unassigned (No campaign)</option>
          {campaignsList.map((c) => (
            <option key={c.id} value={c.name}>{c.name} ({c.status})</option>
          ))}
        </select>
      </label>
    </Modal>
  )
}

function QuickDmModal({
  lead,
  senderHandle,
  text,
  setText,
  onClose,
  onSend,
}: {
  lead: LeadItem | null
  senderHandle: string
  text: string
  setText: (v: string) => void
  onClose: () => void
  onSend: () => void
}) {
  return (
    <Modal
      open={Boolean(lead)}
      onClose={onClose}
      icon={Send}
      eyebrow={`SEND VIA ${senderHandle.toUpperCase()}`}
      title={lead ? `Message ${lead.name}` : 'Send DM'}
      description="Queued immediately inside your active sending window."
      footer={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button icon={Send} disabled={!text.trim()} onClick={onSend}>Queue message</Button>
        </>
      }
    >
      <label className="dm-field">
        <span>Direct message</span>
        <textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} />
      </label>
    </Modal>
  )
}
