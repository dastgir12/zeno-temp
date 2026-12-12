'use client'

import { useEffect } from 'react'
import { Button } from '@/components/ui'

export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    console.error(error)
  }, [error])

  return (
    <div className="dm-route-state" role="alert">
      <p className="dm-eyebrow">WORKSPACE ERROR</p>
      <h2>Something went wrong</h2>
      <p>{error.message || 'An unexpected error occurred while rendering this view.'}</p>
      <Button onClick={reset}>Try again</Button>
    </div>
  )
}
