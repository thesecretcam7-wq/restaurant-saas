import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { getPageConfig } from '@/lib/pageConfig';
import { createReadFlight } from '@/lib/server-read-flight';
const readBootstrap = createReadFlight();

const POS_BOOTSTRAP_SERVER_TIMEOUT_MS = 5000;

function withAbort(query: any, signal: AbortSignal) {
  if (typeof query.retry === 'function') query = query.retry(false);
  return typeof query.abortSignal === 'function' ? query.abortSignal(signal) : query;
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const tenantId = searchParams.get('tenantId');

  if (!tenantId) {
    return NextResponse.json({ error: 'Missing tenantId' }, { status: 400 });
  }

  try {
    return (await readBootstrap('bootstrap:' + tenantId, signal => buildBootstrap(tenantId, signal), request.signal, POS_BOOTSTRAP_SERVER_TIMEOUT_MS)).clone();
  } catch { return NextResponse.json({ error: 'Supabase timeout' }, { status: 504 }); }
}

async function buildBootstrap(tenantId: string, operationSignal: AbortSignal) {
  try {
    const supabase = createServiceClient();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), POS_BOOTSTRAP_SERVER_TIMEOUT_MS);

    let categoriesRes: any;
    let menuRes: any;
    let tenantRes: any;
    let settingsRes: any;
    let tablesRes: any;
    let brandingRes: any;

    try {
      [categoriesRes, menuRes, tenantRes, settingsRes, tablesRes, brandingRes] = await Promise.all([
        withAbort(supabase
          .from('menu_categories')
          .select('id, name, sort_order')
          .eq('tenant_id', tenantId)
          .eq('active', true)
          .order('sort_order', { ascending: true }), AbortSignal.any([controller.signal, operationSignal])),
        withAbort(supabase
          .from('menu_items')
          .select('id, name, price, category_id, description, image_url, available, sort_order')
          .eq('tenant_id', tenantId)
          .order('category_id', { ascending: true, nullsFirst: false })
          .order('sort_order', { ascending: true })
          .order('name', { ascending: true }), controller.signal),
        withAbort(supabase
          .from('tenants')
          .select('id, slug, organization_name, logo_url, country, metadata')
          .eq('id', tenantId)
          .maybeSingle(), controller.signal),
        withAbort(supabase
          .from('restaurant_settings')
          .select('tax_rate, display_name, phone, delivery_enabled, delivery_fee, delivery_zones, country, timezone, operating_hours, printer_auto_print')
          .eq('tenant_id', tenantId)
          .maybeSingle(), controller.signal),
        withAbort(supabase
          .from('tables')
          .select('id, table_number, seats, location')
          .eq('tenant_id', tenantId)
          .order('table_number', { ascending: true }), controller.signal),
        withAbort(supabase
          .from('tenant_branding')
          .select('app_name, page_config')
          .eq('tenant_id', tenantId)
          .maybeSingle(), controller.signal),
      ]);
    } finally {
      clearTimeout(timeout);
    }

    const firstError = categoriesRes.error || menuRes.error || tenantRes.error || settingsRes.error || tablesRes.error || brandingRes.error;
    if (firstError) {
      const firstErrorText = `${firstError.name || ''}: ${firstError.message || ''}`;
      if (firstErrorText.includes('AbortError') || firstErrorText.includes('aborted')) {
        return NextResponse.json({ error: 'Supabase timeout' }, { status: 504 });
      }
      return NextResponse.json({ error: firstError.message }, { status: 500 });
    }

    const branding = brandingRes.data;
    const pageConfig = getPageConfig((tenantRes.data as any)?.metadata?.page_config || branding?.page_config);
    const isLightTheme = pageConfig.appearance.theme_mode === 'light';

    return NextResponse.json({
      categories: categoriesRes.data || [],
      menu: menuRes.data || [],
      tenant: tenantRes.data || null,
      settings: {
        ...(settingsRes.data || {}),
        country: settingsRes.data?.country || tenantRes.data?.country || 'ES',
      },
      branding: {
        appName: branding?.app_name || tenantRes.data?.organization_name || settingsRes.data?.display_name || 'Comandero',
        primaryColor: isLightTheme ? '#ff5a00' : '#D4AF37',
        secondaryColor: isLightTheme ? '#ffffff' : '#1A1F2C',
        accentColor: isLightTheme ? '#ff1f1f' : '#D35A37',
        backgroundColor: isLightTheme ? '#ffffff' : '#0B0E14',
        surfaceColor: isLightTheme ? '#ffffff' : '#1A1F2C',
        buttonPrimaryColor: isLightTheme ? '#ff5a00' : '#D35A37',
        buttonSecondaryColor: isLightTheme ? '#ff1f1f' : '#D4AF37',
        textPrimaryColor: isLightTheme ? '#07111f' : '#ffffff',
        textSecondaryColor: isLightTheme ? 'rgba(7, 17, 31, 0.70)' : '#8b97a8',
        borderColor: isLightTheme ? 'rgba(7, 17, 31, 0.12)' : 'rgba(212, 175, 55, 0.18)',
        isLightTheme,
        logoUrl: tenantRes.data?.logo_url || '',
      },
      tables: tablesRes.data || [],
    });
  } catch (error) {
    const errorText = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    if (errorText.includes('AbortError') || errorText.includes('aborted')) {
      return NextResponse.json({ error: 'Supabase timeout' }, { status: 504 });
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Server error' },
      { status: 500 }
    );
  }
}
