// Read-only, bounded incident capture. Credentials stay in this process.
// node scripts/diagnose-supabase.mjs --samples=5 --interval=60000
import { appendFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { counterRates, memorySummary, parseMetrics } from './lib/supabase-metrics.mjs'
process.loadEnvFile('.env.local')
const origin = process.env.NEXT_PUBLIC_SUPABASE_URL
const key = process.env.SUPABASE_SERVICE_ROLE_KEY
if (origin !== 'https://csdooyggiuhzovehykna.supabase.co' || !key) throw Error('Expected project credentials missing')
const arg = (name, fallback) => Number(process.argv.find(v => v.startsWith(`--${name}=`))?.split('=')[1] ?? fallback)
const samples = arg('samples', 1), interval = arg('interval', 60000)
if (!Number.isInteger(samples) || samples < 1 || samples > 60 || !Number.isFinite(interval) || interval < 60000) throw Error('Use 1–60 samples, at least 60 seconds apart')
const output = path.join('output', 'supabase-incidents', `${new Date().toISOString().replaceAll(':', '-')}.jsonl`)
await mkdir(path.dirname(output), { recursive: true })
let previous
for (let sample = 0; sample < samples; sample++) {
  if (sample) await new Promise(resolve => setTimeout(resolve, interval))
  const timestamp = new Date().toISOString(), started = Date.now()
  const probe = async (label, pathname, metrics = false) => {
    const start = Date.now()
    try {
      const response = await fetch(origin + pathname, { signal: AbortSignal.timeout(8000), headers: metrics
        ? { Authorization: 'Basic ' + Buffer.from('service_role:' + key).toString('base64') }
        : { apikey: key, Authorization: 'Bearer ' + key } })
      const text = await response.text()
      const result = { label, status: response.status, ms: Date.now() - start }
      if (metrics && response.ok) {
        result.metrics = parseMetrics(text)
        result.memory = memorySummary(result.metrics)
      }
      if (!response.ok) {
        try {
          const code = JSON.parse(text).code
          if (typeof code === 'string' && /^(?:PGRST\d{3}|[0-9][A-Z0-9]{4})$/.test(code)) result.code = code
        } catch { /* Do not retain arbitrary failure bodies. */ }
        const requestId = response.headers.get('sb-request-id')
        if (requestId && /^[a-f0-9-]{36}$/i.test(requestId)) result.requestId = requestId
      }
      return result
    } catch (error) { return { label, ms: Date.now() - start, error: error.name } }
  }
  const probes = await Promise.all([
    probe('auth', '/auth/v1/health'),
    // Schema response checks REST without reading customer or restaurant data.
    probe('rest', '/rest/v1/'),
    probe('metrics', '/customer/v1/privileged/metrics', true),
  ])
  const current = probes.find(probe => probe.label === 'metrics')?.metrics || []
  const elapsed = previous ? (started - previous.time) / 1000 : 0
  const rates = counterRates(previous?.metrics, current, elapsed)
  const entry = { timestamp, probes, rates }
  await appendFile(output, JSON.stringify(entry) + '\n')
  if (current.length) previous = { time: started, metrics: current }
  console.log(JSON.stringify({ timestamp, sample: sample + 1, totalSamples: samples, output, probes: probes.map(({ metrics, ...result }) => result) }))
}
