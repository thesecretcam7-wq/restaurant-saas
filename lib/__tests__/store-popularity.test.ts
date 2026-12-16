import { describe, expect, it, vi } from 'vitest'
import { createClient } from '@supabase/supabase-js'
import { getStoreItemCounts } from '../store-popularity'

const origin = 'https://fixture.supabase.co'
function client(fetcher: typeof fetch) {
  return createClient(origin, 'fixture', { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: fetcher } })
}

describe('store sales reads respect the existing session scope', () => {
  it('does not query private sales for public visitors or another project cookie', async () => {
    const fetcher = vi.fn<typeof fetch>()
    for (const cookies of [[], [{ name: 'eccofood_locale' }], [{ name: 'sb-other-auth-token' }], [{ name: 'sb-fixture-auth-token-junk' }]]) {
      expect(await getStoreItemCounts(client(fetcher), 'tenant-a', cookies, origin)).toEqual({})
    }
    expect(fetcher).not.toHaveBeenCalled()
  })
  it('preserves the authenticated ranking query, tenant filter and chunked cookies', async () => {
    const fetcher = vi.fn<typeof fetch>(async input => {
      const url = new URL(String(input))
      expect(url.pathname).toBe('/rest/v1/orders')
      expect(url.searchParams.get('tenant_id')).toBe('eq.tenant-a')
      expect(url.searchParams.get('payment_status')).toBe('eq.paid')
      expect(url.searchParams.get('limit')).toBe('500')
      return Response.json([{ items: [{ id: 'coffee', qty: 2 }, { menu_item_id: 'coffee', quantity: 3 }, { id: 'tea' }] }])
    })
    expect(await getStoreItemCounts(client(fetcher), 'tenant-a', [{ name: 'sb-fixture-auth-token.0' }], origin)).toEqual({ coffee: 5, tea: 1 })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('preserves an empty result from the session client instead of retrying with elevated access', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json([]))
    expect(await getStoreItemCounts(client(fetcher), 'tenant-b', [{ name: 'sb-fixture-auth-token' }], origin)).toEqual({})
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
