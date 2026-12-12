'use client'

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Clock3,
  GripVertical,
  Lock,
  Maximize2,
  MessageCircle,
  MessageSquare,
  Pencil,
  Plus,
  Save,
  Sparkles,
  Tag,
  Unlock,
  UserCheck,
  UserPlus,
  Workflow,
  X,
  Zap,
} from 'lucide-react'
import {
  senderProfile,
  type NavigationContext,
  type PageId,
} from '../mock-data'
import { usePrimarySender } from '@/lib/use-xeno-queries'
import {
  Avatar,
  Button,
  Modal,
} from '../ui'

type ActionCategory = 'X DM' | 'X Actions' | 'CRM & Logic'
type NodeHeaderTone = 'blue' | 'emerald' | 'violet' | 'amber'
type OutcomeTone = 'emerald' | 'blue' | 'rose' | 'amber' | 'violet'

interface FlowOutcome {
  id: string
  label: string
  tone: OutcomeTone
  targetNodeId: string | null
}

interface WorkflowNode {
  id: string
  category: ActionCategory
  title: string
  subtitle: string
  waitLabel: string
  headerTone: NodeHeaderTone
  x: number
  y: number
  template?: string
  crmStatus?: 'Interested' | 'Contacted' | 'Not Interested'
  outcomes: FlowOutcome[]
}

interface ActionTemplate {
  key: string
  category: ActionCategory
  title: string
  subtitle: string
  waitLabel: string
  headerTone: NodeHeaderTone
  template?: string
  crmStatus?: 'Interested' | 'Contacted' | 'Not Interested'
  outcomes: Omit<FlowOutcome, 'targetNodeId'>[]
}

const OUTCOME_STROKE: Record<OutcomeTone, string> = {
  rose: '#e11d48',
  amber: '#d97706',
  blue: '#2563eb',
  emerald: '#10b981',
  violet: '#7c3aed',
}

const ACTION_CATALOG: ActionTemplate[] = [
  // X DM tab
  {
    key: 'initial-dm',
    category: 'X DM',
    title: 'Initial X DM',
    subtitle: 'First outreach DM to lead',
    waitLabel: 'Wait: Immediately',
    headerTone: 'blue',
    template:
      'Hey {{first_name}}, saw what you’re building at {{company}} — curious how you handle {{topic}}?',
    outcomes: [
      { id: 'ignored', label: 'Ignored', tone: 'rose' },
      { id: 'seen-no-reply', label: 'Seen, No Reply', tone: 'amber' },
      { id: 'replied', label: 'Replied', tone: 'blue' },
    ],
  },
  {
    key: 'followup-dm',
    category: 'X DM',
    title: 'Follow-up X DM',
    subtitle: 'Gentle reply nudge',
    waitLabel: 'Wait: 3 Days',
    headerTone: 'blue',
    template:
      'Hey {{first_name}}, floating this back up — happy to share a quick 60-sec walkthrough for {{company}}.',
    outcomes: [
      { id: 'no-response', label: 'No Response', tone: 'rose' },
      { id: 'replied', label: 'Replied', tone: 'blue' },
    ],
  },
  {
    key: 'resource-dm',
    category: 'X DM',
    title: 'Value Resource DM',
    subtitle: 'Share case study or guide',
    waitLabel: 'Wait: 2 Days',
    headerTone: 'blue',
    template:
      'Thought this short teardown on {{topic}} might be useful for the team at {{company}}, {{first_name}}.',
    outcomes: [
      { id: 'opened', label: 'Opened', tone: 'emerald' },
      { id: 'replied', label: 'Replied', tone: 'blue' },
      { id: 'no-response', label: 'No Response', tone: 'rose' },
    ],
  },
  {
    key: 'breakup-dm',
    category: 'X DM',
    title: 'Final Breakup DM',
    subtitle: 'Polite sequence close',
    waitLabel: 'Wait: 5 Days',
    headerTone: 'amber',
    template:
      'Closing the loop here {{first_name}} — wishing you & {{company}} an awesome week ahead!',
    outcomes: [
      { id: 'replied', label: 'Replied', tone: 'blue' },
      { id: 'no-response', label: 'No Response', tone: 'rose' },
    ],
  },
  // X Actions tab
  {
    key: 'follow-on-x',
    category: 'X Actions',
    title: 'Follow on X',
    subtitle: 'Warm up profile before DM',
    waitLabel: 'Wait: 1 Day',
    headerTone: 'emerald',
    outcomes: [
      { id: 'no-reply', label: 'No Follow-back', tone: 'rose' },
      { id: 'followed-back', label: 'Followed Back', tone: 'emerald' },
    ],
  },
  {
    key: 'check-dm-open',
    category: 'X Actions',
    title: 'Check DM Reachability',
    subtitle: 'Verify open DMs on X',
    waitLabel: 'Wait: Immediately',
    headerTone: 'emerald',
    outcomes: [
      { id: 'dm-open', label: 'DM Open', tone: 'emerald' },
      { id: 'dm-closed', label: 'DM Closed', tone: 'rose' },
    ],
  },
  {
    key: 'pace-delay',
    category: 'X Actions',
    title: 'Human Wait Window',
    subtitle: 'Respect active send hours',
    waitLabel: 'Wait: 2 Days',
    headerTone: 'amber',
    outcomes: [
      { id: 'ready', label: 'Window Open', tone: 'blue' },
      { id: 'replied', label: 'Replied Early', tone: 'emerald' },
    ],
  },
  // CRM & Logic tab
  {
    key: 'mark-interested',
    category: 'CRM & Logic',
    title: 'Mark Interested',
    subtitle: 'Route lead to Inbox & CRM',
    waitLabel: 'Wait: Instant',
    headerTone: 'violet',
    crmStatus: 'Interested',
    outcomes: [
      { id: 'inbox', label: 'Open in Inbox', tone: 'emerald' },
      { id: 'paused', label: 'Sequence Paused', tone: 'violet' },
    ],
  },
  {
    key: 'mark-contacted',
    category: 'CRM & Logic',
    title: 'Update CRM Status',
    subtitle: 'Sync stage in Lead manager',
    waitLabel: 'Wait: Instant',
    headerTone: 'violet',
    crmStatus: 'Contacted',
    outcomes: [
      { id: 'synced', label: 'Synced', tone: 'emerald' },
      { id: 'opted-out', label: 'Opted Out', tone: 'rose' },
    ],
  },
]

interface WorkflowPreset {
  id: string
  name: string
  startTargetId: string | null
  nodes: WorkflowNode[]
}

const PRESETS: WorkflowPreset[] = [
  {
    id: 'saas-approach',
    name: 'SaaS Founder Flow',
    startTargetId: 'n-init',
    nodes: [
      {
        id: 'n-init',
        category: 'X DM',
        title: 'Initial X DM',
        subtitle: 'First personalized DM to lead',
        waitLabel: 'Wait: Immediately',
        headerTone: 'blue',
        x: 340,
        y: 92,
        template:
          'Hey {{first_name}}, saw what you’re building at {{company}} — curious how you handle {{topic}}?',
        outcomes: [
          { id: 'o-ignored', label: 'Ignored', tone: 'rose', targetNodeId: 'n-follow' },
          { id: 'o-seen', label: 'Seen, No Reply', tone: 'amber', targetNodeId: 'n-followup' },
          { id: 'o-replied', label: 'Replied', tone: 'blue', targetNodeId: 'n-interested' },
        ],
      },
      {
        id: 'n-follow',
        category: 'X Actions',
        title: 'Follow on X',
        subtitle: 'Warm up notifications before retry',
        waitLabel: 'Wait: 1 Day',
        headerTone: 'emerald',
        x: 84,
        y: 300,
        outcomes: [
          { id: 'o-nofollow', label: 'No Reply', tone: 'rose', targetNodeId: 'n-breakup' },
          { id: 'o-back', label: 'Followed Back', tone: 'emerald', targetNodeId: 'n-interested' },
        ],
      },
      {
        id: 'n-followup',
        category: 'X DM',
        title: 'Follow-up X DM',
        subtitle: 'Share concise walkthrough note',
        waitLabel: 'Wait: 3 Days',
        headerTone: 'blue',
        x: 590,
        y: 300,
        template:
          'Hey {{first_name}}, floating this back up — happy to share a quick 60-sec walkthrough for {{company}}.',
        outcomes: [
          { id: 'o-noresp', label: 'No Response', tone: 'rose', targetNodeId: 'n-breakup' },
          { id: 'o-replied2', label: 'Replied', tone: 'blue', targetNodeId: 'n-interested' },
        ],
      },
      {
        id: 'n-interested',
        category: 'CRM & Logic',
        title: 'Mark Interested',
        subtitle: 'Pause flow & surface in Inbox',
        waitLabel: 'Wait: Instant',
        headerTone: 'violet',
        crmStatus: 'Interested',
        x: 340,
        y: 515,
        outcomes: [
          { id: 'o-inbox', label: 'Human Inbox', tone: 'emerald', targetNodeId: null },
          { id: 'o-synced', label: 'CRM Synced', tone: 'violet', targetNodeId: null },
        ],
      },
      {
        id: 'n-breakup',
        category: 'X DM',
        title: 'Final Breakup DM',
        subtitle: 'Polite close-the-loop message',
        waitLabel: 'Wait: 5 Days',
        headerTone: 'amber',
        x: 84,
        y: 540,
        template:
          'Closing the loop here {{first_name}} — wishing you & {{company}} a great week ahead!',
        outcomes: [
          { id: 'o-replied3', label: 'Replied', tone: 'blue', targetNodeId: 'n-interested' },
          { id: 'o-done', label: 'No Response', tone: 'rose', targetNodeId: null },
        ],
      },
    ],
  },
  {
    id: 'warm-follow',
    name: 'Follow-First Warmup',
    startTargetId: 'w-follow',
    nodes: [
      {
        id: 'w-follow',
        category: 'X Actions',
        title: 'Follow on X',
        subtitle: 'Appear in notifications first',
        waitLabel: 'Wait: Immediately',
        headerTone: 'emerald',
        x: 340,
        y: 92,
        outcomes: [
          { id: 'o-back', label: 'Followed Back', tone: 'emerald', targetNodeId: 'w-dm1' },
          { id: 'o-wait', label: 'After 2 Days', tone: 'amber', targetNodeId: 'w-dm1' },
        ],
      },
      {
        id: 'w-dm1',
        category: 'X DM',
        title: 'Opening X DM',
        subtitle: 'Warm intro after follow',
        waitLabel: 'Wait: 1 Day',
        headerTone: 'blue',
        x: 340,
        y: 295,
        template: 'Thanks for connecting {{first_name}}! Loving what you’re shipping at {{company}}.',
        outcomes: [
          { id: 'o-replied', label: 'Replied', tone: 'blue', targetNodeId: 'w-crm' },
          { id: 'o-no', label: 'No Reply', tone: 'rose', targetNodeId: null },
        ],
      },
      {
        id: 'w-crm',
        category: 'CRM & Logic',
        title: 'Mark Interested',
        subtitle: 'Move to Interested in CRM',
        waitLabel: 'Wait: Instant',
        headerTone: 'violet',
        crmStatus: 'Interested',
        x: 340,
        y: 495,
        outcomes: [{ id: 'o-inbox', label: 'Open in Inbox', tone: 'emerald', targetNodeId: null }],
      },
    ],
  },
]

const NODE_WIDTH = 248
const START_POS = { x: 423, y: 24, width: 82, height: 34 }

function iconForCategory(category: ActionCategory) {
  if (category === 'X DM') return MessageSquare
  if (category === 'X Actions') return UserPlus
  return Tag
}

export function FollowupsPage({
  onToast,
}: {
  onToast: (message: string) => void
  onNavigate?: (page: PageId, context?: NavigationContext) => void
}) {
  const { account: liveAccount } = usePrimarySender()
  const senderHandle = liveAccount ? `@${liveAccount.screenName}` : senderProfile.handle
  const senderName = liveAccount?.displayName || liveAccount?.screenName || senderProfile.name

  const [presetId, setPresetId] = useState(PRESETS[0]!.id)
  const [nodes, setNodes] = useState<WorkflowNode[]>(() => structuredClone(PRESETS[0]!.nodes))
  const [startTargetId, setStartTargetId] = useState<string | null>(PRESETS[0]!.startTargetId)

  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [activeCategory, setActiveCategory] = useState<ActionCategory>('X DM')
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null)
  const [connectingFrom, setConnectingFrom] = useState<{ nodeId: string; outcomeId: string; label: string } | null>(null)

  const [zoom, setZoom] = useState(1)
  const [locked, setLocked] = useState(false)

  const canvasRef = useRef<HTMLDivElement>(null)
  const nodeRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const [nodeHeights, setNodeHeights] = useState<Record<string, number>>({})

  useLayoutEffect(() => {
    const measured: Record<string, number> = {}
    for (const n of nodes) {
      const el = nodeRefs.current[n.id]
      if (el) measured[n.id] = el.offsetHeight
    }
    setNodeHeights((prev) => {
      const same =
        Object.keys(measured).length === Object.keys(prev).length &&
        Object.keys(measured).every((k) => prev[k] === measured[k])
      return same ? prev : measured
    })
  }, [nodes, zoom])

  const loadPreset = (id: string) => {
    const found = PRESETS.find((p) => p.id === id)
    if (!found) return
    setPresetId(id)
    setNodes(structuredClone(found.nodes))
    setStartTargetId(found.startTargetId)
    setSelectedNodeId(null)
    setEditingNodeId(null)
    setConnectingFrom(null)
    onToast(`Loaded “${found.name}” workflow`)
  }

  const spawnAction = useCallback(
    (tpl: ActionTemplate, coords?: { x: number; y: number }) => {
      const id = `node-${tpl.key}-${Date.now()}`
      const offset = (nodes.length % 5) * 28
      const newNode: WorkflowNode = {
        id,
        category: tpl.category,
        title: tpl.title,
        subtitle: tpl.subtitle,
        waitLabel: tpl.waitLabel,
        headerTone: tpl.headerTone,
        x: Math.max(24, Math.min(820, coords ? coords.x - NODE_WIDTH / 2 : 340 + offset)),
        y: Math.max(76, Math.min(680, coords ? coords.y - 40 : 180 + offset)),
        ...(tpl.template !== undefined ? { template: tpl.template } : {}),
        ...(tpl.crmStatus !== undefined ? { crmStatus: tpl.crmStatus } : {}),
        outcomes: tpl.outcomes.map((o) => ({
          ...o,
          id: `${o.id}-${Date.now()}`,
          targetNodeId: null,
        })),
      }
      setNodes((prev) => {
        if (!startTargetId && prev.length === 0) {
          setStartTargetId(id)
        }
        return [...prev, newNode]
      })
      setSelectedNodeId(id)
      onToast(`Added “${tpl.title}” to canvas`)
    },
    [nodes.length, onToast, startTargetId],
  )

  const handleDeleteNode = (nodeId: string) => {
    setNodes((prev) =>
      prev
        .filter((n) => n.id !== nodeId)
        .map((n) => ({
          ...n,
          outcomes: n.outcomes.map((o) =>
            o.targetNodeId === nodeId ? { ...o, targetNodeId: null } : o,
          ),
        })),
    )
    if (startTargetId === nodeId) setStartTargetId(null)
    if (selectedNodeId === nodeId) setSelectedNodeId(null)
    if (editingNodeId === nodeId) setEditingNodeId(null)
    onToast('Node removed from workflow')
  }

  const startNodeDrag = (nodeId: string, event: React.PointerEvent<HTMLDivElement>) => {
    if (locked) return
    if ((event.target as HTMLElement).closest('button')) return
    event.preventDefault()
    const targetNode = nodes.find((n) => n.id === nodeId)
    if (!targetNode) return

    const originX = event.clientX
    const originY = event.clientY
    const startX = targetNode.x
    const startY = targetNode.y

    const onMove = (moveEvent: PointerEvent) => {
      const dx = (moveEvent.clientX - originX) / zoom
      const dy = (moveEvent.clientY - originY) / zoom
      setNodes((prev) =>
        prev.map((n) =>
          n.id === nodeId
            ? {
                ...n,
                x: Math.max(16, Math.min(850, Math.round(startX + dx))),
                y: Math.max(70, Math.min(700, Math.round(startY + dy))),
              }
            : n,
        ),
      )
    }

    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const edges = useMemo(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]))
    const list: Array<{
      id: string
      path: string
      label?: string
      labelX: number
      labelY: number
      color: string
    }> = []

    if (startTargetId) {
      const target = byId.get(startTargetId)
      if (target) {
        const x1 = START_POS.x + START_POS.width / 2
        const y1 = START_POS.y + START_POS.height
        const x2 = target.x + NODE_WIDTH / 2
        const y2 = target.y
        const midY = y1 + (y2 - y1) * 0.5
        list.push({
          id: 'edge-start',
          path: `M ${x1} ${y1} L ${x1} ${midY} L ${x2} ${midY} L ${x2} ${y2}`,
          labelX: (x1 + x2) / 2,
          labelY: midY,
          color: '#3b82f6',
        })
      }
    }

    for (const source of nodes) {
      const h = nodeHeights[source.id] ?? 116
      const total = Math.max(1, source.outcomes.length)
      source.outcomes.forEach((outcome, idx) => {
        if (!outcome.targetNodeId) return
        const target = byId.get(outcome.targetNodeId)
        if (!target) return

        const x1 = source.x + ((idx + 1) / (total + 1)) * NODE_WIDTH
        const y1 = source.y + h
        const x2 = target.x + NODE_WIDTH / 2
        const y2 = target.y

        let path: string
        let labelX: number
        let labelY: number

        if (y2 > y1 + 20) {
          const stagger = (idx - (total - 1) / 2) * 10
          const midY = y1 + (y2 - y1) * 0.5 + stagger
          path = `M ${x1} ${y1} L ${x1} ${midY} L ${x2} ${midY} L ${x2} ${y2}`
          labelX = Math.abs(x2 - x1) > 44 ? (x1 + x2) / 2 : x1
          labelY = midY
        } else {
          const laneOffset = x2 >= x1 ? 150 : -150
          const sideX = (x2 >= x1 ? Math.max(x1, x2) : Math.min(x1, x2)) + laneOffset
          path = `M ${x1} ${y1} L ${x1} ${y1 + 18} L ${sideX} ${y1 + 18} L ${sideX} ${y2 - 20} L ${x2} ${y2 - 20} L ${x2} ${y2}`
          labelX = sideX
          labelY = (y1 + y2) / 2
        }

        list.push({
          id: `${source.id}-${outcome.id}`,
          path,
          label: outcome.label,
          labelX,
          labelY,
          color: OUTCOME_STROKE[outcome.tone],
        })
      })
    }

    return list
  }, [nodeHeights, nodes, startTargetId])

  const editingNode = useMemo(
    () => nodes.find((n) => n.id === editingNodeId) ?? null,
    [editingNodeId, nodes],
  )

  const filteredActions = useMemo(
    () => ACTION_CATALOG.filter((a) => a.category === activeCategory),
    [activeCategory],
  )

  return (
    <div className="dm-wf-shell">
      {/* Top Studio Bar */}
      <header className="dm-wf-topbar">
        <div className="dm-wf-topbar-left">
          <span className="dm-wf-brand">
            <Workflow aria-hidden="true" />
            Workflow Automation
          </span>
          <span className="dm-wf-divider" aria-hidden="true" />
          <label className="dm-wf-preset-wrap">
            <Zap aria-hidden="true" />
            <span className="sr-only">Select workflow preset</span>
            <select
              aria-label="Workflow preset"
              value={presetId}
              onChange={(e) => loadPreset(e.target.value)}
            >
              {PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <span className="dm-wf-pill dm-wf-pill--blue">
            <UserCheck size={11} aria-hidden="true" /> {senderHandle}
          </span>
        </div>

        <div className="dm-wf-topbar-right">
          <Button variant="ghost" onClick={() => loadPreset(presetId)}>
            Reset Flow
          </Button>
          <Button
            icon={Save}
            onClick={() =>
              onToast(`Saved “${PRESETS.find((p) => p.id === presetId)?.name ?? 'Workflow'}” (${nodes.length} nodes)`)
            }
          >
            Save Workflow
          </Button>
        </div>
      </header>

      {/* Main Studio Body */}
      <div className="dm-wf-body">
        {/* Left Action Palette */}
        <aside className={`dm-wf-sidebar ${sidebarOpen ? '' : 'is-collapsed'}`}>
          {sidebarOpen ? (
            <>
              <div className="dm-wf-sidebar-head">
                <strong>Available Actions</strong>
                <button
                  type="button"
                  className="dm-wf-collapse-btn"
                  aria-label="Collapse actions sidebar"
                  onClick={() => setSidebarOpen(false)}
                >
                  <ChevronLeft size={16} aria-hidden="true" />
                </button>
              </div>
              <div className="dm-wf-cat-tabs" role="tablist" aria-label="X action categories">
                {(['X DM', 'X Actions', 'CRM & Logic'] as const).map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    role="tab"
                    aria-selected={activeCategory === cat}
                    className={`dm-wf-cat-tab ${activeCategory === cat ? 'is-active' : ''}`}
                    onClick={() => setActiveCategory(cat)}
                  >
                    {cat}
                  </button>
                ))}
              </div>
              <div className="dm-wf-action-list">
                {filteredActions.map((tpl) => {
                  const Icon = iconForCategory(tpl.category)
                  return (
                    <div
                      key={tpl.key}
                      className="dm-wf-action-card"
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('application/x-xeno-node', tpl.key)
                        e.dataTransfer.effectAllowed = 'copy'
                      }}
                      onClick={() => spawnAction(tpl)}
                      title="Drag onto canvas or click to add"
                    >
                      <div className="dm-wf-action-card-top">
                        <span className={`dm-wf-action-icon dm-wf-action-icon--${tpl.headerTone}`}>
                          <Icon aria-hidden="true" />
                        </span>
                        <div className="dm-wf-action-copy">
                          <strong>{tpl.title}</strong>
                          <span>{tpl.subtitle}</span>
                        </div>
                        <GripVertical size={14} className="dm-wf-grip" aria-hidden="true" />
                      </div>
                      <div className="dm-wf-pill-row">
                        {tpl.outcomes.map((o) => (
                          <span key={o.id} className={`dm-wf-pill dm-wf-pill--${o.tone}`}>
                            {o.label}
                          </span>
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          ) : (
            <button
              type="button"
              className="dm-wf-collapse-btn"
              aria-label="Expand actions sidebar"
              onClick={() => setSidebarOpen(true)}
            >
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          )}
        </aside>

        {/* Center 2D Workflow Canvas */}
        <div
          ref={canvasRef}
          className="dm-wf-canvas-wrap"
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes('application/x-xeno-node')) {
              e.preventDefault()
              e.dataTransfer.dropEffect = 'copy'
            }
          }}
          onDrop={(e) => {
            const key = e.dataTransfer.getData('application/x-xeno-node')
            const tpl = ACTION_CATALOG.find((a) => a.key === key)
            if (!tpl || !canvasRef.current) return
            const rect = canvasRef.current.getBoundingClientRect()
            const x = (e.clientX - rect.left + canvasRef.current.scrollLeft) / zoom
            const y = (e.clientY - rect.top + canvasRef.current.scrollTop) / zoom
            spawnAction(tpl, { x, y })
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setSelectedNodeId(null)
              setConnectingFrom(null)
            }
          }}
        >
          {connectingFrom && (
            <div style={{ display: 'flex', justifyContent: 'center', position: 'sticky', top: 12, zIndex: 8 }}>
              <div className="dm-wf-connect-hint">
                <span>Click any node to connect outcome “{connectingFrom.label}”</span>
                <button type="button" onClick={() => setConnectingFrom(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          <div className="dm-wf-stage" style={{ transform: `scale(${zoom})` }}>
            {/* Dashed Stepped SVG Edges */}
            <svg className="dm-wf-svg" aria-hidden="true">
              <defs>
                {Object.entries(OUTCOME_STROKE).map(([tone, stroke]) => (
                  <marker
                    key={tone}
                    id={`arrow-${tone}`}
                    viewBox="0 0 10 10"
                    refX="7"
                    refY="5"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 1 L 8 5 L 0 9 z" fill={stroke} />
                  </marker>
                ))}
              </defs>
              {edges.map((edge) => {
                const toneKey =
                  Object.entries(OUTCOME_STROKE).find(([, val]) => val === edge.color)?.[0] ?? 'blue'
                return (
                  <path
                    key={edge.id}
                    d={edge.path}
                    fill="none"
                    stroke={edge.color}
                    strokeWidth={1.7}
                    strokeDasharray="4 3"
                    markerEnd={`url(#arrow-${toneKey})`}
                  />
                )
              })}
            </svg>

            {/* Edge Outcome Labels */}
            {edges.map(
              (edge) =>
                edge.label && (
                  <span
                    key={`lbl-${edge.id}`}
                    className="dm-wf-edge-label"
                    style={{
                      left: edge.labelX,
                      top: edge.labelY,
                      color: edge.color,
                    }}
                  >
                    {edge.label}
                  </span>
                ),
            )}

            {/* START Pill */}
            <div className="dm-wf-start-node" style={{ left: START_POS.x, top: START_POS.y }}>
              START
            </div>

            {/* Workflow Nodes */}
            {nodes.map((node) => {
              const Icon = iconForCategory(node.category)
              const isSelected = selectedNodeId === node.id
              const isTargetCandidate = Boolean(connectingFrom && connectingFrom.nodeId !== node.id)
              return (
                <div
                  key={node.id}
                  ref={(el) => {
                    nodeRefs.current[node.id] = el
                  }}
                  className={`dm-wf-node ${isSelected ? 'is-selected' : ''} ${isTargetCandidate ? 'is-connect-target' : ''}`}
                  style={{ left: node.x, top: node.y }}
                  onClick={(e) => {
                    e.stopPropagation()
                    if (connectingFrom) {
                      if (connectingFrom.nodeId !== node.id) {
                        setNodes((prev) =>
                          prev.map((n) =>
                            n.id === connectingFrom.nodeId
                              ? {
                                  ...n,
                                  outcomes: n.outcomes.map((o) =>
                                    o.id === connectingFrom.outcomeId
                                      ? { ...o, targetNodeId: node.id }
                                      : o,
                                  ),
                                }
                              : n,
                          ),
                        )
                        onToast(`Connected “${connectingFrom.label}” → ${node.title}`)
                      }
                      setConnectingFrom(null)
                      return
                    }
                    setSelectedNodeId(node.id)
                  }}
                  onDoubleClick={() => setEditingNodeId(node.id)}
                >
                  <div
                    className={`dm-wf-node-head dm-wf-node-head--${node.headerTone} ${locked ? 'is-locked' : ''}`}
                    onPointerDown={(e) => startNodeDrag(node.id, e)}
                  >
                    <div className="dm-wf-node-head-left">
                      <Icon aria-hidden="true" />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <span className="dm-wf-node-title">{node.title}</span>
                        <span className="dm-wf-node-wait">
                          <Clock3 aria-hidden="true" /> {node.waitLabel}
                        </span>
                      </div>
                    </div>
                    <div className="dm-wf-node-btns">
                      <button
                        type="button"
                        className="dm-wf-node-icon-btn"
                        aria-label={`Edit ${node.title}`}
                        title="Edit node & connections"
                        onClick={(e) => {
                          e.stopPropagation()
                          setEditingNodeId(node.id)
                        }}
                      >
                        <Pencil aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="dm-wf-node-icon-btn dm-wf-node-icon-btn--danger"
                        aria-label={`Delete ${node.title}`}
                        title="Remove node"
                        onClick={(e) => {
                          e.stopPropagation()
                          handleDeleteNode(node.id)
                        }}
                      >
                        <X aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  <div className="dm-wf-node-body">
                    <span className="dm-wf-node-outcomes-label">Outcomes (click to link)</span>
                    <div className="dm-wf-pill-row">
                      {node.outcomes.map((outcome) => {
                        const isLinking =
                          connectingFrom?.nodeId === node.id &&
                          connectingFrom?.outcomeId === outcome.id
                        return (
                          <button
                            key={outcome.id}
                            type="button"
                            className={`dm-wf-outcome-btn dm-wf-pill--${outcome.tone} ${isLinking ? 'is-linking' : ''}`}
                            title={
                              outcome.targetNodeId
                                ? 'Click to rewire this outcome to another node'
                                : 'Click then choose a target node'
                            }
                            onClick={(e) => {
                              e.stopPropagation()
                              if (isLinking) {
                                setConnectingFrom(null)
                              } else {
                                setConnectingFrom({
                                  nodeId: node.id,
                                  outcomeId: outcome.id,
                                  label: outcome.label,
                                })
                              }
                            }}
                          >
                            <MessageCircle size={10} aria-hidden="true" />
                            {outcome.label}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>

          {/* Bottom-Left Zoom / Fit / Lock Controls */}
          <div className="dm-wf-floating-controls" aria-label="Canvas controls">
            <button
              type="button"
              title="Zoom in"
              aria-label="Zoom in"
              onClick={() => setZoom((z) => Math.min(1.25, Number((z + 0.1).toFixed(2))))}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              title="Zoom out"
              aria-label="Zoom out"
              onClick={() => setZoom((z) => Math.max(0.7, Number((z - 0.1).toFixed(2))))}
            >
              <span style={{ fontSize: 15, fontWeight: 600, lineHeight: 1 }}>−</span>
            </button>
            <button
              type="button"
              title="Reset zoom"
              aria-label="Reset zoom"
              onClick={() => {
                setZoom(1)
                canvasRef.current?.scrollTo({ left: 0, top: 0, behavior: 'smooth' })
              }}
            >
              <Maximize2 size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={locked ? 'is-locked' : undefined}
              title={locked ? 'Unlock node dragging' : 'Lock node positions'}
              aria-label={locked ? 'Unlock node dragging' : 'Lock node positions'}
              onClick={() => setLocked((l) => !l)}
            >
              {locked ? <Lock size={13} aria-hidden="true" /> : <Unlock size={13} aria-hidden="true" />}
            </button>
          </div>
          <span className="dm-wf-watermark">Xeno Flow · {senderHandle}</span>
        </div>
      </div>

      {/* Node Editor Modal */}
      <Modal
        open={Boolean(editingNode)}
        onClose={() => setEditingNodeId(null)}
        icon={Sparkles}
        eyebrow={editingNode ? editingNode.category.toUpperCase() : 'NODE'}
        title={editingNode ? `Configure ${editingNode.title}` : 'Edit node'}
        description="Edit timing, message copy, and where each outcome routes."
        footer={
          <Button icon={Check} onClick={() => setEditingNodeId(null)}>
            Done
          </Button>
        }
      >
        {editingNode && (
          <div className="dm-modal-stack">
            <div className="dm-form-grid-2">
              <label className="dm-field">
                <span>Node title</span>
                <input
                  value={editingNode.title}
                  onChange={(e) =>
                    setNodes((prev) =>
                      prev.map((n) => (n.id === editingNode.id ? { ...n, title: e.target.value } : n)),
                    )
                  }
                />
              </label>
              <label className="dm-field">
                <span>Wait / timing</span>
                <select
                  value={editingNode.waitLabel}
                  onChange={(e) =>
                    setNodes((prev) =>
                      prev.map((n) =>
                        n.id === editingNode.id ? { ...n, waitLabel: e.target.value } : n,
                      ),
                    )
                  }
                >
                  <option value="Wait: Immediately">Wait: Immediately</option>
                  <option value="Wait: Instant">Wait: Instant</option>
                  <option value="Wait: 1 Day">Wait: 1 Day</option>
                  <option value="Wait: 2 Days">Wait: 2 Days</option>
                  <option value="Wait: 3 Days">Wait: 3 Days</option>
                  <option value="Wait: 5 Days">Wait: 5 Days</option>
                  <option value="Wait: 7 Days">Wait: 7 Days</option>
                </select>
              </label>
            </div>

            {editingNode.category === 'X DM' && (
              <>
                <label className="dm-field">
                  <span>X DM template</span>
                  <textarea
                    rows={4}
                    value={editingNode.template ?? ''}
                    onChange={(e) =>
                      setNodes((prev) =>
                        prev.map((n) =>
                          n.id === editingNode.id ? { ...n, template: e.target.value } : n,
                        ),
                      )
                    }
                  />
                </label>
                <div className="dm-variable-row">
                  {['{{first_name}}', '{{company}}', '{{topic}}'].map((token) => (
                    <button
                      key={token}
                      type="button"
                      onClick={() =>
                        setNodes((prev) =>
                          prev.map((n) =>
                            n.id === editingNode.id
                              ? { ...n, template: `${n.template ?? ''} ${token}`.trim() }
                              : n,
                          ),
                        )
                      }
                    >
                      {token}
                    </button>
                  ))}
                </div>
                <div className="dm-post-preview-card">
                  <div className="dm-table-person">
                    <Avatar
                      initials={senderName.slice(0, 2).toUpperCase()}
                      src={liveAccount ? undefined : senderProfile.avatar}
                    />
                    <span>
                      <strong>{senderName}</strong>
                      <span>{senderHandle} · Preview</span>
                    </span>
                  </div>
                  <div className="dm-message-bubble dm-message-bubble--outgoing" style={{ marginTop: 10 }}>
                    {(editingNode.template ?? '')
                      .replaceAll('{{first_name}}', 'Sarah')
                      .replaceAll('{{company}}', 'Layercraft')
                      .replaceAll('{{topic}}', 'founder outreach')}
                  </div>
                </div>
              </>
            )}

            <div className="dm-field">
              <span>Outcome connections</span>
              <div style={{ display: 'grid', gap: 8, marginTop: 4 }}>
                {editingNode.outcomes.map((outcome) => (
                  <div
                    key={outcome.id}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '130px 1fr',
                      alignItems: 'center',
                      gap: 10,
                    }}
                  >
                    <span className={`dm-wf-pill dm-wf-pill--${outcome.tone}`}>{outcome.label}</span>
                    <select
                      value={outcome.targetNodeId ?? ''}
                      onChange={(e) => {
                        const targetId = e.target.value || null
                        setNodes((prev) =>
                          prev.map((n) =>
                            n.id === editingNode.id
                              ? {
                                  ...n,
                                  outcomes: n.outcomes.map((o) =>
                                    o.id === outcome.id ? { ...o, targetNodeId: targetId } : o,
                                  ),
                                }
                              : n,
                          ),
                        )
                      }}
                    >
                      <option value="">End / No next step</option>
                      {nodes
                        .filter((other) => other.id !== editingNode.id)
                        .map((other) => (
                          <option key={other.id} value={other.id}>
                            → {other.title}
                          </option>
                        ))}
                    </select>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
