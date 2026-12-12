'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  campaigns as initialCampaigns,
  followUpSteps as initialFollowUpSteps,
  templates as initialTemplates,
} from '@/components/mock-data'
import type { paths } from './api-types'
import { createXenoClient, getApiErrorMessage, useXenoApiKey, type XenoAccount } from './api-client'

export type XenoCrmLead =
  paths['/v1/leads']['get']['responses']['200']['content']['application/json']['items'][number]
export type XenoLeadSummary =
  paths['/v1/leads/summary']['get']['responses']['200']['content']['application/json']
export type XenoLeadProvider =
  paths['/v1/leads/providers']['get']['responses']['200']['content']['application/json']['providers'][number]
export type XenoDiscoveryResponse =
  paths['/v1/leads/discover/{id}']['get']['responses']['200']['content']['application/json']
export type XenoDiscoveredLead = XenoDiscoveryResponse['leads'][number]
export type XenoLeadNote =
  paths['/v1/leads/{id}']['get']['responses']['200']['content']['application/json']['notes'][number]
export type ApiLeadStatus = XenoCrmLead['status']
export type DiscoverMode =
  paths['/v1/leads/discover']['post']['requestBody']['content']['application/json']['mode']
export type LeadProviderName = NonNullable<
  paths['/v1/leads/discover']['post']['requestBody']['content']['application/json']['provider']
>

export type LeadStatus = 'New' | 'Contacted' | 'Interested' | 'Not Interested'
export type LeadItem = {
  id: string
  xUserId: string
  name: string
  handle: string
  initials: string
  avatar: string
  color: string
  role: string
  company: string
  location: string
  followers: string
  followerCount: number
  followingCount: number
  isVerified: boolean
  canDm: boolean | null
  source: string
  sources: string[]
  status: LeadStatus
  optedOut: boolean
  optOutSource: 'stop_reply' | 'manual' | null
  tags: string[]
  noteCount: number
  lastActivity: string
  campaign: string
  bio: string
  recentPost: string
  notes: string[]
}

const API_TO_UI_STATUS: Record<ApiLeadStatus, LeadStatus> = {
  new: 'New',
  contacted: 'Contacted',
  interested: 'Interested',
  not_interested: 'Not Interested',
}

const UI_TO_API_STATUS: Record<LeadStatus, ApiLeadStatus> = {
  New: 'new',
  Contacted: 'contacted',
  Interested: 'interested',
  'Not Interested': 'not_interested',
}

export function toUiLeadStatus(status: ApiLeadStatus): LeadStatus {
  return API_TO_UI_STATUS[status] ?? 'New'
}

export function toApiLeadStatus(status: LeadStatus): ApiLeadStatus {
  return UI_TO_API_STATUS[status] ?? 'new'
}

const AVATAR_COLORS = ['lilac', 'mint', 'sky', 'peach', 'rose', 'gold'] as const

function pickAvatarColor(seed: string): string {
  let hash = 0
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length] ?? 'lilac'
}

function formatLastSeen(ms: number): string {
  const diffMin = Math.max(0, Math.round((Date.now() - ms) / 60_000))
  if (diffMin < 1) return 'Just now'
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.round(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  return `${Math.round(diffHr / 24)}d ago`
}

const CAMPAIGNS_STORAGE_KEY = 'xeno.campaigns.v1'

export function loadStoredCampaigns(): CampaignItem[] {
  const fallback = initialCampaigns.map((c) => ({ ...c }))
  if (typeof window === 'undefined') return fallback
  try {
    const raw = window.localStorage.getItem(CAMPAIGNS_STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as CampaignItem[]) : fallback
  } catch {
    return fallback
  }
}

export function resolveCampaignFromTags(tags: string[], campaignsList?: CampaignItem[]): string {
  const campTag = tags.find((t) => t.startsWith('camp:'))
  if (!campTag) return 'Unassigned'
  const campId = campTag.slice(5)
  const list = campaignsList ?? loadStoredCampaigns()
  const match = list.find((c) => c.id === campId)
  return match ? match.name : campId || 'Unassigned'
}

export function mapCrmLeadToItem(l: XenoCrmLead): LeadItem {
  const name = l.displayName || l.username
  return {
    id: l.id,
    xUserId: l.xUserId,
    name,
    handle: `@${l.username}`,
    initials: name.slice(0, 2).toUpperCase(),
    avatar: l.profileImageUrl || '',
    color: pickAvatarColor(l.id),
    role: l.isVerified ? 'Verified on X' : 'X Prospect',
    company: l.canDm === true ? 'DM Open' : l.canDm === false ? 'DM Closed' : 'DM Unknown',
    location: l.location || 'X',
    followers: formatCompactCount(l.followerCount),
    followerCount: l.followerCount,
    followingCount: l.followingCount,
    isVerified: l.isVerified,
    canDm: l.canDm,
    source: l.sources[0] ?? 'discovery',
    sources: l.sources,
    status: toUiLeadStatus(l.status),
    optedOut: l.optedOut,
    optOutSource: l.optOutSource,
    tags: l.tags,
    noteCount: l.noteCount,
    lastActivity: formatLastSeen(l.lastSeenAt),
    campaign: resolveCampaignFromTags(l.tags),
    bio: l.bio ?? '',
    recentPost: '',
    notes: [],
  }
}

export function mapDiscoveredLeadToItem(l: XenoDiscoveredLead, source = 'discovery'): LeadItem {
  const name = l.displayName || l.username
  return {
    id: l.xUserId,
    xUserId: l.xUserId,
    name,
    handle: `@${l.username}`,
    initials: name.slice(0, 2).toUpperCase(),
    avatar: l.profileImageUrl || '',
    color: pickAvatarColor(l.xUserId),
    role: l.isVerified ? 'Verified on X' : 'X Prospect',
    company: l.canDm === true ? 'DM Open' : l.canDm === false ? 'DM Closed' : 'DM Unknown',
    location: l.location || 'X',
    followers: formatCompactCount(l.followerCount),
    followerCount: l.followerCount,
    followingCount: l.followingCount,
    isVerified: l.isVerified,
    canDm: l.canDm,
    source,
    sources: [source],
    status: 'New',
    optedOut: false,
    optOutSource: null,
    tags: [],
    noteCount: 0,
    lastActivity: 'Just discovered',
    campaign: 'Unassigned',
    bio: l.bio ?? '',
    recentPost: '',
    notes: [],
  }
}

export type CampaignStatus = 'Active' | 'Paused' | 'Completed'
export type CampaignItem = Omit<(typeof initialCampaigns)[number], 'status'> & {
  status: CampaignStatus
}

export type TemplateItem = (typeof initialTemplates)[number]

export type FollowUpStepItem = (typeof initialFollowUpSteps)[number] & {
  enabled: boolean
  delayDays: number
}

export function useXenoAccounts() {
  const { apiKey } = useXenoApiKey()
  return useQuery({
    queryKey: ['xeno-accounts', apiKey],
    enabled: Boolean(apiKey),
    queryFn: async () => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.GET('/v1/accounts')
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to load accounts'))
      }
      return data
    },
  })
}

export function usePrimarySender(): { account: XenoAccount | null; isLive: boolean; isLoading: boolean; apiKey: string } {
  const { apiKey } = useXenoApiKey()
  const accountsQuery = useXenoAccounts()
  return {
    account: apiKey ? (accountsQuery.data?.accounts[0] ?? null) : null,
    isLive: Boolean(apiKey),
    isLoading: accountsQuery.isLoading,
    apiKey,
  }
}

export function useXenoMe() {
  const { apiKey } = useXenoApiKey()
  return useQuery({
    queryKey: ['xeno-me', apiKey],
    enabled: Boolean(apiKey),
    queryFn: async () => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.GET('/v1/me')
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to load workspace info'))
      }
      return data
    },
  })
}

export function useXenoJobs(accountId?: string, options?: { refetchIntervalMs?: number }) {
  const { apiKey } = useXenoApiKey()
  return useQuery({
    queryKey: ['xeno-jobs', apiKey, accountId ?? 'all'],
    enabled: Boolean(apiKey),
    ...(options?.refetchIntervalMs ? { refetchInterval: options.refetchIntervalMs } : {}),
    queryFn: async () => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.GET('/v1/jobs', {
        params: { query: { ...(accountId ? { accountId } : {}), limit: 50 } },
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to load jobs'))
      }
      return data.jobs
    },
  })
}

export function useXenoLeads(filters?: {
  status?: ApiLeadStatus
  source?: string
  q?: string
  limit?: number
}) {
  const { apiKey } = useXenoApiKey()

  return useQuery<LeadItem[]>({
    queryKey: ['xeno-leads', apiKey, filters ?? {}],
    enabled: Boolean(apiKey),
    queryFn: async () => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.GET('/v1/leads', {
        params: {
          query: {
            limit: filters?.limit ?? 100,
            ...(filters?.status ? { status: filters.status } : {}),
            ...(filters?.source ? { source: filters.source } : {}),
            ...(filters?.q ? { q: filters.q } : {}),
          },
        },
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to load leads'))
      }
      return data.items.map(mapCrmLeadToItem)
    },
  })
}

export function useXenoLeadSummary() {
  const { apiKey } = useXenoApiKey()

  return useQuery<XenoLeadSummary>({
    queryKey: ['xeno-leads-summary', apiKey],
    enabled: Boolean(apiKey),
    queryFn: async () => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.GET('/v1/leads/summary')
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to load lead summary'))
      }
      return data
    },
  })
}

export function useXenoLeadDetail(leadId: string | null) {
  const { apiKey } = useXenoApiKey()

  return useQuery<{ lead: XenoCrmLead; notes: XenoLeadNote[] }>({
    queryKey: ['xeno-lead', apiKey, leadId],
    enabled: Boolean(apiKey && leadId),
    queryFn: async () => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.GET('/v1/leads/{id}', {
        params: { path: { id: leadId! } },
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to load lead details'))
      }
      return data
    },
  })
}

export function useXenoLeadProviders() {
  const { apiKey } = useXenoApiKey()

  return useQuery<XenoLeadProvider[]>({
    queryKey: ['xeno-lead-providers', apiKey],
    enabled: Boolean(apiKey),
    queryFn: async () => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.GET('/v1/leads/providers')
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to load discovery providers'))
      }
      return data.providers
    },
  })
}

export function useXenoDiscoveryJob(jobId: string | null) {
  const { apiKey } = useXenoApiKey()

  return useQuery<XenoDiscoveryResponse>({
    queryKey: ['xeno-discovery-job', apiKey, jobId],
    enabled: Boolean(apiKey && jobId),
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    refetchInterval: (query) => {
      const job = query.state.data?.job
      if (job?.error) return false
      const status = job?.status
      return !status || status === 'pending' || status === 'running' ? 2000 : false
    },
    queryFn: async () => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.GET('/v1/leads/discover/{id}', {
        params: { path: { id: jobId! }, query: { limit: 100 } },
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to load discovery results'))
      }
      return data
    },
  })
}

export function useLeadsMutations() {
  const queryClient = useQueryClient()
  const { apiKey } = useXenoApiKey()

  const invalidateLeads = (leadId?: string) => {
    void queryClient.invalidateQueries({ queryKey: ['xeno-leads'] })
    void queryClient.invalidateQueries({ queryKey: ['xeno-leads-summary'] })
    if (leadId) {
      void queryClient.invalidateQueries({ queryKey: ['xeno-lead', apiKey, leadId] })
    }
  }

  const updateLeads = (updater: (prev: LeadItem[]) => LeadItem[]) => {
    queryClient.setQueriesData<LeadItem[]>({ queryKey: ['xeno-leads'] }, (old) => updater(old ?? []))
  }

  const patchLeadsMutation = useMutation({
    mutationFn: async (body: {
      ids: string[]
      status?: ApiLeadStatus
      addTags?: string[]
      removeTags?: string[]
      optedOut?: boolean
    }) => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.PATCH('/v1/leads', { body })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to update leads'))
      }
      return data
    },
    onSuccess: (_data, vars) => {
      invalidateLeads(vars.ids.length === 1 ? vars.ids[0] : undefined)
    },
  })

  const discoverLeadsMutation = useMutation({
    mutationFn: async (body: {
      mode: DiscoverMode
      target: string
      maxLeads?: number
      verifiedOnly?: boolean
      provider?: LeadProviderName
      allowCookieFallback?: boolean
      accountId?: string
      saveToCrm?: boolean
    }) => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.POST('/v1/leads/discover', { body })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to start lead discovery'))
      }
      return data.job
    },
  })

  const saveDiscoveryMutation = useMutation({
    mutationFn: async (input: string | { jobId: string; xUserIds?: string[] }) => {
      const jobId = typeof input === 'string' ? input : input.jobId
      const xUserIds = typeof input === 'string' ? undefined : input.xUserIds
      const client = createXenoClient(apiKey)
      const { data, error } = await client.POST('/v1/leads/discover/{id}/save', {
        params: { path: { id: jobId } },
        body: xUserIds?.length ? { xUserIds } : {},
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to save discovered leads'))
      }
      return data
    },
    onSuccess: () => {
      invalidateLeads()
    },
  })

  const addNoteMutation = useMutation({
    mutationFn: async ({ leadId, body }: { leadId: string; body: string }) => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.POST('/v1/leads/{id}/notes', {
        params: { path: { id: leadId } },
        body: { body },
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to add note'))
      }
      return data.note
    },
    onSuccess: (_data, vars) => {
      invalidateLeads(vars.leadId)
    },
  })

  const deleteNoteMutation = useMutation({
    mutationFn: async ({ leadId, noteId }: { leadId: string; noteId: string }) => {
      const client = createXenoClient(apiKey)
      const { error } = await client.DELETE('/v1/leads/{id}/notes/{noteId}', {
        params: { path: { id: leadId, noteId } },
      })
      if (error) {
        throw new Error(getApiErrorMessage(error, 'Failed to delete note'))
      }
    },
    onSuccess: (_data, vars) => {
      invalidateLeads(vars.leadId)
    },
  })

  const deleteLeadMutation = useMutation({
    mutationFn: async (leadId: string) => {
      const client = createXenoClient(apiKey)
      const { error } = await client.DELETE('/v1/leads/{id}', {
        params: { path: { id: leadId } },
      })
      if (error) {
        throw new Error(getApiErrorMessage(error, 'Failed to delete lead'))
      }
      return leadId
    },
    onSuccess: () => {
      invalidateLeads()
    },
  })

  const sendDmMutation = useMutation({
    mutationFn: async ({ accountId, screenName, text }: { accountId: string; screenName: string; text: string }) => {
      if (!apiKey) return { queued: false }
      const client = createXenoClient(apiKey)
      const { data, error } = await client.POST('/v1/accounts/{id}/dms', {
        params: { path: { id: accountId } },
        body: { recipient: screenName.replace(/^@/, ''), text },
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to queue DM'))
      }
      return { queued: true, job: data }
    },
  })

  const followMutation = useMutation({
    mutationFn: async ({ accountId, screenName }: { accountId: string; screenName: string }) => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.POST('/v1/accounts/{id}/follows', {
        params: { path: { id: accountId } },
        body: { target: screenName.replace(/^@/, '') },
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to queue follow'))
      }
      return data
    },
  })

  return {
    updateLeads,
    patchLeadsMutation,
    discoverLeadsMutation,
    saveDiscoveryMutation,
    addNoteMutation,
    deleteNoteMutation,
    deleteLeadMutation,
    sendDmMutation,
    followMutation,
  }
}

export function useXenoCampaigns() {
  const { apiKey } = useXenoApiKey()
  const queryClient = useQueryClient()

  const query = useQuery<CampaignItem[]>({
    queryKey: ['xeno-campaigns', apiKey || 'demo'],
    initialData: () => initialCampaigns.map((c) => ({ ...c })),
    queryFn: async () => loadStoredCampaigns(),
  })

  const updateCampaigns = (updater: (prev: CampaignItem[]) => CampaignItem[]) => {
    queryClient.setQueriesData<CampaignItem[]>({ queryKey: ['xeno-campaigns'] }, (old) => {
      const next = updater(old ?? loadStoredCampaigns())
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(CAMPAIGNS_STORAGE_KEY, JSON.stringify(next))
        } catch {
          // ignore storage errors
        }
      }
      return next
    })
  }

  return { ...query, updateCampaigns }
}

export function useXenoTemplates() {
  const queryClient = useQueryClient()
  const query = useQuery<TemplateItem[]>({
    queryKey: ['xeno-templates'],
    initialData: () => [...initialTemplates],
    queryFn: async () => [...initialTemplates],
  })

  const updateTemplates = (updater: (prev: TemplateItem[]) => TemplateItem[]) => {
    queryClient.setQueryData<TemplateItem[]>(['xeno-templates'], (old) =>
      updater(old ?? [...initialTemplates]),
    )
  }

  return { ...query, updateTemplates }
}

export function useXenoFollowups() {
  const queryClient = useQueryClient()
  const initial = initialFollowUpSteps.map((step, index) => ({
    ...step,
    enabled: true,
    delayDays: index === 0 ? 0 : index === 1 ? 3 : 7,
  }))

  const query = useQuery<FollowUpStepItem[]>({
    queryKey: ['xeno-followups'],
    initialData: () => initial,
    queryFn: async () => initial,
  })

  const updateSteps = (updater: (prev: FollowUpStepItem[]) => FollowUpStepItem[]) => {
    queryClient.setQueryData<FollowUpStepItem[]>(['xeno-followups'], (old) => updater(old ?? initial))
  }

  return { ...query, updateSteps }
}

export function useXenoInbox(accountId?: string, options?: { refetchIntervalMs?: number }) {
  const { apiKey } = useXenoApiKey()
  return useQuery({
    queryKey: ['xeno-inbox', apiKey, accountId ?? 'none'],
    enabled: Boolean(apiKey && accountId),
    ...(options?.refetchIntervalMs ? { refetchInterval: options.refetchIntervalMs } : {}),
    queryFn: async () => {
      if (!accountId) return null
      const client = createXenoClient(apiKey)
      const { data, error } = await client.GET('/v1/accounts/{id}/inbox', {
        params: { path: { id: accountId }, query: { kind: 'trusted', count: 25 } },
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to load inbox'))
      }
      return data
    },
  })
}

export function useXenoConversation(accountId?: string, xUserId?: string) {
  const { apiKey } = useXenoApiKey()
  return useQuery({
    queryKey: ['xeno-conversation', apiKey, accountId ?? 'none', xUserId ?? 'none'],
    enabled: Boolean(apiKey && accountId && xUserId && /^\d+$/.test(xUserId)),
    queryFn: async () => {
      if (!accountId || !xUserId) return null
      const client = createXenoClient(apiKey)
      const { data, error } = await client.GET('/v1/accounts/{id}/conversations/{xUserId}', {
        params: { path: { id: accountId, xUserId }, query: { limit: 50 } },
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to load conversation'))
      }
      return data
    },
  })
}

export function useXenoApiKeys() {
  const { apiKey } = useXenoApiKey()
  return useQuery({
    queryKey: ['xeno-api-keys', apiKey],
    enabled: Boolean(apiKey),
    queryFn: async () => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.GET('/v1/keys')
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to load API keys'))
      }
      return data.keys
    },
  })
}

export function useApiKeyMutations() {
  const queryClient = useQueryClient()
  const { apiKey } = useXenoApiKey()

  const createKeyMutation = useMutation({
    mutationFn: async (
      body: NonNullable<paths['/v1/keys']['post']['requestBody']>['content']['application/json'],
    ) => {
      const client = createXenoClient(apiKey)
      const { data, error } = await client.POST('/v1/keys', { body })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to create API key'))
      }
      return data
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['xeno-api-keys'] })
    },
  })

  const revokeKeyMutation = useMutation({
    mutationFn: async (keyId: string) => {
      const client = createXenoClient(apiKey)
      const { error } = await client.DELETE('/v1/keys/{id}', {
        params: { path: { id: keyId } },
      })
      if (error) {
        throw new Error(getApiErrorMessage(error, 'Failed to revoke API key'))
      }
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['xeno-api-keys'] })
    },
  })

  return { createKeyMutation, revokeKeyMutation }
}

export function formatCompactCount(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`
  return value.toLocaleString()
}

export function useXenoUserProfile(accountId?: string, screenName?: string) {
  const { apiKey } = useXenoApiKey()
  const cleanHandle = screenName?.replace(/^@/, '').trim()
  return useQuery({
    queryKey: ['xeno-user-profile', apiKey, accountId ?? 'none', cleanHandle ?? 'none'],
    enabled: Boolean(apiKey && accountId && cleanHandle),
    staleTime: 30 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: async () => {
      if (!accountId || !cleanHandle) return null
      const client = createXenoClient(apiKey)
      const { data, error } = await client.GET('/v1/accounts/{id}/users/{screenName}', {
        params: { path: { id: accountId, screenName: cleanHandle } },
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Failed to load X profile'))
      }
      return data
    },
  })
}

export type XenoAccountConnection =
  paths['/v1/accounts/{id}/connections']['get']['responses'][200]['content']['application/json']['items'][number]

export function useXenoAccountConnections(
  accountId?: string,
  kind: 'followers' | 'following' = 'followers',
  count = 50,
  cursor?: string,
) {
  const { apiKey } = useXenoApiKey()
  return useQuery({
    queryKey: ['xeno-account-connections', apiKey, accountId ?? 'none', kind, count, cursor ?? 'start'],
    enabled: Boolean(apiKey && accountId),
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: async () => {
      if (!accountId) return null
      const client = createXenoClient(apiKey)
      const { data, error } = await client.GET('/v1/accounts/{id}/connections', {
        params: {
          path: { id: accountId },
          query: {
            kind,
            count,
            ...(cursor ? { cursor } : {}),
          },
        },
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, `Failed to load ${kind}`))
      }
      return data
    },
  })
}
