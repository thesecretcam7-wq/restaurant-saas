import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { PATCH } from '@/app/api/orders/[id]/route'

const m = vi.hoisted(() => ({ from: vi.fn(), access: vi.fn(), stock: vi.fn(), audit: vi.fn(), eq: vi.fn(), or: vi.fn(), update: vi.fn(), result: null as any, existing: null as any }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({ from: m.from }) }))
vi.mock('@/lib/tenant-api-auth', () => ({ requireTenantAccess: m.access, tenantAuthErrorResponse: () => new Response(null, { status: 403 }) }))
vi.mock('@/lib/inventory-recipes', () => ({ applyRecipeStockMovement: m.stock }))
vi.mock('@/lib/audit-log', () => ({ writeAuditLog: m.audit }))
vi.mock('@/lib/order-actor-audit', () => ({ recordOrderActor: vi.fn() }))
vi.mock('@/lib/order-status-sync', () => ({ syncOrderDeliveredIfAllItemsDelivered: vi.fn() }))
vi.mock('@/lib/email', () => ({ sendOrderStatusUpdate: vi.fn() }))
vi.mock('@/lib/whatsapp', () => ({ sendWhatsAppOrderStatus: vi.fn() }))
vi.mock('next/server', async original => ({ ...await original<typeof import('next/server')>(), after: vi.fn() }))

beforeEach(() => {
  vi.clearAllMocks()
  m.existing = { id: 'order', tenant_id: 'tenant', status: 'pending', payment_status: 'pending', items: [], total: 23 }
  m.result = { data: { ...m.existing }, error: null }
  m.access.mockResolvedValue({ type: 'owner' })
  m.from.mockImplementation(() => {
    const q: any = { select: () => q, eq: m.eq.mockImplementation(() => q),
      or: m.or.mockImplementation(() => q), neq: () => q,
      update: m.update.mockImplementation(() => q),
      single: async () => ({ data: m.existing, error: null }),
      maybeSingle: async () => m.result }
    return q
  })
})
const patch = (body: object) => PATCH(new NextRequest('https://example.com/api/orders/order', {
  method: 'PATCH', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
}), { params: Promise.resolve({ id: 'order' }) })

describe('paid table receipts survive stale cart edits', () => {
  it.each([
    { table_cart_edit: true },
    { edit_reason: 'Mesa 1: cuenta actualizada desde carrito TPV' },
    { cancel_reason: 'Mesa 1: productos quitados desde TPV' },
  ])('rejects new and older TPV edits before stock or receipt writes: %j', async source => {
    m.existing.payment_status = 'paid'
    const response = await patch({ ...source, items: [], total: 0, status: 'cancelled' })
    expect(response.status).toBe(409)
    expect((await response.json()).code).toBe('TABLE_ACCOUNT_CHANGED')
    expect(m.update).not.toHaveBeenCalled()
    expect(m.stock).not.toHaveBeenCalled()
    expect(m.audit).not.toHaveBeenCalled()
    expect(m.access).toHaveBeenCalledWith('tenant', expect.anything())
  })
  it('guards the database write if payment finishes after reading the order', async () => {
    m.result = { data: null, error: null }
    expect((await patch({ table_cart_edit: true, items: [], status: 'cancelled' })).status).toBe(409)
    expect(m.or).toHaveBeenCalledWith('payment_status.is.null,payment_status.eq.pending')
    expect(m.eq).toHaveBeenCalledWith('tenant_id', 'tenant')
    expect(m.stock).not.toHaveBeenCalled()
    expect(m.audit).not.toHaveBeenCalled()
  })
  it('still permits edits to an unpaid table', async () => {
    expect((await patch({ table_cart_edit: true, items: [], total: 0 })).status).toBe(200)
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ total: 0, items: [] }))
  })
  it('still permits payment and explicit receipt payment corrections', async () => {
    m.existing.payment_status = 'paid'
    m.existing.payment_method = 'cash'
    m.result.data = { ...m.existing, payment_method: 'stripe' }
    expect((await patch({ payment_method: 'stripe' })).status).toBe(200)
    expect(m.or).not.toHaveBeenCalled()
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ payment_method: 'stripe' }))
  })
})
