'use client'

import { useState } from 'react'

import { useXenoShell } from '@/components/shell/xeno-shell'

import { useXenoAuth } from '@/lib/auth-client'

import {
  Activity,
  ArrowRight,
  Check,
  Copy,
  Eye,
  KeyRound,
  Link2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react'
import { useApiKeyMutations, useXenoApiKeys } from '@/lib/use-xeno-queries'

import {
  integrations as initialIntegrations,
  senderProfile,
} from '../mock-data'
import {
  ActionMenu,
  Badge,
  Button,
  Modal,
  PageHeading,
  Panel,
  ProgressBar,
  SubpageHeader,
} from '../ui'

export function IntegrationsPage({ onToast }: { onToast: (message: string) => void }) {
  const { hasApiKey, openApiKeyModal, openAuthModal } = useXenoShell()
  const auth = useXenoAuth()
  const apiKeysQuery = useXenoApiKeys()
  const { createKeyMutation, revokeKeyMutation } = useApiKeyMutations()
  const [newKeyLabel, setNewKeyLabel] = useState('')
  const [createdSecret, setCreatedSecret] = useState<string | null>(null)
  const [rows, setRows] = useState([...initialIntegrations])
  const [category, setCategory] = useState('All tools')
  const [detailId, setDetailId] = useState<string | null>(null)
  const [connectModalItem, setConnectModalItem] = useState<(typeof initialIntegrations)[number] | null>(null)
  const [apiKeyInput, setApiKeyInput] = useState('')

  const visibleRows = rows.filter((item) => category === 'All tools' || item.category === category)
  const connectionCount = rows.filter((item) => item.connected).length
  const activeIntegration = rows.find((item) => item.id === detailId) ?? null

  const toggleConnection = (item: (typeof initialIntegrations)[number]) => {
    if (!item.connected) {
      setApiKeyInput('')
      setConnectModalItem(item)
      return
    }
    setRows((items) =>
      items.map((row) =>
        row.id === item.id ? { ...row, connected: false, label: 'Not connected', usage: 0 } : row,
      ),
    )
    onToast(`${item.name} disconnected`)
  }

  // Internal Page: Integration Configuration & Sync Logs
  if (activeIntegration) {
    return (
      <div className="dm-page-stack">
        <SubpageHeader
          parentLabel="Integrations"
          currentLabel={activeIntegration.name}
          title={activeIntegration.name}
          subtitle={activeIntegration.description}
          badge={<Badge tone={activeIntegration.connected ? 'Connected' : 'neutral'}>{activeIntegration.connected ? 'Connected' : 'Disconnected'}</Badge>}
          onBack={() => setDetailId(null)}
          actions={
            <>
              <Button
                variant="outline"
                icon={RefreshCw}
                onClick={() => onToast(`Sent test webhook event to ${activeIntegration.name}`)}
              >
                Send test event
              </Button>
              <Button
                variant={activeIntegration.connected ? 'danger' : 'primary'}
                onClick={() => toggleConnection(activeIntegration)}
              >
                {activeIntegration.connected ? 'Disconnect' : 'Connect'}
              </Button>
            </>
          }
        />

        <div className="dm-overview-grid">
          <Panel title="Endpoint & sync rules" description={`Configure how Xeno syncs events with ${activeIntegration.name}`}>
            <div className="dm-modal-stack">
              <label className="dm-field">
                <span>Webhook / endpoint URL</span>
                <input
                  value={activeIntegration.webhook}
                  onChange={(e) =>
                    setRows((prev) =>
                      prev.map((r) => (r.id === activeIntegration.id ? { ...r, webhook: e.target.value } : r)),
                    )
                  }
                />
              </label>
              <div className="dm-setting-line">
                <div><strong>Sync new positive replies</strong><p>Push lead details as soon as a reply is marked Interested.</p></div>
                <button type="button" className="dm-toggle is-on" role="switch" aria-checked="true"><span /></button>
              </div>
              <div className="dm-setting-line">
                <div><strong>Sync booked meetings</strong><p>Trigger automation when conversation status changes to Meeting booked.</p></div>
                <button type="button" className="dm-toggle is-on" role="switch" aria-checked="true"><span /></button>
              </div>
              <Button icon={Check} onClick={() => onToast(`${activeIntegration.name} configuration saved`)}>
                Save configuration
              </Button>
            </div>
          </Panel>

          <Panel title="Recent sync deliveries" description="Latest payloads exchanged with this integration">
            <div className="dm-shield-list">
              <div className="dm-shield-item">
                <Activity aria-hidden="true" />
                <div>
                  <strong>lead.replied · @sarahpark</strong>
                  <p>Delivered 12 minutes ago · HTTP 200 OK</p>
                </div>
              </div>
              <div className="dm-shield-item">
                <Activity aria-hidden="true" />
                <div>
                  <strong>campaign.batch_sent · SaaS founders — Q4</strong>
                  <p>Delivered 1 hour ago · HTTP 200 OK</p>
                </div>
              </div>
              <div className="dm-shield-item">
                <Activity aria-hidden="true" />
                <div>
                  <strong>sender.verified · {senderProfile.handle}</strong>
                  <p>Delivered 3 hours ago · HTTP 200 OK</p>
                </div>
              </div>
            </div>
          </Panel>
        </div>
      </div>
    )
  }

  return (
    <div className="dm-page-stack">
      <PageHeading
        title="Integrations"
        description="Connect Xeno to your CRM, alerts, and scheduling tools — click Configure on any app to inspect webhooks and logs."
        actions={
          <div className="dm-filter-tabs">
            {['All tools', 'CRM', 'Communication', 'Productivity'].map((item) => (
              <button key={item} className={category === item ? 'is-active' : ''} onClick={() => setCategory(item)}>
                {item}
              </button>
            ))}
          </div>
        }
      />

      <div className="dm-integration-overview">
        <div>
          <span className="dm-integration-overview-icon"><KeyRound aria-hidden="true" /></span>
          <div>
            <strong>
              {auth.isAuthenticated
                ? `Signed in as ${auth.user?.email}`
                : hasApiKey
                  ? 'Connected via API key'
                  : 'Xeno workspace authentication'}
            </strong>
            <span>
              {auth.isAuthenticated
                ? `Workspace: ${auth.tenant?.name ?? 'Xeno'} (${auth.tenant?.plan ?? 'pro'}) · JWT session active`
                : hasApiKey
                  ? 'Bearer API key saved in browser for live /v1/* requests'
                  : 'Sign in with Email/Password or Google to connect your live Xeno workspace'}
            </span>
          </div>
        </div>
        <div className="dm-heading-actions">
          {auth.isAuthenticated ? (
            <Button
              variant="outline"
              onClick={() => {
                void auth.logout()
                onToast('Signed out of Xeno')
              }}
            >
              Sign out
            </Button>
          ) : (
            <>
              <Button variant="outline" icon={KeyRound} onClick={openApiKeyModal}>
                {hasApiKey ? 'Update API key' : 'Use API key'}
              </Button>
              <Button onClick={openAuthModal}>Sign in</Button>
            </>
          )}
        </div>
      </div>

      <Panel
        title="Workspace API keys"
        description="Create or revoke Bearer API keys for scripts, webhooks, and headless Xeno API calls."
      >
        <form
          className="dm-note-form"
          onSubmit={(e) => {
            e.preventDefault()
            const label = newKeyLabel.trim()
            if (!label) return
            createKeyMutation.mutate(
              { label },
              {
                onSuccess: (res) => {
                  setCreatedSecret(res.key)
                  setNewKeyLabel('')
                  onToast(`API key "${res.record.label}" created`)
                },
                onError: (err) => onToast(err instanceof Error ? err.message : 'Failed to create API key'),
              },
            )
          }}
        >
          <input
            value={newKeyLabel}
            onChange={(e) => setNewKeyLabel(e.target.value)}
            placeholder="Key label (e.g. Production script)"
          />
          <Button type="submit" icon={Plus} disabled={!newKeyLabel.trim() || createKeyMutation.isPending}>
            {createKeyMutation.isPending ? 'Creating…' : 'Create key'}
          </Button>
        </form>

        {createdSecret && (
          <div className="dm-settings-callout" style={{ marginBottom: 12, justifyContent: 'space-between' }}>
            <div style={{ minWidth: 0 }}>
              <strong>Save this key now — it won&apos;t be shown again</strong>
              <p style={{ fontFamily: 'monospace', wordBreak: 'break-all' }}>{createdSecret}</p>
            </div>
            <Button
              variant="outline"
              icon={Copy}
              onClick={() => {
                void navigator.clipboard?.writeText(createdSecret)
                onToast('API key copied to clipboard')
              }}
            >
              Copy
            </Button>
          </div>
        )}

        {(apiKeysQuery.data ?? []).length === 0 ? (
          <p style={{ fontSize: 13, color: '#7d8494', margin: 0 }}>
            {apiKeysQuery.isLoading ? 'Loading API keys…' : 'No API keys created yet.'}
          </p>
        ) : (
          <div className="dm-table-scroll" style={{ maxHeight: 240 }}>
            <table className="dm-table">
              <thead>
                <tr>
                  <th>LABEL</th>
                  <th>PREFIX</th>
                  <th>SCOPES</th>
                  <th className="dm-th-right">ACTION</th>
                </tr>
              </thead>
              <tbody>
                {(apiKeysQuery.data ?? []).map((k) => (
                  <tr key={k.id}>
                    <td><strong className="dm-table-number">{k.label}</strong></td>
                    <td><code>{k.prefix}…</code></td>
                    <td><span className="dm-subcell" style={{ marginTop: 0 }}>{k.scopes.join(', ')}</span></td>
                    <td className="dm-row-menu-cell">
                      <Button
                        variant="ghost"
                        icon={Trash2}
                        disabled={revokeKeyMutation.isPending}
                        onClick={() => {
                          revokeKeyMutation.mutate(k.id, {
                            onSuccess: () => onToast(`Revoked "${k.label}"`),
                            onError: (err) => onToast(err instanceof Error ? err.message : 'Failed to revoke key'),
                          })
                        }}
                      >
                        Revoke
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <div className="dm-integration-overview">
        <div>
          <span className="dm-integration-overview-icon"><Link2 aria-hidden="true" /></span>
          <div><strong>{connectionCount} tools connected</strong><span>Keep your Xeno workflow in sync</span></div>
        </div>
        <span className="dm-integration-sync"><i /> All connections healthy</span>
      </div>

      <div className="dm-integration-grid">
        {visibleRows.map((item) => (
          <Panel className="dm-integration-card" key={item.id}>
            <div className="dm-integration-card-top">
              <span className={`dm-integration-brand dm-integration-brand--${item.color}`}>{item.initials}</span>
              <ActionMenu
                label={`Options for ${item.name}`}
                items={[
                  {
                    label: 'View details & logs',
                    icon: Eye,
                    onClick: () => setDetailId(item.id),
                  },
                  {
                    label: 'Send test event',
                    icon: RefreshCw,
                    onClick: () => onToast(`Sent test webhook event to ${item.name}`),
                  },
                  {
                    label: item.connected ? 'Disconnect' : 'Connect',
                    icon: item.connected ? Trash2 : Link2,
                    tone: item.connected ? 'danger' : 'default',
                    onClick: () => toggleConnection(item),
                  },
                ]}
              />
            </div>
            <h2>{item.name}</h2>
            <p>{item.description}</p>
            <div className="dm-integration-status">
              <span className={item.connected ? 'is-connected' : ''}><i />{item.label}</span>
              <button onClick={() => setDetailId(item.id)}>Configure →</button>
            </div>
            {item.connected && (
              <div className="dm-integration-usage">
                <ProgressBar value={item.usage} />
                <span>{item.usage}% of monthly sync volume used</span>
              </div>
            )}
            <Button
              variant={item.connected ? 'outline' : 'primary'}
              className="dm-full-button"
              onClick={() => toggleConnection(item)}
            >
              {item.connected ? 'Disconnect' : 'Connect'}{' '}
              {item.connected ? <X aria-hidden="true" data-icon="inline-end" /> : <ArrowRight aria-hidden="true" data-icon="inline-end" />}
            </Button>
          </Panel>
        ))}
      </div>

      <div className="dm-security-callout">
        <ShieldCheck aria-hidden="true" />
        <div>
          <strong>Your connections stay in your control</strong>
          <p>Xeno encrypts every token at rest and syncs only the events you enable.</p>
        </div>
      </div>

      <Modal
        open={Boolean(connectModalItem)}
        onClose={() => setConnectModalItem(null)}
        icon={KeyRound}
        eyebrow="CONNECT INTEGRATION"
        title={connectModalItem ? `Connect ${connectModalItem.name}` : 'Connect'}
        description="Authorize Xeno with an API token or webhook URL."
        footer={
          <>
            <Button variant="outline" onClick={() => setConnectModalItem(null)}>Cancel</Button>
            <Button
              icon={Check}
              onClick={() => {
                if (!connectModalItem) return
                setRows((prev) =>
                  prev.map((r) =>
                    r.id === connectModalItem.id
                      ? { ...r, connected: true, label: `Connected to ${r.name}`, usage: 14 }
                      : r,
                  ),
                )
                onToast(`${connectModalItem.name} connected to Xeno`)
                setConnectModalItem(null)
              }}
            >
              Authorize &amp; connect
            </Button>
          </>
        }
      >
        <div className="dm-modal-stack">
          <label className="dm-field">
            <span>API token or webhook secret</span>
            <input
              type="password"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder="zn_live_••••••••••••••••"
              autoFocus
            />
          </label>
          <label className="dm-field">
            <span>Target endpoint</span>
            <input defaultValue={connectModalItem?.webhook ?? ''} />
          </label>
        </div>
      </Modal>
    </div>
  )
}

