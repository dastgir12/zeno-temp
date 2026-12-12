'use client'

import { useCallback, useEffect, useState } from 'react'

export interface AuthUser {
  id: string
  email: string
  name: string
}

export interface AuthTenant {
  id: string
  name: string
  plan: string
  status: string
  limits: {
    accounts: number
    dmPerAccountPerDay: number
    followPerAccountPerDay: number
    scrapePerAccountPerDay: number
  }
}

export interface AuthSession {
  accessToken: string
  refreshToken: string
  expiresAt: number
  refreshExpiresAt: number
  user: AuthUser
  tenant: AuthTenant
}

export interface AuthProvidersResponse {
  google: {
    enabled: boolean
    clientId: string | null
  }
}

interface RawAuthResponse {
  accessToken: string
  refreshToken: string
  expiresIn: number
  refreshExpiresAt: number
  user: AuthUser
  tenant: AuthTenant
}

const AUTH_SESSION_STORAGE = 'xeno_auth_session'
const AUTH_EVENT = 'xeno-auth-change'
export const AUTH_COOKIE_NAME = 'xeno_auth'

function notifyAuthChange() {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(AUTH_EVENT))
  window.dispatchEvent(new Event('xeno-api-key-change'))
}

export function getStoredAuthSession(): AuthSession | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(AUTH_SESSION_STORAGE)
    if (!raw) return null
    const parsed = JSON.parse(raw) as AuthSession
    if (!parsed?.accessToken || !parsed?.user?.email) return null
    return parsed
  } catch {
    return null
  }
}

export function setStoredAuthSession(session: AuthSession | null): void {
  if (typeof window === 'undefined') return
  if (session) {
    window.localStorage.setItem(AUTH_SESSION_STORAGE, JSON.stringify(session))
    const maxAgeSec = Math.max(60, Math.floor((session.refreshExpiresAt - Date.now()) / 1000))
    document.cookie = `${AUTH_COOKIE_NAME}=1; Path=/; Max-Age=${maxAgeSec}; SameSite=Lax`
  } else {
    window.localStorage.removeItem(AUTH_SESSION_STORAGE)
    document.cookie = `${AUTH_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`
  }
  notifyAuthChange()
}

function toAuthSession(raw: RawAuthResponse): AuthSession {
  return {
    accessToken: raw.accessToken,
    refreshToken: raw.refreshToken,
    expiresAt: Date.now() + raw.expiresIn * 1000,
    refreshExpiresAt: raw.refreshExpiresAt,
    user: raw.user,
    tenant: raw.tenant,
  }
}

async function parseErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: { message?: string }; message?: string }
    return data?.error?.message || data?.message || fallback
  } catch {
    return fallback
  }
}

export async function fetchAuthProviders(): Promise<AuthProvidersResponse> {
  const res = await fetch('/v1/auth/providers', { cache: 'no-store' })
  if (!res.ok) {
    return { google: { enabled: false, clientId: null } }
  }
  return (await res.json()) as AuthProvidersResponse
}

export async function loginWithPassword(email: string, password: string): Promise<AuthSession> {
  const res = await fetch('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, 'Sign in failed'))
  }
  const session = toAuthSession((await res.json()) as RawAuthResponse)
  setStoredAuthSession(session)
  return session
}

export async function registerWithPassword(
  email: string,
  password: string,
  name?: string,
  autoLogin = false,
): Promise<AuthSession> {
  const res = await fetch('/v1/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, ...(name?.trim() ? { name: name.trim() } : {}) }),
  })
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, 'Registration failed'))
  }
  const session = toAuthSession((await res.json()) as RawAuthResponse)
  if (autoLogin) {
    setStoredAuthSession(session)
  }
  return session
}

export async function loginWithGoogleIdToken(idToken: string): Promise<AuthSession> {
  const res = await fetch('/v1/auth/google', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken }),
  })
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, 'Google sign-in failed'))
  }
  const session = toAuthSession((await res.json()) as RawAuthResponse)
  setStoredAuthSession(session)
  return session
}

export async function refreshAuthSession(): Promise<AuthSession | null> {
  const current = getStoredAuthSession()
  if (!current?.refreshToken) return null
  const res = await fetch('/v1/auth/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: current.refreshToken }),
  })
  if (!res.ok) {
    if (res.status === 401) {
      setStoredAuthSession(null)
    }
    return null
  }
  const data = (await res.json()) as {
    accessToken: string
    refreshToken: string
    expiresIn: number
    refreshExpiresAt: number
  }
  const updated: AuthSession = {
    ...current,
    accessToken: data.accessToken,
    refreshToken: data.refreshToken,
    expiresAt: Date.now() + data.expiresIn * 1000,
    refreshExpiresAt: data.refreshExpiresAt,
  }
  setStoredAuthSession(updated)
  return updated
}

export async function logoutAuthSession(allSessions = false): Promise<void> {
  const current = getStoredAuthSession()
  if (current) {
    try {
      await fetch('/v1/auth/logout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(current.accessToken ? { Authorization: `Bearer ${current.accessToken}` } : {}),
        },
        body: JSON.stringify({
          refreshToken: current.refreshToken,
          ...(allSessions ? { allSessions: true } : {}),
        }),
      })
    } catch {
      // Clear local session even if network request fails
    }
  }
  setStoredAuthSession(null)
}

export function useXenoAuth() {
  const [session, setSession] = useState<AuthSession | null>(null)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const sync = () => {
      const stored = getStoredAuthSession()
      if (typeof document !== 'undefined') {
        const hasCookie = document.cookie.includes(`${AUTH_COOKIE_NAME}=1`)
        if (stored && !hasCookie) {
          const maxAgeSec = Math.max(60, Math.floor((stored.refreshExpiresAt - Date.now()) / 1000))
          document.cookie = `${AUTH_COOKIE_NAME}=1; Path=/; Max-Age=${maxAgeSec}; SameSite=Lax`
        } else if (!stored && hasCookie) {
          document.cookie = `${AUTH_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`
        }
      }
      setSession(stored)
      setReady(true)
    }
    sync()
    window.addEventListener(AUTH_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(AUTH_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  // Proactively refresh the access token shortly before it expires
  useEffect(() => {
    if (!session) return
    const msUntilRefresh = Math.max(5_000, session.expiresAt - Date.now() - 30_000)
    const timer = window.setTimeout(() => {
      void refreshAuthSession()
    }, msUntilRefresh)
    return () => window.clearTimeout(timer)
  }, [session])

  const logout = useCallback(async (allSessions = false) => {
    await logoutAuthSession(allSessions)
  }, [])

  return {
    session,
    ready,
    user: session?.user ?? null,
    tenant: session?.tenant ?? null,
    isAuthenticated: Boolean(session?.accessToken),
    login: loginWithPassword,
    register: registerWithPassword,
    loginWithGoogle: loginWithGoogleIdToken,
    refresh: refreshAuthSession,
    logout,
  }
}
