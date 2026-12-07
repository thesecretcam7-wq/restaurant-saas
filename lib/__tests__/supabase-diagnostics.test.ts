import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFailureReporter, databaseErrorCode } from '../supabase/diagnostics'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('Supabase failure diagnostics', () => {
  it('records only bounded technical fields, never request or customer data', () => {
    const write = vi.fn(), report = createFailureReporter(write)
    report({ service: 'rest', kind: 'http', status: 500, code: 'PGRST003', elapsedMs: 8050.4,
      requestId: '01234567-abcd-4567-89ab-0123456789ab',
      url: 'https://private/orders?tenant_id=secret', authorization: 'Bearer secret', body: 'private invoice',
    } as Parameters<typeof report>[0])
    expect(write).toHaveBeenCalledWith({ service: 'rest', kind: 'http', status: 500, code: 'PGRST003', elapsedMs: 8050,
      requestId: '01234567-abcd-4567-89ab-0123456789ab' })
  })

  it('limits failures across client instances sharing a reporter and permits later evidence', () => {
    vi.useFakeTimers()
    const write = vi.fn(), report = createFailureReporter(write)
    for (let i = 0; i < 100; i++) report({ service: 'rest', kind: 'timeout', elapsedMs: 8000 })
    expect(write).toHaveBeenCalledTimes(1)
    report({ service: 'auth', kind: 'timeout', elapsedMs: 8000 })
    expect(write).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(60_000)
    report({ service: 'rest', kind: 'timeout', elapsedMs: 8000 })
    expect(write).toHaveBeenCalledTimes(3)
  })

  it('does not emit client-side logs or propagate a logging failure', () => {
    const write = vi.fn(() => { throw Error('unavailable logger') }), report = createFailureReporter(write)
    vi.stubGlobal('window', {})
    report({ service: 'rest', kind: 'network', elapsedMs: 0 })
    expect(write).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
    expect(() => report({ service: 'rest', kind: 'network', elapsedMs: 0 })).not.toThrow()
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('rejects untrusted correlation fields and extracts only valid database codes', () => {
    const write = vi.fn(), report = createFailureReporter(write)
    report({ service: 'auth', kind: 'http', elapsedMs: 1, code: 'private text', requestId: 'private text' })
    expect(write).toHaveBeenCalledWith({ service: 'auth', kind: 'http', elapsedMs: 1 })
    const body = (text: string) => new TextEncoder().encode(text).buffer
    expect(databaseErrorCode(body('{"code":"57014","message":"private query"}'))).toBe('57014')
    expect(databaseErrorCode(body('{"code":"PGRST003"}'))).toBe('PGRST003')
    expect(databaseErrorCode(body('{"code":"private invoice"}'))).toBeUndefined()
    expect(databaseErrorCode(body('<html>proxy failure</html>'))).toBeUndefined()
    expect(databaseErrorCode(body(' '.repeat(16_385)))).toBeUndefined()
  })
})
