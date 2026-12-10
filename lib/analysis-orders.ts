import type { SupabaseClient } from '@supabase/supabase-js'
export type AnalysisOrder = { id: string; created_at: string; total: number | string | null; payment_status?: string | null;
  payment_method?: string | null; status?: string | null; delivery_type?: string | null; items?: any }

/** Older rows only serve the month comparison; do not download their item JSON. */
export async function fetchAnalysisOrders(db: SupabaseClient, tenantId: string, since: string, detailStart: string, until: string, signal: AbortSignal) {
  const rows: AnalysisOrder[] = []
  const windows = [
    ...(Date.parse(since) < Date.parse(detailStart) ? [{ start: since, end: detailStart, detailed: false }] : []),
    { start: detailStart, end: until, detailed: true },
  ]
  for (const window of windows) {
    for (let offset = 0; ; offset += 1000) {
      let query = db.from('orders').select(window.detailed
        ? 'id,created_at,total,payment_status,payment_method,status,delivery_type,items'
        : 'id,created_at,total,payment_status,status')
        .eq('tenant_id', tenantId).eq('payment_status', 'paid').gte('created_at', window.start)
      query = window.detailed ? query.lte('created_at', window.end) : query.lt('created_at', window.end)
      const { data, error } = await query.order('created_at').order('id').range(offset, offset + 999).retry(false).abortSignal(signal)
      if (error) throw error
      rows.push(...((data || []) as unknown as AnalysisOrder[]))
      if (!data || data.length < 1000) break
    }
  }
  return rows
}
