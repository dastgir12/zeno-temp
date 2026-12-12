'use client'

import { useState, type Dispatch, type SetStateAction } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Clock3,
  Layers3,
  Send,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react'
import { useXenoCampaigns, type CampaignItem as Campaign } from '@/lib/use-xeno-queries'
import { senderProfile } from '../mock-data'
import { Avatar, Badge, Button, ProgressBar } from '../ui'

const wizardSteps = ['Campaign details', 'Target audience', 'Message setup', 'Follow-up plan', 'Review & launch']

const DEFAULT_OPENER =
  'Hey {{first_name}}, I’ve been following {{company}}’s work and had a quick question about how you’re approaching customer outreach this quarter. Open to connecting?'

export function useCampaignWizard({
  onToast,
  onOpenAiStudio,
}: {
  onToast?: (message: string) => void
  onOpenAiStudio: () => void
}) {
  const { updateCampaigns: setRows } = useXenoCampaigns()
  const [wizardOpen, setWizardOpen] = useState(false)
  const [step, setStep] = useState(1)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [campaignName, setCampaignName] = useState('Founder conversations — December')
  const [audience, setAudience] = useState('SaaS founders')
  const [audienceSegment, setAudienceSegment] = useState('Product Hunt & Founder leads (310 leads)')
  const [dailyCap, setDailyCap] = useState('25')
  const [message, setMessage] = useState(DEFAULT_OPENER)
  const [followupsEnabled, setFollowupsEnabled] = useState(true)

  const startWizard = (campaign?: Campaign) => {
    setStep(1)
    if (campaign) {
      setEditingId(campaign.id)
      setCampaignName(campaign.name)
      setAudience(campaign.audience)
      setDailyCap(String(campaign.dailyCap))
      setMessage(campaign.opener)
    } else {
      setEditingId(null)
      setCampaignName('Founder conversations — December')
      setAudience('SaaS founders')
      setDailyCap('25')
      setMessage(DEFAULT_OPENER)
    }
    setWizardOpen(true)
  }

  const saveCampaign = () => {
    if (editingId) {
      setRows((current) =>
        current.map((item) =>
          item.id === editingId
            ? { ...item, name: campaignName, audience, dailyCap: Number(dailyCap) || 25, opener: message, updated: 'Updated just now' }
            : item,
        ),
      )
      onToast?.('Campaign changes saved')
    } else {
      const next: Campaign = {
        id: `camp-${Date.now()}`,
        name: campaignName,
        audience,
        account: senderProfile.handle,
        status: 'Active',
        sent: 0,
        replies: 0,
        positive: 0,
        rate: '—',
        dailyCap: Number(dailyCap) || 25,
        leadCount: 120,
        updated: 'Created just now',
        color: 'violet',
        opener: message,
      }
      setRows((current) => [next, ...current])
      onToast?.('New Xeno campaign launched')
    }
    setWizardOpen(false)
  }

  return {
    wizardOpen,
    startWizard,
    closeWizard: () => setWizardOpen(false),
    wizardProps: {
      editingId,
      step,
      setStep,
      campaignName,
      setCampaignName,
      audience,
      setAudience,
      audienceSegment,
      setAudienceSegment,
      dailyCap,
      setDailyCap,
      message,
      setMessage,
      followupsEnabled,
      setFollowupsEnabled,
      onClose: () => setWizardOpen(false),
      onSave: saveCampaign,
      onOpenAiStudio: () => {
        setWizardOpen(false)
        onOpenAiStudio()
      },
    },
  }
}

export function CampaignWizardModal({
  editingId,
  step,
  setStep,
  campaignName,
  setCampaignName,
  audience,
  setAudience,
  audienceSegment,
  setAudienceSegment,
  dailyCap,
  setDailyCap,
  message,
  setMessage,
  followupsEnabled,
  setFollowupsEnabled,
  onClose,
  onSave,
  onOpenAiStudio,
}: {
  editingId: string | null
  step: number
  setStep: Dispatch<SetStateAction<number>>
  campaignName: string
  setCampaignName: (v: string) => void
  audience: string
  setAudience: (v: string) => void
  audienceSegment: string
  setAudienceSegment: (v: string) => void
  dailyCap: string
  setDailyCap: (v: string) => void
  message: string
  setMessage: Dispatch<SetStateAction<string>>
  followupsEnabled: boolean
  setFollowupsEnabled: (v: boolean) => void
  onClose: () => void
  onSave: () => void
  onOpenAiStudio: () => void
}) {
  if (typeof document === 'undefined') return null

  return createPortal(
    <div
      className="dm-modal-backdrop dm-wizard-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section className="dm-wizard-modal" role="dialog" aria-modal="true" aria-labelledby="wizard-title">
        <header className="dm-wizard-header">
          <div className="dm-wizard-brand">
            <span className="dm-wizard-logo"><Layers3 aria-hidden="true" /></span>
            <div>
              <span className="dm-eyebrow">ZENO CAMPAIGN BUILDER</span>
              <h2 id="wizard-title">{editingId ? 'Edit campaign' : 'Create a campaign'}</h2>
            </div>
          </div>
          <button className="dm-modal-close" aria-label="Close campaign builder" onClick={onClose}>
            <X aria-hidden="true" />
          </button>
        </header>

        <nav className="dm-wizard-progress" aria-label="Campaign setup progress">
          {wizardSteps.map((label, index) => (
            <button
              className={`dm-wizard-step ${step === index + 1 ? 'is-current' : ''} ${step > index + 1 ? 'is-done' : ''}`}
              key={label}
              onClick={() => {
                if (index + 1 < step) setStep(index + 1)
              }}
              aria-current={step === index + 1 ? 'step' : undefined}
            >
              <span>{step > index + 1 ? <Check aria-hidden="true" /> : index + 1}</span>
              <small>{label}</small>
            </button>
          ))}
        </nav>

        <div className="dm-wizard-body">
          {step === 1 && (
            <div className="dm-wizard-content">
              <p className="dm-eyebrow">STEP 01 · CAMPAIGN DETAILS</p>
              <h3>Start with a clear goal</h3>
              <p>Give your campaign a name and define who you want to meet.</p>
              <label className="dm-field">
                <span>Campaign name</span>
                <input value={campaignName} onChange={(event) => setCampaignName(event.target.value)} placeholder="e.g. SaaS founders — December" />
              </label>
              <label className="dm-field">
                <span>Audience label</span>
                <input value={audience} onChange={(event) => setAudience(event.target.value)} placeholder="e.g. Product-minded founders" />
              </label>
              <div className="dm-wizard-tip">
                <Sparkles aria-hidden="true" /> A specific audience makes it much easier to write an opener that feels personal.
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="dm-wizard-content">
              <p className="dm-eyebrow">STEP 02 · TARGET AUDIENCE &amp; SENDER</p>
              <h3>Select your lead list</h3>
              <p>Choose which leads to enroll. Messages will send from your connected sender profile.</p>
              <label className="dm-field">
                <span>Lead segment from Lead manager</span>
                <select value={audienceSegment} onChange={(e) => setAudienceSegment(e.target.value)}>
                  <option>Product Hunt &amp; Founder leads (310 leads)</option>
                  <option>Design partner prospects (190 leads)</option>
                  <option>Uncontacted “New” leads (42 leads)</option>
                </select>
              </label>
              <div className="dm-account-choice is-selected" style={{ marginTop: 10 }}>
                <Avatar initials={senderProfile.initials} src={senderProfile.avatar} />
                <span style={{ display: 'grid', flex: 1, gap: 3 }}>
                  <strong>{senderProfile.handle}</strong>
                  <small>{senderProfile.name} · Dedicated sender profile ({senderProfile.health}% health)</small>
                </span>
                <Badge tone="Connected">Active sender</Badge>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="dm-wizard-content">
              <p className="dm-eyebrow">STEP 03 · MESSAGE CONFIGURATION</p>
              <h3>Write a message worth replying to</h3>
              <p>Keep your opener concise, specific, and easy to answer.</p>
              <label className="dm-field">
                <span>Opening message</span>
                <textarea rows={5} value={message} onChange={(event) => setMessage(event.target.value)} />
                <small className="dm-character-count">{message.length} characters · personalization variables supported</small>
              </label>
              <div className="dm-variable-row">
                <button type="button" onClick={() => setMessage((current) => `${current} {{first_name}}`)}>{'{{first_name}}'}</button>
                <button type="button" onClick={() => setMessage((current) => `${current} {{company}}`)}>{'{{company}}'}</button>
                <button type="button" onClick={onOpenAiStudio}>
                  <Sparkles aria-hidden="true" /> Open AI Studio
                </button>
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="dm-wizard-content">
              <p className="dm-eyebrow">STEP 04 · FOLLOW-UP &amp; PACING</p>
              <h3>Give the conversation space</h3>
              <p>Set a gentle follow-up cadence for prospects who miss your first note.</p>
              <div className="dm-followup-toggle">
                <span className="dm-followup-toggle-icon"><Clock3 aria-hidden="true" /></span>
                <span>
                  <strong>Enable thoughtful follow-ups</strong>
                  <small>Stops automatically the instant someone replies.</small>
                </span>
                <button
                  type="button"
                  className={`dm-toggle ${followupsEnabled ? 'is-on' : ''}`}
                  role="switch"
                  aria-checked={followupsEnabled}
                  onClick={() => setFollowupsEnabled(!followupsEnabled)}
                >
                  <span />
                </button>
              </div>
              <div className="dm-wizard-schedule"><span>Follow-up 1</span><strong>After 3 days</strong><span>Share something useful</span></div>
              <div className="dm-wizard-schedule"><span>Follow-up 2</span><strong>After 7 days</strong><span>One final, low-pressure note</span></div>
              <label className="dm-field">
                <span>Daily send limit for this campaign</span>
                <select value={dailyCap} onChange={(e) => setDailyCap(e.target.value)}>
                  <option value="15">15 messages / day</option>
                  <option value="20">20 messages / day</option>
                  <option value="25">25 messages / day</option>
                  <option value="30">30 messages / day</option>
                </select>
              </label>
            </div>
          )}

          {step === 5 && (
            <div className="dm-wizard-content">
              <p className="dm-eyebrow">STEP 05 · REVIEW &amp; LAUNCH</p>
              <h3>Everything looks good</h3>
              <p>Review your campaign summary before launching.</p>
              <div className="dm-review-card">
                <div><span>Campaign</span><strong>{campaignName || 'Untitled campaign'}</strong></div>
                <div><span>Target segment</span><strong>{audienceSegment}</strong></div>
                <div><span>Sender profile</span><strong>{senderProfile.handle}</strong></div>
                <div><span>Daily cap</span><strong>{dailyCap} messages / day</strong></div>
                <div><span>Message</span><p>{message}</p></div>
                <div>
                  <span>Follow-ups</span>
                  <Badge tone={followupsEnabled ? 'Active' : 'neutral'}>
                    {followupsEnabled ? '2 follow-ups enabled' : 'Disabled'}
                  </Badge>
                </div>
              </div>
              <div className="dm-wizard-tip">
                <ShieldCheck aria-hidden="true" /> Xeno paces messages naturally within your active window and stops on reply.
              </div>
            </div>
          )}
        </div>

        <footer className="dm-wizard-footer">
          <span>Step {step} of 5 <ProgressBar value={(step / 5) * 100} /></span>
          <div>
            {step > 1 && (
              <Button variant="outline" icon={ArrowLeft} onClick={() => setStep((current) => current - 1)}>
                Back
              </Button>
            )}
            <Button
              icon={step === 5 ? Send : ArrowRight}
              onClick={() => (step < 5 ? setStep((current) => current + 1) : onSave())}
            >
              {step === 5 ? (editingId ? 'Save changes' : 'Launch campaign') : 'Continue'}
            </Button>
          </div>
        </footer>
      </section>
    </div>,
    document.body,
  )
}
