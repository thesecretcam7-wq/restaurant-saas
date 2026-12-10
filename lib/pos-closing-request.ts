type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>
const key = (tenantId: string, mode: string) => `pos-closing-request:${tenantId}:${mode}`
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

/** Keep an uncertain write's identity across retries, navigation and reloads. */
export function getClosingRequestId(storage: Storage, tenantId: string, mode: string): string {
  const existing = storage.getItem(key(tenantId, mode))
  if (existing && uuid.test(existing)) return existing
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  const id = `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`
  storage.setItem(key(tenantId, mode), id)
  return id
}
export function confirmClosingRequest(storage: Storage, tenantId: string, mode: string, requestId: string) {
  if (storage.getItem(key(tenantId, mode)) === requestId) storage.removeItem(key(tenantId, mode))
}
