'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { toast } from 'sonner'
import { AlertCircle, Eye, EyeOff } from 'lucide-react'
import { registerWithPassword } from '@/lib/auth-client'
import { GoogleAuthButton } from '@/components/auth/google-auth-button'
import { Button } from '@/components/ui'

export function SignupPageContent() {
  const router = useRouter()
  const [name, setName] = useState('')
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
      await registerWithPassword(email, password, name, false)
      setPassword('')
      toast.success('Account created! Please sign in to continue.')
      router.push('/signin')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Account creation failed')
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      <div className="dm-auth-card-head">
        <h1>Create an account</h1>
        <p>Create your account to launch a fresh Xeno workspace.</p>
      </div>

      <GoogleAuthButton
        text="signup_with"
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
          <span>Full name</span>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Olivia Chen"
            autoComplete="name"
          />
        </label>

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
              placeholder="At least 10 characters"
              autoComplete="new-password"
              minLength={10}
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
            {loading ? 'Creating…' : 'Create account'}
          </Button>
        </div>
      </form>

      <p className="dm-auth-card-switch">
        Already have an account? <Link href="/signin" prefetch>Sign in</Link>
      </p>
    </>
  )
}
