import { test } from 'node:test'
import assert from 'node:assert/strict'
import { counterRates, memorySummary, parseMetrics, resourceSummary } from '../lib/supabase-metrics.mjs'

test('retains memory reservations but strips SQL, project and arbitrary exporter labels', () => {
  const result = parseMetrics(`node_memory_Committed_AS_bytes{service_type="db",supabase_project_ref="secret",query="private sql"} 1500
node_memory_CommitLimit_bytes{service_type="db"} 1000
pg_stat_statements_total{query="private sql"} 100
node_cpu_seconds_total{mode="idle",cpu="0",custom="secret"} 123
node_load1 NaN`)
  assert.equal(result.length, 3)
  assert.equal(result[0].labels, 'service_type="db"')
  assert.equal(result[2].labels, 'cpu="0",mode="idle"')
  assert.deepEqual(memorySummary(result), { commitmentPercent: 150 })
})

test('does not invent missing memory figures or confuse available RAM with commitment', () => {
  assert.deepEqual(memorySummary([]), {})
  const metrics = parseMetrics('node_memory_MemTotal_bytes 1000\nnode_memory_MemAvailable_bytes 600\nnode_memory_SwapTotal_bytes 800\nnode_memory_SwapFree_bytes 500')
  assert.deepEqual(memorySummary(metrics), { availablePercent: 60, swapUsedBytes: 300 })
})

test('compares matching counters and discards rebooted or reset counters', () => {
  const before = parseMetrics('node_boot_time_seconds 100\nnode_disk_read_bytes_total{device="vda"} 1000\nnode_vmstat_oom_kill 0')
  const after = parseMetrics('node_boot_time_seconds 100\nnode_disk_read_bytes_total{device="vda"} 1600\nnode_vmstat_oom_kill 1')
  assert.equal(counterRates(before, after, 60)[0].perSecond, 10)
  assert.equal(counterRates(before, after, 60)[1].perSecond, 1 / 60)
  assert.deepEqual(counterRates(before, after, 0), [])
  assert.deepEqual(counterRates(before, parseMetrics('node_boot_time_seconds 200\nnode_disk_read_bytes_total{device="vda"} 9999'), 60), [])
  assert.deepEqual(counterRates(before, parseMetrics('node_disk_read_bytes_total{device="vda"} 10'), 60), [])
})

test('detects I/O stalls using host wait and each disk instead of adding disk counters', () => {
  const resources = resourceSummary([], [
    { name: 'node_cpu_seconds_total', labels: 'cpu="0",mode="iowait"', perSecond: 0.85 },
    { name: 'node_cpu_seconds_total', labels: 'cpu="0",mode="idle"', perSecond: 0.1 },
    { name: 'node_cpu_seconds_total', labels: 'cpu="0",mode="user"', perSecond: 0.05 },
    { name: 'node_disk_io_time_seconds_total', labels: 'device="system"', perSecond: 0.82 },
    { name: 'node_disk_io_time_seconds_total', labels: 'device="data"', perSecond: 0.02 },
    { name: 'node_vmstat_pswpout', perSecond: 20 },
  ])
  assert.equal(resources.ioWaitPercent, 85)
  assert.equal(Math.round(resources.cpuBusyPercent), 5)
  assert.equal(resources.diskBusy.length, 2)
  assert.deepEqual(resources.alerts, ['high_io_wait', 'high_disk_busy_time'])
  assert.equal(resources.swapActivity[0].perSecond, 20)
  assert.equal(resourceSummary([], []).ioWaitPercent, undefined)
})
