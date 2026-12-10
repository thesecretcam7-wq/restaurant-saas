import { afterEach, describe, expect, it, vi } from 'vitest'
import { createReadFlight } from '../server-read-flight'
afterEach(() => vi.useRealTimers())
describe('concurrent server reads', () => {
  it('shares a pending read, separates tenants and never reuses a completed balance', async () => {
    const read = createReadFlight(), load = vi.fn(async () => ({ amount: 10 }))
    const a = read('tenant-a:current', load), b = read('tenant-a:current', load), other = read('tenant-b:current', load)
    expect(await a).toEqual(await b); await other
    expect(load).toHaveBeenCalledTimes(2)
    load.mockResolvedValue({ amount: 20 })
    expect(await read('tenant-a:current', load)).toEqual({ amount: 20 })
    expect(load).toHaveBeenCalledTimes(3)
  })
  it('does not cancel another tab when one consumer leaves, but aborts when everyone leaves', async () => {
    const read = createReadFlight(), a = new AbortController(), b = new AbortController()
    let shared!: AbortSignal, release!: (value: number) => void
    const load = (signal: AbortSignal) => { shared = signal; return new Promise<number>(resolve => { release = resolve }) }
    const first = read('same', load, a.signal).catch(e => e), second = read('same', load, b.signal)
    await Promise.resolve(); a.abort()
    expect((await first).name).toBe('AbortError'); expect(shared.aborted).toBe(false)
    release(12); expect(await second).toBe(12)
    const controller = new AbortController(), last = read('next', load, controller.signal).catch(e => e)
    await Promise.resolve(); controller.abort(); await last
    expect(shared.aborted).toBe(true)
  })
  it('bounds a stuck read, removes a failure and allows a fresh attempt', async () => {
    vi.useFakeTimers()
    const read = createReadFlight(), stuck = read('key', () => new Promise<never>(() => {}), undefined, 1000).catch(e => e)
    await vi.advanceTimersByTimeAsync(1000)
    expect((await stuck).name).toBe('AbortError')
    expect(await read('key', async () => 1)).toBe(1)
    await expect(read('key', async () => { throw Error('temporary') })).rejects.toThrow('temporary')
    expect(await read('key', async () => 2)).toBe(2)
  })
})
