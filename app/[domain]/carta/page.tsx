import { cookies } from 'next/headers'
import { createClient } from '@/lib/supabase/server'
import { getCurrencyByCountry } from '@/lib/currency'
import { getTenantContext } from '@/lib/tenant'
import type { MenuCategory, MenuItem } from '@/lib/types'
import QrMenuView from '@/components/store/QrMenuView'
import { normalizeLocale, translate } from '@/lib/i18n'
import { getPageConfig } from '@/lib/pageConfig'

export const dynamic = 'force-dynamic'
export const revalidate = 0

interface CartaProps {
  params: Promise<{ domain: string }>
}

type Topping = {
  id: string
  menu_item_id: string
  name: string
  price: number
  is_required?: boolean
  sort_order?: number
}

export default async function CartaPage({ params }: CartaProps) {
  const { domain: tenantSlug } = await params
  const cookieStore = await cookies()
  const locale = normalizeLocale(cookieStore.get('eccofood_locale')?.value)
  const tr = (key: string) => translate(locale, key)
  const supabase = await createClient()
  const context = await getTenantContext(tenantSlug)
  const tenantId = context.tenant?.id

  if (!tenantId) {
    return <div className="grid min-h-screen place-items-center bg-white text-sm font-black text-black/55">{tr('store.notFound')}</div>
  }

  const [categoriesRes, itemsRes, toppingsRes] = await Promise.all([
    supabase.from('menu_categories').select('*').eq('tenant_id', tenantId).eq('active', true).order('sort_order'),
    supabase
      .from('menu_items')
      .select('*')
      .eq('tenant_id', tenantId)
      .eq('available', true)
      .eq('show_in_store', true)
      .order('sort_order', { ascending: true })
      .order('name', { ascending: true }),
    supabase
      .from('product_toppings')
      .select('id, menu_item_id, name, price, sort_order')
      .eq('tenant_id', tenantId)
      .order('sort_order')
      .then(res => res, () => ({ data: [] as Topping[] })),
  ])

  const allCategories: MenuCategory[] = categoriesRes.data || []
  const items: MenuItem[] = itemsRes.data || []
  const categoryIds = new Set(items.map(item => item.category_id))
  const categories = allCategories.filter(category => categoryIds.has(category.id))
  const branding = context.branding
  const settings = context.settings
  const tenant = context.tenant
  const pageConfig = getPageConfig((tenant as any)?.metadata?.page_config || branding?.page_config)
  const currencyInfo = settings?.currency
    ? { code: settings.currency, locale: getCurrencyByCountry(settings.country_code || settings.country || 'ES').locale }
    : getCurrencyByCountry(settings?.country_code || settings?.country || (tenant as any)?.country || 'ES')

  return <QrMenuView
    restaurantName={branding?.app_name || tenant?.organization_name || 'Restaurante'}
    logoUrl={branding?.logo_url || tenant?.logo_url}
    heroImageUrl={pageConfig?.hero?.image_url || (branding as any)?.hero_image_url || (pageConfig as any)?.hero_image_url || ''}
    light={pageConfig.appearance.theme_mode === 'light'}
    locale={locale}
    currencyInfo={currencyInfo}
    categories={categories}
    items={items}
    toppings={(toppingsRes.data || []) as Topping[]}
  />
}
