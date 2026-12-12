'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  ArrowRight,
  AtSign,
  Bookmark,
  BookmarkCheck,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Eye,
  MapPin,
  Search,
  Sparkles,
  UserCheck,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import {
  type NavigationContext,
  type PageId,
} from '../mock-data'
import {
  mapDiscoveredLeadToItem,
  useLeadsMutations,
  usePrimarySender,
  useXenoDiscoveryJob,
  type DiscoverMode,
  type LeadItem,
} from '@/lib/use-xeno-queries'
import {
  Avatar,
  Button,
  Drawer,
  EmptyState,
  PageHeading,
  Panel,
} from '../ui'
import { Skeleton } from '../skeleton'

type DiscoveryLead = LeadItem

type DiscoverTab = 'Keywords' | 'Followers' | 'Following'
const DISCOVER_JOBS_STORAGE_KEY = 'xeno.lastDiscoverJobIds'

function formatDiscoveryFailure(
  errorCode: string | null | undefined,
  err: unknown,
  mode: DiscoverTab,
  target: string,
): { title: string; description: string } {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const cleanTarget = target.trim().replace(/^@/, '')

  if (
    errorCode === 'USER_NOT_FOUND' ||
    /not found|unavailable|could not extract user id/i.test(raw)
  ) {
    return {
      title: 'No profile found',
      description: cleanTarget
        ? `No X account was found for “@${cleanTarget}”. Check the handle and try again.`
        : 'No matching X account was found. Check the handle and try again.',
    }
  }

  if (errorCode === 'DAILY_DISCOVER_LIMIT' || /daily discovery limit/i.test(raw)) {
    return {
      title: 'Daily discovery limit reached',
      description: 'Your daily discovery limit has been reached. Try again once the limit resets.',
    }
  }

  if (errorCode === 'RATE_LIMITED' || /\b429\b|rate limit/i.test(raw)) {
    return {
      title: 'Rate limit reached',
      description: 'X is temporarily limiting requests. Please wait a few minutes and try again.',
    }
  }

  if (errorCode === 'X_QUERY_ID_STALE' || /query id.*outdated/i.test(raw)) {
    return {
      title: 'Unable to fetch leads right now',
      description: 'X updated its endpoint. Click Retry search to refresh automatically.',
    }
  }

  if (
    /<!doctype|<html|http\s*5\d\d|500|internal server error|econnrefused|failed to fetch|network|timed out/i.test(
      raw,
    )
  ) {
    return {
      title: 'No findings fetched',
      description:
        mode !== 'Keywords' && cleanTarget
          ? `Couldn’t fetch results for “@${cleanTarget}” right now (X connection timed out). Check the handle or try again in a moment.`
          : 'Couldn’t reach X to fetch leads right now. Please try again in a moment.',
    }
  }

  if (
    /monthly usage hard limit exceeded|apify|run\s+[a-z0-9_-]+\s+ended with status|budget.*exhausted|not_configured|no_cookieless_provider/i.test(
      raw,
    ) ||
    errorCode === 'BUDGET_EXCEEDED' ||
    errorCode === 'NOT_CONFIGURED' ||
    errorCode === 'NO_COOKIELESS_PROVIDER'
  ) {
    return {
      title: 'Unable to fetch leads',
      description:
        mode === 'Keywords'
          ? 'Public search is temporarily unavailable. Try again or use your connected X account.'
          : 'Lead search is temporarily unavailable right now. Please try again in a moment.',
    }
  }

  const sanitized = raw.replace(/<[^>]*>/g, '').trim()
  return {
    title: 'No findings fetched',
    description:
      !sanitized || /x api request failed|upstream|apify|\b[a-z0-9]{14,}\b/i.test(sanitized)
        ? 'No leads could be fetched for this search. Please check your input and try again.'
        : sanitized,
  }
}

function toFriendlyError(err: unknown, fallback = 'Something went wrong. Please try again.'): string {
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  if (
    !msg ||
    /<!doctype|<html|http\s*5\d\d|500|internal server error|econnrefused|failed to fetch|network|apify|monthly usage hard limit/i.test(
      msg,
    )
  ) {
    return fallback
  }
  return msg
}

function DiscoveryFetchingState({
  mode,
  target,
  maxLeads = 100,
}: {
  mode: DiscoverTab
  target: string
  maxLeads?: number
}) {
  const [processed, setProcessed] = useState(0)

  useEffect(() => {
    const timer = setInterval(() => {
      setProcessed((prev) => {
        const cap = Math.round(maxLeads * 0.92)
        if (prev >= cap) return prev
        const bump = Math.max(1, Math.round((cap - prev) * 0.14))
        return Math.min(cap, prev + bump)
      })
    }, 450)
    return () => clearInterval(timer)
  }, [maxLeads])

  const pct = Math.min(95, Math.max(6, Math.round((processed / Math.max(1, maxLeads)) * 100)))
  const radius = 50
  const circumference = 2 * Math.PI * radius
  const dashOffset = circumference * (1 - pct / 100)
  const cleanTarget = target.trim().replace(/^@/, '')

  const subCopy =
    mode === 'Keywords'
      ? `Searching X for “${target}”…`
      : mode === 'Followers'
        ? `Fetching followers of @${cleanTarget}…`
        : `Fetching accounts @${cleanTarget} follows…`

  return (
    <div className="dm-ai-fetching" role="status" aria-live="polite">
      <div className="dm-ai-ring-wrap">
        <svg className="dm-ai-ring" viewBox="0 0 120 120" aria-hidden="true">
          <circle className="dm-ai-ring-track" cx="60" cy="60" r={radius} />
          <circle
            className="dm-ai-ring-fill"
            cx="60"
            cy="60"
            r={radius}
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
          />
        </svg>
        <div className="dm-ai-ring-center">
          <strong>{processed}</strong>
          <span>FETCHED</span>
        </div>
      </div>
      <strong className="dm-ai-ring-title">Discovering X leads…</strong>
      <p className="dm-ai-ring-sub">{subCopy}</p>
    </div>
  )
}

export function DiscoverySkeleton() {
  return (
    <div className="dm-page-stack dm-discovery-page">
      <div className="dm-page-head">
        <div>
          <Skeleton width={280} height={24} />
          <Skeleton width={420} height={14} style={{ marginTop: 8 }} />
        </div>
      </div>

      <section className="dm-panel">
        <div className="dm-search-modes">
          {Array.from({ length: 3 }, (_, i) => (
            <div key={i} className="dm-search-mode" style={{ pointerEvents: 'none' }}>
              <Skeleton width={38} height={38} radius={10} />
              <div style={{ flex: 1, display: 'grid', gap: 6 }}>
                <Skeleton width={110} height={15} />
                <Skeleton width="90%" height={12} />
              </div>
            </div>
          ))}
        </div>
        <div className="dm-discover-composer">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <div style={{ display: 'grid', gap: 6 }}>
              <Skeleton width={240} height={16} />
              <Skeleton width={340} height={12} />
            </div>
            <Skeleton width={190} height={28} radius={999} />
          </div>
          <div className="dm-discovery-query-row" style={{ marginTop: 12 }}>
            <Skeleton height={46} radius={10} style={{ flex: 1 }} />
            <Skeleton width={142} height={46} radius={10} />
          </div>
          <div className="dm-discover-toolbar" style={{ marginTop: 12 }}>
            <div style={{ display: 'flex', gap: 6 }}>
              <Skeleton width={114} height={28} radius={999} />
              <Skeleton width={128} height={28} radius={999} />
            </div>
            <Skeleton width={190} height={34} radius={9} />
          </div>
        </div>
      </section>

      <section className="dm-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
          <div style={{ display: 'grid', gap: 6 }}>
            <Skeleton width={130} height={18} />
            <Skeleton width={260} height={13} />
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Skeleton width={130} height={34} radius={9} />
            <Skeleton width={160} height={34} radius={9} />
          </div>
        </div>
        <div className="dm-discover-grid">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="dm-prospect-card">
              <div className="dm-prospect-head">
                <Skeleton width={15} height={15} radius={4} />
                <Skeleton width={36} height={36} radius="50%" />
                <div style={{ flex: 1, display: 'grid', gap: 5 }}>
                  <Skeleton width="55%" height={14} />
                  <Skeleton width="38%" height={12} />
                </div>
                <Skeleton width={82} height={22} radius={999} />
              </div>
              <div style={{ display: 'grid', gap: 6 }}>
                <Skeleton width="92%" height={12} />
                <Skeleton width="68%" height={12} />
              </div>
              <div className="dm-prospect-footer">
                <div style={{ display: 'flex', gap: 12 }}>
                  <Skeleton width={76} height={13} />
                  <Skeleton width={76} height={13} />
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <Skeleton width={78} height={32} radius={8} />
                  <Skeleton width={74} height={32} radius={8} />
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}

export function DiscoveryPage({
  onToast,
  onNavigate,
}: {
  onToast: (message: string, type?: 'success' | 'error') => void
  onNavigate: (page: PageId, context?: NavigationContext) => void
}) {
  const { account: liveAccount } = usePrimarySender()
  const { discoverLeadsMutation, saveDiscoveryMutation } = useLeadsMutations()

  const [mode, setMode] = useState<DiscoverTab>('Keywords')
  const [keywordSourceChoice, setKeywordSourceChoice] = useState<'auto' | 'x-client' | 'apify'>('auto')
  const [queriesByMode, setQueriesByMode] = useState<Record<DiscoverTab, string>>({
    Keywords: '',
    Followers: '',
    Following: '',
  })
  const [searchedTargetsByMode, setSearchedTargetsByMode] = useState<Record<DiscoverTab, string>>({
    Keywords: '',
    Followers: '',
    Following: '',
  })
  const [followers, setFollowers] = useState('Any audience size')
  const [jobIdsByMode, setJobIdsByMode] = useState<Record<DiscoverTab, string | null>>({
    Keywords: null,
    Followers: null,
    Following: null,
  })
  const [errorsByMode, setErrorsByMode] = useState<Record<DiscoverTab, string | null>>({
    Keywords: null,
    Followers: null,
    Following: null,
  })

  const [storageHydrated, setStorageHydrated] = useState(false)

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      const raw = window.sessionStorage.getItem(DISCOVER_JOBS_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as {
          mode?: unknown
          queriesByMode?: Partial<Record<DiscoverTab, unknown>>
          searchedTargetsByMode?: Partial<Record<DiscoverTab, unknown>>
          jobIdsByMode?: Partial<Record<DiscoverTab, unknown>>
          Keywords?: unknown
          Followers?: unknown
          Following?: unknown
        }
        if (parsed.mode === 'Keywords' || parsed.mode === 'Followers' || parsed.mode === 'Following') {
          setMode(parsed.mode)
        }
        if (parsed.queriesByMode) {
          setQueriesByMode({
            Keywords: typeof parsed.queriesByMode.Keywords === 'string' ? parsed.queriesByMode.Keywords : '',
            Followers: typeof parsed.queriesByMode.Followers === 'string' ? parsed.queriesByMode.Followers : '',
            Following: typeof parsed.queriesByMode.Following === 'string' ? parsed.queriesByMode.Following : '',
          })
        }
        if (parsed.searchedTargetsByMode) {
          setSearchedTargetsByMode({
            Keywords: typeof parsed.searchedTargetsByMode.Keywords === 'string' ? parsed.searchedTargetsByMode.Keywords : '',
            Followers: typeof parsed.searchedTargetsByMode.Followers === 'string' ? parsed.searchedTargetsByMode.Followers : '',
            Following: typeof parsed.searchedTargetsByMode.Following === 'string' ? parsed.searchedTargetsByMode.Following : '',
          })
        }
        const jobs = parsed.jobIdsByMode ?? parsed
        setJobIdsByMode({
          Keywords: typeof jobs.Keywords === 'string' ? jobs.Keywords : null,
          Followers: typeof jobs.Followers === 'string' ? jobs.Followers : null,
          Following: typeof jobs.Following === 'string' ? jobs.Following : null,
        })
      }
    } catch {
      // ignore storage errors
    } finally {
      setStorageHydrated(true)
    }
  }, [])

  useEffect(() => {
    if (!storageHydrated || typeof window === 'undefined') return
    try {
      window.sessionStorage.setItem(
        DISCOVER_JOBS_STORAGE_KEY,
        JSON.stringify({ mode, queriesByMode, searchedTargetsByMode, jobIdsByMode }),
      )
    } catch {
      // ignore storage errors
    }
  }, [storageHydrated, mode, queriesByMode, searchedTargetsByMode, jobIdsByMode])

  const query = queriesByMode[mode]
  const setQuery = useCallback(
    (value: string) => {
      setQueriesByMode((prev) => ({ ...prev, [mode]: value }))
    },
    [mode],
  )
  const activeJobId = jobIdsByMode[mode]
  const discoverError = errorsByMode[mode]
  const [queryError, setQueryError] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [savedXUserIds, setSavedXUserIds] = useState<Record<string, boolean>>({})
  const [pageIndex, setPageIndex] = useState(0)
  const [pageSize, setPageSize] = useState(4)
  const selected = selectedIds
  const setSelected = useCallback((ids: string[]) => {
    setSelectedIds(ids)
  }, [])
  const discoveryJobQuery = useXenoDiscoveryJob(activeJobId)
  const results = useMemo<LeadItem[]>(() => {
    const raw = discoveryJobQuery.data?.leads ?? []
    const src = mode === 'Keywords' ? 'search' : mode === 'Followers' ? 'followers' : 'following'
    return raw.map((item) => mapDiscoveredLeadToItem(item, src))
  }, [discoveryJobQuery.data, mode])
  const jobStatus = discoveryJobQuery.data?.job.status
  const jobErrorCode = discoveryJobQuery.data?.job.error?.code ?? null
  const jobErrorMsg = discoveryJobQuery.data?.job.error?.message ?? null
  const isSearching =
    (discoverLeadsMutation.isPending && discoverLeadsMutation.variables?.mode === (mode === 'Keywords' ? 'search' : mode === 'Followers' ? 'followers' : 'following')) ||
    (Boolean(activeJobId) && !jobErrorMsg && (!jobStatus || jobStatus === 'pending' || jobStatus === 'running'))
  const tabLocked = isSearching || discoverLeadsMutation.isPending
  const searched = Boolean(activeJobId)
  const [inspectingLead, setInspectingLead] = useState<LeadItem | null>(null)

  const [sortBy, setSortBy] = useState<'Best match' | 'Most followers' | 'Least followers' | 'Name (A–Z)'>('Best match')

  const filteredResults = useMemo(() => {
    let list = results
    if (followers !== 'Any audience size') {
      list = list.filter((l) => {
        const c = l.followerCount
        if (followers === 'Under 5k') return c < 5_000
        if (followers === '5k – 25k') return c >= 5_000 && c < 25_000
        if (followers === '25k – 100k') return c >= 25_000 && c < 100_000
        if (followers === '100k+') return c >= 100_000
        return true
      })
    }
    if (sortBy === 'Most followers') {
      return [...list].sort((a, b) => b.followerCount - a.followerCount)
    }
    if (sortBy === 'Least followers') {
      return [...list].sort((a, b) => a.followerCount - b.followerCount)
    }
    if (sortBy === 'Name (A–Z)') {
      return [...list].sort((a, b) => a.name.localeCompare(b.name))
    }
    return list
  }, [results, followers, sortBy])

  const pageCount = Math.max(1, Math.ceil(filteredResults.length / pageSize))
  const safePageIndex = Math.min(pageIndex, pageCount - 1)
  const startRow = filteredResults.length === 0 ? 0 : safePageIndex * pageSize + 1
  const endRow = Math.min(filteredResults.length, (safePageIndex + 1) * pageSize)
  const pagedResults = useMemo(
    () => filteredResults.slice(safePageIndex * pageSize, (safePageIndex + 1) * pageSize),
    [filteredResults, safePageIndex, pageSize],
  )

  useEffect(() => {
    setPageIndex(0)
  }, [followers, sortBy, activeJobId, mode])

  const effectiveKeywordSource: 'x-client' | 'apify' =
    keywordSourceChoice === 'auto' ? (liveAccount ? 'x-client' : 'apify') : keywordSourceChoice
  const keywordInputHelp =
    effectiveKeywordSource === 'x-client'
      ? liveAccount
        ? 'Searches X profiles matching your keyword or phrase.'
        : 'Connect an X account to search keywords via X.'
      : 'Searches public X posts and profiles matching your phrase.'

  const modes: Array<{
    title: DiscoverTab
    badge: string
    description: string
    icon: typeof Search
    inputLabel: string
    inputHelp: string
    placeholder: string
  }> = [
      {
        title: 'Keywords',
        badge: 'Topic search',
        description: 'Find people by keywords in posts or bios',
        icon: Search,
        inputLabel: 'Search by keyword or topic',
        inputHelp: keywordInputHelp,
        placeholder: 'e.g. “saas founder”, “building in public”, or “looking for CRM”',
      },
      {
        title: 'Followers',
        badge: 'Any @handle',
        description: 'People who follow any @handle you enter',
        icon: Users,
        inputLabel: 'Target X profile',
        inputHelp: 'Enter any public @handle — yours or another account — to pull its followers.',
        placeholder: 'Enter any @handle (e.g. @levelsio or your own)',
      },
      {
        title: 'Following',
        badge: 'Any @handle',
        description: 'Accounts that any @handle follows',
        icon: UserPlus,
        inputLabel: 'Target X profile',
        inputHelp: 'Enter any public @handle — yours or another account — to pull who they follow.',
        placeholder: 'Enter any @handle (e.g. @levelsio or your own)',
      },
    ]
  const activeModeMeta = modes.find((m) => m.title === mode) ?? modes[0]
  const usesXAccountMode = mode === 'Followers' || mode === 'Following'
  const requiresConnectedAccount = usesXAccountMode || effectiveKeywordSource === 'x-client'
  const activeTargetDisplay = (searchedTargetsByMode[mode] || query).trim()
  const cleanActiveTarget = activeTargetDisplay.replace(/^@/, '')
  const normalizedInputHandle = query.trim().replace(/^@/, '').toLowerCase()

  const apiError =
    discoverError ||
    jobErrorMsg ||
    (jobStatus === 'failed' ? 'Discovery job failed' : null) ||
    (discoveryJobQuery.isError
      ? discoveryJobQuery.error instanceof Error
        ? discoveryJobQuery.error.message
        : 'Failed to load discovery results'
      : null)
  const friendlyFailure = apiError
    ? formatDiscoveryFailure(jobErrorCode, apiError, mode, query)
    : null

  const runSearch = async () => {
    const searchMode = mode
    const trimmed = queriesByMode[searchMode].trim()
    if (!trimmed) {
      setQueryError(
        searchMode === 'Keywords'
          ? 'Enter a keyword to search.'
          : 'Enter an @handle to search.',
      )
      return
    }
    setQueryError(null)
    const apiMode: DiscoverMode =
      searchMode === 'Keywords' ? 'search' : searchMode === 'Followers' ? 'followers' : 'following'
    const usesXAccount =
      apiMode === 'followers' || apiMode === 'following' || effectiveKeywordSource === 'x-client'
    if (usesXAccount && !liveAccount) {
      const msg =
        apiMode === 'search'
          ? 'Connect an X account or switch to Public search.'
          : 'Connect an X account in Outreach account to fetch Followers or Following.'
      setErrorsByMode((prev) => ({ ...prev, [searchMode]: msg }))
      onToast(msg, 'error')
      return
    }
    const requestMaxLeads = apiMode === 'search' ? 10 : 100
    setErrorsByMode((prev) => ({ ...prev, [searchMode]: null }))
    try {
      const job = await discoverLeadsMutation.mutateAsync({
        mode: apiMode,
        target: apiMode === 'search' ? trimmed : trimmed.replace(/^@/, ''),
        maxLeads: requestMaxLeads,
        ...(usesXAccount && liveAccount
          ? { provider: 'x-client' as const, accountId: liveAccount.id }
          : liveAccount
            ? { allowCookieFallback: true, accountId: liveAccount.id }
            : { provider: 'apify' as const }),
      })
      setJobIdsByMode((prev) => ({ ...prev, [searchMode]: job.id }))
      setSearchedTargetsByMode((prev) => ({ ...prev, [searchMode]: trimmed }))
      setSelected([])
      onToast('Discovery job queued — fetching matching profiles…')
    } catch (err) {
      const msg = toFriendlyError(err, 'Something went wrong while searching. Please try again.')
      setErrorsByMode((prev) => ({ ...prev, [searchMode]: msg }))
      onToast(msg, 'error')
    }
  }

  const saveLeads = useCallback(
    async (xUserIds?: string[]) => {
      if (!activeJobId) return
      try {
        const res = await saveDiscoveryMutation.mutateAsync({
          jobId: activeJobId,
          ...(xUserIds?.length ? { xUserIds } : {}),
        })
        const savedIds = xUserIds?.length ? xUserIds : results.map((l) => l.xUserId)
        setSavedXUserIds((prev) => {
          const next = { ...prev }
          for (const id of savedIds) next[id] = true
          return next
        })
        onToast(`Saved ${res.saved} ${res.saved === 1 ? 'lead' : 'leads'} to Lead manager`)
        setSelected([])
      } catch (err) {
        onToast(toFriendlyError(err, 'Something went wrong while saving leads. Please try again.'), 'error')
      }
    },
    [activeJobId, onToast, results, saveDiscoveryMutation, setSelected],
  )

  return (
    <div className="dm-page-stack dm-discovery-page">
      <PageHeading
        title="Find your next great conversation"
        description="Search X by keywords or any profile’s followers and following — click any match to inspect."
      />
      <Panel>
        <div className="dm-search-modes" role="tablist" aria-label="Lead search mode">
          {modes.map(({ title, badge, description, icon: Icon }) => (
            <button
              key={title}
              type="button"
              className={`dm-search-mode ${mode === title ? 'is-active' : ''}`}
              role="tab"
              aria-selected={mode === title}
              disabled={tabLocked && mode !== title}
              onClick={() => {
                if (tabLocked && mode !== title) return
                setMode(title)
                setQueryError(null)
                setSelected([])
                setPageIndex(0)
              }}
            >
              <span className="dm-search-mode-icon"><Icon aria-hidden="true" /></span>
              <span className="dm-search-mode-body">
                <span className="dm-search-mode-title-row">
                  <strong>{title}</strong>
                  <span className="dm-search-mode-badge">{badge}</span>
                </span>
                <small>{description}</small>
              </span>
              {mode === title && <Check className="dm-mode-check" aria-hidden="true" />}
            </button>
          ))}
        </div>

        <div className="dm-discover-composer">
          <div className="dm-discover-composer-head">
            <div>
              <label htmlFor="dm-discover-query" className="dm-discover-input-label">
                {activeModeMeta.inputLabel}
              </label>
              <p className="dm-discover-input-help">{activeModeMeta.inputHelp}</p>
            </div>
            {usesXAccountMode ? (
              liveAccount ? (
                <span className="dm-discover-source-pill is-connected">
                  <span className="dm-discover-status-dot" aria-hidden="true" />
                  Using @{liveAccount.screenName}
                </span>
              ) : (
                <span className="dm-discover-source-pill is-warning">
                  <AlertCircle size={13} aria-hidden="true" />
                  No X account connected
                </span>
              )
            ) : (
              <div className="dm-discover-provider-toggle" role="group" aria-label="Keyword search source">
                <button
                  type="button"
                  className={effectiveKeywordSource === 'x-client' ? 'is-active' : ''}
                  onClick={() => {
                    setKeywordSourceChoice('x-client')
                    setErrorsByMode((prev) => ({ ...prev, Keywords: null }))
                  }}
                >
                  {liveAccount ? `@${liveAccount.screenName}` : 'Your X account'}
                </button>
                <button
                  type="button"
                  className={effectiveKeywordSource === 'apify' ? 'is-active' : ''}
                  onClick={() => {
                    setKeywordSourceChoice('apify')
                    setErrorsByMode((prev) => ({ ...prev, Keywords: null }))
                  }}
                >
                  Public search
                </button>
              </div>
            )}
          </div>

          {requiresConnectedAccount && !liveAccount && (
            <div className="dm-discover-connect-banner" role="status">
              <div>
                <strong>Connect an X account to continue</strong>
                <p>
                  {usesXAccountMode
                    ? 'You can search any public @handle — your connected account is only used to run the lookup.'
                    : 'Connect your X account in Outreach account, or switch to Public search.'}
                </p>
              </div>
              <Button variant="secondary" icon={ArrowRight} onClick={() => onNavigate('accounts')}>
                Connect X account
              </Button>
            </div>
          )}

          <div className="dm-discovery-query-row">
            <div className="dm-query-input">
              {usesXAccountMode ? <AtSign aria-hidden="true" /> : <Search aria-hidden="true" />}
              <input
                id="dm-discover-query"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value)
                  if (queryError) setQueryError(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    void runSearch()
                  }
                }}
                placeholder={activeModeMeta.placeholder}
                aria-invalid={Boolean(queryError)}
              />
              {query && (
                <button
                  type="button"
                  className="dm-query-clear"
                  aria-label="Clear search query"
                  onClick={() => {
                    setQuery('')
                    setQueryError(null)
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>
            <Button
              className="dm-discover-submit-btn"
              icon={Search}
              disabled={discoverLeadsMutation.isPending}
              onClick={() => void runSearch()}
            >
              {discoverLeadsMutation.isPending ? 'Queuing…' : 'Search leads'}
            </Button>
          </div>
          {queryError && <p className="dm-error-text" style={{ marginTop: 8 }}>{queryError}</p>}

          <div className="dm-discover-toolbar">
            <div className="dm-discover-quick-picks">
              <span className="dm-discover-quick-label">
                {usesXAccountMode ? 'Quick target:' : 'Examples:'}
              </span>
              {usesXAccountMode ? (
                <>
                  {liveAccount && (
                    <button
                      type="button"
                      className={`dm-discover-chip ${normalizedInputHandle === liveAccount.screenName.toLowerCase() ? 'is-active' : ''}`}
                      onClick={() => {
                        setQuery(`@${liveAccount.screenName}`)
                        setQueryError(null)
                      }}
                    >
                      My account (@{liveAccount.screenName})
                    </button>
                  )}
                  {['levelsio', 'marc_louvion'].map((handle) => (
                    <button
                      key={handle}
                      type="button"
                      className={`dm-discover-chip ${normalizedInputHandle === handle ? 'is-active' : ''}`}
                      onClick={() => {
                        setQuery(`@${handle}`)
                        setQueryError(null)
                      }}
                    >
                      Other profile: @{handle}
                    </button>
                  ))}
                </>
              ) : (
                ['saas founder', 'building in public', 'looking for crm'].map((sample) => (
                  <button
                    key={sample}
                    type="button"
                    className={`dm-discover-chip ${query.trim().toLowerCase() === sample ? 'is-active' : ''}`}
                    onClick={() => {
                      setQuery(sample)
                      setQueryError(null)
                    }}
                  >
                    “{sample}”
                  </button>
                ))
              )}
            </div>

            <div className="dm-filter-row" style={{ marginTop: 0 }}>
              <label className="dm-select-field">
                <span>Audience size</span>
                <select value={followers} onChange={(event) => setFollowers(event.target.value)}>
                  <option>Any audience size</option>
                  <option>Under 5k</option>
                  <option>5k – 25k</option>
                  <option>25k – 100k</option>
                  <option>100k+</option>
                </select>
                <ChevronDown aria-hidden="true" />
              </label>
              {followers !== 'Any audience size' && (
                <button
                  type="button"
                  className="dm-filter-trigger"
                  onClick={() => setFollowers('Any audience size')}
                >
                  <X size={13} aria-hidden="true" /> Reset size
                </button>
              )}
            </div>
          </div>
        </div>
      </Panel>

      <Panel
        title="Your matches"
        description={
          friendlyFailure
            ? friendlyFailure.description
            : discoveryJobQuery.data?.job.error?.message
              ? 'Retrying discovery request…'
              : isSearching
                ? 'Running discovery job…'
                : searched
                  ? mode === 'Keywords'
                    ? `${filteredResults.length} matches${activeTargetDisplay ? ` for “${activeTargetDisplay}”` : ''}`
                    : mode === 'Followers'
                      ? `${filteredResults.length} followers of ${cleanActiveTarget ? `@${cleanActiveTarget}` : 'profile'}`
                      : `${filteredResults.length} accounts ${cleanActiveTarget ? `@${cleanActiveTarget} follows` : 'followed'}`
                  : 'Run a search above to see matching profiles.'
        }
        action={
          <div className="dm-results-toolbar">
            {results.length > 0 && (
              <label className="dm-select-field">
                <span>Sort</span>
                <select
                  value={sortBy}
                  onChange={(event) =>
                    setSortBy(event.target.value as 'Best match' | 'Most followers' | 'Least followers' | 'Name (A–Z)')
                  }
                >
                  <option value="Best match">Best match</option>
                  <option value="Most followers">Most followers</option>
                  <option value="Least followers">Least followers</option>
                  <option value="Name (A–Z)">Name (A–Z)</option>
                </select>
                <ChevronDown aria-hidden="true" />
              </label>
            )}
            {results.length > 0 && activeJobId && (
              <Button
                variant="secondary"
                icon={UserPlus}
                disabled={saveDiscoveryMutation.isPending}
                onClick={() => void saveLeads()}
              >
                {saveDiscoveryMutation.isPending ? 'Saving…' : `Save all (${results.length}) to Lead manager`}
              </Button>
            )}
          </div>
        }
      >
        {friendlyFailure ? (
          <EmptyState
            title={friendlyFailure.title}
            description={friendlyFailure.description}
            action={
              mode === 'Keywords' && liveAccount && effectiveKeywordSource === 'apify' ? (
                <Button
                  icon={Search}
                  onClick={() => {
                    const trimmed = query.trim()
                    if (!trimmed) {
                      setQueryError('Enter a keyword to search.')
                      return
                    }
                    setKeywordSourceChoice('x-client')
                    setErrorsByMode((prev) => ({ ...prev, Keywords: null }))
                    void discoverLeadsMutation
                      .mutateAsync({
                        mode: 'search',
                        target: trimmed,
                        maxLeads: 10,
                        provider: 'x-client',
                        accountId: liveAccount.id,
                      })
                      .then((job) => {
                        setJobIdsByMode((prev) => ({ ...prev, Keywords: job.id }))
                        setSearchedTargetsByMode((prev) => ({ ...prev, Keywords: trimmed }))
                        setSelected([])
                        onToast(`Searching via connected @${liveAccount.screenName}…`)
                      })
                      .catch((err) => {
                        const msg = toFriendlyError(err, 'Something went wrong while searching. Please try again.')
                        setErrorsByMode((prev) => ({ ...prev, Keywords: msg }))
                        onToast(msg, 'error')
                      })
                  }}
                >
                  Search via @{liveAccount.screenName}
                </Button>
              ) : (
                <Button icon={Search} onClick={() => void runSearch()}>Retry search</Button>
              )
            }
          />
        ) : isSearching ? (
          <DiscoveryFetchingState
            mode={mode}
            target={activeTargetDisplay}
            maxLeads={mode === 'Keywords' ? 10 : 100}
          />
        ) : !isSearching && searched && filteredResults.length === 0 ? (
          <EmptyState
            title="No matching profiles found"
            description={
              results.length > 0
                ? 'Your active audience size filter hid all matches. Clear it to view them.'
                : `No profiles were returned for “${query.trim()}”. Try another keyword or @handle.`
            }
            action={
              results.length > 0 ? (
                <Button variant="outline" onClick={() => setFollowers('Any audience size')}>
                  Clear filter
                </Button>
              ) : (
                <Button icon={Search} onClick={() => void runSearch()}>Try again</Button>
              )
            }
          />
        ) : searched ? (
          <>
            {selected.length > 0 && (
              <div className="dm-bulk-toolbar">
                <span>{selected.length} selected</span>
                <Button
                  variant="secondary"
                  icon={UserPlus}
                  disabled={saveDiscoveryMutation.isPending}
                  onClick={() => {
                    const selectedSet = new Set(selected)
                    const xUserIds = filteredResults
                      .filter((l) => selectedSet.has(l.id))
                      .map((l) => l.xUserId)
                    void saveLeads(xUserIds)
                  }}
                >
                  {saveDiscoveryMutation.isPending ? 'Saving…' : 'Save to Lead manager'}
                </Button>
              </div>
            )}
            <div className="dm-discover-grid">
              {pagedResults.map((lead) => {
                const isSelected = selected.includes(lead.id)
                const isSaved = Boolean(savedXUserIds[lead.xUserId])
                const loc = lead.location?.trim()
                return (
                  <article
                    key={lead.id}
                    className={`dm-prospect-card ${isSelected ? 'is-selected' : ''}`}
                    onClick={() => setInspectingLead(lead)}
                  >
                    <div className="dm-prospect-head">
                      <input
                        type="checkbox"
                        aria-label={`Select ${lead.name}`}
                        checked={isSelected}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          setSelected(
                            e.target.checked
                              ? [...selected, lead.id]
                              : selected.filter((id) => id !== lead.id),
                          )
                        }}
                      />
                      <button
                        type="button"
                        className="dm-row-link-btn dm-prospect-identity"
                        onClick={() => setInspectingLead(lead)}
                      >
                        <Avatar initials={lead.initials} color={lead.color} src={lead.avatar} alt={lead.name} />
                        <div className="dm-prospect-names">
                          <strong>{lead.name}</strong>
                          <span>{lead.handle}</span>
                        </div>
                      </button>
                      {loc && loc !== 'X' && (
                        <span className="dm-prospect-loc">
                          <MapPin size={12} aria-hidden="true" /> {loc}
                        </span>
                      )}
                    </div>

                    <p className="dm-prospect-bio">
                      {lead.bio || 'No bio provided on X.'}
                    </p>

                    <div className="dm-prospect-footer">
                      <div className="dm-prospect-stats">
                        <span
                          className="dm-prospect-stat"
                          data-tooltip="Followers"
                          title="Followers"
                          aria-label={`${lead.followerCount.toLocaleString()} followers`}
                        >
                          <Users size={14} aria-hidden="true" />
                          <strong>{lead.followerCount.toLocaleString()}</strong>
                        </span>
                        <span
                          className="dm-prospect-stat"
                          data-tooltip="Following"
                          title="Following"
                          aria-label={`${lead.followingCount.toLocaleString()} following`}
                        >
                          <UserCheck size={14} aria-hidden="true" />
                          <strong>{lead.followingCount.toLocaleString()}</strong>
                        </span>
                      </div>
                      <div className="dm-prospect-actions" onClick={(e) => e.stopPropagation()}>
                        <Button
                          variant="outline"
                          icon={Eye}
                          onClick={() => setInspectingLead(lead)}
                        >
                          Inspect
                        </Button>
                        <Button
                          variant={isSaved ? 'outline' : 'secondary'}
                          icon={isSaved ? BookmarkCheck : Bookmark}
                          disabled={isSaved || saveDiscoveryMutation.isPending}
                          onClick={() => void saveLeads([lead.xUserId])}
                        >
                          {isSaved ? 'Saved' : 'Save'}
                        </Button>
                      </div>
                    </div>
                  </article>
                )
              })}
            </div>

            <div className="dm-table-footer dm-table-pagination-bar">
              <div className="dm-pagination-meta">
                <span>
                  {startRow}–{endRow} of {filteredResults.length}
                </span>
              </div>
              <div className="dm-pagination" role="navigation" aria-label="Prospect pagination">
                <button
                  type="button"
                  aria-label="First page"
                  disabled={safePageIndex === 0}
                  onClick={() => setPageIndex(0)}
                >
                  <ChevronsLeft aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="Previous page"
                  disabled={safePageIndex === 0}
                  onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
                >
                  <ChevronLeft aria-hidden="true" />
                </button>
                <span className="dm-pagination-summary" style={{ padding: '0 6px' }}>
                  Page {safePageIndex + 1} of {pageCount}
                </span>
                <button
                  type="button"
                  aria-label="Next page"
                  disabled={safePageIndex >= pageCount - 1}
                  onClick={() => setPageIndex((p) => Math.min(pageCount - 1, p + 1))}
                >
                  <ChevronRight aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="Last page"
                  disabled={safePageIndex >= pageCount - 1}
                  onClick={() => setPageIndex(pageCount - 1)}
                >
                  <ChevronsRight aria-hidden="true" />
                </button>
              </div>
              <div className="dm-pagination-controls">
                <label className="dm-page-size-select">
                  <span>Per page</span>
                  <select
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value))
                      setPageIndex(0)
                    }}
                    aria-label="Prospects per page"
                  >
                    {[4, 6, 12, 24].map((size) => (
                      <option key={size} value={size}>{size}</option>
                    ))}
                  </select>
                </label>
              </div>
            </div>
          </>
        ) : (
          <EmptyState
            title="No results found"
            description="Run a search above to find matching X profiles."
          />
        )}
      </Panel>

      <Drawer
        open={Boolean(inspectingLead)}
        onClose={() => setInspectingLead(null)}
        eyebrow="CANDIDATE PROFILE"
        title={inspectingLead?.name ?? 'Candidate'}
        description={
          inspectingLead
            ? `${inspectingLead.handle} · ${inspectingLead.role} at ${inspectingLead.company}`
            : undefined
        }
        footer={
          inspectingLead && (
            <>
              <Button
                variant="outline"
                icon={Sparkles}
                onClick={() => {
                  onToast(`Loaded ${inspectingLead.name}'s context into AI Studio`)
                  setInspectingLead(null)
                  onNavigate('writer')
                }}
              >
                Draft opener
              </Button>
              <Button
                icon={UserPlus}
                disabled={saveDiscoveryMutation.isPending}
                onClick={() => {
                  const xUserId = inspectingLead.xUserId
                  setInspectingLead(null)
                  void saveLeads([xUserId])
                }}
              >
                {saveDiscoveryMutation.isPending ? 'Saving…' : 'Save to leads'}
              </Button>
            </>
          )
        }
      >
        {inspectingLead && (
          <div className="dm-inspect-stack">
            <div className="dm-inspect-hero">
              <Avatar
                initials={inspectingLead.initials}
                color={inspectingLead.color}
                src={inspectingLead.avatar}
                size="large"
                alt={inspectingLead.name}
              />
              <div>
                <h3>{inspectingLead.name}</h3>
                <p className="dm-inspect-handle">
                  {inspectingLead.handle} · <MapPin className="dm-inline-svg" aria-hidden="true" /> {inspectingLead.location}
                </p>
              </div>
            </div>

            <div className="dm-inspect-metrics">
              <div>
                <span>Followers</span>
                <strong>{inspectingLead.followers}</strong>
              </div>
              <div>
                <span>Source</span>
                <strong>{inspectingLead.source}</strong>
              </div>
              <div>
                <span>DM reachability</span>
                <strong>{inspectingLead.canDm === true ? 'Open' : inspectingLead.canDm === false ? 'Closed' : 'Unknown'}</strong>
              </div>
              <div>
                <span>Following</span>
                <strong>{inspectingLead.followingCount.toLocaleString()}</strong>
              </div>
            </div>

            <div className="dm-inspect-section">
              <strong>Bio</strong>
              <div className="dm-inspect-card">{inspectingLead.bio || 'No bio provided.'}</div>
            </div>

            <div className="dm-inspect-section">
              <strong>Suggested AI opener</strong>
              <div className="dm-inspect-card dm-inspect-card--accent">
                Hey {inspectingLead.name.split(' ')[0]} — saw your note about {inspectingLead.company}&apos;s recent
                momentum. Really liked your point on keeping workflows simple. Curious how you&apos;re organizing early
                customer conversations right now?
              </div>
            </div>
          </div>
        )}
      </Drawer>
    </div>
  )
}
