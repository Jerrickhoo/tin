import { useState, type FormEvent } from 'react'
import { Link, Navigate, useNavigate } from 'react-router'
import { supabase } from '../../db/supabase'
import { AuthShell, buttonClass, fieldClass } from './AuthShell'
import { useSession } from './useSession'
import { authErrorMessage } from '../../lib/errors'

export function Login() {
  const { session, loading } = useSession()
  const navigate = useNavigate()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  if (!loading && session) return <Navigate to="/" replace />

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const { error } = await supabase.auth.signInWithPassword({ email, password })
      if (error) throw error
      navigate('/', { replace: true })
    } catch (error) {
      setError(authErrorMessage(error, 'sign in'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthShell
      footer={
        <p>
          <Link to="/signup" className="text-accent">
            Create an account
          </Link>{' '}
          <Link className="mt-2 block py-2" to="/split">
            70/20/10 guide
          </Link>
        </p>
      }
    >
      <form onSubmit={onSubmit} className="flex flex-col gap-4">
        <label className="grid gap-2 text-sm font-medium">
          Email
          <input
            type="email"
            aria-label="Email"
            required
            autoComplete="email"
            placeholder="you@email.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className={fieldClass}
          />
        </label>
        <div className="grid gap-2 text-sm font-medium">
          <div className="flex items-center justify-between">
            <label htmlFor="login-password">Password</label>
            <Link
              to="/reset"
              className="-my-3 py-3 font-normal text-ink-soft underline underline-offset-4"
            >
              Forgot password?
            </Link>
          </div>
          <input
            id="login-password"
            type="password"
            aria-label="Password"
            required
            autoComplete="current-password"
            placeholder="••••••••"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={fieldClass}
          />
        </div>
        {error && (
          <p role="alert" className="text-sm text-neg">
            {error}
          </p>
        )}
        <button type="submit" disabled={busy} className={buttonClass}>
          {busy ? 'Logging in…' : 'Log in'}
        </button>
      </form>
    </AuthShell>
  )
}
