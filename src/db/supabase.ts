import { ledgerSession } from './ledger-session'
import { createClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined
const missingConfigMessage =
  'Missing VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY. ' +
  'Copy .env.example to .env and fill both in from the Supabase dashboard (Settings → API). ' +
  'The anon key is safe in the bundle only because RLS is on every table.'

function createMissingSupabaseClient() {
  const throwMissingConfig = () => {
    throw new Error(missingConfigMessage)
  }

  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'auth') {
          return new Proxy(
            {},
            {
              get(_target, method) {
                if (method === 'onAuthStateChange') return throwMissingConfig
                return async () => {
                  throwMissingConfig()
                }
              },
            },
          )
        }
        if (prop === 'from' || prop === 'rpc') {
          return () => {
            throwMissingConfig()
          }
        }
        return () => {
          throwMissingConfig()
        }
      },
    },
  ) as ReturnType<typeof createClient>
}

export const supabase =
  url?.trim() && anonKey?.trim()
    ? createClient(url, anonKey, {
        global: {
          fetch: (input, init) => {
            if (!ledgerSession || !String(input).includes('/rest/v1/')) return fetch(input, init)
            const headers = new Headers(init?.headers)
            headers.set('x-tin-generation', String(ledgerSession.generation))
            headers.set('x-tin-owner', ledgerSession.owner)
            return fetch(input, { ...init, headers })
          },
          headers: { 'X-Client-Info': 'tin-ledger/2', 'X-Tin-Goals': '1', 'X-Tin-Schedules': '1' },
        },
      })
    : createMissingSupabaseClient()
