'use client'

import { useEffect, useState } from 'react'
import { useTheme } from '@/components/providers'

import { useXenoAuth } from '@/lib/auth-client'
import {
  DEFAULT_NOTIFICATION_PREFS,
  loadNotificationPrefs,
  saveNotificationPrefs,
} from '@/lib/notifications'
import { usePrimarySender } from '@/lib/use-xeno-queries'
import { DEFAULT_THEME_ID, THEME_OPTIONS } from '@/lib/theme'
import {
  ArrowRight,
  Bell,
  Camera,
  Check,
  Palette,
  Users,
} from 'lucide-react'

import {
  senderProfile,
} from '../mock-data'
import {
  Avatar,
  Button,
  getInitials,
  Modal,
  PageHeading,
  Panel,
  PLACEHOLDER_AVATARS,
} from '../ui'

const settingsTabs = ['Profile', 'Appearance', 'Notifications']

export function SettingsPage({
  onToast,
  profilePhoto = '/placeholder-user.jpg',
  onChangeProfilePhoto,
}: {
  onToast: (message: string) => void
  profilePhoto?: string
  onChangeProfilePhoto?: (url: string) => void
}) {
  const { theme, setTheme } = useTheme()
  const auth = useXenoAuth()
  const { account: liveAccount } = usePrimarySender()
  const [active, setActive] = useState('Profile')
  const [name, setName] = useState(auth.user?.name || 'Olivia Chen')
  const [email, setEmail] = useState(auth.user?.email || 'olivia@layerstudio.co')

  useEffect(() => {
    if (!auth.user) return
    setName(auth.user.name)
    setEmail(auth.user.email)
  }, [auth.user])

  const profileInitials = getInitials(name || email || 'OC', 'OC')
  const activeSenderHandle = liveAccount ? `@${liveAccount.screenName}` : senderProfile.handle
  const [switches, setSwitches] = useState<Record<string, boolean>>({
    'reply-notification': DEFAULT_NOTIFICATION_PREFS.replyNotification,
    'discovery-updates': DEFAULT_NOTIFICATION_PREFS.discoveryUpdates,
    'campaign-activity': DEFAULT_NOTIFICATION_PREFS.campaignActivity,
    'account-alerts': DEFAULT_NOTIFICATION_PREFS.accountAlerts,
    'quiet-hours': DEFAULT_NOTIFICATION_PREFS.quietHours,
  })

  useEffect(() => {
    const prefs = loadNotificationPrefs()
    setSwitches({
      'reply-notification': prefs.replyNotification,
      'discovery-updates': prefs.discoveryUpdates,
      'campaign-activity': prefs.campaignActivity,
      'account-alerts': prefs.accountAlerts,
      'quiet-hours': prefs.quietHours,
    })
  }, [])

  // Modals
  const [photoModalOpen, setPhotoModalOpen] = useState(false)

  const toggle = (key: string) => setSwitches((current) => ({ ...current, [key]: !current[key] }))

  const avatarChoices = [
    { label: 'Default photo', url: '/placeholder-user.jpg' },
    { label: 'Violet placeholder', url: PLACEHOLDER_AVATARS.violet },
    { label: 'Mint placeholder', url: PLACEHOLDER_AVATARS.mint },
    { label: 'Peach placeholder', url: PLACEHOLDER_AVATARS.peach },
    { label: 'Sky placeholder', url: PLACEHOLDER_AVATARS.sky },
    { label: 'Gold placeholder', url: PLACEHOLDER_AVATARS.gold },
  ]

  return (
    <div className="dm-page-stack">
      <PageHeading
        title="Settings"
        description="Configure your Xeno profile, appearance, and notifications."
      />

      <div className="dm-settings-layout">
        <aside className="dm-settings-sidebar">
          <span className="dm-sidebar-title">XENO SETTINGS</span>
          {settingsTabs.map((tab) => (
            <button key={tab} className={active === tab ? 'is-selected' : ''} onClick={() => setActive(tab)}>
              {tab === 'Profile' ? (
                <Users aria-hidden="true" />
              ) : tab === 'Appearance' ? (
                <Palette aria-hidden="true" />
              ) : (
                <Bell aria-hidden="true" />
              )}
              {tab}
              <ArrowRight aria-hidden="true" className="dm-settings-nav-arrow" />
            </button>
          ))}
          <div className="dm-settings-sidebar-note">
            <Avatar initials={profileInitials} src={profilePhoto} size="small" alt={name} />
            <div><strong>{name}</strong><small>{auth.isAuthenticated ? `${auth.tenant?.plan ?? 'pro'} plan` : 'Demo mode'}</small></div>
          </div>
        </aside>

        <section className="dm-settings-content">
          {active === 'Profile' && (
            <Panel title="Your profile" description="Update your personal details and workspace avatar.">
              <div className="dm-profile-preview">
                <Avatar initials={profileInitials} src={profilePhoto} size="large" alt={name} />
                <div><strong>{name}</strong><span>Workspace owner · {activeSenderHandle}</span></div>
                <Button variant="outline" icon={Camera} onClick={() => setPhotoModalOpen(true)}>Change photo</Button>
              </div>
              <label className="dm-field"><span>Full name</span><input value={name} onChange={(event) => setName(event.target.value)} /></label>
              <label className="dm-field"><span>Email address</span><input type="email" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
              <label className="dm-field">
                <span>Role</span>
                <select defaultValue="Founder">
                  <option>Founder</option>
                  <option>Growth lead</option>
                  <option>Marketing</option>
                  <option>Team member</option>
                </select>
              </label>
              <div className="dm-settings-footer">
                <span>Last updated just now</span>
                <Button icon={Check} onClick={() => onToast('Profile settings saved')}>Save changes</Button>
              </div>
            </Panel>
          )}

          {active === 'Appearance' && (
            <Panel title="Theme color" description="Choose an accent palette. Changes apply immediately across the entire workspace.">
              <div className="dm-theme-grid" role="radiogroup" aria-label="Theme color">
                {THEME_OPTIONS.map((option) => {
                  const selected = theme === option.id
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`dm-theme-card ${selected ? 'is-selected' : ''}`}
                      onClick={() => {
                        setTheme(option.id)
                        onToast(`Theme changed to ${option.name}`)
                      }}
                    >
                      <span
                        className="dm-theme-swatch"
                        style={{
                          background: `linear-gradient(145deg, ${option.accent}, ${option.swatch})`,
                        }}
                      >
                        {selected && <Check aria-hidden="true" />}
                      </span>
                      <span className="dm-theme-meta">
                        <strong>{option.name}</strong>
                        <small>{option.description}</small>
                      </span>
                    </button>
                  )
                })}
              </div>
              <div className="dm-settings-footer">
                <span>Saved automatically in your browser</span>
                <Button
                  variant="outline"
                  onClick={() => {
                    setTheme(DEFAULT_THEME_ID)
                    onToast('Theme reset to Midnight Navy')
                  }}
                >
                  Reset to default
                </Button>
              </div>
            </Panel>
          )}

          {active === 'Notifications' && (
            <Panel title="In-app notifications" description="Choose which active workspace alerts appear in your Bell feed and toast popups.">
              <div className="dm-notification-options">
                {[
                  {
                    id: 'reply-notification',
                    label: 'New inbox replies & DMs',
                    text: 'Alert when unread messages arrive in Inbox or direct messages finish sending.',
                  },
                  {
                    id: 'discovery-updates',
                    label: 'Lead discovery updates',
                    text: 'Alert when keyword or profile discovery jobs complete, fail, or save to Lead manager.',
                  },
                  {
                    id: 'campaign-activity',
                    label: 'Campaign & sending limits',
                    text: 'Alert when campaigns are updated, paused, or sending limits are saved.',
                  },
                  {
                    id: 'account-alerts',
                    label: 'Outreach account alerts',
                    text: 'Alert when your connected X session needs re-authentication or follow actions complete.',
                  },
                  {
                    id: 'quiet-hours',
                    label: 'Quiet mode (Bell feed only)',
                    text: 'Silence success popup toasts while still recording enabled alerts in the Bell menu.',
                  },
                ].map((item) => (
                  <div className="dm-setting-line" key={item.id}>
                    <div><strong>{item.label}</strong><p>{item.text}</p></div>
                    <button
                      type="button"
                      className={`dm-toggle ${switches[item.id] ? 'is-on' : ''}`}
                      role="switch"
                      aria-checked={switches[item.id]}
                      onClick={() => toggle(item.id)}
                    >
                      <span />
                    </button>
                  </div>
                ))}
              </div>
              <div className="dm-settings-footer">
                <span>Applies to in-app Bell &amp; popup alerts</span>
                <Button
                  icon={Check}
                  onClick={() => {
                    saveNotificationPrefs({
                      replyNotification: Boolean(switches['reply-notification']),
                      discoveryUpdates: Boolean(switches['discovery-updates']),
                      campaignActivity: Boolean(switches['campaign-activity']),
                      accountAlerts: Boolean(switches['account-alerts']),
                      quietHours: Boolean(switches['quiet-hours']),
                    })
                    onToast('Notification preferences saved')
                  }}
                >
                  Save changes
                </Button>
              </div>
            </Panel>
          )}

        </section>
      </div>

      <Modal
        open={photoModalOpen}
        onClose={() => setPhotoModalOpen(false)}
        icon={Camera}
        eyebrow="PROFILE AVATAR"
        title="Choose placeholder avatar"
        description="Select a placeholder image for your Xeno profile across the sidebar and top bar."
      >
        <div className="dm-photo-grid">
          {avatarChoices.map((choice) => (
            <button
              key={choice.url}
              type="button"
              className={`dm-photo-option ${profilePhoto === choice.url ? 'is-selected' : ''}`}
              onClick={() => {
                onChangeProfilePhoto?.(choice.url)
                setPhotoModalOpen(false)
                onToast(`Updated avatar to ${choice.label.toLowerCase()}`)
              }}
            >
              <img src={choice.url} alt={choice.label} />
              <span>{choice.label}</span>
            </button>
          ))}
        </div>
      </Modal>
    </div>
  )
}
