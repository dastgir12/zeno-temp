'use client'

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDownLeft, ArrowLeft, ArrowRight, BookOpen, ChevronRight, MousePointer2, X } from 'lucide-react'
import { navigation, type PageId } from '../mock-data'
import { GuideScene } from './guide-scene'
import { XenoLogo } from '../ui'

const steps: { page: PageId; title: string; description: string; kicker: string; previewTitle: string; previewDescription: string; action: string; cards: { label: string; value: string; detail: string }[] }[] = [
  { page: 'accounts', title: 'Connect your outreach account', description: 'Open Outreach account and click Connect outreach account (or Connect profile now) to link your signed-in X profile in one click via the Xeno Chrome extension.', kicker: 'STEP 01 · ACCOUNT', previewTitle: 'Outreach account', previewDescription: 'Your connected X profile and network connections.', action: 'Connect profile now', cards: [{ label: '1. Open', value: 'Outreach account', detail: 'In the left sidebar' }, { label: '2. Extension', value: 'Signed in to x.com', detail: 'Detected automatically' }, { label: '3. Connect', value: 'Connect profile now', detail: 'One-click X session link' }] },
  { page: 'discover', title: 'Search for potential leads', description: 'Open Discover leads, pick Keywords (via Apify), Followers, or Following (via your connected X account), enter a keyword or @handle, and click Search leads.', kicker: 'STEP 02 · DISCOVER', previewTitle: 'Find your next great conversation', previewDescription: 'Choose how you want to find people.', action: 'Search leads', cards: [{ label: 'Search mode', value: 'Keywords', detail: 'Topic search via Apify' }, { label: 'Search mode', value: 'Followers', detail: 'Profile audience via X' }, { label: 'Search mode', value: 'Following', detail: 'Accounts followed via X' }] },
  { page: 'discover', title: 'Inspect profiles and save leads', description: 'Click any prospect card to view their bio and counts, bookmark individual matches, or select multiple cards and save them to Lead manager while keeping your search results open.', kicker: 'STEP 03 · SAVE LEADS', previewTitle: 'Your matches', previewDescription: 'Bookmark prospects or bulk save to Lead manager.', action: 'Save to Lead manager', cards: [{ label: 'Inspect', value: 'Profile drawer', detail: 'Bio, location & counts' }, { label: 'Quick save', value: 'Bookmark icon', detail: 'Saves without leaving' }, { label: 'Bulk save', value: 'Save all to Lead manager', detail: 'Stores in Lead manager' }] },
  { page: 'leads', title: 'Organize prospects in Lead manager', description: 'Open Lead manager to search, filter by status or source, review compact follower & following counts, add workspace notes, or import a CSV list.', kicker: 'STEP 04 · LEAD MANAGER', previewTitle: 'Lead manager', previewDescription: 'Keep every prospect organized in Lead manager.', action: 'Add / import leads', cards: [{ label: 'Filter', value: 'Status & Source', detail: 'New, Contacted, Interested' }, { label: 'Metrics', value: 'Followers & Following', detail: 'Compact K / M counts' }, { label: 'Notes', value: 'Lead drawer', detail: 'Track notes & follow-ups' }] },
  { page: 'campaigns', title: 'Launch a new campaign', description: 'Click New campaign from Overview or Campaigns to open the campaign wizard, name your campaign, select your target leads, and configure your sequence.', kicker: 'STEP 05 · CAMPAIGN', previewTitle: 'Campaigns', previewDescription: 'Build and launch outreach sequences.', action: '+ New campaign', cards: [{ label: 'Quick launch', value: 'Wizard modal', detail: 'Open from Overview or Campaigns' }, { label: 'Audience', value: 'Lead segment', detail: 'Target saved prospects' }, { label: 'Safety', value: 'Daily send cap', detail: 'Controlled account pacing' }] },
  { page: 'campaigns', title: 'Personalize openers and follow-ups', description: 'Craft a concise DM opener using variables like {{first_name}} and {{company}}, enable automatic follow-ups that pause on reply, and launch your campaign.', kicker: 'STEP 06 · SEQUENCE', previewTitle: 'Create a campaign', previewDescription: 'Personalize messages and automated follow-ups.', action: 'Launch campaign', cards: [{ label: 'Personalize', value: '{{first_name}}', detail: 'Dynamic lead variables' }, { label: 'Follow-ups', value: 'Auto-pause', detail: 'Stops as soon as they reply' }, { label: 'Start', value: 'Launch campaign', detail: 'Queues from your X profile' }] },
  { page: 'inbox', title: 'Reply to conversations in Inbox', description: 'Open Inbox, choose a conversation thread, draft replies faster with AI Message Studio or templates, and update the lead’s status right beside the chat.', kicker: 'STEP 07 · INBOX', previewTitle: 'Inbox', previewDescription: 'Every reply organized in one place.', action: 'Send', cards: [{ label: '1. Select', value: 'A conversation', detail: 'View message history' }, { label: '2. Compose', value: 'Your reply', detail: 'Or use AI assist' }, { label: '3. Send', value: 'Update status', detail: 'Track conversation progress' }] },
  { page: 'analytics', title: 'Track outreach performance', description: 'Monitor daily DMs sent, seen rates, reply conversions, and top-performing campaigns across Overview and Analytics to optimize your messaging.', kicker: 'STEP 08 · ANALYTICS', previewTitle: 'Analytics', previewDescription: 'Measure your outreach volume and replies.', action: 'Review results', cards: [{ label: 'Volume', value: 'DMs sent', detail: 'Daily & monthly capacity' }, { label: 'Engagement', value: 'Replies & Seen', detail: 'Track active threads' }, { label: 'Optimize', value: 'Reply rate', detail: 'Double down on winners' }] },
]

export function PlatformGuide({ onClose }: { onClose: () => void }) {
  const [stepIndex, setStepIndex] = useState(0)
  const dialogRef = useRef<HTMLElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const targetRef = useRef<HTMLDivElement>(null)
  const [pointer, setPointer] = useState({ left: 0, top: 0, ready: false })
  const step = steps[stepIndex]

  useLayoutEffect(() => {
    const preview = previewRef.current
    const target = targetRef.current
    if (!preview || !target) return
    const updatePointer = () => {
      const previewBounds = preview.getBoundingClientRect()
      const targetBounds = target.getBoundingClientRect()
      setPointer({ left: Math.max(8, Math.min(targetBounds.left - previewBounds.left + targetBounds.width * 0.7, previewBounds.width - 24)), top: targetBounds.bottom - previewBounds.top - 8, ready: true })
    }
    updatePointer()
    const observer = new ResizeObserver(updatePointer)
    observer.observe(preview)
    observer.observe(target)
    window.addEventListener('resize', updatePointer)
    return () => { observer.disconnect(); window.removeEventListener('resize', updatePointer) }
  }, [stepIndex])

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    dialogRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previousOverflow; previous?.focus() }
  }, [])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); return }
    if (event.key === 'ArrowRight') { event.preventDefault(); setStepIndex((current) => Math.min(current + 1, steps.length - 1)); return }
    if (event.key === 'ArrowLeft') { event.preventDefault(); setStepIndex((current) => Math.max(current - 1, 0)); return }
    if (event.key !== 'Tab') return
    const buttons = dialogRef.current?.querySelectorAll<HTMLButtonElement>('button:not([disabled])')
    if (!buttons?.length) return
    if (event.shiftKey && document.activeElement === buttons[0]) { event.preventDefault(); buttons[buttons.length - 1].focus() }
    else if (!event.shiftKey && document.activeElement === buttons[buttons.length - 1]) { event.preventDefault(); buttons[0].focus() }
  }

  if (typeof document === 'undefined') return null

  return createPortal(
    <div className="dm-modal-backdrop dm-guide-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <section ref={dialogRef} className="dm-guide" role="dialog" aria-modal="true" aria-labelledby="guide-title" aria-describedby="guide-description" onKeyDown={handleKeyDown}>
      <header className="dm-guide-header">
        <div className="dm-guide-heading"><span className="dm-guide-logo"><BookOpen aria-hidden="true" /></span><div><span className="dm-guide-label">THE ZENO GUIDE</span><h2 id="guide-title">How Xeno works</h2><p>Step {stepIndex + 1} of {steps.length} <span>·</span> {step.title}</p></div></div>
        <button className="dm-guide-skip" onClick={onClose}>Skip guide <X aria-hidden="true" /></button>
        <div className="dm-guide-progress" role="progressbar" aria-label="Guide progress" aria-valuemin={1} aria-valuemax={steps.length} aria-valuenow={stepIndex + 1}>{steps.map((item, index) => <span key={item.kicker} className={index <= stepIndex ? 'is-complete' : ''} />)}</div>
      </header>
      <div className="dm-guide-scroll">
        <div ref={previewRef} className="dm-guide-preview" aria-hidden="true">
          <div className="dm-guide-preview-sidebar"><div className="dm-guide-preview-brand"><XenoLogo size={22} />Xeno</div>{navigation.map((group) => <div className="dm-guide-preview-group" key={group.section}><span>{group.section}</span>{group.items.map((item) => { const Icon = item.icon; return <div className={`dm-guide-preview-nav ${step.page === item.id ? 'is-current' : ''}`} key={item.id}><Icon /><span>{item.label}</span>{step.page === item.id && <ChevronRight />}</div> })}</div>)}</div>
          <div className="dm-guide-preview-main"><div className="dm-guide-preview-top"><strong>{navigation.map((group) => group.items.find((item) => item.id === step.page)?.label).find(Boolean)}</strong><span><span className="dm-guide-preview-search">Search Xeno...</span><span className="dm-guide-preview-avatar">OC</span></span></div><GuideScene stepIndex={stepIndex} targetRef={targetRef} /></div>
          <div className="dm-guide-pointer" style={{ left: pointer.left, top: pointer.top, opacity: pointer.ready ? 1 : 0 }}><MousePointer2 fill="currentColor" /></div>
        </div>
        <div className="dm-guide-caption" aria-live="polite"><div><span className="dm-guide-caption-label"><ArrowDownLeft aria-hidden="true" /> {step.kicker}</span><h3>{step.title}</h3><p id="guide-description">{step.description}</p></div><span className="dm-guide-count">{String(stepIndex + 1).padStart(2, '0')} <span>/ {String(steps.length).padStart(2, '0')}</span></span></div>
      </div>
      <footer className="dm-guide-footer"><button className="dm-guide-back" disabled={stepIndex === 0} onClick={() => setStepIndex((current) => current - 1)}><ArrowLeft aria-hidden="true" /> Back</button><span className="dm-guide-key-hint">Use <kbd>←</kbd> <kbd>→</kbd> to navigate</span><button className="dm-guide-next" onClick={() => stepIndex === steps.length - 1 ? onClose() : setStepIndex((current) => current + 1)}>{stepIndex === steps.length - 1 ? 'Finish guide' : 'Continue'} <ArrowRight aria-hidden="true" /></button></footer>
    </section>
  </div>,
    document.body,
  )
}
