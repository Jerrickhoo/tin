import { OpeningScreen } from '../../components/OpeningScreen'
import type { ReactNode } from 'react'
import { Navigate } from 'react-router'
import { useSession } from './useSession'

export function RequireAuth({ children }: { children: ReactNode }) {
  const { session, loading, error } = useSession()

  if (error || loading) return <OpeningScreen error={error} />
  if (!session) return <Navigate to="/login" replace />
  return children
}
