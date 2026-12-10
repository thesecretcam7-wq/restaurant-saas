import { createBrowserClient } from '@supabase/ssr'
import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseFetch } from './network'
import { createRefreshLifecycle } from './refresh-lifecycle'

type BrowserSupabaseClient = SupabaseClient<any, 'public', any>

let browserClient: BrowserSupabaseClient | null = null

export function createClient(): BrowserSupabaseClient {
  if (browserClient) {
    return browserClient
  }

  browserClient = createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      global: { fetch: supabaseFetch },
      // Our lifecycle controller owns the ticker. Do not start a second SDK loop.
      auth: { autoRefreshToken: false },
    }
  ) as BrowserSupabaseClient

  if (typeof window !== 'undefined') {
    const client = browserClient
    const setRefreshActive = createRefreshLifecycle(client.auth)
    const syncRefresh = () => {
      void setRefreshActive(navigator.onLine !== false && document.visibilityState === 'visible')
    }
    window.addEventListener('offline', syncRefresh)
    window.addEventListener('online', syncRefresh)
    document.addEventListener('visibilitychange', syncRefresh)
    syncRefresh()
  }

  return browserClient
}

export async function signInWithGoogle() {
  const client = createClient()
  const { data, error } = await client.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: `${window.location.origin}/api/auth/callback`,
    },
  })
  if (error) throw new Error(error.message)
  return data
}
