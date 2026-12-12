'use client'

import { useEffect, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCheck,
  ChevronDown,
  Edit3,
  Eye,
  FileText,
  Inbox,
  Paperclip,
  Plus,
  Search,
  Send,
  Smile,
  Sparkles,
  Trash2,
  WandSparkles,
} from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { Skeleton } from '../skeleton'
import {
  useLeadsMutations,
  usePrimarySender,
  useXenoConversation,
  useXenoInbox,
} from '@/lib/use-xeno-queries'
import {
  conversations as initialConversations,
  senderProfile,
  type NavigationContext,
  type PageId,
} from '../mock-data'
import {
  ActionMenu,
  Avatar,
  Badge,
  Button,
  Drawer,
  EmptyState,
  Modal,
  PageHeading,
} from '../ui'

type Message = { from: 'you' | 'them'; text: string; time: string; attachment?: string }
type ThreadItem = {
  id: string
  leadId: string
  peerXUserId?: string
  campaignId: string
  name: string
  handle: string
  initials: string
  avatar: string
  color: string
  company: string
  preview: string
  time: string
  unread: boolean
  status: string
  messages: readonly Message[]
  notes: string[]
}

function formatMsgTime(ms?: number | null): string {
  if (!ms) return ''
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

export function InboxSkeleton() {
  return (
    <div className="dm-page-stack dm-inbox-page">
      <PageHeading
        title="Inbox"
        description="Every conversation synced through your connected X account, organized in one place."
        actions={<Skeleton width={165} height={36} radius={10} />}
      />
      <section className="dm-inbox-shell">
        <aside className="dm-inbox-sidebar">
          <div className="dm-inbox-list-header">
            <h2>Chat</h2>
            <div className="dm-inbox-header-controls">
              <Skeleton width={68} height={32} radius={999} />
              <Skeleton width={34} height={34} radius="50%" />
              <Skeleton width={34} height={34} radius="50%" />
            </div>
          </div>
          <div style={{ padding: '0 12px 10px' }}>
            <Skeleton width="100%" height={36} radius={999} />
          </div>
          <div className="dm-conversation-list">
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="dm-conversation-item" style={{ cursor: 'default' }}>
                <Skeleton width={39} height={39} radius="50%" />
                <div className="dm-conversation-content" style={{ gap: 6 }}>
                  <div className="dm-conversation-line" style={{ justifyContent: 'space-between' }}>
                    <Skeleton width={i % 2 === 0 ? 110 : 90} height={13} />
                    <Skeleton width={36} height={11} />
                  </div>
                  <Skeleton width={i % 2 === 0 ? '82%' : '68%'} height={12} />
                </div>
              </div>
            ))}
          </div>
        </aside>
        <section className="dm-conversation-panel">
          <header className="dm-thread-header">
            <div className="dm-thread-person">
              <Skeleton width={39} height={39} radius="50%" />
              <div style={{ display: 'grid', gap: 6 }}>
                <Skeleton width={120} height={14} />
                <Skeleton width={85} height={11} />
              </div>
            </div>
            <div className="dm-thread-actions">
              <Skeleton width={76} height={30} radius={999} />
              <Skeleton width={30} height={30} radius={8} />
            </div>
          </header>
          <div className="dm-thread-messages">
            <div className="dm-chat-intro">
              <Skeleton width={160} height={12} />
              <Skeleton width={104} height={32} radius={999} />
            </div>
            <Skeleton width="52%" height={40} radius={18} />
            <Skeleton width="42%" height={40} radius={18} style={{ alignSelf: 'flex-end' }} />
            <Skeleton width="60%" height={40} radius={18} />
            <Skeleton width="36%" height={40} radius={18} style={{ alignSelf: 'flex-end' }} />
          </div>
          <div className="dm-composer-row">
            <div className="dm-composer-tools">
              <Skeleton width={34} height={34} radius="50%" />
              <Skeleton width={34} height={34} radius="50%" />
              <Skeleton width={34} height={34} radius="50%" />
            </div>
            <Skeleton width="100%" height={42} radius={999} />
          </div>
        </section>
      </section>
    </div>
  )
}

export function InboxPage({
  onToast,
  onNavigate,
}: {
  onToast: (message: string) => void
  onNavigate: (page: PageId, context?: NavigationContext) => void
}) {
  const queryClient = useQueryClient()
  const { account: liveAccount, isLive: isLiveMode, isLoading: accountsLoading } = usePrimarySender()
  const inboxQuery = useXenoInbox(liveAccount?.id)
  const { sendDmMutation } = useLeadsMutations()
  const [threads, setThreads] = useState<ThreadItem[]>(() =>
    isLiveMode
      ? []
      : initialConversations.map((c) => ({
          ...c,
          company: String(c.company),
          preview: String(c.preview),
          time: String(c.time),
          unread: Boolean(c.unread),
          status: String(c.status),
          notes: ['Interested in tools that keep early customer conversations organized.'],
        })),
  )

  useEffect(() => {
    if (!liveAccount || !inboxQuery.data) return
    const liveThreads: ThreadItem[] = inboxQuery.data.conversations.map((c) => {
      const peer = c.participants[0]
      const name = peer?.name || peer?.screenName || peer?.userId || 'X User'
      const handle = peer?.screenName ? `@${peer.screenName}` : `@${peer?.userId ?? 'unknown'}`
      const msgs: Message[] = c.messages.map((m) => ({
        from: m.direction === 'outbound' ? 'you' : 'them',
        text: m.text,
        time: formatMsgTime(m.createdAt),
      }))
      return {
        id: c.conversationId,
        leadId: peer?.userId ?? c.conversationId,
        peerXUserId: peer?.userId,
        campaignId: '',
        name,
        handle,
        initials: name.slice(0, 2).toUpperCase(),
        avatar: '',
        color: 'lilac',
        company: 'X Direct Message',
        preview: c.lastMessage?.text || msgs[msgs.length - 1]?.text || 'No messages yet',
        time: formatMsgTime(c.lastMessage?.createdAt ?? c.latestInboundMessageAt),
        unread: c.isUnread,
        status: c.isUnread ? 'Replied' : 'Contacted',
        messages: msgs,
        notes: [],
      }
    })
    setThreads(liveThreads)
    if (liveThreads.length > 0) {
      setSelectedId((prev) => (liveThreads.some((t) => t.id === prev) ? prev : liveThreads[0].id))
    }
  }, [liveAccount, inboxQuery.data])
  const [selectedId, setSelectedId] = useState<string>(initialConversations[0].id)
  const [search, setSearch] = useState('')
  const [composer, setComposer] = useState('')
  const [messagesByConversation, setMessagesByConversation] = useState<Record<string, Message[]>>({})
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [tag, setTag] = useState('All conversations')

  // Modals
  const [aiAssistOpen, setAiAssistOpen] = useState(false)
  const [mobileView, setMobileView] = useState<'list' | 'thread'>('list')
  const [profileDrawerOpen, setProfileDrawerOpen] = useState(false)
  const [attachmentOpen, setAttachmentOpen] = useState(false)
  const [editLeadOpen, setEditLeadOpen] = useState(false)
  const [addNoteOpen, setAddNoteOpen] = useState(false)
  const [noteText, setNoteText] = useState('')

  const selected = threads.find((conversation) => conversation.id === selectedId) ?? threads[0] ?? null
  const conversationQuery = useXenoConversation(liveAccount?.id, selected?.peerXUserId)
  const liveMessages: Message[] | null = conversationQuery.data
    ? conversationQuery.data.messages.map((m) => ({
        from: m.direction === 'outbound' ? 'you' : 'them',
        text: m.text,
        time: formatMsgTime(m.createdAt),
      }))
    : null
  const messages: readonly Message[] =
    (selected ? messagesByConversation[selected.id] : undefined) ??
    liveMessages ??
    (selected?.messages as readonly Message[] | undefined) ??
    []

  const visible = threads.filter((conversation) => {
    const termMatch = `${conversation.name} ${conversation.handle} ${conversation.preview} ${conversation.company}`
      .toLowerCase()
      .includes(search.toLowerCase())
    return termMatch && (!unreadOnly || conversation.unread) && (tag === 'All conversations' || conversation.status === tag)
  })

  const sendMessage = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!selected) return
    const text = composer.trim()
    if (!text) return
    if (liveAccount) {
      sendDmMutation.mutate(
        { accountId: liveAccount.id, screenName: selected.handle, text },
        {
          onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['xeno-inbox'] }),
          onError: (err) => onToast(err instanceof Error ? err.message : 'Failed to queue DM'),
        },
      )
    }
    setMessagesByConversation((current) => ({
      ...current,
      [selected.id]: [...(current[selected.id] ?? (selected.messages as readonly Message[])), { from: 'you', text, time: 'Just now' }],
    }))
    setThreads((prev) =>
      prev.map((t) => (t.id === selected.id ? { ...t, preview: text, time: 'Just now', unread: false } : t)),
    )
    setComposer('')
    onToast(`Sent reply to ${selected.name} via ${liveAccount ? `@${liveAccount.screenName}` : senderProfile.handle}`)
  }

  const attachPreviewCard = (label: string) => {
    if (!selected) return
    setMessagesByConversation((current) => ({
      ...current,
      [selected.id]: [
        ...(current[selected.id] ?? (selected.messages as readonly Message[])),
        { from: 'you', text: `Shared resource: ${label}`, time: 'Just now', attachment: '/placeholders/media-preview.svg' },
      ],
    }))
    setAttachmentOpen(false)
    onToast(`Attached "${label}" to thread`)
  }

  const aiReplyPresets = [
    {
      label: 'Share concise overview',
      text: `Happy to share more, ${(selected?.name ?? 'there').split(' ')[0]}! Xeno keeps lead discovery, paced DMs, and follow-ups in one calm workspace. What part of your current workflow at ${selected?.company ?? 'your team'} feels most repetitive?`,
    },
    {
      label: 'Suggest a 15-minute chat',
      text: `Would love to walk you through how we set it up! Are you open to a quick 15-minute chat Tuesday or Thursday afternoon?`,
    },
    {
      label: 'Low-pressure resource share',
      text: `I put together a 2-minute walkthrough tailored for teams like ${selected?.company ?? 'yours'} — want me to drop the link here?`,
    },
  ]

  if (isLiveMode && (accountsLoading || (Boolean(liveAccount) && inboxQuery.isLoading))) {
    return <InboxSkeleton />
  }

  return (
    <div className="dm-page-stack dm-inbox-page">
      <PageHeading
        title="Inbox"
        description="Every conversation synced through your connected X account, organized in one place."
        actions={
          <Button variant="outline" icon={Sparkles} onClick={() => setAiAssistOpen(true)}>
            AI reply suggestions
          </Button>
        }
      />

      <section className={`dm-inbox-shell ${mobileView === 'thread' ? 'is-mobile-thread' : 'is-mobile-list'}`}>
        <aside className="dm-inbox-sidebar">
          <div className="dm-inbox-list-header">
            <h2>Chat</h2>
            <div className="dm-inbox-header-controls">
              <label className="dm-chat-filter-pill">
                <span className="sr-only">Filter inbox status</span>
                <select value={tag} onChange={(event) => setTag(event.target.value)}>
                  <option value="All conversations">All</option>
                  <option value="Interested">Interested</option>
                  <option value="Replied">Replied</option>
                  <option value="Meeting booked">Meeting booked</option>
                  <option value="Closed">Closed</option>
                  <option value="New">New</option>
                </select>
                <ChevronDown aria-hidden="true" />
              </label>
              <button
                type="button"
                className={`dm-chat-circle-btn ${unreadOnly ? 'is-active' : ''}`}
                aria-label="Toggle unread only"
                data-tooltip={unreadOnly ? 'Show all' : 'Unread only'}
                aria-pressed={unreadOnly}
                onClick={() => setUnreadOnly(!unreadOnly)}
              >
                <Inbox aria-hidden="true" />
              </button>
              <button
                type="button"
                className="dm-chat-circle-btn"
                aria-label="Mark all read"
                data-tooltip="Mark all as read"
                onClick={() => {
                  setThreads((prev) => prev.map((t) => ({ ...t, unread: false })))
                  onToast('All conversations marked read')
                }}
              >
                <CheckCheck aria-hidden="true" />
              </button>
            </div>
          </div>
          <label className="dm-inbox-search">
            <Search aria-hidden="true" />
            <span className="sr-only">Search</span>
            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search" />
          </label>

          <div className="dm-conversation-list" role="listbox" aria-label="Conversations">
            {visible.map((conversation) => (
              <button
                role="option"
                aria-selected={selected?.id === conversation.id}
                className={`dm-conversation-item ${selected?.id === conversation.id ? 'is-selected' : ''}`}
                key={conversation.id}
                onClick={() => {
                  setSelectedId(conversation.id)
                  setMobileView('thread')
                  setProfileDrawerOpen(false)
                  setThreads((prev) => prev.map((t) => (t.id === conversation.id ? { ...t, unread: false } : t)))
                }}
              >
                <span className="dm-conversation-avatar-wrap">
                  <Avatar initials={conversation.initials} color={conversation.color} src={conversation.avatar} size="large" alt={conversation.name} />
                </span>
                <span className="dm-conversation-content">
                  <span className="dm-conversation-line">
                    <strong>{conversation.name}</strong>
                    <span className="dm-conversation-meta">{conversation.time}</span>
                    {conversation.unread && <i className="dm-unread-dot" aria-label="Unread" />}
                  </span>
                  <span className="dm-conversation-preview">{conversation.preview}</span>
                </span>
              </button>
            ))}
            {visible.length === 0 && <EmptyState title="No conversations found" description="Try another search or change your filters." />}
          </div>
        </aside>

        <section className="dm-conversation-panel" aria-label={selected ? `Conversation with ${selected.name}` : 'Conversation'}>
          {!selected ? (
            <EmptyState
              title={inboxQuery.isLoading ? 'Loading inbox…' : 'No conversations yet'}
              description="Direct message threads from your connected X account will appear here."
            />
          ) : (
          <>
          <header className="dm-thread-header">
            <div className="dm-thread-person">
              <button
                type="button"
                className="dm-thread-back"
                aria-label="Back to conversations"
                onClick={() => {
                  setMobileView('list')
                  setProfileDrawerOpen(false)
                }}
              >
                <ArrowLeft aria-hidden="true" />
              </button>
              <Avatar initials={selected.initials} color={selected.color} src={selected.avatar} size="large" alt={selected.name} />
              <div>
                <strong>{selected.name}</strong>
                <span>{selected.handle}</span>
              </div>
            </div>
            <div className="dm-thread-actions">
              <ActionMenu
                label="Conversation actions"
                items={[
                  {
                    label: 'View profile',
                    icon: Eye,
                    onClick: () => setProfileDrawerOpen(true),
                  },
                ]}
              />
            </div>
          </header>

          <div className="dm-thread-messages">
            <div className="dm-chat-intro">
              <span>{selected.handle} · {selected.company}</span>
              <button type="button" className="dm-chat-intro-btn" onClick={() => setProfileDrawerOpen(true)}>
                View Profile
              </button>
            </div>
            <div className="dm-message-day"><span />Today<span /></div>
            {conversationQuery.isLoading ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: '8px 0' }}>
                <Skeleton width="58%" height={38} radius={18} />
                <Skeleton width="46%" height={38} radius={18} style={{ alignSelf: 'flex-end' }} />
                <Skeleton width="64%" height={38} radius={18} />
              </div>
            ) : messages.map((message, index) => (
              <div className={`dm-message-row ${message.from === 'you' ? 'is-outgoing' : 'is-incoming'}`} key={`${selected.id}-${index}`}>
                {message.from === 'them' && <Avatar initials={selected.initials} color={selected.color} src={selected.avatar} size="small" />}
                <div className="dm-message-body">
                  <div className={`dm-message-bubble ${message.from === 'you' ? 'dm-message-bubble--outgoing' : ''}`}>
                    {message.text}
                    {message.attachment && (
                      <img src={message.attachment} alt="Attached preview" className="dm-message-attachment" />
                    )}
                  </div>
                  <span className="dm-message-receipt">
                    {message.time}
                    {message.from === 'you' && <CheckCheck aria-hidden="true" />}
                  </span>
                </div>
              </div>
            ))}
          </div>

          <form className="dm-composer-row" onSubmit={sendMessage}>
            <div className="dm-composer-tools">
              <button type="button" className="dm-chat-circle-btn" aria-label="Attach resource" data-tooltip="Attach resource" onClick={() => setAttachmentOpen(true)}>
                <Plus aria-hidden="true" />
              </button>
              <button type="button" className="dm-chat-circle-btn" aria-label="AI reply suggestions" data-tooltip="AI suggestions" onClick={() => setAiAssistOpen(true)}>
                <Sparkles aria-hidden="true" />
              </button>
              <button type="button" className="dm-chat-circle-btn" aria-label="Add emoji" data-tooltip="Add emoji" onClick={() => setComposer((current) => `${current} 🙂`)}>
                <Smile aria-hidden="true" />
              </button>
            </div>
            <div className="dm-composer--x">
              <label className="sr-only" htmlFor="dm-message-composer">Start a message</label>
              <textarea
                id="dm-message-composer"
                value={composer}
                onChange={(event) => setComposer(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    event.currentTarget.form?.requestSubmit()
                  }
                }}
                placeholder="Start a message"
                rows={1}
              />
              <button
                type="submit"
                className="dm-composer-send"
                aria-label="Send message"
                disabled={!composer.trim()}
              >
                <Send aria-hidden="true" />
              </button>
            </div>
          </form>
          </>
          )}
        </section>
      </section>

      {selected && (
      <Drawer
        open={profileDrawerOpen}
        onClose={() => setProfileDrawerOpen(false)}
        eyebrow="CONTACT PROFILE"
        title={selected.name}
        description={`${selected.handle} · ${selected.company}`}
        footer={
          <Button variant="outline" className="dm-full-button" onClick={() => { setProfileDrawerOpen(false); onNavigate('leads', { leadId: selected.leadId }) }}>
            Open in Lead Manager <ArrowUpRight aria-hidden="true" data-icon="inline-end" />
          </Button>
        }
      >
        <div className="dm-contact-profile">
          <Avatar initials={selected.initials} color={selected.color} src={selected.avatar} size="large" alt={selected.name} />
          <strong>{selected.name}</strong>
          <span>{selected.handle}</span>
          <span className="dm-contact-company">
            <span className="dm-company-mark">{selected.company.slice(0, 1)}</span>
            {selected.company}
          </span>
        </div>
        <div className="dm-contact-section">
          <span className="dm-contact-section-title">LEAD DETAILS</span>
          <dl>
            <div><dt>Status</dt><dd><Badge tone={selected.status}>{selected.status}</Badge></dd></div>
            <div><dt>Sender</dt><dd>{senderProfile.handle}</dd></div>
            <div><dt>Source</dt><dd>Product Hunt</dd></div>
            <div><dt>Last active</dt><dd>{selected.time} ago</dd></div>
          </dl>
          <button type="button" className="dm-inline-link" onClick={() => setEditLeadOpen(true)}>
            Edit lead details <ArrowRight aria-hidden="true" />
          </button>
        </div>
        <div className="dm-contact-section">
          <span className="dm-contact-section-title">NOTES</span>
          <button type="button" className="dm-add-note" onClick={() => setAddNoteOpen(true)}>
            <Plus aria-hidden="true" /> Add a note
          </button>
          {selected.notes.map((n, i) => (
            <p key={i} style={{ marginBottom: 6 }}>{n}</p>
          ))}
        </div>
      </Drawer>
      )}

      <Modal
        open={aiAssistOpen}
        onClose={() => setAiAssistOpen(false)}
        icon={Sparkles}
        eyebrow="ZENO AI REPLY STUDIO"
        title={`Suggested replies for ${selected?.name ?? 'prospect'}`}
        description="Select a draft to insert into your composer and edit before sending."
      >
        <div className="dm-campaign-action-list">
          {aiReplyPresets.map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => {
                setComposer(preset.text)
                setAiAssistOpen(false)
                onToast('Draft inserted into message box')
              }}
            >
              <span className="dm-campaign-action-icon"><WandSparkles aria-hidden="true" /></span>
              <span className="dm-campaign-action-copy">
                <strong>{preset.label}</strong>
                <small>{preset.text}</small>
              </span>
              <ArrowRight aria-hidden="true" />
            </button>
          ))}
        </div>
      </Modal>

      <Modal
        open={attachmentOpen}
        onClose={() => setAttachmentOpen(false)}
        icon={Paperclip}
        eyebrow="SHARE RESOURCE"
        title="Attach a card or preview"
        description="Send a clean visual preview or scheduling card inside this thread."
      >
        <div className="dm-modal-stack">
          <img src="/placeholders/media-preview.svg" alt="Preview card" className="dm-post-preview-img" />
          <div className="dm-campaign-action-list" style={{ marginTop: 4 }}>
            <button type="button" onClick={() => attachPreviewCard('Xeno 2-Minute Product Walkthrough')}>
              <span className="dm-campaign-action-icon"><FileText aria-hidden="true" /></span>
              <span className="dm-campaign-action-copy"><strong>Xeno 2-Minute Walkthrough</strong><small>Visual product card + link</small></span>
              <ArrowRight aria-hidden="true" />
            </button>
            <button type="button" onClick={() => attachPreviewCard('15-Minute Intro Calendar Link')}>
              <span className="dm-campaign-action-icon"><Sparkles aria-hidden="true" /></span>
              <span className="dm-campaign-action-copy"><strong>15-Minute Intro Booking Card</strong><small>Calendly availability preview</small></span>
              <ArrowRight aria-hidden="true" />
            </button>
          </div>
        </div>
      </Modal>

      <Modal
        open={editLeadOpen}
        onClose={() => setEditLeadOpen(false)}
        icon={Edit3}
        eyebrow="CONVERSATION STAGE"
        title={`Update ${selected.name}`}
        description="Change conversation stage or company label."
        footer={<Button icon={Check} onClick={() => { setEditLeadOpen(false); onToast('Conversation details updated') }}>Done</Button>}
      >
        <div className="dm-modal-stack">
          <label className="dm-field">
            <span>Conversation status</span>
            <select
              value={selected.status}
              onChange={(e) =>
                setThreads((prev) => prev.map((t) => (t.id === selected.id ? { ...t, status: e.target.value } : t)))
              }
            >
              <option>Interested</option>
              <option>Replied</option>
              <option>Meeting booked</option>
              <option>New</option>
              <option>Closed</option>
            </select>
          </label>
          <label className="dm-field">
            <span>Company</span>
            <input
              value={selected.company}
              onChange={(e) =>
                setThreads((prev) => prev.map((t) => (t.id === selected.id ? { ...t, company: e.target.value } : t)))
              }
            />
          </label>
        </div>
      </Modal>

      <Modal
        open={addNoteOpen}
        onClose={() => setAddNoteOpen(false)}
        icon={Plus}
        eyebrow="CONTACT NOTE"
        title={`Add note for ${selected.name}`}
        footer={
          <>
            <Button variant="outline" onClick={() => setAddNoteOpen(false)}>Cancel</Button>
            <Button
              icon={Check}
              disabled={!noteText.trim()}
              onClick={() => {
                setThreads((prev) =>
                  prev.map((t) => (t.id === selected.id ? { ...t, notes: [noteText.trim(), ...t.notes] } : t)),
                )
                setNoteText('')
                setAddNoteOpen(false)
                onToast('Note saved')
              }}
            >
              Save note
            </Button>
          </>
        }
      >
        <label className="dm-field">
          <span>Note</span>
          <textarea rows={3} value={noteText} onChange={(e) => setNoteText(e.target.value)} placeholder="Capture key context from this chat..." autoFocus />
        </label>
      </Modal>
    </div>
  )
}
