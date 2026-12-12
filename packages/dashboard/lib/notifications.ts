'use client'

import type { NavigationContext, PageId } from '@/components/mock-data'

export type NotificationTone = 'info' | 'success' | 'warning' | 'error'
export type NotificationCategory = 'reply' | 'campaign' | 'discovery' | 'account' | 'system'

export interface InAppNotification {
  id: string
  title: string
  detail?: string
  tone: NotificationTone
  category: NotificationCategory
  createdAt: number
  read: boolean
  href?: PageId
  context?: NavigationContext
  dedupeKey?: string
}

export interface NotificationPrefs {
  replyNotification: boolean
  discoveryUpdates: boolean
  campaignActivity: boolean
  accountAlerts: boolean
  quietHours: boolean
}

const NOTIFICATIONS_STORAGE_KEY = 'xeno.notifications.v1'
const PREFS_STORAGE_KEY = 'xeno.notificationPrefs.v1'
const MAX_NOTIFICATIONS = 25

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  replyNotification: true,
  discoveryUpdates: true,
  campaignActivity: true,
  accountAlerts: true,
  quietHours: false,
}

export function loadNotifications(): InAppNotification[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(NOTIFICATIONS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.slice(0, MAX_NOTIFICATIONS) as InAppNotification[]
  } catch {
    return []
  }
}

export function saveNotifications(items: InAppNotification[]): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, JSON.stringify(items.slice(0, MAX_NOTIFICATIONS)))
  } catch {
    // ignore storage errors
  }
}

export function loadNotificationPrefs(): NotificationPrefs {
  if (typeof window === 'undefined') return DEFAULT_NOTIFICATION_PREFS
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY)
    if (!raw) return DEFAULT_NOTIFICATION_PREFS
    const parsed = JSON.parse(raw) as Partial<NotificationPrefs & { campaignSummary?: boolean }>
    return {
      replyNotification:
        typeof parsed.replyNotification === 'boolean'
          ? parsed.replyNotification
          : DEFAULT_NOTIFICATION_PREFS.replyNotification,
      discoveryUpdates:
        typeof parsed.discoveryUpdates === 'boolean'
          ? parsed.discoveryUpdates
          : DEFAULT_NOTIFICATION_PREFS.discoveryUpdates,
      campaignActivity:
        typeof parsed.campaignActivity === 'boolean'
          ? parsed.campaignActivity
          : typeof parsed.campaignSummary === 'boolean'
            ? parsed.campaignSummary
            : DEFAULT_NOTIFICATION_PREFS.campaignActivity,
      accountAlerts:
        typeof parsed.accountAlerts === 'boolean'
          ? parsed.accountAlerts
          : DEFAULT_NOTIFICATION_PREFS.accountAlerts,
      quietHours:
        typeof parsed.quietHours === 'boolean' ? parsed.quietHours : DEFAULT_NOTIFICATION_PREFS.quietHours,
    }
  } catch {
    return DEFAULT_NOTIFICATION_PREFS
  }
}

export function saveNotificationPrefs(prefs: NotificationPrefs): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs))
    window.dispatchEvent(new Event('xeno-notification-prefs-change'))
  } catch {
    // ignore storage errors
  }
}

export function loadSeenNotificationKeys(storageKey: string): string[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

export function saveSeenNotificationKeys(storageKey: string, keys: Iterable<string>): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(Array.from(keys).slice(-200)))
  } catch {
    // ignore storage errors
  }
}

export function formatNotificationAge(ms: number): string {
  const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (diffSec < 45) return 'Just now'
  const diffMin = Math.round(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m`
  const diffHr = Math.round(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h`
  return `${Math.round(diffHr / 24)}d`
}

const SKIP_NOTIFY_PATTERNS = [
  /all notifications marked as read/i,
  /notifications cleared/i,
  /signed out of xeno/i,
  /theme (changed|reset)/i,
]

export function shouldRecordToastNotification(message: string): boolean {
  const trimmed = message.trim()
  if (!trimmed) return false
  return !SKIP_NOTIFY_PATTERNS.some((re) => re.test(trimmed))
}

export function inferNotificationMeta(
  message: string,
  type: 'success' | 'error' = 'success',
): { category: NotificationCategory; tone: NotificationTone; href?: PageId } {
  const lower = message.toLowerCase()
  const tone: NotificationTone = type === 'error' ? 'error' : 'success'

  if (lower.includes('discover') || lower.includes('saved ') || lower.includes('lead manager')) {
    return { category: 'discovery', tone, href: lower.includes('saved') ? 'leads' : 'discover' }
  }
  if (lower.includes('campaign') || lower.includes('sending limits')) {
    return { category: 'campaign', tone, href: 'campaigns' }
  }
  if (lower.includes('reply') || lower.includes('dm') || lower.includes('inbox') || lower.includes('message')) {
    return { category: 'reply', tone, href: 'inbox' }
  }
  if (lower.includes('outreach account') || lower.includes('connect an x account')) {
    return { category: 'account', tone: type === 'error' ? 'warning' : tone, href: 'accounts' }
  }
  return { category: 'system', tone }
}
