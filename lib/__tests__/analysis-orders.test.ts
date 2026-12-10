import { describe, expect, it, vi } from 'vitest'
import { createClient } from '@supabase/supabase-js'
import { fetchAnalysisOrders } from '../analysis-orders'
import { buildMonthSalesComparison } from '../month-sales-comparison'
describe('bounded analysis order payloads', () => {
  it('keeps comparison totals identical, excludes old item JSON and includes the boundary once', async () => {
    const rows = [
      { id: 'old', created_at: '2026-11-05T10:00:00Z', total: 15, payment_status: 'paid', items: [{ name: 'large history', qty: 2 }] },
      { id: 'boundary', created_at: '2026-11-10T12:00:00Z', total: 20, payment_status: 'paid', items: [{ name: 'current', qty: 1 }] },
      { id: 'new', created_at: '2026-12-05T10:00:00Z', total: 30, payment_status: 'paid', items: [{ name: 'current', qty: 2 }] },
    ]
    const fetcher = vi.fn<typeof fetch>(async input => {
      const url = new URL(String(input)), detailed = url.searchParams.get('select')!.includes('items')
      expect(url.searchParams.get('tenant_id')).toBe('eq.fixture')
      expect(url.searchParams.get('payment_status')).toBe('eq.paid')
      expect(url.searchParams.getAll('created_at')).toContain(detailed ? 'gte.2026-11-10T12:00:00Z' : 'lt.2026-11-10T12:00:00Z')
      return Response.json(rows.filter(row => detailed ? row.id !== 'old' : row.id === 'old').map(row => detailed ? row : { ...row, items: undefined }))
    })
    const db = createClient('https://fixture.supabase.co', 'fixture', { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: fetcher } })
    const now = new Date('2026-12-10T12:00:00Z')
    const result = await fetchAnalysisOrders(db, 'fixture', '2026-11-01T00:00:00Z', '2026-11-10T12:00:00Z', now.toISOString(), new AbortController().signal)
    expect(result).toHaveLength(3)
    expect(result.find(row => row.id === 'old')?.items).toBeUndefined()
    expect(buildMonthSalesComparison(result, now, 'Europe/Madrid')).toEqual(buildMonthSalesComparison(rows, now, 'Europe/Madrid'))
  })
})
