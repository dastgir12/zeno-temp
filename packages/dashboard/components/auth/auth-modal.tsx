'use client'

import { useEffect, useRef, useState } from 'react'
import { AlertCircle, Check, Eye, EyeOff, KeyRound, Lock, Mail, User } from 'lucide-react'
import {
  fetchAuthProviders,
  loginWithGoogleIdToken,
  loginWithPassword,
  registerWithPassword,
} from '@/lib/auth-client'
import { Button, Modal } from '../ui'

let cachedGoogleClientId: string | null | undefined = undefined

export function AuthForm({
  active = true,
  fixedMode,
  onSuccess,
  onCancel,
  onUseApiKey,
  showHeader = false,
  showInputIcons = false,
  fullWidthSubmit = false,
}: {
  active?: boolean
  fixedMode?: 'login' | 'register'
  onSuccess: (message: string) => void
  onCancel?: () => void
  onUseApiKey?: () => void
  showHeader?: boolean
  showInputIcons?: boolean
  fullWidthSubmit?: boolean
}) {
  const [mode, setMode] = useState<'login' | 'register'>(fixedMode ?? 'login')
  const effectiveMode = fixedMode ?? mode
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [googleClientId, setGoogleClientId] = useState<string | null>(() => cachedGoogleClientId ?? null)
  const [googleReady, setGoogleReady] = useState(false)
  const googleButtonRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!active) return
    setError('')
    if (cachedGoogleClientId !== undefined) {
      setGoogleClientId(cachedGoogleClientId)
      return
    }
    let cancelled = false
    void fetchAuthProviders().then((providers) => {
      if (cancelled) return
      const nextId = providers.google.enabled && providers.google.clientId ? providers.google.clientId : null
      cachedGoogleClientId = nextId
      setGoogleClientId(nextId)
    })
    return () => {
      cancelled = true
    }
  }, [active])

  useEffect(() => {
    if (!active || !googleClientId) {
      setGoogleReady(false)
      return
    }

    let cancelled = false
    const renderGoogleButton = () => {
      if (cancelled || !window.google?.accounts?.id || !googleButtonRef.current) return
      window.google.accounts.id.initialize({
        client_id: googleClientId,
        callback: async (response) => {
          if (!response.credential) {
            setError('Google sign-in did not return an ID token.')
            return
          }
          setLoading(true)
          setError('')
          try {
            const session = await loginWithGoogleIdToken(response.credential)
            onSuccess(`Signed in as ${session.user.email}`)
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Google sign-in failed'
            if (msg.toLowerCase().includes('already exists') || msg.toLowerCase().includes('sign in with password')) {
              setMode('login')
            }
            setError(msg)
          } finally {
            setLoading(false)
          }
        },
      })
      googleButtonRef.current.innerHTML = ''
      window.google.accounts.id.renderButton(googleButtonRef.current, {
        theme: 'outline',
        size: 'large',
        width: 360,
        text: effectiveMode === 'register' ? 'signup_with' : 'signin_with',
      })
      setGoogleReady(true)
    }

    if (window.google?.accounts?.id) {
      renderGoogleButton()
    } else {
      const existingScript = document.querySelector<HTMLScriptElement>(
        'script[src="https://accounts.google.com/gsi/client"]',
      )
      if (existingScript) {
        existingScript.addEventListener('load', renderGoogleButton, { once: true })
      } else {
        const script = document.createElement('script')
        script.src = 'https://accounts.google.com/gsi/client'
        script.async = true
        script.defer = true
        script.onload = renderGoogleButton
        document.head.appendChild(script)
      }
    }

    return () => {
      cancelled = true
    }
  }, [active, effectiveMode, googleClientId, onSuccess])

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setLoading(true)
    setError('')
    try {
      const session =
        effectiveMode === 'login'
          ? await loginWithPassword(email, password)
          : await registerWithPassword(email, password, name, false)
      setPassword('')
      onSuccess(
        effectiveMode === 'login'
          ? `Signed in as ${session.user.email}`
          : 'Account created! Please sign in to continue.',
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div>
      {showHeader && (
        <div className="dm-login-card-head">
          <h1>{effectiveMode === 'login' ? 'Sign in to Xeno' : 'Create your workspace'}</h1>
          <p>
            {effectiveMode === 'login'
              ? 'Access your campaigns, inbox, and connected X sender profile.'
              : 'Create an account to provision a fresh Xeno workspace.'}
          </p>
        </div>
      )}

      {!fixedMode && (
        <div className="dm-modal-tabs" role="tablist" aria-label="Authentication mode">
          <button
            type="button"
            role="tab"
            aria-selected={effectiveMode === 'login'}
            className={effectiveMode === 'login' ? 'is-active' : ''}
            onClick={() => {
              setMode('login')
              setError('')
            }}
          >
            Sign in
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveMode === 'register'}
            className={effectiveMode === 'register' ? 'is-active' : ''}
            onClick={() => {
              setMode('register')
              setError('')
            }}
          >
            Create account
          </button>
        </div>
      )}

      

      {error && (
        <div className="dm-auth-error" role="alert">
          <AlertCircle aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      <form onSubmit={handleSubmit}>
        {effectiveMode === 'register' && (
          <label className="dm-field">
            <span>Full name</span>
            {showInputIcons ? (
              <span className="dm-auth-input-wrap">
                <User aria-hidden="true" />
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Olivia Chen"
                  autoComplete="name"
                />
              </span>
            ) : (
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Olivia Chen"
                autoComplete="name"
              />
            )}
          </label>
        )}
        <label className="dm-field">
          <span>Email</span>
          {showInputIcons ? (
            <span className="dm-auth-input-wrap">
              <Mail aria-hidden="true" />
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@example.com"
                autoComplete="email"
                required
                autoFocus
              />
            </span>
          ) : (
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@company.com"
              autoComplete="email"
              required
              autoFocus
            />
          )}
        </label>
        <label className="dm-field">
          <span>Password</span>
          <span className="dm-auth-input-wrap">
            {showInputIcons && <Lock aria-hidden="true" />}
            <input
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={effectiveMode === 'register' ? 'At least 10 characters' : 'Enter your password'}
              autoComplete={effectiveMode === 'login' ? 'current-password' : 'new-password'}
              minLength={effectiveMode === 'register' ? 10 : 1}
              required
            />
            <button
              type="button"
              className="dm-auth-eye"
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              onClick={() => setShowPassword((prev) => !prev)}
            >
              {showPassword ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
            </button>
          </span>
        </label>

        <div className={`dm-modal-actions dm-auth-actions ${fullWidthSubmit ? 'is-full' : ''}`}>
          {onUseApiKey && (
            <button
              type="button"
              className="dm-inline-link dm-auth-key-link"
              onClick={onUseApiKey}
            >
              <KeyRound aria-hidden="true" /> Use API key instead
            </button>
          )}
          {onCancel && (
            <Button variant="outline" onClick={onCancel}>
              Cancel
            </Button>
          )}
          <Button
            type="submit"
            icon={fullWidthSubmit ? undefined : Check}
            className={fullWidthSubmit ? 'dm-full-button dm-auth-submit-btn' : ''}
            disabled={loading}
          >
            {loading
              ? effectiveMode === 'login'
                ? 'Signing in…'
                : 'Creating…'
              : effectiveMode === 'login'
                ? 'Sign in'
                : 'Create account'}
          </Button>
        </div>
      </form>
    </div>
  )
}

export function AuthModal({
  open,
  onClose,
  onAuthenticated,
  onUseApiKey,
}: {
  open: boolean
  onClose: () => void
  onAuthenticated: (message: string) => void
  onUseApiKey?: () => void
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={Lock}
      eyebrow="XENO ACCOUNT"
      title="Sign in to Xeno"
      description="Sign in with your email and password or Google to access live workspace data."
    >
      <AuthForm
        active={open}
        onCancel={onClose}
        onSuccess={(message) => {
          onAuthenticated(message)
          onClose()
        }}
        onUseApiKey={
          onUseApiKey
            ? () => {
                onClose()
                onUseApiKey()
              }
            : undefined
        }
      />
    </Modal>
  )
}
