'use client'

import { useState } from 'react'
import {
  ArrowDown,
  ArrowRight,
  Bookmark,
  Check,
  Copy,
  FileText,
  Layers3,
  Sparkles,
  WandSparkles,
} from 'lucide-react'

import {
  useXenoCampaigns,
} from '@/lib/use-xeno-queries'
import {
  senderProfile,
  type NavigationContext,
  type PageId,
} from '../mock-data'
import {
  Badge,
  Button,
  Modal,
  PageHeading,
  Panel,
  SubpageHeader,
} from '../ui'

export function WriterPage({
  onToast,
  onNavigate,
}: {
  onToast: (message: string) => void
  onNavigate: (page: PageId, context?: NavigationContext) => void
}) {
  const { data: campaigns = [] } = useXenoCampaigns()
  const [audience, setAudience] = useState('SaaS founders who recently raised a seed round')
  const [context, setContext] = useState(
    'I noticed their company is hiring its first customer success team. Xeno helps early-stage teams keep outreach conversations organized.',
  )
  const [objective, setObjective] = useState('Start a conversation')
  const [tone, setTone] = useState('Warm & thoughtful')
  const [message, setMessage] = useState('')
  const [isGenerating, setIsGenerating] = useState(false)
  const [variations, setVariations] = useState(1)
  const [subpage, setSubpage] = useState<'studio' | 'drafts'>('studio')
  const [savedDrafts, setSavedDrafts] = useState([
    {
      id: 'dr-1',
      title: 'Seed-stage SaaS CS opener',
      tone: 'Warm & thoughtful',
      createdAt: 'Today · 10:15 AM',
      body: 'Hi {{first_name}}, noticed {{company}} is growing its customer team — exciting stage. How are you keeping founder-led conversations organized right now?',
    },
    {
      id: 'dr-2',
      title: 'Design partner invitation',
      tone: 'Casual & friendly',
      createdAt: 'Yesterday',
      body: 'Hey {{first_name}}! Loved your recent product post at {{company}}. Would you be open to swapping notes on calm outreach workflows?',
    },
  ])
  const [useModalOpen, setUseModalOpen] = useState(false)
  const [selectedCampaignId, setSelectedCampaignId] = useState(campaigns[0].id)

  const generate = () => {
    setIsGenerating(true)
    window.setTimeout(() => {
      const firstName = audience.toLowerCase().includes('founder') ? '{{first_name}}' : 'Alex'
      const opening = tone === 'Direct & concise' ? `Hi ${firstName} —` : tone === 'Casual & friendly' ? `Hey ${firstName}!` : `Hi ${firstName},`
      const objectiveLine =
        objective === 'Book a meeting'
          ? 'Would you be open to a quick 15-minute chat next week?'
          : objective === 'Share a resource'
            ? 'I put together a short Xeno teardown that might be useful — happy to send it over if you’re interested.'
            : 'How are you thinking about keeping those early customer conversations organized?'
      setMessage(
        `${opening} I noticed your team is building out customer success at this stage — exciting moment for {{company}}. ${context.split('.')[0]}. ${objectiveLine}`,
      )
      setIsGenerating(false)
      onToast('Personalized Xeno opener ready')
    }, 500)
  }

  const copyMessage = async (textToCopy = message) => {
    if (!textToCopy) return
    try {
      await navigator.clipboard.writeText(textToCopy)
      onToast('Message copied to clipboard')
    } catch {
      onToast('Select the message to copy it')
    }
  }

  const saveDraft = () => {
    if (!message.trim()) return
    setSavedDrafts((prev) => [
      {
        id: `dr-${Date.now()}`,
        title: audience.slice(0, 38),
        tone,
        createdAt: 'Just now',
        body: message,
      },
      ...prev,
    ])
    onToast('Saved to your AI Studio drafts')
  }

  // Internal Page: Saved Drafts Library
  if (subpage === 'drafts') {
    return (
      <div className="dm-page-stack">
        <SubpageHeader
          parentLabel="AI message studio"
          currentLabel="Saved drafts"
          title="Saved studio drafts"
          subtitle="Review, copy, or send your generated Xeno openers straight into a campaign."
          badge={<Badge tone="violet">{savedDrafts.length} drafts</Badge>}
          onBack={() => setSubpage('studio')}
          actions={
            <Button variant="outline" icon={FileText} onClick={() => onNavigate('templates')}>
              Templates library
            </Button>
          }
        />

        <div className="dm-template-grid">
          {savedDrafts.map((draft) => (
            <Panel key={draft.id} title={draft.title} description={`${draft.tone} · ${draft.createdAt}`}>
              <p className="dm-template-preview">{draft.body}</p>
              <div className="dm-template-card-bottom">
                <span>{draft.body.length} chars</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <Button variant="outline" icon={Copy} onClick={() => copyMessage(draft.body)}>Copy</Button>
                  <Button
                    icon={ArrowRight}
                    onClick={() => {
                      setMessage(draft.body)
                      setSubpage('studio')
                      setUseModalOpen(true)
                    }}
                  >
                    Use in campaign
                  </Button>
                </div>
              </div>
            </Panel>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="dm-page-stack">
      <PageHeading
        title="A better first message starts here"
        description="Turn a little context into an opener that sounds like you, not a script."
        actions={
          <>
            <Button variant="outline" icon={Bookmark} onClick={() => setSubpage('drafts')}>
              Saved drafts ({savedDrafts.length})
            </Button>
            <Button variant="outline" icon={FileText} onClick={() => onNavigate('templates')}>
              Browse templates
            </Button>
          </>
        }
      />
      <div className="dm-writer-layout">
        <Panel className="dm-writer-form-panel">
          <div className="dm-writer-intro">
            <span className="dm-writer-spark"><WandSparkles aria-hidden="true" /></span>
            <div>
              <p className="dm-eyebrow">ZENO MESSAGE STUDIO</p>
              <h2>Tell us a little about the person</h2>
              <p>A useful opener is relevant, specific, and gives the other person an easy way to reply.</p>
            </div>
          </div>
          <label className="dm-field">
            <span>Who are you reaching out to?</span>
            <input value={audience} onChange={(event) => setAudience(event.target.value)} placeholder="e.g. Product designers at early-stage startups" />
          </label>
          <label className="dm-field">
            <span>What context should we know?</span>
            <textarea rows={5} value={context} onChange={(event) => setContext(event.target.value)} placeholder="Mention a recent post, launch, shared interest, or reason for reaching out…" />
            <small className="dm-field-hint">Specific details lead to more natural messages.</small>
          </label>
          <div className="dm-field">
            <span>What would you like the message to do?</span>
            <div className="dm-objective-options">
              {['Start a conversation', 'Book a meeting', 'Share a resource'].map((item) => (
                <button className={objective === item ? 'is-selected' : ''} key={item} onClick={() => setObjective(item)}>
                  {item}
                </button>
              ))}
            </div>
          </div>
          <div className="dm-field">
            <span>Choose a tone</span>
            <div className="dm-tone-options" role="radiogroup" aria-label="Message tone">
              {['Warm & thoughtful', 'Casual & friendly', 'Direct & concise'].map((item) => (
                <button role="radio" aria-checked={tone === item} className={tone === item ? 'is-selected' : ''} key={item} onClick={() => setTone(item)}>
                  <span className="dm-radio-dot" />
                  {item}
                </button>
              ))}
            </div>
          </div>
          <div className="dm-writer-form-footer">
            <span><Sparkles aria-hidden="true" /> Sent from {senderProfile.handle}</span>
            <Button icon={Sparkles} disabled={isGenerating} onClick={generate}>
              {isGenerating ? 'Writing your message…' : 'Generate message'}
            </Button>
          </div>
        </Panel>

        <div className="dm-writer-output-stack">
          <Panel className="dm-writer-output-panel">
            <div className="dm-output-header">
              <div>
                <span className="dm-output-icon"><Sparkles aria-hidden="true" /></span>
                <div>
                  <h2>Your thoughtful opener</h2>
                  <p>Editable draft — review before sending</p>
                </div>
              </div>
              <Button variant="ghost" className="dm-small-action" onClick={() => setSubpage('drafts')}>
                History →
              </Button>
            </div>
            {message ? (
              <textarea
                className="dm-generated-message"
                style={{ width: '100%', resize: 'vertical' }}
                rows={5}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
              />
            ) : (
              <div className="dm-generated-empty">
                <div className="dm-empty-ai-mark"><Sparkles aria-hidden="true" /></div>
                <strong>Your message will appear here</strong>
                <span>Share a little context, then let Xeno Studio draft your opener.</span>
              </div>
            )}
            <div className="dm-output-meta">
              <span><span className="dm-tone-dot" />{tone}</span>
              <span>{message ? message.length : 0} characters</span>
            </div>
            <div className="dm-output-actions">
              <Button variant="outline" icon={Copy} disabled={!message} onClick={() => copyMessage()}>Copy message</Button>
              <Button variant="outline" icon={ArrowDown} disabled={!message} onClick={saveDraft}>Save draft</Button>
              <Button icon={ArrowRight} disabled={!message} onClick={() => setUseModalOpen(true)}>Use in campaign</Button>
            </div>
          </Panel>

          <Panel className="dm-variation-panel">
            <div className="dm-variation-top">
              <div><h3>Need another angle?</h3><p>Generate a fresh version with the same context.</p></div>
              <Button variant="outline" icon={Sparkles} onClick={() => { setVariations((current) => (current % 3) + 1); generate() }}>
                Try another
              </Button>
            </div>
            <div className="dm-variation-counter">
              {variations} of 3 variations
              <span>
                <i className={variations >= 1 ? 'is-filled' : ''} />
                <i className={variations >= 2 ? 'is-filled' : ''} />
                <i className={variations >= 3 ? 'is-filled' : ''} />
              </span>
            </div>
          </Panel>
        </div>
      </div>

      <Modal
        open={useModalOpen}
        onClose={() => setUseModalOpen(false)}
        icon={Layers3}
        eyebrow="APPLY OPENER"
        title="Send opener to campaign"
        description="Attach this generated message to an existing Xeno campaign workspace."
        footer={
          <>
            <Button variant="outline" onClick={() => setUseModalOpen(false)}>Cancel</Button>
            <Button
              icon={Check}
              onClick={() => {
                setUseModalOpen(false)
                onToast('Opener applied — opening campaign workspace')
                onNavigate('campaigns', { campaignId: selectedCampaignId })
              }}
            >
              Open campaign
            </Button>
          </>
        }
      >
        <label className="dm-field">
          <span>Target campaign</span>
          <select value={selectedCampaignId} onChange={(e) => setSelectedCampaignId(e.target.value)}>
            {campaigns.map((c) => (
              <option key={c.id} value={c.id}>{c.name} ({c.status})</option>
            ))}
          </select>
        </label>
      </Modal>
    </div>
  )
}
