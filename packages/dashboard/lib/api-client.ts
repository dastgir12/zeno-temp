'use client'

import createClient from 'openapi-fetch'
import { useCallback, useEffect, useState } from 'react'
import { getStoredAuthSession } from './auth-client'
import type { paths } from './api-types'

export type XenoAccount =
  paths['/v1/accounts']['get']['responses']['200']['content']['application/json']['accounts'][number]

export type XenoAccountsResponse =
  paths['/v1/accounts']['get']['responses']['200']['content']['application/json']

const API_KEY_STORAGE = 'xeno_api_key'

export function getStoredApiKey(): string {
  if (typeof window === 'undefined') return ''
  const session = getStoredAuthSession()
  if (session?.accessToken) return session.accessToken
  return window.localStorage.getItem(API_KEY_STORAGE) ?? ''
}

export function setStoredApiKey(key: string): void {
  if (typeof window === 'undefined') return
  const trimmed = key.trim()
  if (trimmed) {
    window.localStorage.setItem(API_KEY_STORAGE, trimmed)
  } else {
    window.localStorage.removeItem(API_KEY_STORAGE)
  }
  window.dispatchEvent(new Event('xeno-api-key-change'))
}

export function getApiErrorMessage(error: unknown, fallback: string): string {
  return (error as { error?: { message?: string } } | undefined)?.error?.message ?? fallback
}

export function createXenoClient(apiKey?: string) {
  const token = (apiKey ?? getStoredApiKey()).trim()
  return createClient<paths>({
    baseUrl: '',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
}

export function useXenoApiKey() {
  const [apiKey, setApiKeyState] = useState('')

  useEffect(() => {
    setApiKeyState(getStoredApiKey())
    const sync = () => setApiKeyState(getStoredApiKey())
    window.addEventListener('xeno-api-key-change', sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener('xeno-api-key-change', sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  const saveApiKey = useCallback((next: string) => {
    setStoredApiKey(next)
    setApiKeyState(next.trim())
  }, [])

  return { apiKey, saveApiKey }
}
