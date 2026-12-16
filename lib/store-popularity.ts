import type { SupabaseClient } from '@supabase/supabase-js'

/** Public visitors cannot read sales under RLS. Avoid a known-empty history read.
 * Cookie presence only decides whether to try; the existing SSR client and RLS
 * remain responsible for authentication/authorization. Nothing is cached/shared.
 */
export async function getStoreItemCounts(
  client: SupabaseClient,
  tenantId: string,
  cookies: { name: string }[],
  supabaseUrl: string,
): Promise<Record<string, number>> {
  const project = new URL(supabaseUrl).hostname.split('.')[0]
  const sessionName = `sb-${project}-auth-token`
  if (!cookies.some(({ name }) => name === sessionName || (
    name.startsWith(`${sessionName}.`) && /^\d+$/.test(name.slice(sessionName.length + 1))
  ))) return {}

  const { data: orders } = await client.from('orders').select('items')
    .eq('tenant_id', tenantId).eq('payment_status', 'paid')
    .gte('created_at', new Date(Date.now() - 30 * 86400000).toISOString())
    .order('created_at', { ascending: false }).limit(500)
    .retry(false).abortSignal(AbortSignal.timeout(5_000))

  const counts: Record<string, number> = {}
  orders?.forEach(order => {
    if (!Array.isArray(order.items)) return
    order.items.forEach((item: any) => {
      const id = item.id || item.menu_item_id
      if (id) counts[id] = (counts[id] || 0) + (item.quantity || item.qty || 1)
    })
  })
  return counts
}
