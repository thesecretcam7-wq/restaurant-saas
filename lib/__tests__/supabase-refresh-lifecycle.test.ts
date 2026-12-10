import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClient } from '@supabase/supabase-js'
import { createRefreshLifecycle } from '../supabase/refresh-lifecycle'

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('serialized browser Auth lifecycle', () => {
  it('keeps one real SDK ticker after concurrent return events and none after hiding', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn<typeof fetch>(async () => { throw Error('Must not contact production') })
    const client = createClient('https://fixture.supabase.co', 'fixture', {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false }, global: { fetch: fetcher },
    })
    await client.auth.initialize()
    const baseline = vi.getTimerCount(), active = createRefreshLifecycle(client.auth)
    try {
      for (let cycle = 0; cycle < 30; cycle++) {
        await Promise.all(Array.from({ length: 10 }, () => active(true)))
        await vi.advanceTimersByTimeAsync(1)
        expect(vi.getTimerCount()).toBe(baseline + 1)
        await Promise.all([active(false), active(false)])
        expect(vi.getTimerCount()).toBe(baseline)
      }
      expect(fetcher).not.toHaveBeenCalled()
    } finally { await client.auth.stopAutoRefresh() }
  })

  it('waits for initialization and applies the latest visibility/network state', async () => {
    let initialize!: () => void, finishStart!: () => void
    const auth = {
      initialize: vi.fn(() => new Promise<void>(resolve => { initialize = resolve })),
      startAutoRefresh: vi.fn(() => new Promise<void>(resolve => { finishStart = resolve })),
      stopAutoRefresh: vi.fn().mockResolvedValue(undefined),
    }
    const active = createRefreshLifecycle(auth)
    const pending = active(true)
    await Promise.resolve()
    active(false)
    expect(auth.startAutoRefresh).not.toHaveBeenCalled()
    initialize(); await pending
    expect(auth.stopAutoRefresh).toHaveBeenCalledTimes(1)
    auth.initialize.mockResolvedValue(undefined)
    const starting = active(true)
    await Promise.resolve(); await Promise.resolve()
    expect(auth.startAutoRefresh).toHaveBeenCalledTimes(1)
    active(false); finishStart(); await starting
    expect(auth.stopAutoRefresh).toHaveBeenCalledTimes(2)
    expect(auth.startAutoRefresh).toHaveBeenCalledTimes(1)
  })

  it('still renews an expiring persisted session once when the tab returns', async () => {
    vi.useFakeTimers()
    const key = 'refresh-lifecycle-session'
    const storage = new Map([[key, JSON.stringify({ access_token: 'fixture-access', refresh_token: 'fixture-refresh',
      expires_at: Math.floor(Date.now() / 1000) + 10, token_type: 'bearer', user: { id: 'fixture-user' } })]])
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ access_token: 'new-fixture-access', refresh_token: 'new-fixture-refresh',
      expires_in: 3600, token_type: 'bearer', user: { id: 'fixture-user' } }))
    const client = createClient('https://fixture.supabase.co', 'fixture', {
      auth: { autoRefreshToken: false, persistSession: true, detectSessionInUrl: false, storageKey: key,
        storage: { getItem: name => storage.get(name) || null, setItem: (name, value) => { storage.set(name, value) }, removeItem: name => { storage.delete(name) } } },
      global: { fetch: fetcher },
    })
    const active = createRefreshLifecycle(client.auth)
    try {
      await Promise.all([active(true), active(true), active(true)])
      await vi.advanceTimersByTimeAsync(1)
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(JSON.parse(storage.get(key)!).refresh_token).toBe('new-fixture-refresh')
      await active(false)
      expect(JSON.parse(storage.get(key)!).access_token).toBe('new-fixture-access')
    } finally { await client.auth.stopAutoRefresh() }
  })

  it('does not spin or reject when initialization fails, and permits a later retry', async () => {
    const auth = { initialize: vi.fn().mockRejectedValueOnce(Error('temporary')).mockResolvedValue(undefined),
      startAutoRefresh: vi.fn().mockResolvedValue(undefined), stopAutoRefresh: vi.fn().mockResolvedValue(undefined) }
    const active = createRefreshLifecycle(auth)
    await expect(active(true)).resolves.toBeUndefined()
    expect(auth.initialize).toHaveBeenCalledTimes(1)
    expect(auth.startAutoRefresh).not.toHaveBeenCalled()
    await active(true)
    expect(auth.startAutoRefresh).toHaveBeenCalledTimes(1)
  })
})
