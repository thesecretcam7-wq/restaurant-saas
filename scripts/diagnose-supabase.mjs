// Read-only, bounded incident capture. Credentials stay in this process.
// node scripts/diagnose-supabase.mjs --samples=5 --interval=60000
import { appendFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
process.loadEnvFile('.env.local')
const origin = process.env.NEXT_PUBLIC_SUPABASE_URL
const key = process.env.SUPABASE_SERVICE_ROLE_KEY
if (origin !== 'https://csdooyggiuhzovehykna.supabase.co' || !key) throw Error('Expected project credentials missing')
const arg = (name, fallback) => Number(process.argv.find(v => v.startsWith(`--${name}=`))?.split('=')[1] ?? fallback)
const samples = arg('samples', 1), interval = arg('interval', 60000)
if (!Number.isInteger(samples) || samples < 1 || samples > 60 || interval < 60000) throw Error('Use 1–60 samples, at least 60 seconds apart')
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
        result.metrics = text.split('\n').filter(line => /^(node_memory_(MemTotal|MemAvailable|SwapTotal|SwapFree)_bytes|node_load[15]|node_cpu_seconds_total|node_boot_time_seconds|node_disk_(io_time_seconds_total|read_bytes_total|written_bytes_total)|node_vmstat_(oom_kill|pswpin|pswpout)|pg_up)(\{| )/.test(line))
          .map(line => { const match = line.match(/^(\w+)(?:\{([^}]+)\})?\s+(\S+)/); return match ? { name: match[1], labels: match[2]?.replace(/supabase_(project_ref|identifier)="[^"]*",?/g, ''), value: Number(match[3]) } : null }).filter(Boolean)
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
  const rates = previous && elapsed > 0 ? current.filter(metric => /_total$|pswpin|pswpout/.test(metric.name)).flatMap(metric => {
    const prior = previous.metrics.find(p => p.name === metric.name && p.labels === metric.labels)
    return prior && metric.value >= prior.value ? [{ name: metric.name, labels: metric.labels, perSecond: (metric.value - prior.value) / elapsed }] : []
  }) : []
  const entry = { timestamp, probes, rates }
  await appendFile(output, JSON.stringify(entry) + '\n')
  if (current.length) previous = { time: started, metrics: current }
  console.log(JSON.stringify({ timestamp, sample: sample + 1, totalSamples: samples, output, probes: probes.map(({ metrics, ...result }) => result) }))
}
