import { counterRates, parseMetrics, resourceSummary } from './supabase-metrics.mjs'

/** Three bounded read-only requests. Never retain arbitrary bodies or labels. */
export async function collectSupabaseSample(origin, key, previous, fetcher = fetch) {
  const timestamp = new Date().toISOString()
  async function probe(label, pathname, metrics = false) {
    const started = Date.now()
    try {
      const response = await fetcher(origin + pathname, {
        signal: AbortSignal.timeout(8000), cache: 'no-store',
        headers: metrics
          ? { Authorization: 'Basic ' + Buffer.from('service_role:' + key).toString('base64') }
          : { apikey: key, Authorization: 'Bearer ' + key },
      })
      // Real fetch keeps its AbortSignal effective through reception of the body.
      const body = await response.text()
      const result = { label, status: response.status, ms: Date.now() - started }
      if (metrics && response.ok) result.metrics = parseMetrics(body)
      if (!response.ok) {
        try {
          const code = JSON.parse(body).code
          if (typeof code === 'string' && /^(?:PGRST\d{3}|[0-9][A-Z0-9]{4})$/.test(code)) result.code = code
        } catch { /* No arbitrary failure messages, SQL or customer records. */ }
        const requestId = response.headers.get('sb-request-id')
        if (requestId && /^[a-f0-9-]{36}$/i.test(requestId)) result.requestId = requestId
      }
      return result
    } catch (error) {
      return { label, ms: Date.now() - started, error: error?.name === 'TimeoutError' ? 'TimeoutError' : 'ProbeFailed' }
    }
  }
  const probes = await Promise.all([
    probe('auth', '/auth/v1/health'),
    // A DB connection check returning zero customer rows, not a schema dump.
    probe('rest', '/rest/v1/tenants?select=id&limit=0'),
    probe('metrics', '/customer/v1/privileged/metrics', true),
  ])
  const metrics = probes.find(p => p.label === 'metrics')?.metrics || []
  const elapsed = previous ? (Date.parse(timestamp) - Date.parse(previous.timestamp)) / 1000 : 0
  const rates = counterRates(previous?.metrics, metrics, elapsed)
  const resources = resourceSummary(metrics, rates)
  if (probes.some(p => p.status !== 200)) resources.alerts.push('service_probe_failed')
  return { timestamp, probes, rates, resources }
}
