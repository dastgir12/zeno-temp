'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

const TAG = 'xeno-console'

export interface ExtensionStatusResult {
  ok: boolean
  signedIn?: boolean
  missing?: string[]
  error?: string
}

export interface ExtensionConnectResult {
  ok: boolean
  accountId?: string
  screenName?: string
  error?: string
}

/**
 * Talks to `extension/bridge.js` over window.postMessage (`__xeno: 'xeno-console'`).
 */
export function useXenoExtension() {
  const [extensionReady, setExtensionReady] = useState(false)
  const [signedInToX, setSignedInToX] = useState<boolean | null>(null)
  const [checking, setChecking] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [lastError, setLastError] = useState<string | null>(null)

  const pendingStatus = useRef<Map<string, (res: ExtensionStatusResult) => void>>(new Map())
  const pendingConnect = useRef<Map<string, (res: ExtensionConnectResult) => void>>(new Map())

  const checkStatus = useCallback((): Promise<ExtensionStatusResult> => {
    if (typeof window === 'undefined') {
      return Promise.resolve({ ok: false, error: 'Window unavailable' })
    }
    setChecking(true)
    setLastError(null)
    const requestId = `status-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pendingStatus.current.delete(requestId)
        setChecking(false)
        resolve({ ok: false, error: 'Extension did not respond.' })
      }, 4000)

      pendingStatus.current.set(requestId, (res) => {
        window.clearTimeout(timer)
        setChecking(false)
        if (res.ok) {
          setSignedInToX(Boolean(res.signedIn))
        } else if (res.error) {
          setLastError(res.error)
        }
        resolve(res)
      })

      window.postMessage(
        { __xeno: TAG, type: 'status', target: 'x', requestId },
        window.location.origin,
      )
    })
  }, [])

  const ping = useCallback(() => {
    if (typeof window === 'undefined') return
    window.postMessage({ __xeno: TAG, type: 'ping' }, window.location.origin)
  }, [])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== window.location.origin) return
      const data = event.data as Record<string, unknown> | undefined
      if (!data || data.__xeno !== TAG) return

      if (data.type === 'extension-ready') {
        setExtensionReady(true)
        void checkStatus()
        return
      }

      if (data.type === 'status-result' && typeof data.requestId === 'string') {
        const resolver = pendingStatus.current.get(data.requestId)
        if (resolver) {
          pendingStatus.current.delete(data.requestId)
          resolver({
            ok: Boolean(data.ok),
            signedIn: typeof data.signedIn === 'boolean' ? data.signedIn : undefined,
            missing: Array.isArray(data.missing) ? (data.missing as string[]) : undefined,
            error: typeof data.error === 'string' ? data.error : undefined,
          })
        }
        return
      }

      if (data.type === 'connect-result' && typeof data.requestId === 'string') {
        const resolver = pendingConnect.current.get(data.requestId)
        if (resolver) {
          pendingConnect.current.delete(data.requestId)
          resolver({
            ok: Boolean(data.ok),
            accountId: typeof data.accountId === 'string' ? data.accountId : undefined,
            screenName: typeof data.screenName === 'string' ? data.screenName : undefined,
            error: typeof data.error === 'string' ? data.error : undefined,
          })
        }
      }
    }

    window.addEventListener('message', onMessage)
    ping()
    return () => window.removeEventListener('message', onMessage)
  }, [checkStatus, ping])

  const connectWithExtension = useCallback((apiKey: string): Promise<ExtensionConnectResult> => {
    if (typeof window === 'undefined') {
      return Promise.resolve({ ok: false, error: 'Window unavailable' })
    }
    if (!apiKey.trim()) {
      return Promise.resolve({ ok: false, error: 'Enter your Xeno API key first.' })
    }
    setConnecting(true)
    setLastError(null)
    const requestId = `connect-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pendingConnect.current.delete(requestId)
        setConnecting(false)
        const err = 'Extension timed out while connecting.'
        setLastError(err)
        resolve({ ok: false, error: err })
      }, 20_000)

      pendingConnect.current.set(requestId, (res) => {
        window.clearTimeout(timer)
        setConnecting(false)
        if (!res.ok && res.error) setLastError(res.error)
        resolve(res)
      })

      window.postMessage(
        { __xeno: TAG, type: 'connect', target: 'x', apiKey: apiKey.trim(), requestId },
        window.location.origin,
      )
    })
  }, [])

  return {
    extensionReady,
    signedInToX,
    checking,
    connecting,
    lastError,
    ping,
    checkStatus,
    connectWithExtension,
  }
}
