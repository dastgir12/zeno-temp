'use client'

import { useRouter } from 'next/navigation'
import { useEffect, type ReactNode } from 'react'
import { XenoLogo } from '@/components/ui'
import { useXenoAuth } from '@/lib/auth-client'

export default function AuthLayout({ children }: { children: ReactNode }) {
  const router = useRouter()
  const { isAuthenticated } = useXenoAuth()

  useEffect(() => {
    if (isAuthenticated) {
      router.replace('/')
    }
  }, [isAuthenticated, router])

  return (
    <main id="main-content" className="dm-auth-screen">
      <div className="dm-auth-shell">
        <div className="dm-auth-brand">
          <XenoLogo size={30} />
          <span>Xeno</span>
        </div>
        <div className="dm-auth-card">{children}</div>
      </div>
    </main>
  )
}
