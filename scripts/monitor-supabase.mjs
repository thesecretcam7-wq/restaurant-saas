// Bounded host monitoring: node scripts/monitor-supabase.mjs --hours=96
// One sample every five minutes; no retries, SQL writes, restarts or emails.
import { appendFile, mkdir, open, unlink } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { collectSupabaseSample } from './lib/supabase-probe.mjs'

process.loadEnvFile('.env.local')
const origin = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY
if (origin !== 'https://csdooyggiuhzovehykna.supabase.co' || !key) throw Error('Expected project credentials missing')
const hours = Number(process.argv.find(arg => arg.startsWith('--hours='))?.split('=')[1] ?? 96)
if (!Number.isFinite(hours) || hours < 1 || hours > 168) throw Error('Use 1–168 hours')
const directory = path.resolve('output', 'supabase-incidents')
await mkdir(directory, { recursive: true })
const lockPath = path.join(directory, 'active-monitor.lock')
const lock = await open(lockPath, 'wx') // A second monitor must not multiply traffic.
const startedAt = Date.now(), endsAt = startedAt + hours * 3600000
const output = path.join(directory, `monitor-${new Date(startedAt).toISOString().replaceAll(':', '-')}.jsonl`)
const stop = new AbortController()
process.once('SIGINT', () => stop.abort())
process.once('SIGTERM', () => stop.abort())
let previous
try {
  await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date(startedAt).toISOString(), endsAt: new Date(endsAt).toISOString(), output }) + '\n')
  while (!stop.signal.aborted && Date.now() < endsAt) {
    const entry = await collectSupabaseSample(origin, key, previous)
    await appendFile(output, JSON.stringify(entry) + '\n')
    const metrics = entry.probes.find(p => p.label === 'metrics')?.metrics
    if (metrics?.length) previous = { timestamp: entry.timestamp, metrics }
    console.log(JSON.stringify({ timestamp: entry.timestamp, resources: entry.resources,
      probes: entry.probes.map(({ metrics, ...result }) => result), output }))
    const remaining = endsAt - Date.now()
    if (remaining <= 0) break
    try { await sleep(Math.min(300000, remaining), undefined, { signal: stop.signal }) } catch { break }
  }
} finally {
  await lock.close()
  await unlink(lockPath)
}
