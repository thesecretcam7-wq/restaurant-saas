import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createLocalTableDraftId, cacheTableOrders, getLocalTableState, hasTransferredTableDraft, projectTableCart, retireLocalTableOrders, saveLocalTableEdits, saveLocalTableOrder, syncLocalTableOrders, type LocalTableOrder } from '../offline/pos-tables'
import { mergePOSTableOrdersToCart } from '../pos-table-items'

const m = vi.hoisted(() => ({ journals: new Map<string, any>(), fetch: vi.fn<typeof fetch>(), failStorage: false }))
vi.mock('../offline/storage', () => ({ getOfflineStorage: () => ({
  readPOSTableJournal: async (tenant: string) => structuredClone(m.journals.get(tenant) || null),
  updatePOSTableJournal: async (tenant: string, change: (previous: any) => any) => {
    if (m.failStorage) throw Error('Storage unavailable')
    const next = change(structuredClone(m.journals.get(tenant) || null))
    m.journals.set(tenant, structuredClone(next)); return next
  },
}) }))
const draftId = 'c4fa2050-bc47-4be7-9e45-839cc721eea0'
const row = (id = 'local-table:' + draftId): LocalTableOrder => ({ id, table_number: 1, total: 6, subtotal: 6, tax: 0.55,
  items: [{ menu_item_id: 'coffee', name: 'Café', price: 3, qty: 2, notes: 'Sin leche' }], payment_status: 'pending', status: 'pending',
  created_at: '2026-12-19T10:00:00Z', updated_at: '2026-12-19T10:00:00Z' })
const totals = (items: LocalTableOrder['items']) => { const subtotal = items.reduce((s,i) => s + i.price * (i.qty ?? i.quantity ?? 1), 0); return { subtotal, tax: subtotal / 11, total: subtotal } }
function cloud(initial?: LocalTableOrder) {
  let saved: any = initial ? { ...structuredClone(initial), tenant_id: 'tenant' } : undefined
  m.fetch.mockImplementation(async (_url, init) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      saved ||= { ...row('remote'), tenant_id: body.tenantId, items: body.items, offline_client_id: body.offlineClientId }
      return Response.json({ orderId: saved.id })
    }
    if (init?.method === 'PATCH') { Object.assign(saved, JSON.parse(String(init.body))); saved.updated_at = '2026-12-19T11:00:00Z' }
    return Response.json({ order: saved })
  })
  return () => saved
}
beforeEach(() => { vi.clearAllMocks(); m.journals.clear(); m.failStorage = false; vi.stubGlobal('fetch', m.fetch) })
afterEach(() => vi.unstubAllGlobals())

describe('durable unpaid table accounts', () => {
  it('creates valid distinct references on local HTTP terminals without randomUUID', () => {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
    const a = createLocalTableDraftId(), b = createLocalTableDraftId()
    expect(a).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
    expect(a).not.toBe(b)
  })
  it('stores without network and transfers a draft exactly once, isolated by restaurant', async () => {
    await saveLocalTableOrder('tenant', row(), draftId)
    await saveLocalTableOrder('tenant', row(), draftId)
    expect(m.fetch).not.toHaveBeenCalled()
    expect(await getLocalTableState('tenant')).toMatchObject({ pending: 1, orders: [row()] })
    expect((await getLocalTableState('other')).orders).toEqual([])
    expect(await hasTransferredTableDraft('tenant', draftId)).toBe(true)
    expect(await hasTransferredTableDraft('other', draftId)).toBe(false)
  })
  it('keeps the original UUID and snapshot after a lost creation response, including subsequent deletions', async () => {
    await saveLocalTableOrder('tenant', row(), draftId)
    const saved = cloud()
    const implementation = m.fetch.getMockImplementation()!
    m.fetch.mockImplementationOnce(async (...args) => { await implementation(...args); throw Error('Lost response') })
    expect(await syncLocalTableOrders('tenant')).toMatchObject({ synced: 0, remaining: 1 })
    const desired = projectTableCart([row()], [{ ...mergePOSTableOrdersToCart([row()])[0], quantity: 1 }], totals)
    await saveLocalTableEdits('tenant', [row()], desired)
    expect(await syncLocalTableOrders('tenant')).toMatchObject({ remaining: 0, synced: 2 })
    const creates = m.fetch.mock.calls.filter(([,init]) => init?.method === 'POST').map(([,init]) => JSON.parse(String(init?.body)))
    expect(creates).toHaveLength(2)
    expect(creates[0]).toEqual(creates[1])
    expect(creates[0]).toMatchObject({ offlineClientId: draftId, paymentMethod: null, offlineTable: true })
    expect(saved().total).toBe(3)
    expect(saved().items[0].qty).toBe(1)
    expect((await getLocalTableState('tenant')).orders[0].id).toBe('remote')
  })
  it('keeps deletions durable across stale cloud reads and confirms lost PATCH responses without resending quantities', async () => {
    const original = row('remote'); await cacheTableOrders('tenant', [original]); const saved = cloud(original)
    const desired = projectTableCart([original], [], totals)
    await saveLocalTableEdits('tenant', [original], desired)
    await cacheTableOrders('tenant', [original])
    expect((await getLocalTableState('tenant')).orders).toEqual([])
    const implementation = m.fetch.getMockImplementation()!
    m.fetch.mockImplementation(async (...args) => { const result = await implementation(...args); if (args[1]?.method === 'PATCH') throw Error('Response lost'); return result })
    expect(await syncLocalTableOrders('tenant')).toMatchObject({ remaining: 1 })
    m.fetch.mockImplementation(implementation)
    expect(await syncLocalTableOrders('tenant')).toMatchObject({ remaining: 0 })
    expect(saved().status).toBe('cancelled')
    expect(m.fetch.mock.calls.filter(([,init]) => init?.method === 'PATCH')).toHaveLength(1)
  })
  it.each(['paid', 'changed', 'other-tenant'])('preserves conflicts for review without overwriting %s accounts', async kind => {
    const original = row('remote'); await cacheTableOrders('tenant', [original]); const saved = cloud(original)
    await saveLocalTableEdits('tenant', [original], projectTableCart([original], [], totals))
    if (kind === 'paid') saved().payment_status = 'paid'
    if (kind === 'changed') { saved().items[0].qty = 4; saved().total = 12 }
    if (kind === 'other-tenant') saved().tenant_id = 'other'
    expect(await syncLocalTableOrders('tenant')).toMatchObject({ synced: 0, remaining: 1 })
    expect(m.fetch.mock.calls.some(([,init]) => init?.method === 'PATCH')).toBe(false)
    if (kind !== 'other-tenant') expect((await getLocalTableState('tenant')).conflicts).toHaveLength(1)
  })
  it('does not send an unattempted account that was emptied offline', async () => {
    await saveLocalTableOrder('tenant', row(), draftId)
    await saveLocalTableEdits('tenant', [row()], projectTableCart([row()], [], totals))
    expect(await syncLocalTableOrders('tenant')).toMatchObject({ remaining: 0, synced: 0 })
    expect(m.fetch).not.toHaveBeenCalled()
    expect(await hasTransferredTableDraft('tenant', draftId)).toBe(true)
  })
  it('retains the last local revision while an earlier cloud edit is in flight', async () => {
    const original = row('remote'); await cacheTableOrders('tenant', [original]); const saved = cloud(original)
    const one = projectTableCart([original], [{ ...mergePOSTableOrdersToCart([original])[0], quantity: 1 }], totals)
    await saveLocalTableEdits('tenant', [original], one)
    const implementation = m.fetch.getMockImplementation()!; let release!: () => void; let started!: () => void
    const startedPromise = new Promise<void>(resolve => started = resolve)
    let first = true
    m.fetch.mockImplementation(async (...args) => { if (first && args[1]?.method === 'PATCH') { first = false; started(); await new Promise<void>(resolve => release = resolve) } return implementation(...args) })
    const syncing = syncLocalTableOrders('tenant'); await startedPromise
    await saveLocalTableEdits('tenant', one, projectTableCart(one, [], totals))
    release(); expect(await syncing).toMatchObject({ remaining: 0, synced: 2 })
    expect(saved().status).toBe('cancelled')
    expect((await getLocalTableState('tenant')).orders).toEqual([])
  })
  it('rejects stale edits from another tab instead of replacing its latest durable account', async () => {
    const original = row('remote'); await cacheTableOrders('tenant', [original])
    const one = projectTableCart([original], [{ ...mergePOSTableOrdersToCart([original])[0], quantity: 1 }], totals)
    await saveLocalTableEdits('tenant', [original], one)
    await expect(saveLocalTableEdits('tenant', [original], projectTableCart([original], [], totals))).rejects.toThrow('La mesa cambió')
    expect((await getLocalTableState('tenant')).orders[0].total).toBe(3)
  })
  it('preserves original prices, notes and manual lines when reallocating a combined account', () => {
    const a = row('a'), b = row('b'); b.items = [{ name: 'Manual', price: 2, qty: 2, is_manual: true }]; b.total = 4
    const cart = mergePOSTableOrdersToCart([a,b]); cart[0].quantity = 1
    const desired = projectTableCart([a,b], cart, totals)
    expect(desired.map(r => r.total)).toEqual([3,4])
    expect(desired[0].items[0]).toMatchObject({ price: 3, notes: 'Sin leche', qty: 1 })
    expect(desired[1].items[0]).toMatchObject({ price: 2, qty: 2, is_manual: true })
  })
  it('never retires a pending edit, and keeps clean collected accounts retired after reload', async () => {
    await cacheTableOrders('tenant', [row('remote')]); await retireLocalTableOrders('tenant', ['remote'])
    expect((await getLocalTableState('tenant')).orders).toEqual([])
    await saveLocalTableOrder('tenant', row(), draftId); await retireLocalTableOrders('tenant', [row().id])
    expect((await getLocalTableState('tenant')).pending).toBe(1)
    expect((await getLocalTableState('tenant')).orders).toHaveLength(1)
  })
  it('does not resurrect a confirmed collection when an older read arrives later', async () => {
    const original = row('remote')
    await cacheTableOrders('tenant', [original]); await retireLocalTableOrders('tenant', ['remote'])
    await cacheTableOrders('tenant', [original])
    expect((await getLocalTableState('tenant')).orders).toEqual([])
    await cacheTableOrders('tenant', [])
    await cacheTableOrders('tenant', [original])
    expect((await getLocalTableState('tenant')).orders).toEqual([])
  })
  it('rejects a failed local commit without creating a cloud account or transfer tombstone', async () => {
    m.failStorage = true
    await expect(saveLocalTableOrder('tenant', row(), draftId)).rejects.toThrow('Storage unavailable')
    expect(await hasTransferredTableDraft('tenant', draftId)).toBe(false)
    expect(m.fetch).not.toHaveBeenCalled()
  })
})
