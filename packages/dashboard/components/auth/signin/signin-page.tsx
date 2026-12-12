'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { toast } from 'sonner'
import { AlertCircle, Eye, EyeOff } from 'lucide-react'
import { loginWithPassword } from '@/lib/auth-client'
import { GoogleAuthButton } from '@/components/auth/google-auth-button'
import { Button } from '@/components/ui'

export function SigninPageContent() {
  const router = useRouter()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setLoading(true)
    setError('')
    try {
      const session = await loginWithPassword(email, password)
      setPassword('')
      toast.success(`Signed in as ${session.user.email}`)
      router.push('/')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign in failed')
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      <div className="dm-auth-card-head">
        <h1>Sign in</h1>
        <p>Sign in with your email to manage your Xeno outreach.</p>
      </div>

      <GoogleAuthButton
        text="signin_with"
        onError={setError}
        onLoadingChange={setLoading}
        onSuccess={(message) => {
          toast.success(message)
          router.push('/')
        }}
      />

      {error && (
        <div className="dm-auth-error" role="alert">
          <AlertCircle aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      <form onSubmit={handleSubmit}>
        <label className="dm-field">
          <span>Email</span>
          <input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@company.com"
            autoComplete="email"
            required
            autoFocus
          />
        </label>

        <label className="dm-field">
          <span>Password</span>
          <span className="dm-auth-input-wrap">
            <input
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter your password"
              autoComplete="current-password"
              minLength={1}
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

        <div className="dm-modal-actions dm-auth-actions is-full">
          <Button type="submit" className="dm-full-button dm-auth-submit-btn" disabled={loading}>
            {loading ? 'Signing in…' : 'Sign in'}
          </Button>
        </div>
      </form>

      <p className="dm-auth-card-switch">
        New to Xeno? <Link href="/signup" prefetch>Create an account</Link>
      </p>
    </>
  )
}
