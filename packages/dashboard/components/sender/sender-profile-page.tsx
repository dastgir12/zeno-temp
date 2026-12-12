'use client'

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { type ColumnDef } from '@tanstack/react-table'
import {
  ArrowRight,
  ArrowUpRight,
  BadgeCheck,
  Check,
  ExternalLink,
  KeyRound,
  Link2,
  MapPin,
  RefreshCw,
  Unplug,
  UserCheck,
  Users,
  X,
} from 'lucide-react'
import { createXenoClient, getApiErrorMessage } from '@/lib/api-client'
import { useXenoExtension } from '@/lib/use-xeno-extension'
import {
  formatCompactCount,
  usePrimarySender,
  useXenoAccountConnections,
  useXenoUserProfile,
  type XenoAccountConnection,
} from '@/lib/use-xeno-queries'
import { DataTable } from '../data-table'
import { senderProfile as fallbackProfile, senderSessionLog, type NavigationContext, type PageId } from '../mock-data'
import { Skeleton } from '../skeleton'
import {
  Avatar,
  Badge,
  Button,
  EmptyState,
  getInitials,
  Modal,
  PageHeading,
  Panel,
  SubpageHeader,
  TableSearch,
  XenoLogo,
} from '../ui'

function formatConnectedTimestamp(ms?: number | null): string {
  if (!ms) return 'Active X session'
  try {
    const formattedDate = new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(ms)
    const formattedTime = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
    }).format(ms)
    return `Connected on ${formattedDate} · ${formattedTime}`
  } catch {
    return 'Active X session'
  }
}

function mapHealthTone(health?: string): string {
  if (health === 'healthy') return 'Connected'
  if (health === 'stale') return 'Paused'
  return 'Not Interested'
}

export function SenderSkeleton() {
  return (
    <div className="dm-page-stack">
      <PageHeading
        title="Outreach account"
        description="Your connected X account, session health, and daily sending limits."
        actions={
          <div style={{ display: 'flex', gap: 8 }}>
            <Skeleton width={114} height={36} radius={10} />
            <Skeleton width={144} height={36} radius={10} />
          </div>
        }
      />
      <section className="dm-sender-hero">
        <div className="dm-sender-body">
          <div className="dm-sender-identity">
            <div className="dm-sender-identity-main">
              <Skeleton width={68} height={68} radius="50%" />
              <div className="dm-sender-copy" style={{ display: 'grid', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Skeleton width={160} height={22} />
                  <Skeleton width={76} height={22} radius={999} />
                </div>
                <Skeleton width={120} height={14} />
                <Skeleton width="65%" height={14} />
              </div>
            </div>
          </div>
          <div className="dm-sender-metrics">
            {Array.from({ length: 4 }, (_, i) => (
              <div key={i} style={{ gap: 8 }}>
                <Skeleton width={84} height={12} />
                <Skeleton width={74} height={22} />
                <Skeleton width={108} height={12} />
              </div>
            ))}
          </div>
          <div className="dm-sender-footer-bar">
            <Skeleton width={280} height={14} />
            <Skeleton width={165} height={34} radius={9} />
          </div>
        </div>
      </section>
    </div>
  )
}

export function SenderProfilePage({
  onToast,
  onNavigate,
  onOpenApiKeyModal,
}: {
  onToast: (message: string) => void
  onNavigate: (page: PageId, context?: NavigationContext) => void
  onOpenApiKeyModal?: () => void
}) {
  const queryClient = useQueryClient()
  const { account: liveAccount, isLive: isLiveMode, isLoading: accountsLoading, apiKey } = usePrimarySender()
  const ext = useXenoExtension()

  const [demoConnected, setDemoConnected] = useState(true)
  const [dispatchPaused, setDispatchPaused] = useState(false)
  const [subpage, setSubpage] = useState<'main' | 'diagnostics'>('main')
  const [demoProfile, setDemoProfile] = useState(fallbackProfile)
  const [events, setEvents] = useState(senderSessionLog)

  // Modals
  const [syncModalOpen, setSyncModalOpen] = useState(false)
  const [disconnectModalOpen, setDisconnectModalOpen] = useState(false)
  const [bannerDismissed, setBannerDismissed] = useState(false)
  const [connectionTab, setConnectionTab] = useState<'followers' | 'following'>('followers')
  const [connectionSearch, setConnectionSearch] = useState('')

  const xProfileQuery = useXenoUserProfile(liveAccount?.id, liveAccount?.screenName)
  const xProfile = xProfileQuery.data ?? null
  const isConnected = isLiveMode ? Boolean(liveAccount) : demoConnected
  const connectionsQuery = useXenoAccountConnections(
    isConnected && isLiveMode ? liveAccount?.id : undefined,
    connectionTab,
  )
  const connectionRows = useMemo(
    () => connectionsQuery.data?.items ?? [],
    [connectionsQuery.data],
  )
  const filteredConnectionRows = useMemo(() => {
    const query = connectionSearch.trim().toLowerCase()
    if (!query) return connectionRows
    return connectionRows.filter((item) =>
      `${item.displayName} ${item.username} ${item.bio ?? ''} ${item.location ?? ''}`
        .toLowerCase()
        .includes(query),
    )
  }, [connectionRows, connectionSearch])
  const connectionColumns = useMemo<ColumnDef<XenoAccountConnection, unknown>[]>(
    () => [
      {
        accessorKey: 'displayName',
        header: 'PROFILE',
        cell: ({ row }) => {
          const item = row.original
          const personName = item.displayName || `@${item.username}`
          return (
            <div className="dm-table-person">
              <Avatar
                initials={getInitials(personName)}
                src={item.profileImageUrl ?? undefined}
                alt={personName}
              />
              <span>
                <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 5, maxWidth: '100%' }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{personName}</span>
                  {item.isVerified && (
                    <BadgeCheck
                      size={13}
                      aria-label="Verified on X"
                      style={{ color: 'var(--primary)', flexShrink: 0 }}
                    />
                  )}
                </strong>
                <span>@{item.username}</span>
              </span>
            </div>
          )
        },
      },
      {
        accessorKey: 'bio',
        header: 'BIO',
        enableSorting: false,
        cell: ({ row }) => {
          const bio = row.original.bio?.trim()
          return bio ? (
            <span
              className="dm-table-about"
              title={bio}
              style={{
                width: '100%',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {bio}
            </span>
          ) : (
            <span className="dm-subcell">—</span>
          )
        },
      },
      {
        accessorKey: 'location',
        header: 'LOCATION',
        cell: ({ row }) => {
          const loc = row.original.location?.trim()
          return loc ? (
            <span
              className="dm-subcell"
              title={loc}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                maxWidth: '100%',
                overflow: 'hidden',
              }}
            >
              <MapPin size={13} aria-hidden="true" style={{ flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{loc}</span>
            </span>
          ) : (
            <span className="dm-subcell">—</span>
          )
        },
      },
      {
        accessorKey: 'followerCount',
        header: 'FOLLOWERS',
        sortingFn: (rowA, rowB) => rowA.original.followerCount - rowB.original.followerCount,
        cell: ({ row }) => (
          <span className="dm-table-number" title={row.original.followerCount.toLocaleString()}>
            {formatCompactCount(row.original.followerCount)}
          </span>
        ),
      },
      {
        accessorKey: 'followingCount',
        header: 'FOLLOWING',
        sortingFn: (rowA, rowB) => rowA.original.followingCount - rowB.original.followingCount,
        cell: ({ row }) => (
          <span className="dm-table-number" title={row.original.followingCount.toLocaleString()}>
            {formatCompactCount(row.original.followingCount)}
          </span>
        ),
      },
      {
        id: 'actions',
        enableSorting: false,
        header: '',
        meta: { headerClassName: 'dm-th-right', cellClassName: 'dm-th-right' },
        cell: ({ row }) => {
          const item = row.original
          return (
            <a
              href={`https://x.com/${item.username}`}
              target="_blank"
              rel="noreferrer"
              className="dm-network-view-link"
            >
              View profile <ArrowUpRight size={14} aria-hidden="true" />
            </a>
          )
        },
      },
    ],
    [],
  )

  const displayName = xProfile?.displayName || liveAccount?.displayName || liveAccount?.screenName || demoProfile.name
  const displayHandle = liveAccount ? `@${liveAccount.screenName}` : demoProfile.handle
  const avatarSrc = xProfile?.profileImageUrl || (isLiveMode ? undefined : demoProfile.avatar)
  const displayInitials = getInitials(displayName)
  const lastVerified = formatConnectedTimestamp(liveAccount?.createdAt ?? liveAccount?.health.lastVerifiedAt)
  const healthState = liveAccount?.health.state
  const healthScore = healthState ? (healthState === 'healthy' ? 98 : healthState === 'stale' ? 74 : 40) : demoProfile.health
  const statusTone = healthState ? mapHealthTone(healthState) : dispatchPaused ? 'Paused' : 'Connected'

  const verifyMutation = useMutation({
    mutationFn: async () => {
      if (!apiKey || !liveAccount) return null
      const client = createXenoClient(apiKey)
      const { data, error } = await client.POST('/v1/accounts/{id}/verify', {
        params: { path: { id: liveAccount.id } },
      })
      if (error || !data) {
        throw new Error(getApiErrorMessage(error, 'Verification failed'))
      }
      return data
    },
    onSuccess: (data) => {
      if (data) {
        void queryClient.invalidateQueries({ queryKey: ['xeno-accounts'] })
        void queryClient.invalidateQueries({ queryKey: ['xeno-user-profile'] })
        onToast(`Verified @${data.screenName} (${data.health.state})`)
      } else {
        setDemoProfile((prev) => ({ ...prev, lastVerified: 'Just now', health: 98 }))
        onToast('X account connection verified')
      }
      setEvents((prev) => [
        {
          id: `ev-${Date.now()}`,
          time: 'Just now',
          type: 'Health check',
          detail: `Verified ${displayHandle} connection`,
          status: 'Healthy',
        },
        ...prev,
      ])
    },
    onError: (err: Error) => onToast(err.message),
  })

  const disconnectMutation = useMutation({
    mutationFn: async () => {
      if (!apiKey || !liveAccount) return null
      const client = createXenoClient(apiKey)
      const { error } = await client.DELETE('/v1/accounts/{id}', {
        params: { path: { id: liveAccount.id } },
      })
      if (error) {
        throw new Error(getApiErrorMessage(error, 'Failed to disconnect'))
      }
      return true
    },
    onSuccess: (wasLive) => {
      setDisconnectModalOpen(false)
      if (wasLive) {
        void queryClient.invalidateQueries({ queryKey: ['xeno-accounts'] })
        onToast('Account disconnected')
      } else {
        setDemoConnected(false)
        onToast(`${displayHandle} disconnected`)
      }
    },
    onError: (err: Error) => onToast(err.message),
  })

  const handleExtensionConnect = async () => {
    if (!apiKey) {
      onOpenApiKeyModal?.()
      onToast('Sign in to your Xeno account first so the extension can connect')
      return
    }
    const res = await ext.connectWithExtension(apiKey)
    if (res.ok) {
      setSyncModalOpen(false)
      void queryClient.invalidateQueries({ queryKey: ['xeno-accounts'] })
      void queryClient.invalidateQueries({ queryKey: ['xeno-user-profile'] })
      onToast(`Connected @${res.screenName ?? 'account'} via Chrome extension`)
    } else {
      onToast(res.error ?? 'Extension connection failed')
    }
  }

  const handleSaveSession = (event: React.FormEvent) => {
    event.preventDefault()
    void handleExtensionConnect()
  }

  if (isLiveMode && (accountsLoading || (Boolean(liveAccount) && xProfileQuery.isLoading))) {
    return <SenderSkeleton />
  }

  if (subpage === 'diagnostics') {
    return (
      <div className="dm-page-stack">
        <SubpageHeader
          parentLabel="Outreach account"
          currentLabel="Activity & diagnostics"
          title="Session diagnostics & audit log"
          subtitle={`Live verification history, CSRF rotations, and proxy checks for ${displayHandle}.`}
          badge={<Badge tone={statusTone}>Health {healthScore}%</Badge>}
          onBack={() => setSubpage('main')}
          actions={
            <>
              <Button variant="outline" icon={RefreshCw} disabled={verifyMutation.isPending} onClick={() => verifyMutation.mutate()}>
                {verifyMutation.isPending ? 'Checking…' : 'Run check now'}
              </Button>
              <Button icon={KeyRound} onClick={() => setSyncModalOpen(true)}>Refresh session</Button>
            </>
          }
        />

        <div className="dm-lead-kpis">
          <div><span>Session status</span><strong>{healthState ?? 'Verified'}</strong><small className="dm-positive">Checked {lastVerified}</small></div>
          <div><span>TLS fingerprint</span><strong>Chrome 131</strong><small>CycleTLS Go sidecar</small></div>
          <div><span>Bridge status</span><strong>{ext.extensionReady ? 'Detected' : 'Not detected'}</strong><small>{ext.signedInToX ? 'Signed in to x.com' : 'extension/bridge.js'}</small></div>
          <div><span>API mode</span><strong>{isLiveMode ? 'Live /v1' : 'Demo'}</strong><small>{isLiveMode ? 'Connected to Xeno API' : 'Set API key in Integrations'}</small></div>
        </div>

        <Panel title="Recent session & dispatch events" description="Every verification, token refresh, and schedule pause recorded for your outreach account.">
          <div className="dm-table-scroll">
            <table className="dm-table">
              <thead>
                <tr>
                  <th>TIME</th>
                  <th>EVENT</th>
                  <th>DETAILS</th>
                  <th>STATUS</th>
                </tr>
              </thead>
              <tbody>
                {events.map((item) => (
                  <tr key={item.id}>
                    <td><span className="dm-last-activity">{item.time}</span></td>
                    <td><strong className="dm-table-number">{item.type}</strong></td>
                    <td>{item.detail}</td>
                    <td><Badge tone="Connected">{item.status}</Badge></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>
    )
  }

  return (
    <div className="dm-page-stack">
      <PageHeading
        title="Outreach account"
        description={
          isLiveMode
            ? 'Your connected X profile and network connections.'
            : 'Demo profile — connect an API key in Integrations to sync live.'
        }
        actions={
          !isConnected ? (
            <Button icon={UserCheck} onClick={() => setSyncModalOpen(true)}>
              Connect outreach account
            </Button>
          ) : undefined
        }
      />

      {!isConnected ? (
        <Panel>
          <EmptyState
            title="No outreach account connected"
            description="Connect your primary X profile in one click with the Xeno Chrome extension."
            imageSrc="/placeholders/media-preview.svg"
            action={
              <Button icon={UserCheck} onClick={() => setSyncModalOpen(true)}>
                Connect profile now
              </Button>
            }
          />
        </Panel>
      ) : (
        <>


          <section className="dm-sender-profile-card">
            <div className="dm-sender-profile-left">
              <div className="dm-sender-avatar-wrap">
                <Avatar initials={displayInitials} src={avatarSrc} size="xl" alt={displayName} />
                <span className="dm-sender-avatar-x" aria-hidden="true">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                    <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
                  </svg>
                </span>
              </div>
              <div className="dm-sender-copy">
                <div className="dm-sender-title-line">
                  <h2>{displayName}</h2>
                  {xProfile?.isVerified && (
                    <BadgeCheck
                      size={20}
                      className="dm-sender-verified-icon"
                      aria-label="Verified on X"
                    />
                  )}
                  {!isLiveMode && <Badge tone="neutral">Demo mode</Badge>}
                </div>
                <p className="dm-sender-handle">
                  <strong>{displayHandle}</strong>
                  {xProfile?.location && (
                    <>
                      {' · '}
                      <span className="inline-flex items-center gap-1">
                        <MapPin aria-hidden="true" style={{ width: 12, height: 12, display: 'inline' }} /> {xProfile.location}
                      </span>
                    </>
                  )}
                  {!xProfile?.location && !liveAccount && (
                    <> · {demoProfile.role}</>
                  )}
                </p>
                {xProfile?.bio && (
                  <p className="dm-sender-bio">
                    {xProfile.bio}
                  </p>
                )}
              </div>
            </div>

            <div className="dm-sender-profile-right">
              <div className="dm-sender-status-col">
                <span className="dm-sender-status-pill">
                  <span className="dm-sender-status-dot" aria-hidden="true" />
                  Connected
                </span>
                <span className="dm-sender-connected-at">{lastVerified}</span>
              </div>
              <div className="dm-sender-card-btns">
                <a
                  href={`https://x.com/${displayHandle.replace(/^@/, '')}`}
                  target="_blank"
                  rel="noreferrer"
                  className="dm-button dm-button--outline"
                  style={{ textDecoration: 'none' }}
                >
                  <ExternalLink aria-hidden="true" data-icon="inline-start" />
                  View on X
                </a>
                <button
                  type="button"
                  className="dm-sender-disconnect-btn"
                  onClick={() => setDisconnectModalOpen(true)}
                >
                  <Unplug size={15} aria-hidden="true" />
                  Disconnect
                </button>
              </div>
            </div>
          </section>

          <Panel className="dm-network-panel">
            <div className="dm-network-head">
              <span className="dm-network-icon" aria-hidden="true">
                <Users size={18} />
              </span>
              <div>
                <h3>Your network</h3>
                <p>Explore the people connected to your account.</p>
              </div>
            </div>

            <div className="dm-network-bar">
              <div className="dm-network-tabs" role="tablist" aria-label="Account followers and following">
                <button
                  type="button"
                  role="tab"
                  aria-selected={connectionTab === 'followers'}
                  className={`dm-network-tab ${connectionTab === 'followers' ? 'is-active' : ''}`}
                  onClick={() => setConnectionTab('followers')}
                >
                  Followers
                  <span>
                    {isLiveMode
                      ? xProfile?.followerCount != null
                        ? formatCompactCount(xProfile.followerCount)
                        : connectionTab === 'followers' && connectionsQuery.data
                          ? connectionsQuery.data.items.length
                          : '—'
                      : demoProfile.followers}
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={connectionTab === 'following'}
                  className={`dm-network-tab ${connectionTab === 'following' ? 'is-active' : ''}`}
                  onClick={() => setConnectionTab('following')}
                >
                  Following
                  <span>
                    {isLiveMode
                      ? xProfile?.followingCount != null
                        ? formatCompactCount(xProfile.followingCount)
                        : connectionTab === 'following' && connectionsQuery.data
                          ? connectionsQuery.data.items.length
                          : '—'
                      : demoProfile.following}
                  </span>
                </button>
              </div>
              <div className="dm-network-controls">
                <TableSearch
                  value={connectionSearch}
                  onChange={setConnectionSearch}
                  placeholder="Search people..."
                />
                {isLiveMode && (
                  <Button
                    variant="outline"
                    icon={RefreshCw}
                    onClick={() => {
                      void Promise.all([connectionsQuery.refetch(), xProfileQuery.refetch()])
                    }}
                    disabled={connectionsQuery.isFetching || xProfileQuery.isFetching}
                  >
                    {connectionsQuery.isFetching ? 'Refreshing…' : 'Refresh'}
                  </Button>
                )}
              </div>
            </div>

            {!isLiveMode ? (
              <EmptyState
                title="Connect a live X account"
                description="Your followers and following lists will load directly from your connected X session."
              />
            ) : connectionsQuery.isError ? (
              <EmptyState
                title={`Unable to load ${connectionTab}`}
                description={connectionsQuery.error.message}
                action={
                  <Button variant="outline" icon={RefreshCw} onClick={() => void connectionsQuery.refetch()}>
                    Retry
                  </Button>
                }
              />
            ) : !connectionsQuery.isLoading && filteredConnectionRows.length === 0 ? (
              <EmptyState
                title={
                  connectionRows.length === 0
                    ? connectionTab === 'followers'
                      ? 'No followers found'
                      : 'Not following anyone yet'
                    : 'No matching accounts'
                }
                description={
                  connectionRows.length === 0
                    ? connectionTab === 'followers'
                      ? 'Accounts following your X profile will appear here.'
                      : 'Accounts followed by your X profile will appear here.'
                    : 'Try clearing or adjusting your search query.'
                }
              />
            ) : (
              <DataTable
                data={filteredConnectionRows}
                columns={connectionColumns}
                getRowId={(row) => row.xUserId}
                isLoading={connectionsQuery.isLoading}
                defaultPageSize={10}
              />
            )}
          </Panel>
        </>
      )}

      <Modal
        open={syncModalOpen}
        onClose={() => setSyncModalOpen(false)}
        title=""
      >
        <form onSubmit={handleSaveSession} className="dm-connect-modal">
          <div className="dm-connect-hero">
            <div className="dm-connect-orb">
              <XenoLogo size={28} />
            </div>
            <div className={`dm-connect-track ${ext.extensionReady && ext.signedInToX ? 'is-ready' : ''} ${ext.connecting ? 'is-linking' : ''}`}>
              <span className={`dm-connect-link-dot ${ext.extensionReady && ext.signedInToX ? 'is-ready' : ''}`}>
                <Link2 aria-hidden="true" />
              </span>
            </div>
            <div className="dm-connect-orb dm-connect-orb--x" aria-hidden="true">
              𝕏
            </div>
          </div>

          <div className="dm-connect-copy">
            <h3>{isConnected ? 'Refresh your X account' : 'Connect your X account'}</h3>
            <p>
              Link your signed-in X profile in one click using the Xeno Chrome extension.
            </p>
          </div>

          <div className={`dm-connect-status ${ext.extensionReady && ext.signedInToX ? 'is-ready' : ''}`}>
            <span className="dm-connect-status-dot" aria-hidden="true" />
            <span>
              {ext.extensionReady
                ? ext.signedInToX
                  ? 'Ready · Signed in to x.com'
                  : 'Sign in to x.com in Chrome'
                : 'Chrome extension not detected'}
            </span>
            <button
              type="button"
              className="dm-connect-recheck"
              aria-label="Re-check extension status"
              title="Re-check extension status"
              onClick={() => {
                ext.ping()
                void ext.checkStatus()
              }}
            >
              <RefreshCw aria-hidden="true" />
            </button>
          </div>

          {ext.lastError && <p className="dm-error-text">{ext.lastError}</p>}

          <div className="dm-connect-footer">
            {!apiKey && onOpenApiKeyModal && (
              <Button type="button" variant="secondary" icon={KeyRound} className="dm-full-button" onClick={onOpenApiKeyModal}>
                Sign in first
              </Button>
            )}
            <Button type="submit" icon={ArrowRight} className="dm-full-button" disabled={ext.connecting}>
              {ext.connecting ? 'Connecting…' : isConnected ? 'Refresh X session' : 'Connect with X'}
            </Button>
            <button type="button" className="dm-oauth-cancel" onClick={() => setSyncModalOpen(false)}>
              Cancel
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={disconnectModalOpen}
        onClose={() => setDisconnectModalOpen(false)}
        icon={Unplug}
        iconTone="danger"
        eyebrow="DISCONNECT ACCOUNT"
        title={`Disconnect ${displayHandle}?`}
        description="Active campaigns will pause automatically until you reconnect this X account."
        footer={
          <>
            <Button variant="outline" onClick={() => setDisconnectModalOpen(false)}>Keep connected</Button>
            <Button
              variant="danger"
              icon={Unplug}
              disabled={disconnectMutation.isPending}
              onClick={() => disconnectMutation.mutate()}
            >
              {disconnectMutation.isPending ? 'Disconnecting…' : 'Disconnect'}
            </Button>
          </>
        }
      >
        {null}
      </Modal>
    </div>
  )
}
