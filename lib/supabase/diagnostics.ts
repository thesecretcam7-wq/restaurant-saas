type Failure = {
  service: 'rest' | 'auth'
  kind: 'http' | 'timeout' | 'network'
  elapsedMs: number
  status?: number
  code?: string
  requestId?: string | null
}

/** Fixed buckets: no tenant identifiers, URLs, credentials or response payloads. */
export function createFailureReporter(write: (event: Failure) => void = event => console.warn('[supabase-failure]', event)) {
  const lastReported = new Map<string, number>()
  return (failure: Failure) => {
    if (typeof window !== 'undefined') return
    const bucket = `${failure.service}:${failure.kind}`
    const now = Date.now(), previous = lastReported.get(bucket)
    if (previous !== undefined && now - previous < 60_000) return
    lastReported.set(bucket, now)
    // Explicit projection also rejects extra properties supplied at runtime.
    const event: Failure = {
      service: failure.service, kind: failure.kind,
      elapsedMs: Math.max(0, Math.round(failure.elapsedMs)),
    }
    if (failure.status !== undefined) event.status = failure.status
    if (failure.code && /^(?:PGRST\d{3}|[0-9][A-Z0-9]{4})$/.test(failure.code)) event.code = failure.code
    if (failure.requestId && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(failure.requestId)) event.requestId = failure.requestId
    try { write(event) } catch { /* Logging must never interrupt a sale. */ }
  }
}

export const reportSupabaseFailure = createFailureReporter()

export function databaseErrorCode(body: ArrayBuffer): string | undefined {
  if (body.byteLength > 16_384) return
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(body))
    if (value && typeof value === 'object' && 'code' in value && typeof value.code === 'string'
      && /^(?:PGRST\d{3}|[0-9][A-Z0-9]{4})$/.test(value.code)) return value.code
  } catch { /* Proxies can return HTML; do not log it. */ }
}
