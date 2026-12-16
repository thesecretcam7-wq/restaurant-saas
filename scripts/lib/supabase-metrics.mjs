// Explicit allowlist. Do not retain arbitrary exporter labels or SQL text.
const metricNames = /^(node_memory_(MemTotal|MemAvailable|MemFree|Cached|Buffers|Slab|SwapTotal|SwapFree|Committed_AS|CommitLimit)_bytes|node_load[15]|node_cpu_seconds_total|node_boot_time_seconds|node_disk_(io_time_seconds_total|read_bytes_total|written_bytes_total|reads_completed_total|writes_completed_total)|node_vmstat_(oom_kill|pswpin|pswpout)|pg_up)$/
const labelNames = new Set(['service_type', 'cpu', 'mode', 'device'])

export function parseMetrics(text) {
  return text.split('\n').flatMap(line => {
    const match = line.match(/^(\w+)(?:\{([^}]+)\})?\s+(\S+)/)
    if (!match || !metricNames.test(match[1]) || !Number.isFinite(Number(match[3]))) return []
    const labels = [...(match[2] || '').matchAll(/(\w+)="((?:\\.|[^"\\])*)"/g)]
      .filter(([, name]) => labelNames.has(name))
      .map(([, name, value]) => `${name}="${value}"`).sort().join(',')
    return [{ name: match[1], labels: labels || undefined, value: Number(match[3]) }]
  })
}

export function memorySummary(metrics) {
  const value = name => metrics.find(m => m.name === `node_memory_${name}_bytes`)?.value
  const total = value('MemTotal'), available = value('MemAvailable'), swap = value('SwapTotal'), freeSwap = value('SwapFree')
  const committed = value('Committed_AS'), limit = value('CommitLimit')
  return {
    ...(total > 0 && available !== undefined ? { availablePercent: 100 * available / total } : {}),
    ...(swap !== undefined && freeSwap !== undefined ? { swapUsedBytes: Math.max(0, swap - freeSwap) } : {}),
    // Reservation is not resident RAM. A high ratio alone is not an OOM diagnosis.
    ...(committed !== undefined && limit > 0 ? { commitmentPercent: 100 * committed / limit } : {}),
  }
}

export function counterRates(previous, current, elapsedSeconds) {
  if (!previous || elapsedSeconds <= 0) return []
  const boot = metrics => metrics.find(m => m.name === 'node_boot_time_seconds')?.value
  // Even a counter already above the old value is incomparable after a reboot.
  if (boot(previous) !== undefined && boot(current) !== undefined && boot(previous) !== boot(current)) return []
  return current.filter(m => /_total$|^node_vmstat_(oom_kill|pswpin|pswpout)$/.test(m.name)).flatMap(metric => {
    const prior = previous.find(p => p.name === metric.name && p.labels === metric.labels)
    return prior && metric.value >= prior.value ? [{ name: metric.name, labels: metric.labels, perSecond: (metric.value - prior.value) / elapsedSeconds }] : []
  })
}

/** Host rates, not cumulative totals. Data disk and swap devices stay separate. */
export function resourceSummary(metrics, rates) {
  const memory = memorySummary(metrics)
  const cpu = rates.filter(m => m.name === 'node_cpu_seconds_total' && !/mode="guest(?:_nice)?"/.test(m.labels || ''))
  const total = cpu.reduce((sum, m) => sum + m.perSecond, 0)
  const wait = cpu.filter(m => /mode="iowait"/.test(m.labels || '')).reduce((sum, m) => sum + m.perSecond, 0)
  const idle = cpu.filter(m => /mode="idle"/.test(m.labels || '')).reduce((sum, m) => sum + m.perSecond, 0)
  const ioWaitPercent = total > 0 ? 100 * wait / total : undefined
  const diskBusy = rates.filter(m => m.name === 'node_disk_io_time_seconds_total')
    .map(m => ({ labels: m.labels, percent: Math.min(100, 100 * m.perSecond) }))
  const alerts = []
  if (memory.availablePercent !== undefined && memory.availablePercent < 15) alerts.push('low_available_memory')
  if (ioWaitPercent !== undefined && ioWaitPercent > 20) alerts.push('high_io_wait')
  if (diskBusy.some(d => d.percent > 80)) alerts.push('high_disk_busy_time')
  if (rates.some(m => m.name === 'node_vmstat_oom_kill' && m.perSecond > 0)) alerts.push('out_of_memory_kill')
  return {
    ...memory,
    ...(total > 0 ? { ioWaitPercent, cpuBusyPercent: 100 * (total - idle - wait) / total } : {}),
    diskBusy,
    swapActivity: rates.filter(m => /^node_vmstat_pswp(in|out)$/.test(m.name)),
    alerts,
  }
}
