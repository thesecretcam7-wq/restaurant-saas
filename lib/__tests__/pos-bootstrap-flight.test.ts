import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
const m = vi.hoisted(() => ({ fetch: vi.fn<typeof fetch>() }))
vi.mock('../supabase/server', async () => {
  const { createClient } = await import('@supabase/supabase-js')
  return { createServiceClient: () => createClient('https://fixture.supabase.co', 'fixture', { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: m.fetch } }) }
})
beforeEach(() => { vi.resetModules(); vi.clearAllMocks() })
describe('POS catalog burst reads', () => {
  it('serves ten simultaneous starts with six database reads and does not cache later changes', async () => {
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    m.fetch.mockImplementation(async input => {
      await barrier
      const url = new URL(String(input))
      expect(url.searchParams.get(url.pathname.endsWith('/tenants') ? 'id' : 'tenant_id')).toBe('eq.fixture')
      return Response.json(url.pathname.endsWith('/tenants') ? { id: 'fixture' } : url.pathname.endsWith('/menu_items') ? [{ id: 'product', price: 2 }] : [])
    })
    const { GET } = await import('@/app/api/pos/bootstrap/route')
    const responses = Array.from({ length: 10 }, () => GET(new NextRequest('https://app.test/api/pos/bootstrap?tenantId=fixture')))
    await vi.waitFor(() => expect(m.fetch).toHaveBeenCalledTimes(6))
    release()
    for (const response of await Promise.all(responses)) expect((await response.json()).menu[0].price).toBe(2)
    await GET(new NextRequest('https://app.test/api/pos/bootstrap?tenantId=fixture'))
    expect(m.fetch).toHaveBeenCalledTimes(12)
  })
})
