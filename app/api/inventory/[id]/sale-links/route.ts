import { NextRequest, NextResponse } from 'next/server'
import { requireTenantAccess, TenantAuthError, tenantAuthErrorResponse } from '@/lib/tenant-api-auth'
import { createServiceClient } from '@/lib/supabase/server'
import { inventoryNumber, validQuantity, UUID_PATTERN } from '@/lib/inventory-workflow'

const headers={'Cache-Control':'private, no-store'}
const roles={staffRoles:['admin'] as ['admin'],requireAdminPermission:true}
function failure(error:unknown) {
  if(error instanceof TenantAuthError)return tenantAuthErrorResponse(error)
  return NextResponse.json({error:'No se pudo confirmar el vínculo. Actualiza para comprobarlo antes de reintentar.'},{status:503,headers})
}
function validIds(...ids:unknown[]){return ids.every(id=>typeof id==='string'&&UUID_PATTERN.test(id))}

export async function GET(request:NextRequest,{params}:{params:Promise<{id:string}>}) {
  const {id}=await params,tenantId=request.nextUrl.searchParams.get('tenantId')
  if(!validIds(id,tenantId))return NextResponse.json({error:'Artículo no válido.'},{status:400,headers})
  try {
    await requireTenantAccess(tenantId!,roles)
    const db=createServiceClient(),signal=AbortSignal.timeout(8000)
    const item=await db.from('inventory').select('id,product_name,unit').eq('tenant_id',tenantId!).eq('id',id).retry(false).abortSignal(signal).maybeSingle()
    if(item.error)throw item.error
    if(!item.data)return NextResponse.json({error:'Artículo no encontrado.'},{status:404,headers})
    const links=await db.from('inventory_sale_links').select('menu_item_id,inventory_id,units_per_sale,starts_at')
      .eq('tenant_id',tenantId!).is('ends_at',null).retry(false).abortSignal(signal)
    if(links.error)throw links.error
    const products=[]
    for(let offset=0;;offset+=500){
      const page=await db.from('menu_items').select('id,name,available,ingredients:product_recipes(count)')
        .eq('tenant_id',tenantId!).eq('ingredients.tenant_id',tenantId!).order('name').order('id').range(offset,offset+499).retry(false).abortSignal(signal)
      if(page.error)throw page.error
      products.push(...(page.data || []).map((p:any)=>({id:p.id,name:p.name,available:p.available,recipe_count:p.ingredients?.[0]?.count || 0})))
      if((page.data || []).length<500)break
      if(offset>=19500)throw Error('Catalog too large')
    }
    return NextResponse.json({item:item.data,products,links:links.data || []},{headers})
  }catch(error){return failure(error)}
}

export async function POST(request:NextRequest,{params}:{params:Promise<{id:string}>}) {
  try {
    const {id}=await params,body=await request.json(),quantity=inventoryNumber(body.unitsPerSale)
    if(!validIds(id,body.tenantId,body.menuItemId)||!validQuantity(quantity)||quantity===0)
      return NextResponse.json({error:'Elige el producto y una cantidad mayor que cero, con hasta tres decimales.'},{status:400,headers})
    await requireTenantAccess(body.tenantId,roles)
    const result=await createServiceClient().rpc('link_inventory_sale_product',{
      p_tenant_id:body.tenantId,p_inventory_id:id,p_menu_item_id:body.menuItemId,p_units:quantity,
    }).retry(false).abortSignal(AbortSignal.timeout(8000))
    if(result.error){
      if(result.error.message.includes('PRODUCT_HAS_RECIPE'))return NextResponse.json({error:'Este producto usa una receta de ingredientes. Revísala en Productos para evitar un descuento doble.'},{status:409,headers})
      if(result.error.message.includes('PRODUCT_ALREADY_LINKED'))return NextResponse.json({error:'Este producto ya descuenta otro artículo. Desvincúlalo allí antes de cambiarlo.'},{status:409,headers})
      if(result.error.code==='22023')return NextResponse.json({error:'Comprueba el producto y define primero la unidad del artículo.'},{status:400,headers})
      throw result.error
    }
    return NextResponse.json({link:result.data},{headers})
  }catch(error){return failure(error)}
}

export async function DELETE(request:NextRequest,{params}:{params:Promise<{id:string}>}) {
  const {id}=await params,tenantId=request.nextUrl.searchParams.get('tenantId'),menuItemId=request.nextUrl.searchParams.get('menuItemId')
  if(!validIds(id,tenantId,menuItemId))return NextResponse.json({error:'Vínculo no válido.'},{status:400,headers})
  try {
    await requireTenantAccess(tenantId!,roles)
    const result=await createServiceClient().rpc('unlink_inventory_sale_product',{
      p_tenant_id:tenantId!,p_inventory_id:id,p_menu_item_id:menuItemId!,
    }).retry(false).abortSignal(AbortSignal.timeout(8000))
    if(result.error)throw result.error
    return NextResponse.json({ok:true},{headers})
  }catch(error){return failure(error)}
}
