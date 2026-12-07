// Explicit allowlist. Do not retain arbitrary exporter labels or SQL text.
const metricNames = /^(node_memory_(MemTotal|MemAvailable|MemFree|Cached|Buffers|Slab|SwapTotal|SwapFree|Committed_AS|CommitLimit)_bytes|node_load[15]|node_cpu_seconds_total|node_boot_time_seconds|node_disk_(io_time_seconds_total|read_bytes_total|written_bytes_total)|node_vmstat_(oom_kill|pswpin|pswpout)|pg_up)$/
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
