import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { requireTenantAccess, TenantAuthError, tenantAuthErrorResponse } from '@/lib/tenant-api-auth'
import { inventoryNumber, UUID_PATTERN } from '@/lib/inventory-workflow'

const headers={'Cache-Control':'private, no-store'}
const roles={staffRoles:['admin'] as ['admin'],requireAdminPermission:true}
function failure(error:unknown) {
  if(error instanceof TenantAuthError)return tenantAuthErrorResponse(error)
  return NextResponse.json({error:'No se recibió confirmación. Comprueba esta misma operación antes de añadir más unidades.'},{status:503,headers})
}
export async function GET(request:NextRequest) {
  const tenantId=request.nextUrl.searchParams.get('tenantId')
  if(!UUID_PATTERN.test(tenantId || ''))return NextResponse.json({error:'Restaurante no válido.'},{status:400,headers})
  try {
    await requireTenantAccess(tenantId!,roles)
    const db=createServiceClient(),signal=AbortSignal.timeout(8000),products=[]
    for(let offset=0;;offset+=500){
      const {data,error}=await db.from('menu_items').select('id,name,ingredients:product_recipes(count)')
        .eq('tenant_id',tenantId!).eq('ingredients.tenant_id',tenantId!).order('name').order('id').range(offset,offset+499).retry(false).abortSignal(signal)
      if(error)throw error
      products.push(...(data || []).map((p:any)=>({id:p.id,name:p.name,recipe_count:p.ingredients?.[0]?.count || 0})))
      if((data || []).length<500)break
      if(offset>=19500)throw Error('Catalog too large')
    }
    return NextResponse.json({products},{headers})
  }catch(error){return failure(error)}
}
export async function POST(request:NextRequest) {
  try {
    const body=await request.json(),quantity=inventoryNumber(body.quantity)
    if(![body.tenantId,body.menuItemId,body.requestId].every(id=>typeof id==='string'&&UUID_PATTERN.test(id))
      || !Number.isInteger(quantity)||quantity<=0||quantity>999999999)
      return NextResponse.json({error:'Elige un producto y escribe un número entero de unidades mayor que cero.'},{status:400,headers})
    const access=await requireTenantAccess(body.tenantId,roles)
    const {data,error}=await createServiceClient().rpc('receive_product_stock',{
      p_tenant_id:body.tenantId,p_menu_item_id:body.menuItemId,p_quantity:quantity,p_request_id:body.requestId,
      p_created_by:access.staffId || access.userId || 'admin',
    }).retry(false).abortSignal(AbortSignal.timeout(8000))
    if(error){
      if(error.code==='23505')return NextResponse.json({error:error.message.includes('PRODUCT_HAS_RECIPE')
        ?'Este producto usa ingredientes. Puedes recibirlos desde «Más opciones».'
        :'Este producto tiene una configuración especial o artículos duplicados. Revísalo desde «Más opciones»; no se ha cambiado nada.'},{status:409,headers})
      if(error.code==='P0002')return NextResponse.json({error:'El producto ya no está disponible. Actualiza el inventario.'},{status:404,headers})
      if(error.code==='22023')return NextResponse.json({error:'No se pudo añadir esta cantidad. Revisa las unidades y comprueba la solicitud.'},{status:400,headers})
      throw error
    }
    return NextResponse.json(data,{headers})
  }catch(error){return failure(error)}
}
