import { describe, expect, it } from 'vitest'
import { confirmClosingRequest, getClosingRequestId } from '../pos-closing-request'
describe('durable closing confirmation identity', () => {
  it('reuses an uncertain write across attempts and separates business and period mode', () => {
    const entries = new Map<string, string>()
    const storage = { getItem: (key: string) => entries.get(key) || null, setItem: (key: string, value: string) => { entries.set(key, value) }, removeItem: (key: string) => { entries.delete(key) } }
    const first = getClosingRequestId(storage, 'tenant-a', 'current')
    expect(getClosingRequestId(storage, 'tenant-a', 'current')).toBe(first)
    expect(getClosingRequestId(storage, 'tenant-b', 'current')).not.toBe(first)
    expect(getClosingRequestId(storage, 'tenant-a', 'pending')).not.toBe(first)
    confirmClosingRequest(storage, 'tenant-a', 'current', 'unrelated-request')
    expect(getClosingRequestId(storage, 'tenant-a', 'current')).toBe(first)
    confirmClosingRequest(storage, 'tenant-a', 'current', first)
    expect(getClosingRequestId(storage, 'tenant-a', 'current')).not.toBe(first)
  })
})
