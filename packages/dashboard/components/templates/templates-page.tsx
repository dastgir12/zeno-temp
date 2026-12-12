'use client'

import { useEffect, useMemo, useState } from 'react'
import {
  ArrowRight,
  Check,
  Copy,
  Eye,
  FileText,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
} from 'lucide-react'

import {
  useXenoLeads,
  useXenoTemplates,
} from '@/lib/use-xeno-queries'
import {
  senderProfile,
  type NavigationContext,
  type PageId,
} from '../mock-data'
import {
  ActionMenu,
  Avatar,
  Badge,
  Button,
  EmptyState,
  Modal,
  PageHeading,
  Panel,
  SubpageHeader,
  TableSearch,
} from '../ui'

export function TemplatesPage({
  onToast,
  onNavigate,
  initialTemplateId,
  onClearInitialTemplate,
}: {
  onToast: (message: string) => void
  onNavigate: (page: PageId, context?: NavigationContext) => void
  initialTemplateId?: string
  onClearInitialTemplate?: () => void
}) {
  const { data: rows = [], updateTemplates: setRows } = useXenoTemplates()
  const { data: leads = [] } = useXenoLeads()
  const [category, setCategory] = useState('All templates')
  const [search, setSearch] = useState('')
  const [detailId, setDetailId] = useState<string | null>(initialTemplateId ?? null)
  const [sampleLeadId, setSampleLeadId] = useState(leads[0]?.id ?? 'lead-1')

  // Modals
  const [createOpen, setCreateOpen] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newCategory, setNewCategory] = useState('Introductions')
  const [newTone, setNewTone] = useState('Friendly')
  const [newText, setNewText] = useState('')

  useEffect(() => {
    if (initialTemplateId) {
      setDetailId(initialTemplateId)
      onClearInitialTemplate?.()
    }
  }, [initialTemplateId, onClearInitialTemplate])

  const categories = ['All templates', ...Array.from(new Set(rows.map((item) => item.category)))]
  const visible = useMemo(
    () =>
      rows.filter(
        (template) =>
          (category === 'All templates' || template.category === category) &&
          `${template.title} ${template.text} ${template.category}`.toLowerCase().includes(search.toLowerCase()),
      ),
    [rows, category, search],
  )

  const activeTemplate = rows.find((t) => t.id === detailId) ?? null
  const sampleLead = leads.find((l) => l.id === sampleLeadId) ?? leads[0]

  const createTemplate = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!newTitle.trim() || !newText.trim()) return
    setRows((current) => [
      {
        id: `tpl-${Date.now()}`,
        title: newTitle.trim(),
        category: newCategory,
        tone: newTone,
        uses: 0,
        text: newText.trim(),
      },
      ...current,
    ])
    setNewTitle('')
    setNewText('')
    setCreateOpen(false)
    onToast('Template saved to your Xeno library')
  }

  // Internal Page: Template Editor & Live Variable Preview
  if (activeTemplate) {
    const rendered = activeTemplate.text
      .replaceAll('{{first_name}}', sampleLead.name.split(' ')[0])
      .replaceAll('{{company}}', sampleLead.company)
      .replaceAll('{{recent_project}}', 'collaborative beta')
      .replaceAll('{{topic}}', 'customer outreach')
      .replaceAll('{{specific_feature}}', 'async canvas')
      .replaceAll('{{your_company}}', 'Layer Studio')
      .replaceAll('{{recent_post}}', 'onboarding thread')
      .replaceAll('{{value_prop}}', 'calm DM automation')
      .replaceAll('{{event_topic}}', 'founder-led sales')
      .replaceAll('{{event_name}}', 'SaaS Summit')

    return (
      <div className="dm-page-stack">
        <SubpageHeader
          parentLabel="Templates"
          currentLabel={activeTemplate.title}
          title={activeTemplate.title}
          subtitle={`${activeTemplate.category} · ${activeTemplate.tone} tone · Used ${activeTemplate.uses} times`}
          badge={<Badge tone="violet">{activeTemplate.category}</Badge>}
          onBack={() => setDetailId(null)}
          actions={
            <>
              <Button
                variant="outline"
                icon={Copy}
                onClick={() => {
                  void navigator.clipboard?.writeText(activeTemplate.text)
                  onToast('Template copied to clipboard')
                }}
              >
                Copy raw
              </Button>
              <Button
                icon={Check}
                onClick={() => {
                  setDetailId(null)
                  onToast('Template changes saved')
                }}
              >
                Save template
              </Button>
            </>
          }
        />

        <div className="dm-overview-grid">
          <Panel title="Edit template" description="Use double-brace tokens to personalize automatically">
            <div className="dm-modal-stack">
              <label className="dm-field">
                <span>Template title</span>
                <input
                  value={activeTemplate.title}
                  onChange={(e) =>
                    setRows((prev) => prev.map((t) => (t.id === activeTemplate.id ? { ...t, title: e.target.value } : t)))
                  }
                />
              </label>
              <div className="dm-form-grid-2">
                <label className="dm-field">
                  <span>Category</span>
                  <input
                    value={activeTemplate.category}
                    onChange={(e) =>
                      setRows((prev) => prev.map((t) => (t.id === activeTemplate.id ? { ...t, category: e.target.value } : t)))
                    }
                  />
                </label>
                <label className="dm-field">
                  <span>Tone</span>
                  <select
                    value={activeTemplate.tone}
                    onChange={(e) =>
                      setRows((prev) => prev.map((t) => (t.id === activeTemplate.id ? { ...t, tone: e.target.value } : t)))
                    }
                  >
                    <option>Friendly</option>
                    <option>Curious</option>
                    <option>Casual</option>
                    <option>Professional</option>
                  </select>
                </label>
              </div>
              <label className="dm-field">
                <span>Body</span>
                <textarea
                  rows={6}
                  value={activeTemplate.text}
                  onChange={(e) =>
                    setRows((prev) => prev.map((t) => (t.id === activeTemplate.id ? { ...t, text: e.target.value } : t)))
                  }
                />
              </label>
              <div className="dm-variable-row">
                {['{{first_name}}', '{{company}}', '{{recent_post}}', '{{topic}}'].map((v) => (
                  <button
                    key={v}
                    type="button"
                    onClick={() =>
                      setRows((prev) => prev.map((t) => (t.id === activeTemplate.id ? { ...t, text: `${t.text} ${v}` } : t)))
                    }
                  >
                    {v}
                  </button>
                ))}
              </div>
            </div>
          </Panel>

          <Panel title="Live variable preview" description="Test how this template renders for real workspace leads">
            <label className="dm-field" style={{ marginBottom: 12 }}>
              <span>Preview with lead</span>
              <select value={sampleLeadId} onChange={(e) => setSampleLeadId(e.target.value)}>
                {leads.slice(0, 5).map((l) => (
                  <option key={l.id} value={l.id}>{l.name} ({l.company})</option>
                ))}
              </select>
            </label>
            <div className="dm-post-preview-card">
              <div className="dm-table-person">
                <Avatar initials={sampleLead.initials} color={sampleLead.color} src={sampleLead.avatar} />
                <span><strong>To: {sampleLead.name}</strong><span>{sampleLead.handle} · From {senderProfile.handle}</span></span>
              </div>
              <div className="dm-message-bubble dm-message-bubble--outgoing" style={{ marginTop: 12 }}>
                {rendered}
              </div>
            </div>
          </Panel>
        </div>
      </div>
    )
  }

  return (
    <div className="dm-page-stack">
      <PageHeading
        title="Message templates"
        description="Click any template card to open the live variable preview and editor."
        actions={<Button icon={Plus} onClick={() => setCreateOpen(true)}>Create template</Button>}
      />

      <div className="dm-template-summary">
        <div>
          <span className="dm-template-summary-icon"><FileText aria-hidden="true" /></span>
          <div><strong>{rows.length} templates</strong><span>Made to help you sound like yourself</span></div>
        </div>
        <Button variant="outline" icon={Sparkles} onClick={() => onNavigate('writer')}>Write with AI</Button>
      </div>

      <div className="dm-template-workspace">
        <aside className="dm-template-sidebar">
          <span className="dm-sidebar-title">CATEGORIES</span>
          {categories.map((item) => (
            <button className={category === item ? 'is-selected' : ''} key={item} onClick={() => setCategory(item)}>
              <FileText aria-hidden="true" />
              {item}
              <span>{item === 'All templates' ? rows.length : rows.filter((template) => template.category === item).length}</span>
            </button>
          ))}
          <div className="dm-template-sidebar-note">
            <Sparkles aria-hidden="true" />
            <strong>Make it yours</strong>
            <p>Templates are a starting point, not a rigid script. Personalize before sending.</p>
          </div>
        </aside>

        <div className="dm-template-library">
          <div className="dm-template-toolbar">
            <div><h2>{category}</h2><p>{visible.length} templates ready to customize</p></div>
            <TableSearch value={search} onChange={setSearch} placeholder="Search templates..." />
          </div>
          <div className="dm-template-grid">
            {visible.map((template) => (
              <article className="dm-template-card" key={template.id}>
                <div className="dm-template-card-top">
                  <span className="dm-template-icon"><FileText aria-hidden="true" /></span>
                  <ActionMenu
                    label={`Options for ${template.title}`}
                    items={[
                      {
                        label: 'View & preview',
                        icon: Eye,
                        onClick: () => setDetailId(template.id),
                      },
                      {
                        label: 'Edit template',
                        icon: Pencil,
                        onClick: () => setDetailId(template.id),
                      },
                      {
                        label: 'Duplicate template',
                        icon: Copy,
                        onClick: () => {
                          setRows((prev) => [
                            { ...template, id: `tpl-${Date.now()}`, title: `${template.title} (Copy)`, uses: 0 },
                            ...prev,
                          ])
                          onToast('Template duplicated')
                        },
                      },
                      {
                        label: 'Delete template',
                        icon: Trash2,
                        tone: 'danger',
                        onClick: () => {
                          setRows((prev) => prev.filter((t) => t.id !== template.id))
                          onToast('Template deleted')
                        },
                      },
                    ]}
                  />
                </div>
                <button type="button" className="dm-template-title-btn" onClick={() => setDetailId(template.id)}>
                  <div className="dm-template-title-row">
                    <h3>{template.title}</h3>
                    <Badge tone="neutral">{template.category}</Badge>
                  </div>
                </button>
                <p className="dm-template-preview">{template.text}</p>
                <div className="dm-template-variables">
                  {Array.from(template.text.matchAll(/\{\{[^}]+\}\}/g))
                    .slice(0, 3)
                    .map((match) => (
                      <code key={match[0]}>{match[0]}</code>
                    ))}
                </div>
                <div className="dm-template-card-bottom">
                  <span>{template.uses} uses · {template.tone}</span>
                  <Button variant="outline" icon={ArrowRight} onClick={() => setDetailId(template.id)}>
                    Preview &amp; edit
                  </Button>
                </div>
              </article>
            ))}
          </div>
          {visible.length === 0 && (
            <EmptyState
              title="No templates found"
              description="Try another search or category."
              action={<Button variant="outline" onClick={() => { setSearch(''); setCategory('All templates') }}>Clear filters</Button>}
            />
          )}
        </div>
      </div>

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        icon={FileText}
        eyebrow="TEMPLATE LIBRARY"
        title="Create a template"
        description="Save a reusable Xeno opener or follow-up message."
      >
        <form onSubmit={createTemplate}>
          <label className="dm-field">
            <span>Template name</span>
            <input value={newTitle} onChange={(event) => setNewTitle(event.target.value)} placeholder="e.g. Warm introduction" required autoFocus />
          </label>
          <div className="dm-form-grid-2">
            <label className="dm-field">
              <span>Category</span>
              <select value={newCategory} onChange={(e) => setNewCategory(e.target.value)}>
                <option>Introductions</option>
                <option>Product feedback</option>
                <option>Partnerships</option>
                <option>Follow-ups</option>
              </select>
            </label>
            <label className="dm-field">
              <span>Tone</span>
              <select value={newTone} onChange={(e) => setNewTone(e.target.value)}>
                <option>Friendly</option>
                <option>Curious</option>
                <option>Casual</option>
                <option>Professional</option>
              </select>
            </label>
          </div>
          <label className="dm-field">
            <span>Message</span>
            <textarea rows={5} value={newText} onChange={(event) => setNewText(event.target.value)} placeholder="Write a personal message. Add variables like {{first_name}}." required />
          </label>
          <div className="dm-modal-actions">
            <Button variant="outline" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button type="submit" icon={Check} disabled={!newTitle.trim() || !newText.trim()}>Save template</Button>
          </div>
        </form>
      </Modal>
    </div>
  )
}
