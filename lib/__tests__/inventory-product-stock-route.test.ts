import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { GET, POST } from '@/app/api/inventory/product-stock/route'
import { TenantAuthError } from '../tenant-auth-error'

const tenant='11111111-1111-4111-8111-111111111111',product='33333333-3333-4333-8333-333333333333',requestId='44444444-4444-4444-8444-444444444444'
const m=vi.hoisted(()=>({access:vi.fn(),rpc:vi.fn(),from:vi.fn(),calls:[] as any[],result:{data:null,error:null} as any}))
vi.mock('../supabase/server',()=>({createServiceClient:()=>({from:m.from,rpc:m.rpc})}))
vi.mock('../tenant-api-auth',async original=>({...await original<typeof import('../tenant-api-auth')>(),requireTenantAccess:m.access}))
const request=(body:object)=>new NextRequest('https://app.test/api/inventory/product-stock',{method:'POST',body:JSON.stringify(body)})
const valid={tenantId:tenant,menuItemId:product,quantity:24,requestId}
beforeEach(()=>{
  vi.clearAllMocks();m.calls=[];m.access.mockResolvedValue({type:'owner',userId:'owner'});m.result={data:{updated:{id:product}},error:null}
  m.rpc.mockImplementation(()=>{const q:any={retry:()=>q,abortSignal:()=>q,then:(resolve:any)=>Promise.resolve(m.result).then(resolve)};return q})
  m.from.mockImplementation(table=>{
    const q:any={select:()=>q,eq:(...args:any[])=>{m.calls.push([table,'eq',...args]);return q},order:()=>q,
      range:(...args:any[])=>{m.calls.push([table,'range',...args]);return q},retry:()=>q,abortSignal:()=>q,
      then:(resolve:any)=>Promise.resolve({data:[{id:product,name:'Bebida',ingredients:[{count:0}]}],error:null}).then(resolve)};return q
  })
})
describe('simple stock entry API',()=>{
  it('checks tenant admin permissions before reading the catalog or writing',async()=>{
    m.access.mockRejectedValue(new TenantAuthError('Forbidden',403))
    expect((await GET(new NextRequest('https://app.test/api?tenantId='+tenant))).status).toBe(403)
    expect((await POST(request(valid))).status).toBe(403)
    expect(m.from).not.toHaveBeenCalled();expect(m.rpc).not.toHaveBeenCalled()
  })
  it('adds and enables stock in one RPC using the verified operator, ignoring client stock totals',async()=>{
    expect((await POST(request({...valid,currentStock:999,createdBy:'fake'}))).status).toBe(200)
    expect(m.rpc).toHaveBeenCalledExactlyOnceWith('receive_product_stock',{
      p_tenant_id:tenant,p_menu_item_id:product,p_quantity:24,p_request_id:requestId,p_created_by:'owner',
    })
  })
  it.each([-1,0,0.5,'no',1000000000])('rejects invalid units %s without writing',async quantity=>{
    expect((await POST(request({...valid,quantity}))).status).toBe(400);expect(m.rpc).not.toHaveBeenCalled()
  })
  it('requires a valid stable request reference',async()=>{
    expect((await POST(request({...valid,requestId:null}))).status).toBe(400);expect(m.rpc).not.toHaveBeenCalled()
  })
  it('reports advanced configurations and ambiguous writes without automatic retries',async()=>{
    m.result={data:null,error:{code:'23505',message:'ADVANCED_STOCK_CONFIG'}}
    expect((await POST(request(valid))).status).toBe(409)
    m.result={data:null,error:{code:'57014',message:'timeout'}}
    expect((await POST(request(valid))).status).toBe(503)
    expect(m.rpc).toHaveBeenCalledTimes(2)
  })
  it('reads a bounded, tenant-filtered catalog with recipe counts and no public cache',async()=>{
    const response=await GET(new NextRequest('https://app.test/api?tenantId='+tenant))
    expect(response.status).toBe(200);expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(m.calls).toContainEqual(['menu_items','eq','tenant_id',tenant])
    expect(m.calls).toContainEqual(['menu_items','eq','ingredients.tenant_id',tenant])
    expect(m.calls).toContainEqual(['menu_items','range',0,499])
    expect((await response.json()).products[0]).toEqual({id:product,name:'Bebida',recipe_count:0})
  })
})
