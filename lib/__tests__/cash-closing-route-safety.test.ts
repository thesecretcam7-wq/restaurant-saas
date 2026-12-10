import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { GET, POST } from '@/app/api/pos/cash-closing/route'
import { CashClosingConflictError } from '../cash-closing-server'
import { TenantAuthError } from '../tenant-auth-error'
const m = vi.hoisted(() => ({ access: vi.fn(), calculate: vi.fn(), replay: vi.fn(), save: vi.fn() }))
vi.mock('../tenant-api-auth', async original => ({ ...await original<typeof import('../tenant-api-auth')>(), requireTenantAccess: m.access }))
vi.mock('../supabase/server', () => ({ createServiceClient: () => ({ fixture: true }) }))
vi.mock('../cash-closing-server', async original => ({ ...await original<typeof import('../cash-closing-server')>(),
  calculateCashClosingStatsByMode: m.calculate, findCashClosingConfirmation: m.replay, saveCashClosingWithServiceClient: m.save }))
const tenantId = '11111111-1111-4111-8111-111111111111', requestId = '22222222-2222-4222-8222-222222222222'
const stats = { closingOrders: [{ id: 'fixture' }], billPayments: [], totalSales: 10 }
const result = { closing: { id: 'confirmed' }, stats, mode: 'current' }
const req = (body: object) => new NextRequest('https://app.test/api/pos/cash-closing', { method: 'POST', body: JSON.stringify(body) })
beforeEach(() => { vi.clearAllMocks(); m.access.mockResolvedValue({ type: 'staff', staffId: null }); m.replay.mockResolvedValue(null); m.calculate.mockResolvedValue(stats); m.save.mockResolvedValue(result) })
describe('cash closing authorization and repeat confirmation', () => {
  it('authorizes before looking up a saved response or calculating financial data', async () => {
    m.access.mockRejectedValue(new TenantAuthError('Forbidden', 403))
    expect((await POST(req({ tenantId, requestId, actualCashCount: 10 }))).status).toBe(403)
    expect(m.replay).not.toHaveBeenCalled(); expect(m.calculate).not.toHaveBeenCalled(); expect(m.save).not.toHaveBeenCalled()
  })
  it('returns the original confirmation on retry before reading a new period', async () => {
    m.replay.mockResolvedValue({ ...result, replayed: true })
    const response = await POST(req({ tenantId, requestId, actualCashCount: 10 }))
    expect(await response.json()).toEqual({ ...result, replayed: true })
    expect(m.replay).toHaveBeenCalledWith(expect.anything(), tenantId, requestId)
    expect(m.calculate).not.toHaveBeenCalled(); expect(m.save).not.toHaveBeenCalled()
  })
  it('uses the server snapshot and supplied request identity for one atomic save', async () => {
    const response = await POST(req({ tenantId, requestId, actualCashCount: 8, notes: 'fixture', stats: { totalSales: 99999 } }))
    expect(response.status).toBe(200)
    expect(m.save).toHaveBeenCalledWith(expect.anything(), tenantId, null, 'Sin asignar', { ...stats, actualCashCount: 8, notes: 'fixture' }, requestId, { mode: 'current', actualCashCount: 8, notes: 'fixture' })
  })
  it('rejects a missing pending period or conflicting cut without claiming a successful save', async () => {
    m.calculate.mockResolvedValueOnce(null)
    expect((await POST(req({ tenantId, requestId, actualCashCount: 0 }))).status).toBe(409)
    expect(m.save).not.toHaveBeenCalled()
    m.save.mockRejectedValueOnce(new CashClosingConflictError())
    expect((await POST(req({ tenantId, requestId, actualCashCount: 10 }))).status).toBe(409)
  })
  it('shares simultaneous reads only after authorizing each request', async () => {
    const url = `https://app.test/api/pos/cash-closing?tenantId=${tenantId}`
    const [a, b] = await Promise.all([GET(new NextRequest(url)), GET(new NextRequest(url))])
    expect(a.status).toBe(200); expect(await a.json()).toEqual(await b.json())
    expect(m.access).toHaveBeenCalledTimes(2); expect(m.calculate).toHaveBeenCalledTimes(1)
  })
})
