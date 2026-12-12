'use client'

import { useEffect, useRef, useState } from 'react'
import { fetchAuthProviders, loginWithGoogleIdToken } from '@/lib/auth-client'

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize: (opts: {
            client_id: string
            callback: (res: { credential?: string }) => void
          }) => void
          renderButton: (el: HTMLElement, opts: Record<string, unknown>) => void
        }
      }
    }
  }
}

let cachedGoogleClientId: string | null | undefined = undefined

export function GoogleAuthButton({
  active = true,
  text = 'signin_with',
  onSuccess,
  onError,
  onLoadingChange,
}: {
  active?: boolean
  text?: 'signin_with' | 'signup_with'
  onSuccess: (message: string) => void
  onError: (message: string) => void
  onLoadingChange?: (loading: boolean) => void
}) {
  const [googleClientId, setGoogleClientId] = useState<string | null>(() => cachedGoogleClientId ?? null)
  const [googleReady, setGoogleReady] = useState(false)
  const googleButtonRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!active) return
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
            onError('Google sign-in did not return an ID token.')
            return
          }
          onLoadingChange?.(true)
          onError('')
          try {
            const session = await loginWithGoogleIdToken(response.credential)
            onSuccess(`Signed in as ${session.user.email}`)
          } catch (err) {
            onError(err instanceof Error ? err.message : 'Google sign-in failed')
          } finally {
            onLoadingChange?.(false)
          }
        },
      })
      googleButtonRef.current.innerHTML = ''
      window.google.accounts.id.renderButton(googleButtonRef.current, {
        theme: 'outline',
        size: 'large',
        width: 360,
        text,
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
  }, [active, googleClientId, onError, onLoadingChange, onSuccess, text])

  if (!googleClientId) return null

  return (
    <div className="dm-auth-google-wrap">
      <div ref={googleButtonRef} className="dm-auth-google-btn" />
      {!googleReady && <small className="dm-auth-hint">Loading Google Sign-In…</small>}
      <div className="dm-auth-divider">
        <span>OR</span>
      </div>
    </div>
  )
}
