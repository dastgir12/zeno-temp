'use client'

import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import {
  AlertTriangle,
  Bell,
  BookOpen,
  Check,
  ChevronDown,
  Command,
  KeyRound,
  Layers3,
  LogIn,
  LogOut,
  Menu,
  MessageSquareText,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings2,
  Sparkles,
  UserCheck,
  UsersRound,
  X,
} from 'lucide-react'
import { useXenoApiKey } from '@/lib/api-client'
import { useXenoAuth } from '@/lib/auth-client'
import {
  DEFAULT_NOTIFICATION_PREFS,
  formatNotificationAge,
  inferNotificationMeta,
  loadNotificationPrefs,
  loadNotifications,
  loadSeenNotificationKeys,
  saveNotifications,
  saveSeenNotificationKeys,
  shouldRecordToastNotification,
  type InAppNotification,
  type NotificationPrefs,
} from '@/lib/notifications'
import { usePrimarySender, useXenoInbox, useXenoJobs } from '@/lib/use-xeno-queries'
import {
  campaigns,
  leads,
  navigation,
  pageHref,
  senderProfile,
  type NavigationContext,
  type PageId,
} from '../mock-data'
import { AuthModal } from '../auth/auth-modal'
import { PlatformGuide } from '../guide/platform-guide'
import { Avatar, Button, getInitials, Modal, XenoLogo } from '../ui'

const ROUTE_TITLES: { match: (p: string) => boolean; title: string }[] = [
  { match: (p) => p === '/', title: 'Overview' },
  { match: (p) => p.startsWith('/sender'), title: 'Outreach account' },
  { match: (p) => p.startsWith('/discover'), title: 'Discover leads' },
  { match: (p) => p.startsWith('/leads'), title: 'Lead manager' },
  { match: (p) => p.startsWith('/campaigns'), title: 'Campaigns' },
  { match: (p) => p.startsWith('/inbox'), title: 'Inbox' },
  { match: (p) => p.startsWith('/followups'), title: 'Follow-up flows' },
  { match: (p) => p.startsWith('/studio'), title: 'AI message studio' },
  { match: (p) => p.startsWith('/templates'), title: 'Templates' },
  { match: (p) => p.startsWith('/analytics'), title: 'Analytics' },
  { match: (p) => p.startsWith('/integrations'), title: 'Integrations' },
  { match: (p) => p.startsWith('/settings'), title: 'Settings' },
]

interface XenoShellContextValue {
  notify: (message: string, type?: 'success' | 'error') => void
  navigate: (page: PageId, context?: NavigationContext) => void
  profilePhoto: string
  setProfilePhoto: (url: string) => void
  openApiKeyModal: () => void
  openAuthModal: () => void
  hasApiKey: boolean
}

const XenoShellContext = createContext<XenoShellContextValue | null>(null)

export function useXenoShell(): XenoShellContextValue {
  const ctx = useContext(XenoShellContext)
  if (!ctx) throw new Error('useXenoShell must be used inside XenoShell')
  return ctx
}

export function XenoShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() || '/'
  const router = useRouter()
  const { apiKey, saveApiKey } = useXenoApiKey()
  const auth = useXenoAuth()

  const [profilePhoto, setProfilePhoto] = useState('/placeholder-user.jpg')
  const [searchOpen, setSearchOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const notificationWrapRef = useRef<HTMLDivElement>(null)
  const [notifications, setNotifications] = useState<InAppNotification[]>([])
  const [notificationPrefs, setNotificationPrefs] = useState<NotificationPrefs>(DEFAULT_NOTIFICATION_PREFS)
  const seenJobIdsRef = useRef<Set<string>>(new Set())
  const seenJobsHydratedRef = useRef(false)
  const seenInboxKeysRef = useRef<Set<string>>(new Set())
  const seenInboxHydratedRef = useRef(false)
  const [profileMenuOpen, setProfileMenuOpen] = useState(false)
  const profileMenuRef = useRef<HTMLDivElement>(null)
  const [guideOpen, setGuideOpen] = useState(false)
  const [authModalOpen, setAuthModalOpen] = useState(false)
  const [apiKeyModalOpen, setApiKeyModalOpen] = useState(false)
  const [draftApiKey, setDraftApiKey] = useState('')
  const [navTooltip, setNavTooltip] = useState<{ text: string; top: number; left: number } | null>(null)

  const isStandaloneAuthRoute = pathname === '/signin' || pathname === '/signup'
  const { account: liveAccount } = usePrimarySender()
  const liveJobsQuery = useXenoJobs(undefined, {
    refetchIntervalMs: !isStandaloneAuthRoute && auth.isAuthenticated ? 30_000 : undefined,
  })
  const liveInboxQuery = useXenoInbox(
    !isStandaloneAuthRoute && auth.isAuthenticated ? liveAccount?.id : undefined,
    { refetchIntervalMs: 45_000 },
  )

  useEffect(() => {
    setNotifications(loadNotifications())
    setNotificationPrefs(loadNotificationPrefs())
    seenJobIdsRef.current = new Set(loadSeenNotificationKeys('xeno.seenNotificationJobIds.v1'))
    seenInboxKeysRef.current = new Set(loadSeenNotificationKeys('xeno.seenNotificationInbox.v1'))

    const syncPrefs = () => setNotificationPrefs(loadNotificationPrefs())
    window.addEventListener('xeno-notification-prefs-change', syncPrefs)
    window.addEventListener('storage', syncPrefs)
    return () => {
      window.removeEventListener('xeno-notification-prefs-change', syncPrefs)
      window.removeEventListener('storage', syncPrefs)
    }
  }, [])

  const pushNotification = useCallback(
    (input: Omit<InAppNotification, 'id' | 'createdAt' | 'read'> & { id?: string; createdAt?: number }) => {
      setNotifications((prev) => {
        if (input.dedupeKey && prev.some((item) => item.dedupeKey === input.dedupeKey)) {
          return prev
        }
        const nextItem: InAppNotification = {
          id: input.id ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          title: input.title,
          detail: input.detail,
          tone: input.tone,
          category: input.category,
          createdAt: input.createdAt ?? Date.now(),
          read: false,
          href: input.href,
          context: input.context,
          dedupeKey: input.dedupeKey,
        }
        const next = [nextItem, ...prev].slice(0, 25)
        saveNotifications(next)
        return next
      })
    },
    [],
  )

  const markNotificationRead = useCallback((id: string) => {
    setNotifications((prev) => {
      const next = prev.map((item) => (item.id === id ? { ...item, read: true } : item))
      saveNotifications(next)
      return next
    })
  }, [])

  const markAllNotificationsRead = useCallback(() => {
    setNotifications((prev) => {
      const next = prev.map((item) => (item.read ? item : { ...item, read: true }))
      saveNotifications(next)
      return next
    })
  }, [])

  const clearAllNotifications = useCallback(() => {
    setNotifications([])
    saveNotifications([])
  }, [])

  const notify = useCallback(
    (message: string, type: 'success' | 'error' = 'success') => {
      if (type === 'error') {
        toast.error(message)
      } else if (!notificationPrefs.quietHours) {
        toast.success(message)
      }

      if (shouldRecordToastNotification(message)) {
        const meta = inferNotificationMeta(message, type)
        const enabled =
          meta.category === 'reply'
            ? notificationPrefs.replyNotification
            : meta.category === 'discovery'
              ? notificationPrefs.discoveryUpdates
              : meta.category === 'campaign'
                ? notificationPrefs.campaignActivity
                : meta.category === 'account'
                  ? notificationPrefs.accountAlerts
                  : true
        if (enabled) {
          pushNotification({
            title: message,
            tone: meta.tone,
            category: meta.category,
            href: meta.href,
          })
        }
      }
    },
    [
      notificationPrefs.accountAlerts,
      notificationPrefs.campaignActivity,
      notificationPrefs.discoveryUpdates,
      notificationPrefs.quietHours,
      notificationPrefs.replyNotification,
      pushNotification,
    ],
  )

  const navigate = useCallback(
    (page: PageId, context: NavigationContext = {}) => {
      setMobileNavOpen(false)
      setSearchOpen(false)
      setSearch('')
      router.push(pageHref(page, context))
    },
    [router],
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setSearchOpen((current) => !current)
      }
      if (event.key === 'Escape') {
        setSearchOpen(false)
        setNotificationsOpen(false)
        setMobileNavOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    try {
      if (window.localStorage.getItem('xeno-sidebar-collapsed') === 'true') {
        setSidebarCollapsed(true)
      }
    } catch {
      // Ignore storage errors
    }
  }, [])

  const toggleSidebarCollapsed = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev
      try {
        window.localStorage.setItem('xeno-sidebar-collapsed', String(next))
      } catch {
        // Ignore storage errors
      }
      return next
    })
  }, [])

  useEffect(() => {
    if (!notificationsOpen) return
    const onMouseDown = (event: MouseEvent) => {
      if (notificationWrapRef.current && !notificationWrapRef.current.contains(event.target as Node)) {
        setNotificationsOpen(false)
      }
    }
    window.addEventListener('mousedown', onMouseDown)
    return () => window.removeEventListener('mousedown', onMouseDown)
  }, [notificationsOpen])

  useEffect(() => {
    if (!liveAccount || isStandaloneAuthRoute || !auth.isAuthenticated) return
    if (!notificationPrefs.accountAlerts) return
    const state = liveAccount.health?.state
    if (!state || state === 'healthy') return
    const label =
      state === 'needs_reauth'
        ? `Reconnect @${liveAccount.screenName}`
        : state === 'suspended'
          ? `@${liveAccount.screenName} is suspended`
          : state === 'disabled'
            ? `@${liveAccount.screenName} is disabled`
            : `Session check needed for @${liveAccount.screenName}`
    pushNotification({
      title: label,
      detail: liveAccount.health.detail || 'Open Outreach account to review connection status.',
      tone: state === 'stale' ? 'warning' : 'error',
      category: 'account',
      href: 'accounts',
      dedupeKey: `acct-health:${liveAccount.id}:${state}`,
    })
  }, [auth.isAuthenticated, isStandaloneAuthRoute, liveAccount, notificationPrefs.accountAlerts, pushNotification])

  useEffect(() => {
    const jobs = liveJobsQuery.data
    if (!jobs || isStandaloneAuthRoute || !auth.isAuthenticated) return
    const isInitial = !seenJobsHydratedRef.current
    seenJobsHydratedRef.current = true
    const now = Date.now()
    let added = false

    for (const job of jobs) {
      if (job.status !== 'succeeded' && job.status !== 'failed') continue
      const key = `${job.id}:${job.status}`
      if (seenJobIdsRef.current.has(key)) continue
      seenJobIdsRef.current.add(key)
      added = true

      const finishedAt = job.finishedAt ?? job.createdAt
      const isRecent = now - finishedAt < 120_000
      if (isInitial && !isRecent) continue
      if (job.type === 'inbox.sync') continue

      if (job.type === 'leads.discover' && notificationPrefs.discoveryUpdates) {
        const ok = job.status === 'succeeded'
        pushNotification({
          title: ok ? 'Lead discovery completed' : 'Lead discovery failed',
          detail: ok
            ? 'Matching X profiles are ready to review.'
            : 'Unable to fetch leads for your recent search.',
          tone: ok ? 'success' : 'error',
          category: 'discovery',
          href: 'discover',
          createdAt: finishedAt,
          dedupeKey: `job:${key}`,
        })
      } else if (job.type === 'dm.send' && notificationPrefs.replyNotification) {
        const ok = job.status === 'succeeded'
        pushNotification({
          title: ok ? 'Direct message delivered' : 'Direct message failed',
          detail: ok ? 'Your DM was sent via your connected X account.' : 'Check Outreach account or retry in Inbox.',
          tone: ok ? 'success' : 'error',
          category: 'reply',
          href: 'inbox',
          createdAt: finishedAt,
          dedupeKey: `job:${key}`,
        })
      } else if (job.type === 'follow' && job.status === 'succeeded' && notificationPrefs.accountAlerts) {
        pushNotification({
          title: 'Follow completed',
          detail: 'Your follow action finished on X.',
          tone: 'success',
          category: 'account',
          href: 'leads',
          createdAt: finishedAt,
          dedupeKey: `job:${key}`,
        })
      }
    }

    if (added) {
      saveSeenNotificationKeys('xeno.seenNotificationJobIds.v1', seenJobIdsRef.current)
    }
  }, [
    auth.isAuthenticated,
    isStandaloneAuthRoute,
    liveJobsQuery.data,
    notificationPrefs.accountAlerts,
    notificationPrefs.discoveryUpdates,
    notificationPrefs.replyNotification,
    pushNotification,
  ])

  useEffect(() => {
    const inbox = liveInboxQuery.data
    if (!inbox || isStandaloneAuthRoute || !auth.isAuthenticated) return
    const isInitial = !seenInboxHydratedRef.current
    seenInboxHydratedRef.current = true
    if (!notificationPrefs.replyNotification) return

    let added = false
    for (const conv of inbox.conversations ?? []) {
      if (!conv.isUnread && conv.unreadCount <= 0) continue
      const msgKey = `${conv.conversationId}:${conv.lastMessage?.id ?? conv.unreadCount}`
      if (seenInboxKeysRef.current.has(msgKey)) continue
      seenInboxKeysRef.current.add(msgKey)
      added = true

      const peer = conv.participants.find((p) => p.userId !== liveAccount?.xUserId) ?? conv.participants[0]
      const senderLabel = peer?.screenName ? `@${peer.screenName}` : peer?.name || 'a lead'
      const preview = conv.lastMessage?.text?.trim()
      const title = `New message from ${senderLabel}`

      pushNotification({
        title,
        detail: preview ? (preview.length > 72 ? `${preview.slice(0, 72)}…` : preview) : 'Unread message in Inbox',
        tone: 'info',
        category: 'reply',
        href: 'inbox',
        createdAt: conv.lastMessage?.createdAt ?? Date.now(),
        dedupeKey: `inbox:${msgKey}`,
      })

      if (!isInitial && !notificationPrefs.quietHours) {
        toast.info(title)
      }
    }

    if (added) {
      saveSeenNotificationKeys('xeno.seenNotificationInbox.v1', seenInboxKeysRef.current)
    }
  }, [
    auth.isAuthenticated,
    isStandaloneAuthRoute,
    liveAccount?.xUserId,
    liveInboxQuery.data,
    notificationPrefs.quietHours,
    notificationPrefs.replyNotification,
    pushNotification,
  ])

  const unreadCount = notifications.filter((n) => !n.read).length

  useEffect(() => {
    if (!profileMenuOpen) return
    const onMouseDown = (event: MouseEvent) => {
      if (profileMenuRef.current && !profileMenuRef.current.contains(event.target as Node)) {
        setProfileMenuOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setProfileMenuOpen(false)
    }
    window.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [profileMenuOpen])

  const currentTitle = ROUTE_TITLES.find((r) => r.match(pathname))?.title ?? 'Xeno'

  const filteredNavigation = navigation.map((group) => ({
    ...group,
    items: group.items.filter((item) =>
      `${item.label} ${group.section}`.toLowerCase().includes(search.toLowerCase()),
    ),
  }))

  const matchingCampaigns = search.trim()
    ? campaigns.filter((c) => `${c.name} ${c.audience}`.toLowerCase().includes(search.toLowerCase()))
    : []

  const matchingLeads = search.trim()
    ? leads.filter((l) => `${l.name} ${l.handle} ${l.company}`.toLowerCase().includes(search.toLowerCase()))
    : []

  const isNavActive = (href: string) => (href === '/' ? pathname === '/' : pathname.startsWith(href))

  useEffect(() => {
    if (!isStandaloneAuthRoute && auth.ready && !auth.isAuthenticated) {
      router.replace('/signin')
    }
  }, [isStandaloneAuthRoute, auth.ready, auth.isAuthenticated, router])
  const userInitials = getInitials(auth.user?.name || auth.user?.email || senderProfile.name)

  return (
    <XenoShellContext.Provider
      value={{
        notify,
        navigate,
        profilePhoto,
        setProfilePhoto,
        openApiKeyModal: () => {
          setDraftApiKey(apiKey)
          setApiKeyModalOpen(true)
        },
        openAuthModal: () => setAuthModalOpen(true),
        hasApiKey: Boolean(apiKey),
      }}
    >
      {isStandaloneAuthRoute ? (
        children
      ) : !auth.ready || !auth.isAuthenticated ? null : (
        <div className={`dm-app ${sidebarCollapsed ? 'is-sidebar-collapsed' : ''}`}>
          <a href="#main-content" className="dm-skip-link">
            Skip to main content
          </a>
          {mobileNavOpen && (
            <button className="dm-mobile-scrim" aria-label="Close navigation" onClick={() => setMobileNavOpen(false)} />
          )}

          <aside className={`dm-sidebar ${mobileNavOpen ? 'is-open' : ''} ${sidebarCollapsed ? 'is-collapsed' : ''}`}>
            <div className="dm-brand-row">
              <XenoLogo size={29} className="dm-brand-logo" />
              <span className="dm-brand-name">
                Xe<span>no</span>
              </span>
              <button
                type="button"
                className="dm-sidebar-collapse-btn"
                aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                onClick={toggleSidebarCollapsed}
              >
                {sidebarCollapsed ? <PanelLeftOpen aria-hidden="true" /> : <PanelLeftClose aria-hidden="true" />}
              </button>
              <button className="dm-mobile-close" aria-label="Close navigation" onClick={() => setMobileNavOpen(false)}>
                <X aria-hidden="true" />
              </button>
            </div>

            <nav className="dm-sidebar-nav" aria-label="Main navigation">
              {navigation.map((group) => (
                <div className="dm-nav-group" key={group.section}>
                  <span className="dm-nav-section-label">{group.section}</span>
                  {group.items.map((item) => {
                    const Icon = item.icon
                    const active = isNavActive(item.href)
                    const isDisabled = 'disabled' in item && Boolean(item.disabled)
                    const disabledReason =
                      'disabledReason' in item && typeof item.disabledReason === 'string'
                        ? item.disabledReason
                        : 'This feature is under development'

                    if (isDisabled) {
                      const showTooltip = (el: HTMLElement) => {
                        const rect = el.getBoundingClientRect()
                        setNavTooltip({
                          text: disabledReason,
                          top: rect.top + rect.height / 2,
                          left: rect.right + 10,
                        })
                      }
                      return (
                        <button
                          key={item.id}
                          type="button"
                          aria-disabled="true"
                          aria-label={`${item.label} (${disabledReason})`}
                          className="dm-nav-item is-disabled"
                          onMouseEnter={(e) => showTooltip(e.currentTarget)}
                          onMouseLeave={() => setNavTooltip(null)}
                          onFocus={(e) => showTooltip(e.currentTarget)}
                          onBlur={() => setNavTooltip(null)}
                          onClick={(e) => {
                            e.preventDefault()
                            showTooltip(e.currentTarget)
                          }}
                        >
                          <Icon aria-hidden="true" />
                          <span>{item.label}</span>
                        </button>
                      )
                    }

                    return (
                      <Link
                        key={item.id}
                        href={item.href}
                        title={sidebarCollapsed ? item.label : undefined}
                        aria-label={item.label}
                        className={`dm-nav-item ${active ? 'is-active' : ''}`}
                        aria-current={active ? 'page' : undefined}
                        onClick={() => setMobileNavOpen(false)}
                      >
                        <Icon aria-hidden="true" />
                        <span>{item.label}</span>
                      </Link>
                    )
                  })}
                </div>
              ))}
            </nav>

            <div className="dm-sidebar-spacer" />
            <div className="dm-sidebar-footer">
              {auth.isAuthenticated || apiKey ? (
                <button
                  type="button"
                  title={sidebarCollapsed ? 'Sign out' : undefined}
                  aria-label="Sign out"
                  className="dm-nav-item dm-signout-btn"
                  onClick={() => {
                    void auth.logout()
                    saveApiKey('')
                    setMobileNavOpen(false)
                    notify('Signed out of Xeno')
                    router.push('/signin')
                  }}
                >
                  <LogOut aria-hidden="true" />
                  <span>Sign out</span>
                </button>
              ) : (
                <button
                  type="button"
                  title={sidebarCollapsed ? 'Sign in' : undefined}
                  aria-label="Sign in"
                  className="dm-nav-item dm-signout-btn"
                  onClick={() => {
                    setMobileNavOpen(false)
                    router.push('/signin')
                  }}
                >
                  <LogIn aria-hidden="true" />
                  <span>Sign in</span>
                </button>
              )}
            </div>
          </aside>

          <div className="dm-main-shell">
            <header className="dm-topbar">
              <div className="dm-topbar-left">
                <button className="dm-mobile-menu" aria-label="Open navigation" onClick={() => setMobileNavOpen(true)}>
                  <Menu aria-hidden="true" />
                </button>
                <div className="dm-breadcrumb">
                  <Link href="/" className="dm-breadcrumb-home">Xeno</Link>
                  <span className="dm-breadcrumb-slash">/</span>
                  <strong>{currentTitle}</strong>
                </div>
              </div>

              <div className="dm-topbar-actions">
                <button className="dm-guide-trigger" onClick={() => setGuideOpen(true)}>
                  <BookOpen aria-hidden="true" />
                  <span>Guide</span>
                </button>
                <button className="dm-global-search" onClick={() => setSearchOpen(true)}>
                  <Search aria-hidden="true" />
                  <span>Search Xeno...</span>
                  <kbd>⌘ K</kbd>
                </button>

                <div className="dm-notification-wrap" ref={notificationWrapRef}>
                  <button
                    type="button"
                    className={`dm-topbar-icon ${notificationsOpen ? 'is-active' : ''}`}
                    aria-label={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}
                    aria-expanded={notificationsOpen}
                    onClick={() => setNotificationsOpen((current) => !current)}
                  >
                    <Bell aria-hidden="true" />
                    {unreadCount > 0 && (
                      <span className="dm-topbar-badge" aria-hidden="true">
                        {unreadCount > 9 ? '9+' : unreadCount}
                      </span>
                    )}
                  </button>
                  {notificationsOpen && (
                    <div className="dm-notification-popover" role="dialog" aria-label="In-app notifications">
                      <div className="dm-popover-head">
                        <div className="dm-popover-title-row">
                          <strong>Notifications</strong>
                          {unreadCount > 0 && <span className="dm-popover-unread-pill">{unreadCount} new</span>}
                        </div>
                        <div className="dm-popover-actions">
                          {unreadCount > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                markAllNotificationsRead()
                                toast.success('All notifications marked as read')
                              }}
                            >
                              Mark all read
                            </button>
                          )}
                          {notifications.length > 0 && (
                            <button
                              type="button"
                              className="dm-popover-clear-btn"
                              onClick={() => {
                                clearAllNotifications()
                              }}
                            >
                              Clear
                            </button>
                          )}
                        </div>
                      </div>
                      {notifications.length === 0 ? (
                        <div className="dm-notification-empty">
                          <strong>You’re all caught up</strong>
                          <small>Updates from discovery, campaigns, DMs, and inbox replies appear here.</small>
                        </div>
                      ) : (
                        <div className="dm-notification-list">
                          {notifications.slice(0, 15).map((item) => {
                            const markTone =
                              item.tone === 'error'
                                ? 'rose'
                                : item.tone === 'warning'
                                  ? 'amber'
                                  : item.category === 'reply' || item.tone === 'success'
                                    ? 'mint'
                                    : 'violet'
                            const Icon =
                              item.category === 'reply'
                                ? MessageSquareText
                                : item.category === 'discovery'
                                  ? Sparkles
                                  : item.category === 'campaign'
                                    ? Layers3
                                    : item.tone === 'warning' || item.tone === 'error'
                                      ? AlertTriangle
                                      : Check
                            return (
                              <button
                                key={item.id}
                                type="button"
                                className={`dm-notification-item dm-notification-btn ${item.read ? '' : 'is-unread'}`}
                                onClick={() => {
                                  markNotificationRead(item.id)
                                  setNotificationsOpen(false)
                                  if (item.href) {
                                    navigate(item.href, item.context)
                                  }
                                }}
                              >
                                <span className={`dm-notification-mark dm-notification-mark--${markTone}`}>
                                  <Icon aria-hidden="true" />
                                </span>
                                <span className="dm-notification-copy">
                                  <strong>{item.title}</strong>
                                  <small>
                                    {item.detail ? `${item.detail} · ` : ''}
                                    {formatNotificationAge(item.createdAt)}
                                  </small>
                                </span>
                                {!item.read && <span className="dm-notification-unread-dot" aria-label="Unread" />}
                              </button>
                            )
                          })}
                        </div>
                      )}
                      <div className="dm-notifications-footer">
                        <button
                          type="button"
                          className="dm-notifications-link"
                          onClick={() => {
                            setNotificationsOpen(false)
                            navigate('inbox')
                          }}
                        >
                          Open inbox <span>→</span>
                        </button>
                        <button
                          type="button"
                          className="dm-notifications-pref-link"
                          onClick={() => {
                            setNotificationsOpen(false)
                            navigate('settings')
                          }}
                        >
                          Preferences
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="dm-profile-menu-wrap" ref={profileMenuRef}>
                  <button
                    type="button"
                    className={`dm-topbar-profile-trigger ${profileMenuOpen ? 'is-open' : ''}`}
                    aria-label="Open user profile menu"
                    aria-haspopup="menu"
                    aria-expanded={profileMenuOpen}
                    onClick={() => setProfileMenuOpen((current) => !current)}
                  >
                    <Avatar initials={userInitials} src={profilePhoto} size="small" alt={auth.user?.name ?? senderProfile.name} />
                    <ChevronDown aria-hidden="true" className="dm-topbar-profile-chevron" />
                  </button>
                  {profileMenuOpen && (
                    <div className="dm-profile-dropdown" role="menu" aria-label="User profile menu">
                      <div className="dm-profile-dropdown-head">
                        <Avatar
                          initials={userInitials}
                          src={profilePhoto}
                          alt={auth.user?.name ?? senderProfile.name}
                        />
                        <div>
                          <strong>{auth.user?.name ?? senderProfile.name}</strong>
                          <small>{auth.user?.email ?? (apiKey ? 'API key session' : 'Demo mode')}</small>
                        </div>
                      </div>
                      <div className="dm-profile-dropdown-list">
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setProfileMenuOpen(false)
                            navigate('settings')
                          }}
                        >
                          <span className="dm-profile-menu-icon"><Settings2 aria-hidden="true" /></span>
                          <span>Settings</span>
                        </button>
                      </div>
                      {(auth.isAuthenticated || apiKey) && (
                        <>
                          <div className="dm-profile-dropdown-divider" />
                          <button
                            type="button"
                            role="menuitem"
                            className="dm-profile-signout-item"
                            onClick={() => {
                              setProfileMenuOpen(false)
                              void auth.logout()
                              saveApiKey('')
                              notify('Signed out of Xeno')
                              router.push('/signin')
                            }}
                          >
                            <span className="dm-profile-menu-icon"><LogOut aria-hidden="true" /></span>
                            <span>Sign out</span>
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </header>

            <main id="main-content" tabIndex={-1} className="dm-main-content">{children}</main>
          </div>

          {guideOpen && <PlatformGuide onClose={() => setGuideOpen(false)} />}

          {searchOpen && typeof document !== 'undefined' && createPortal(
            <div
              className="dm-modal-backdrop dm-command-backdrop"
              role="presentation"
              onMouseDown={(event) => {
                if (event.target === event.currentTarget) setSearchOpen(false)
              }}
            >
              <section className="dm-command-modal" role="dialog" aria-modal="true" aria-label="Search Xeno">
                <label className="dm-command-input">
                  <Search aria-hidden="true" />
                  <span className="sr-only">Search pages, campaigns, and leads</span>
                  <input
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder="Jump to a page, campaign, or lead..."
                    autoFocus
                  />
                  <kbd>ESC</kbd>
                </label>
                <div className="dm-command-results">
                  <span className="dm-command-section">PAGES</span>
                  {filteredNavigation.map((group) =>
                    group.items.map((item) => {
                      const Icon = item.icon
                      const isDisabled = 'disabled' in item && Boolean(item.disabled)
                      return (
                        <button
                          key={item.id}
                          type="button"
                          disabled={isDisabled}
                          title={isDisabled ? 'This feature is under development' : undefined}
                          onClick={() => {
                            if (isDisabled) return
                            navigate(item.id as PageId)
                          }}
                        >
                          <Icon aria-hidden="true" />
                          <span>{item.label}</span>
                          <small>{isDisabled ? 'Under development' : group.section}</small>
                          <span className="dm-command-enter">{isDisabled ? '—' : '↵'}</span>
                        </button>
                      )
                    }),
                  )}
                </div>
                <div className="dm-command-footer">
                  <span>
                    <kbd>↑</kbd>
                    <kbd>↓</kbd> to navigate
                  </span>
                  <span>
                    <kbd>↵</kbd> to open
                  </span>
                  <span>
                    <kbd>ESC</kbd> to close
                  </span>
                  <span className="dm-command-brand">
                    <Command aria-hidden="true" /> Xeno
                  </span>
                </div>
              </section>
            </div>,
            document.body,
          )}

          {navTooltip && typeof document !== 'undefined' && createPortal(
            <div
              className="dm-nav-tooltip"
              role="tooltip"
              style={{ top: navTooltip.top, left: navTooltip.left }}
            >
              {navTooltip.text}
            </div>,
            document.body,
          )}

          <AuthModal
            open={authModalOpen}
            onClose={() => setAuthModalOpen(false)}
            onAuthenticated={(message) => notify(message)}
            onUseApiKey={() => {
              setDraftApiKey(apiKey)
              setApiKeyModalOpen(true)
            }}
          />

          <Modal
            open={apiKeyModalOpen}
            onClose={() => setApiKeyModalOpen(false)}
            icon={KeyRound}
            eyebrow="XENO API AUTHENTICATION"
            title="Connect your Xeno API key"
            description="Stored locally in your browser so typed /v1/* requests and the Chrome extension bridge authenticate with your tenant."
            footer={
              <>
                <Button variant="outline" onClick={() => setApiKeyModalOpen(false)}>
                  Cancel
                </Button>
                <Button
                  icon={Check}
                  onClick={() => {
                    saveApiKey(draftApiKey)
                    setApiKeyModalOpen(false)
                    notify(draftApiKey.trim() ? 'Xeno API key saved' : 'Xeno API key cleared')
                  }}
                >
                  Save API key
                </Button>
              </>
            }
          >
            <label className="dm-field">
              <span>Bearer API key</span>
              <input
                type="password"
                value={draftApiKey}
                onChange={(e) => setDraftApiKey(e.target.value)}
                placeholder="xeno_live_..."
                autoFocus
              />
              <small>Create one anytime in the Operator Console at http://localhost:3002/console/.</small>
            </label>
          </Modal>
        </div>
      )}
    </XenoShellContext.Provider>
  )
}
