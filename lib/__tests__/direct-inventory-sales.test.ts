import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'

const tenant='11111111-1111-4111-8111-111111111111', other='22222222-2222-4222-8222-222222222222'
const owner='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', inventory='33333333-3333-4333-8333-333333333333'
const product='44444444-4444-4444-8444-444444444444', second='55555555-5555-4555-8555-555555555555'
const foreignProduct='66666666-6666-4666-8666-666666666666', foreignStock='77777777-7777-4777-8777-777777777777'
const migration=readFileSync('supabase/migrations/20261217180310_atomic_direct_inventory_sales.sql','utf8')
const receiptMigration=readFileSync('supabase/migrations/20261217183330_simple_product_stock_receipts.sql','utf8')
let db:PGlite
let sequence=0
const uuid=()=>`99999999-9999-4999-8999-${String(++sequence).padStart(12,'0')}`
const items=(qty:number,id=product)=>[{menu_item_id:id,qty}]
const stock=async()=>Number((await db.query<{current_stock:string}>('select current_stock from inventory where id=$1',[inventory])).rows[0].current_stock)
const movements=async()=>Number((await db.query<{n:number}>('select count(*)::int as n from stock_movements')).rows[0].n)
const link=async(id=product,qty=1,scope=tenant,stockId=inventory)=>db.query('select link_inventory_sale_product($1,$2,$3,$4)',[scope,stockId,id,qty])
async function sale(qty=1,extra:{status?:string;payment?:string;created?:string;products?:object[];scope?:string}={}) {
  const id=uuid()
  await db.query(`insert into orders(id,tenant_id,order_number,items,total,tax,status,payment_status,created_at)
    values($1,$2,$3,$4,23.45,2.13,$5,$6,coalesce($7::timestamptz,clock_timestamp()))`,
    [id,extra.scope || tenant,id,extra.products || items(qty),extra.status || 'completed',extra.payment || 'paid',extra.created || null])
  return id
}
async function isolated(run:()=>Promise<void>) {
  await db.exec('begin')
  try { await run() } finally { await db.exec('rollback') }
}

beforeAll(async()=>{
  db=new PGlite()
  await db.exec(`
    create role anon;create role authenticated;create role service_role bypassrls;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth to authenticated;
    create table tenants(id uuid primary key,owner_id uuid);
    create table menu_items(id uuid primary key,tenant_id uuid,name text);
    create table inventory(id uuid primary key default gen_random_uuid(),tenant_id uuid,product_name text,sku text,unit text,current_stock numeric(12,3),min_stock numeric(12,3),max_stock numeric(12,3),cost_per_unit numeric,supplier text,updated_at timestamptz default now());
    create table product_recipes(id uuid primary key default gen_random_uuid(),tenant_id uuid,menu_item_id uuid,inventory_id uuid,quantity numeric,unit text);
    create table orders(id uuid primary key,tenant_id uuid,order_number text,items jsonb,total numeric,tax numeric,payment_status text,status text,created_at timestamptz default clock_timestamp());
    create table stock_movements(id uuid primary key default gen_random_uuid(),tenant_id uuid,inventory_id uuid,movement_type text,quantity numeric,notes text,reference_id text,created_by text,created_at timestamptz default clock_timestamp());
    create table stock_alerts(id uuid primary key default gen_random_uuid(),tenant_id uuid,inventory_id uuid,alert_type text,is_resolved boolean default false);
    insert into tenants values('${tenant}','${owner}'),('${other}','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    insert into menu_items values('${product}','${tenant}','Bebida'),('${second}','${tenant}','Otra presentación'),('${foreignProduct}','${other}','Otro negocio');
    insert into inventory(id,tenant_id,product_name,unit,current_stock,min_stock) values('${inventory}','${tenant}','Bebida','unidad',12,2),('${foreignStock}','${other}','Ajeno','unidad',100,2);
    alter table orders enable row level security;
    create policy own_orders on orders for all to authenticated using(tenant_id in(select id from tenants where owner_id=(select auth.uid()))) with check(tenant_id in(select id from tenants where owner_id=(select auth.uid())));
    grant select on tenants to authenticated;
    grant select,insert,update,delete on orders to authenticated;
    grant select,insert,update,delete on inventory,menu_items,product_recipes,stock_movements,stock_alerts,orders to service_role;
  `)
  await db.exec(migration)
  await db.exec(receiptMigration)
},30_000)
afterAll(async()=>{await db?.close()})

const receive=async(qty=24,request=uuid(),id=product,scope=tenant)=>{
  await db.exec('savepoint stock_entry')
  try{
    const result=(await db.query<{result:any}>('select receive_product_stock($1,$2,$3,$4,$5) as result',[scope,id,qty,request,'admin'])).rows[0].result
    await db.exec('release savepoint stock_entry');return result
  }catch(error){await db.exec('rollback to savepoint stock_entry;release savepoint stock_entry');throw error}
}
describe('simple product stock entry',()=>{
  it('reuses existing stock, adds units, enables one-unit sales and never backfills old orders',()=>isolated(async()=>{
    await sale(3,{created:'2026-01-01T10:00:00Z'})
    const result=await receive()
    expect(result.updated.id).toBe(inventory);expect(await stock()).toBe(36)
    expect(result.updated.sale_links[0].units_per_sale).toBe(1)
    expect((await db.query('select count(*)::int as n from inventory')).rows[0].n).toBe(2)
    await sale(2);expect(await stock()).toBe(34)
  }))
  it('replays the entry once even after sales and a later unlink, without re-enabling control',()=>isolated(async()=>{
    const request=uuid();await receive(24,request);await sale(2)
    await db.query('select unlink_inventory_sale_product($1,$2,$3)',[tenant,inventory,product])
    const replay=await receive(24,request)
    expect(replay.replayed).toBe(true);expect(replay.updated.sale_links).toEqual([])
    expect(await stock()).toBe(34);expect(await movements()).toBe(2)
    await expect(receive(23,request)).rejects.toThrow('REQUEST_REUSED')
    await expect(receive(24,request,second)).rejects.toThrow('REQUEST_REUSED')
  }))
  it('creates only the stock row of an existing product, never another menu product',()=>isolated(async()=>{
    const result=await receive(6,uuid(),second)
    expect(result.updated.product_name).toBe('Otra presentación');expect(Number(result.updated.current_stock)).toBe(6)
    expect(result.updated.unit).toBe('unidad')
    expect((await db.query('select count(*)::int as n from menu_items')).rows[0].n).toBe(3)
    expect(await stock()).toBe(12)
  }))
  it('prepares an untouched placeholder but refuses to guess the unit of established stock',()=>isolated(async()=>{
    await db.query('update inventory set unit=null,current_stock=0 where id=$1',[inventory])
    const result=await receive(5)
    expect(result.updated.unit).toBe('unidad');expect(await stock()).toBe(5)
    await db.query('select unlink_inventory_sale_product($1,$2,$3)',[tenant,inventory,product])
    await db.query('update inventory set unit=null where id=$1',[inventory])
    await expect(receive()).rejects.toThrow('ADVANCED_STOCK_CONFIG')
    expect(await stock()).toBe(5)
  }))
  it('preserves ingredient recipes, special conversions and duplicate inventory rows',()=>isolated(async()=>{
    await link(product,2)
    await expect(receive()).rejects.toThrow('ADVANCED_STOCK_CONFIG')
    await db.query('select unlink_inventory_sale_product($1,$2,$3)',[tenant,inventory,product])
    await db.query('insert into product_recipes(tenant_id,menu_item_id,inventory_id,quantity) values($1,$2,$3,1)',[tenant,product,inventory])
    await expect(receive()).rejects.toThrow('PRODUCT_HAS_RECIPE')
    await db.query('delete from product_recipes where tenant_id=$1',[tenant])
    await db.query('insert into inventory(tenant_id,product_name,unit,current_stock) values($1,$2,$3,0)',[tenant,'Bebida','unidad'])
    await expect(receive()).rejects.toThrow('AMBIGUOUS_STOCK')
    expect(await stock()).toBe(12);expect(await movements()).toBe(0)
  }))
  it('rolls back the new link, entry and journal together if the quantity exceeds capacity',()=>isolated(async()=>{
    const request=uuid()
    await expect(receive(999999999,request)).rejects.toThrow('INVALID_QUANTITY')
    expect(await stock()).toBe(12);expect(await movements()).toBe(0)
    expect((await db.query('select count(*)::int as n from inventory_sale_links')).rows[0].n).toBe(0)
    expect((await db.query('select count(*)::int as n from inventory_product_receipts')).rows[0].n).toBe(0)
  }))
  it('rejects fractional or invalid units and products from another restaurant',()=>isolated(async()=>{
    for(const quantity of [-1,0,1.5,NaN])await expect(receive(quantity)).rejects.toThrow('INVALID_QUANTITY')
    await expect(receive(3,uuid(),foreignProduct)).rejects.toThrow('PRODUCT_NOT_FOUND')
    expect(await stock()).toBe(12);expect(await movements()).toBe(0)
    expect((await db.query('select current_stock from inventory where id=$1',[foreignStock])).rows[0].current_stock).toBe('100.000')
  }))
  it('does not allow public clients to call the transaction or read its request journal',async()=>{
    const permissions=(await db.query(`select relrowsecurity,
      has_table_privilege('authenticated','public.inventory_product_receipts','select') as can_read,
      has_function_privilege('anon','public.receive_product_stock(uuid,uuid,numeric,uuid,text)','execute') as can_execute,
      has_function_privilege('service_role','public.receive_product_stock(uuid,uuid,numeric,uuid,text)','execute') as service_execute
      from pg_class where oid='public.inventory_product_receipts'::regclass`)).rows[0]
    expect(permissions).toEqual({relrowsecurity:true,can_read:false,can_execute:false,service_execute:true})
  })
})

describe('transactional direct stock for paid orders',()=>{
  it('deducts immediately paid POS sales once and preserves every financial field',()=>isolated(async()=>{
    await link()
    const id=await sale(2)
    expect(await stock()).toBe(10);expect(await movements()).toBe(1)
    await db.query('update orders set payment_status=$1,status=$2,items=$3,total=23.45 where id=$4',['paid','completed',items(2),id])
    expect(await stock()).toBe(10);expect(await movements()).toBe(1)
    expect((await db.query('select total,tax from orders where id=$1',[id])).rows[0]).toEqual({total:'23.45',tax:'2.13'})
  }))
  it('waits for payment of a table, then adjusts only quantity differences and restores cancellations once',()=>isolated(async()=>{
    await link();const id=await sale(2,{payment:'pending'})
    expect(await stock()).toBe(12)
    await db.query("update orders set payment_status='paid' where id=$1",[id]);expect(await stock()).toBe(10)
    await db.query('update orders set items=$1 where id=$2',[items(5),id]);expect(await stock()).toBe(7)
    await db.query('update orders set items=$1 where id=$2',[items(1),id]);expect(await stock()).toBe(11)
    await db.query("update orders set status='cancelled' where id=$1",[id]);expect(await stock()).toBe(12)
    const count=await movements()
    await db.query("update orders set status='cancelled' where id=$1",[id]);expect(await movements()).toBe(count)
    await db.query("update orders set status='completed' where id=$1",[id]);expect(await stock()).toBe(11)
    await db.query('delete from orders where id=$1',[id]);expect(await stock()).toBe(12)
  }))
  it('aggregates repeated lines and shared inventory without losing a sale between concurrent submissions',()=>isolated(async()=>{
    await link();await link(second,2)
    const id=await sale(1,{products:[...items(2),...items(1),...items(2,second)]})
    expect(await stock()).toBe(5)
    await db.query('update orders set items=$1 where id=$2',[[...items(1),...items(3,second)],id])
    expect(await stock()).toBe(5);expect(await movements()).toBe(1)
    await Promise.all([sale(1),sale(1)])
    expect(await stock()).toBe(3)
  }))
  it('keeps new real payments recordable with visible negative stock instead of inventing zero',()=>isolated(async()=>{
    await link();await sale(14)
    expect(await stock()).toBe(-2)
    expect((await db.query('select alert_type from stock_alerts where is_resolved=false')).rows[0].alert_type).toBe('out_of_stock')
    await db.query('select record_inventory_movement($1,$2,$3,$4,$5)',[tenant,inventory,'purchase',1,uuid()])
    expect(await stock()).toBe(-1)
  }))
  it('does not backfill old paid sales or subtract an offline sale older than a later physical recount',()=>isolated(async()=>{
    await link()
    await sale(4,{created:'2020-01-01T00:00:00Z'});expect(await stock()).toBe(12)
    await db.query("update inventory_sale_links set starts_at=clock_timestamp()-interval '2 hours' where tenant_id=$1",[tenant])
    const reference=uuid()
    const before=(await db.query("select (clock_timestamp()-interval '1 minute')::text as stamp")).rows[0].stamp
    await db.query('select record_inventory_movement($1,$2,$3,$4,$5,$6)',[tenant,inventory,'adjustment',12,reference,12])
    const counted=(await db.query('select last_counted_at from inventory where id=$1',[inventory])).rows[0].last_counted_at
    expect(counted).toBeTruthy()
    await sale(3,{created:typeof before==='string'?before:new Date(before as string).toISOString()})
    expect(await stock()).toBe(12)
    await db.query('select record_inventory_movement($1,$2,$3,$4,$5,$6)',[tenant,inventory,'adjustment',12,reference,12])
    expect((await db.query('select last_counted_at from inventory where id=$1',[inventory])).rows[0].last_counted_at).toEqual(counted)
    await sale(1);expect(await stock()).toBe(11)
  }))
  it('returns the original units even after unlinking and relinking the product',()=>isolated(async()=>{
    await link();const id=await sale(2)
    await db.query('select unlink_inventory_sale_product($1,$2,$3)',[tenant,inventory,product])
    await link(product,3)
    await db.query("update orders set status='cancelled' where id=$1",[id]);expect(await stock()).toBe(12)
    await sale(1);expect(await stock()).toBe(9)
  }))
  it('uses the historical conversion for delayed offline receipts after a link change or deactivation',()=>isolated(async()=>{
    await link()
    await db.query("update inventory_sale_links set starts_at=clock_timestamp()-interval '2 hours' where tenant_id=$1",[tenant])
    const stamp=(await db.query("select (clock_timestamp()-interval '1 hour')::text as stamp")).rows[0].stamp as string
    await link(product,3)
    await sale(2,{created:stamp})
    expect(await stock()).toBe(10)
    await db.query("update inventory_sale_links set starts_at=clock_timestamp()-interval '20 minutes' where tenant_id=$1 and ends_at is null",[tenant])
    await db.query('update inventory_sale_links set ends_at=(select starts_at from inventory_sale_links where tenant_id=$1 and ends_at is null) where tenant_id=$1 and ends_at is not null',[tenant])
    const later=(await db.query("select (clock_timestamp()-interval '10 minutes')::text as stamp")).rows[0].stamp as string
    await db.query('select unlink_inventory_sale_product($1,$2,$3)',[tenant,inventory,product])
    await sale(1,{created:later});expect(await stock()).toBe(7)
    await sale(5);expect(await stock()).toBe(7)
  }))
  it('rolls back the receipt and every stock effect if recording the movement fails',async()=>{
    await db.exec("create function fail_movement() returns trigger language plpgsql as $$begin raise exception 'fixture failure';end$$;create trigger fail_movement before insert on stock_movements for each row execute function fail_movement()")
    try {
      await link()
      const count=Number((await db.query('select count(*)::int as n from orders')).rows[0].n)
      await expect(sale(1)).rejects.toThrow('fixture failure')
      expect(await stock()).toBe(12);expect(await movements()).toBe(0)
      expect((await db.query('select count(*)::int as n from orders')).rows[0].n).toBe(count)
      expect((await db.query('select count(*)::int as n from order_inventory_lines')).rows[0].n).toBe(0)
    } finally {await db.exec('drop trigger fail_movement on stock_movements;drop function fail_movement()');await db.query('delete from inventory_sale_links where tenant_id=$1',[tenant])}
  })
  it('does not permit a recipe and direct link on the same product, or links to a foreign tenant',()=>isolated(async()=>{
    await link()
    await db.exec('savepoint invalid')
    await expect(link(product,1,tenant,foreignStock)).rejects.toThrow('INVALID_STOCK_LINK')
    await db.exec('rollback to invalid')
    await expect(link(foreignProduct)).rejects.toThrow('INVALID_STOCK_LINK')
    await db.exec('rollback to invalid')
    await expect(db.query('insert into product_recipes(tenant_id,menu_item_id,inventory_id,quantity) values($1,$2,$3,1)',[tenant,product,inventory])).rejects.toThrow('PRODUCT_HAS_DIRECT_STOCK_LINK')
    await db.exec('rollback to invalid')
    await db.query('insert into product_recipes(tenant_id,menu_item_id,inventory_id,quantity) values($1,$2,$3,1)',[tenant,second,inventory])
    await expect(link(second)).rejects.toThrow('PRODUCT_HAS_RECIPE')
    await db.exec('rollback to invalid')
    const original=(await db.query('select starts_at from inventory_sale_links where tenant_id=$1 and menu_item_id=$2',[tenant,product])).rows[0].starts_at
    await link()
    expect((await db.query('select starts_at from inventory_sale_links where tenant_id=$1 and menu_item_id=$2',[tenant,product])).rows[0].starts_at).toEqual(original)
    await link(product,2)
    expect((await db.query('select units_per_sale from inventory_sale_links where tenant_id=$1 and ends_at is null',[tenant])).rows[0].units_per_sale).toBe('2.000')
  }))
  it('keeps private tracking inaccessible but supports authorized owner writes and tenant isolation',()=>isolated(async()=>{
    await link()
    await sale(2,{scope:other});expect(await stock()).toBe(12)
    await db.query("select set_config('request.jwt.claim.sub',$1,true)",[owner])
    await db.exec('set local role authenticated')
    const id=await sale(1);expect(id).toBeTruthy()
    await db.exec('savepoint denied')
    await expect(db.query('select * from order_inventory_lines')).rejects.toMatchObject({code:'42501'})
    await db.exec('rollback to denied')
    await expect(link()).rejects.toMatchObject({code:'42501'})
    await db.exec('rollback to denied')
    await db.exec('reset role')
    expect(await stock()).toBe(11)
  }))
})
