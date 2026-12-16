import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collectSupabaseSample } from '../lib/supabase-probe.mjs'

test('probes no customer rows and strips arbitrary error bodies, SQL and exporter labels', async () => {
  const paths = []
  const sample = await collectSupabaseSample('https://fixture.supabase.co', 'test-key', undefined, async (url, init) => {
    paths.push(new URL(url).pathname)
    assert.equal(init.signal.aborted, false)
    if (url.includes('/metrics')) return new Response('node_memory_MemTotal_bytes 1000\nnode_memory_MemAvailable_bytes 100\nnode_cpu_seconds_total{cpu="0",mode="idle",query="secret"} 10\nprivate_customer_metric 100')
    if (url.includes('/tenants')) {
      assert.equal(new URL(url).searchParams.get('limit'), '0')
      return Response.json({ code: 'PGRST002', message: 'private sql' }, { status: 503 })
    }
    return Response.json({ message: 'private auth body' })
  })
  assert.equal(paths.length, 3)
  assert.deepEqual(sample.resources.alerts, ['low_available_memory', 'service_probe_failed'])
  assert.equal(sample.probes[1].code, 'PGRST002')
  const retained = JSON.stringify(sample)
  for (const secret of ['secret', 'private sql', 'private auth body', 'private_customer_metric', 'test-key']) assert.equal(retained.includes(secret), false)
})

test('a failed metrics read remains unknown and does not erase the previous host sample', async () => {
  const sample = await collectSupabaseSample('https://fixture.supabase.co', 'test-key', undefined, async () => { throw Error('private token') })
  assert.deepEqual(sample.resources.alerts, ['service_probe_failed'])
  assert.equal(sample.resources.availablePercent, undefined)
  assert.equal(JSON.stringify(sample).includes('private token'), false)
})
