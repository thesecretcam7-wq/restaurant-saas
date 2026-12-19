'use client'

import { getOfflineStorage } from './storage'
import { getPOSTableItemKey, getPOSItemQuantities, takePOSItemQuantities, mergePOSTableOrdersToCart } from '../pos-table-items'

export type TableCartItem = { menu_item_id: string; name: string; price: number; quantity: number; notes?: string; is_manual?: boolean }
export type LocalTableOrder = {
  id: string; order_number?: string; table_number: number | null; waiter_name?: string | null; notes?: string | null
  items: Array<{ menu_item_id?: string | null; name: string; price: number; qty?: number; quantity?: number; notes?: string | null; is_manual?: boolean }>
  total: number; payment_status: string; status: string; created_at: string; updated_at?: string; offline_client_id?: string | null
  subtotal?: number; tax?: number; local_pending?: boolean
}
type Attempt = { kind: 'create' | 'edit'; revision: number; desired: LocalTableOrder; base?: LocalTableOrder }
type Entry = { key: string; desired: LocalTableOrder; remote?: LocalTableOrder; revision: number; dirty: boolean; attempt?: Attempt; local?: boolean; retired?: boolean; closed?: boolean; blocked?: string; draftId?: string }
type Journal = { version: 1; entries: Entry[] }
const empty = (): Journal => ({ version: 1, entries: [] })
const copy = <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value))
const localPrefix = 'local-table:'
export function createLocalTableDraftId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`
}
const matchesId = (e: Entry, id: string) => e.key === id || e.desired.id === id || e.remote?.id === id
const read = async (tenantId: string) => await getOfflineStorage().readPOSTableJournal<Journal>(tenantId) || empty()
const update = (tenantId: string, change: (journal: Journal) => void) => getOfflineStorage().updatePOSTableJournal<Journal>(tenantId, previous => {
  const journal = previous || empty(); change(journal); return journal
})
export function tableContentMatches(a: LocalTableOrder, b: LocalTableOrder) {
  const lines = (row: LocalTableOrder) => [...getPOSItemQuantities(mergePOSTableOrdersToCart([row])).entries()].sort(([a],[b]) => a.localeCompare(b))
  return a.table_number === b.table_number && Math.abs(Number(a.total) - Number(b.total)) < 0.005
    && (a.status === 'cancelled') === (b.status === 'cancelled') && JSON.stringify(lines(a)) === JSON.stringify(lines(b))
}
export async function getLocalTableState(tenantId: string) {
  const journal = await read(tenantId)
  return {
    orders: journal.entries.filter(e => !e.retired && !e.blocked && e.desired.payment_status === 'pending' && e.desired.status !== 'cancelled' && e.desired.items.length)
      .map(e => ({ ...e.desired, id: e.remote?.id || e.desired.id, local_pending: e.dirty })),
    aliases: Object.fromEntries(journal.entries.filter(e => e.remote).map(e => [e.key, e.remote!.id])),
    pending: journal.entries.filter(e => e.dirty).length,
    errors: journal.entries.flatMap(e => e.blocked ? [e.blocked] : []),
    conflicts: journal.entries.filter(e => e.blocked).map(e => ({ order: e.desired, message: e.blocked! })),
  }
}
export async function hasTransferredTableDraft(tenantId: string, draftId?: string) {
  return Boolean(draftId && (await read(tenantId)).entries.some(e => e.draftId === draftId))
}
export async function hasPendingTableEdits(tenantId: string, ids: string[]) {
  return (await read(tenantId)).entries.some(e => e.dirty && ids.some(id => matchesId(e, id)))
}
export async function retireLocalTableOrders(tenantId: string, ids: string[]) {
  await update(tenantId, journal => {
    for (const entry of journal.entries) {
      if (!ids.some(id => matchesId(entry, id))) continue;
      // Only a confirmed collection/cancellation may retire a clean cache.
      // An unresolved local edit must remain available for review.
      if (!entry.dirty) { entry.retired = true; entry.closed = true }
    }
  })
}
export async function cacheTableOrders(tenantId: string, rows: LocalTableOrder[]) {
  await update(tenantId, journal => {
    const seen = new Set<string>()
    for (const row of rows) {
      let e = journal.entries.find(e => matchesId(e, row.id) || (row.offline_client_id && e.key === localPrefix + row.offline_client_id))
      if (!e) { e = { key: row.id, desired: copy(row), remote: copy(row), revision: 0, dirty: false }; journal.entries.push(e) }
      seen.add(e.key)
      if (!e.dirty && !e.closed) { e.remote = copy(row); e.desired = copy(row); e.retired = false }
    }
    journal.entries = journal.entries.filter(e => {
      if (seen.has(e.key) || e.dirty || e.closed) return true
      if (e.local) { e.retired = true; return true } // keep transfer/alias tombstones
      return false
    })
  })
  return getLocalTableState(tenantId)
}
export async function saveLocalTableOrder(tenantId: string, order: LocalTableOrder, draftId: string) {
  await update(tenantId, journal => {
    if (journal.entries.some(e => e.draftId === draftId)) return
    journal.entries.push({ key: order.id, desired: copy(order), revision: 1, dirty: true, local: true, draftId })
  })
  return getLocalTableState(tenantId)
}
export function projectTableCart(orders: LocalTableOrder[], nextCart: TableCartItem[], totalFor: (items: LocalTableOrder['items']) => { subtotal: number; tax: number; total: number }) {
  const remaining = getPOSItemQuantities(nextCart)
  const projected = orders.map(order => {
    const items = order.items.flatMap(item => {
      const key = getPOSTableItemKey(item), quantity = Math.min(Number(item.qty ?? item.quantity ?? 1), remaining.get(key) || 0)
      remaining.set(key, Math.max(0, (remaining.get(key) || 0) - quantity))
      return quantity > 0 ? [{ ...item, qty: quantity, quantity }] : []
    })
    return { ...order, items, ...totalFor(items), status: items.length ? order.status : 'cancelled' }
  })
  const extras = takePOSItemQuantities(nextCart, remaining)
  if (extras.length && projected[0]) {
    const items = [...projected[0].items, ...extras.map(item => ({ ...item, menu_item_id: item.is_manual ? null : item.menu_item_id, qty: item.quantity, notes: item.notes || null }))]
    projected[0] = { ...projected[0], items, ...totalFor(items), status: 'pending' }
  }
  return projected
}
export async function saveLocalTableEdits(tenantId: string, originals: LocalTableOrder[], desired: LocalTableOrder[]) {
  await update(tenantId, journal => {
    for (const row of desired) {
      let e = journal.entries.find(e => matchesId(e, row.id))
      if (!e) {
        const base = originals.find(order => order.id === row.id)
        if (!base) throw Error('No se encontró la cuenta original.')
        e = { key: row.id, desired: copy(base), remote: copy(base), revision: 0, dirty: false }; journal.entries.push(e)
      }
      if (e.blocked) throw Error(e.blocked)
      const base = originals.find(order => matchesId(e!, order.id))
      if (e.retired || !base || !tableContentMatches(e.desired, base)) {
        throw Error('La mesa cambió en este dispositivo. Vuelve a cargarla antes de modificarla.')
      }
      e.desired = copy(row); e.revision++; e.dirty = true; e.retired = false
      if (e.local && !e.remote && !e.attempt && row.items.length === 0) { e.dirty = false; e.retired = true }
    }
  })
  return getLocalTableState(tenantId)
}

const syncing = new Map<string, Promise<{ synced: number; remaining: number; errors: string[] }>>()
export function syncLocalTableOrders(tenantId: string, csrfToken?: string) {
  const existing = syncing.get(tenantId); if (existing) return existing
  const run = async () => {
    const errors: string[] = []; let synced = 0
    const request = async (url: string, init?: RequestInit) => {
      const response = await fetch(url, { ...init, credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(8000), headers: {
        'Content-Type': 'application/json', ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}), ...init?.headers,
      } })
      const data = await response.json().catch(() => null)
      return { response, data }
    }
    for (let turn = 0; turn < 32; turn++) {
      const journal = await update(tenantId, journal => {
        const next = journal.entries.find(e => e.dirty && !e.blocked)
        if (next && !next.attempt) next.attempt = { kind: next.remote ? 'edit' : 'create', revision: next.revision, desired: copy(next.desired), base: copy(next.remote) }
      })
      const entry = journal.entries.find(e => e.dirty && !e.blocked), attempt = entry?.attempt
      if (!entry || !attempt) break
      try {
        let server: LocalTableOrder & { tenant_id?: string }
        if (attempt.kind === 'create') {
          const result = await request('/api/orders', { method: 'POST', body: JSON.stringify({
            tenantId, source: 'pos-offline', offlineTable: true, offlineClientId: entry.key.slice(localPrefix.length), offlineCreatedAt: attempt.desired.created_at,
            customerInfo: { name: `Mesa ${attempt.desired.table_number}`, email: null, phone: 'N/A' },
            items: attempt.desired.items.map(item => ({ ...item, qty: item.qty ?? item.quantity })),
            deliveryType: 'dine-in', tableNumber: attempt.desired.table_number, waiterName: 'TPV', paymentMethod: null, notes: 'Comanda guardada localmente desde TPV',
          }) })
          if (!result.response.ok || typeof result.data?.orderId !== 'string') throw Error(result.data?.error || 'No se confirmó la mesa; queda guardada en este dispositivo.')
          const found = await request('/api/orders/' + encodeURIComponent(result.data.orderId))
          if (!found.response.ok || !found.data?.order) throw Error('Falta confirmar la comanda guardada; se conserva la misma referencia.')
          server = found.data.order
        } else {
          const found = await request('/api/orders/' + encodeURIComponent(entry.remote!.id))
          if (!found.response.ok || !found.data?.order) throw Error('No se pudo verificar la mesa; sus cambios se conservan.')
          server = found.data.order
          if (server.tenant_id !== tenantId) throw Error('La mesa no pertenece a este restaurante.')
          if (server.payment_status === 'paid' || server.table_number !== attempt.desired.table_number
            || (!tableContentMatches(server, attempt.desired) && !tableContentMatches(server, attempt.base!))) {
            await update(tenantId, journal => { const e = journal.entries.find(e => e.key === entry.key); if (e) e.blocked = 'La mesa cambió o se cobró en otro dispositivo. Los cambios locales se conservan para revisar.' })
            throw Error('La mesa cambió o ya está cobrada. Revisa la cuenta antes de continuar.')
          }
          if (!tableContentMatches(server, attempt.desired)) {
            if (!server.updated_at) throw Error('Falta la versión de la mesa; actualiza antes de sincronizar.')
            const result = await request('/api/orders/' + encodeURIComponent(server.id), { method: 'PATCH', body: JSON.stringify({
              tenantId, table_cart_edit: true, table_expected_updated_at: server.updated_at, items: attempt.desired.items,
              subtotal: attempt.desired.subtotal, tax: attempt.desired.tax, total: attempt.desired.total, delivery_fee: 0,
              status: attempt.desired.status, edit_reason: `Mesa ${attempt.desired.table_number}: cuenta actualizada desde carrito TPV`,
            }) })
            if (!result.response.ok || !result.data?.order) throw Error(result.data?.error || 'La edición sigue pendiente de confirmar.')
            server = result.data.order
          }
        }
        if (server.tenant_id !== tenantId || server.payment_status === 'paid' || !tableContentMatches(server, attempt.desired)) {
          await update(tenantId, journal => { const e = journal.entries.find(e => e.key === entry.key); if (e) e.blocked = 'Revisa la mesa: la nube confirmó datos diferentes. Se conserva la cuenta local.' })
          throw Error('La mesa confirmó datos diferentes. Se conserva localmente para revisar.')
        }
        await update(tenantId, journal => {
          const e = journal.entries.find(e => e.key === entry.key); if (!e) return
          e.remote = copy(server); e.attempt = undefined
          e.dirty = e.revision !== attempt.revision
          if (!e.dirty) { e.desired = copy(server); e.retired = server.status === 'cancelled' }
        })
        synced++
      } catch (error) { errors.push(error instanceof Error ? error.message : 'La mesa sigue pendiente de sincronizar.'); break }
    }
    const state = await getLocalTableState(tenantId)
    return { synced, remaining: state.pending, errors: [...errors, ...state.errors] }
  }
  const promise = (async () => typeof navigator !== 'undefined' && navigator.locks?.request
    ? navigator.locks.request('eccofood-table-sync:' + tenantId, run) : run())().finally(() => { syncing.delete(tenantId) })
  syncing.set(tenantId, promise); return promise
}
