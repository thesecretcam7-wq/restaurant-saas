import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { GET, POST, DELETE } from '@/app/api/inventory/[id]/sale-links/route'
import { TenantAuthError } from '../tenant-auth-error'

const tenant='11111111-1111-4111-8111-111111111111',inventory='22222222-2222-4222-8222-222222222222',product='33333333-3333-4333-8333-333333333333'
const m=vi.hoisted(()=>({access:vi.fn(),rpc:vi.fn(),from:vi.fn(),calls:[] as any[],result:{data:null,error:null} as any}))
vi.mock('../supabase/server',async()=>({createServiceClient:()=>({from:m.from,rpc:m.rpc})}))
vi.mock('../tenant-api-auth',async original=>({...await original<typeof import('../tenant-api-auth')>(),requireTenantAccess:m.access}))
const params={params:Promise.resolve({id:inventory})}
const request=(body:object)=>new NextRequest('https://app.test/api/inventory/'+inventory+'/sale-links',{method:'POST',body:JSON.stringify(body)})
beforeEach(()=>{
  vi.clearAllMocks();m.calls=[];m.access.mockResolvedValue({type:'owner'});m.result={data:{menu_item_id:product},error:null}
  m.rpc.mockImplementation(()=>{const q:any={retry:()=>q,abortSignal:()=>q,then:(resolve:any)=>Promise.resolve(m.result).then(resolve)};return q})
  m.from.mockImplementation(table=>{
    const data=table==='inventory'?{id:inventory,product_name:'Bebida',unit:'unidad'}:table==='menu_items'?[{id:product,name:'Bebida',available:true,ingredients:[{count:0}]}]:[]
    const q:any={select:()=>q,eq:(...args:any[])=>{m.calls.push([table,'eq',...args]);return q},is:(...args:any[])=>{m.calls.push([table,'is',...args]);return q},order:()=>q,
      range:(...args:any[])=>{m.calls.push([table,'range',...args]);return q},retry:()=>q,abortSignal:()=>q,maybeSingle:()=>q,then:(resolve:any)=>Promise.resolve({data,error:null}).then(resolve)}
    return q
  })
})
describe('direct stock link API',()=>{
  it('authorizes before every read or write and preserves temporary auth failures',async()=>{
    m.access.mockRejectedValue(new TenantAuthError('Forbidden',403))
    expect((await GET(new NextRequest('https://app.test/api?tenantId='+tenant),params)).status).toBe(403)
    expect((await POST(request({tenantId:tenant,menuItemId:product,unitsPerSale:1}),params)).status).toBe(403)
    expect((await DELETE(new NextRequest('https://app.test/api?'+new URLSearchParams({tenantId:tenant,menuItemId:product})),params)).status).toBe(403)
    expect(m.from).not.toHaveBeenCalled();expect(m.rpc).not.toHaveBeenCalled()
    m.access.mockRejectedValue(new TenantAuthError('Unauthorized',503))
    expect((await POST(request({tenantId:tenant,menuItemId:product,unitsPerSale:1}),params)).status).toBe(503)
  })
  it('passes validated tenant/product/quantity to a single transaction and ignores client stock totals',async()=>{
    const response=await POST(request({tenantId:tenant,menuItemId:product,unitsPerSale:'1,5',currentStock:999}),params)
    expect(response.status).toBe(200)
    expect(m.rpc).toHaveBeenCalledExactlyOnceWith('link_inventory_sale_product',{p_tenant_id:tenant,p_inventory_id:inventory,p_menu_item_id:product,p_units:1.5})
    expect(m.access).toHaveBeenCalledWith(tenant,{staffRoles:['admin'],requireAdminPermission:true})
  })
  it.each([-1,0,0.0001,'bad',1000000000])('rejects invalid quantities before writing: %s',async unitsPerSale=>{
    expect((await POST(request({tenantId:tenant,menuItemId:product,unitsPerSale}),params)).status).toBe(400)
    expect(m.rpc).not.toHaveBeenCalled()
  })
  it('reports an existing recipe or another stock link as a conflict without replacing anything',async()=>{
    for(const message of ['PRODUCT_HAS_RECIPE','PRODUCT_ALREADY_LINKED']){
      m.result={data:null,error:{code:'23505',message}}
      expect((await POST(request({tenantId:tenant,menuItemId:product,unitsPerSale:1}),params)).status).toBe(409)
    }
  })
  it('only reads the selected tenant and active links, using bounded catalog pages',async()=>{
    const response=await GET(new NextRequest('https://app.test/api?tenantId='+tenant),params)
    expect(response.status).toBe(200)
    for(const table of ['inventory','menu_items','inventory_sale_links'])expect(m.calls).toContainEqual([table,'eq','tenant_id',tenant])
    expect(m.calls).toContainEqual(['inventory_sale_links','is','ends_at',null])
    expect(m.calls).toContainEqual(['menu_items','range',0,499])
    expect((await response.json()).products[0].recipe_count).toBe(0)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
  })
  it('deactivates just the selected tenant/product link, never its movement history',async()=>{
    expect((await DELETE(new NextRequest('https://app.test/api?'+new URLSearchParams({tenantId:tenant,menuItemId:product})),params)).status).toBe(200)
    expect(m.rpc).toHaveBeenCalledExactlyOnceWith('unlink_inventory_sale_product',{p_tenant_id:tenant,p_inventory_id:inventory,p_menu_item_id:product})
    expect(m.from).not.toHaveBeenCalled()
  })
})
