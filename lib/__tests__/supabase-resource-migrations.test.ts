import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'

const tenant = '11111111-1111-4111-8111-111111111111', other = '22222222-2222-4222-8222-222222222222'
const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', stranger = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const tables = ['menu_items','menu_categories','inventory','customers','audit_logs','printer_devices','printer_logs','reservations','product_recipes','stock_movements']
const migrations = [
  '20261216190748_restore_versioned_closing_custom_plans.sql',
  '20261216190755_optimize_catalog_inventory_auth_initplans.sql',
  '20261216191229_remove_verified_duplicate_order_item_indexes.sql',
].map(file => readFileSync(`supabase/migrations/${file}`, 'utf8'))
let db: PGlite

async function visibility(identity: string, role = 'authenticated') {
  await db.exec('begin')
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [identity])
    await db.exec(`set local role ${role}`)
    const result = []
    for (const table of tables) result.push((await db.query(`select id,tenant_id from ${table} order by id`)).rows)
    return result
  } finally { await db.exec('rollback') }
}
async function rows() {
  const result = []
  for (const table of ['orders','cash_closing_items','order_items',...tables]) result.push((await db.query(`select * from ${table} order by id`)).rows)
  return result
}
async function cut(scope: string, paid: boolean | null, limit: number | null, offset: number | null) {
  return (await db.query('select * from get_unclosed_cash_orders_for_closing($1,$2,$3,$4,$5,$6)', [
    scope, '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', paid, limit, offset,
  ])).rows
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    grant usage on schema auth to anon,authenticated;
    create table tenants(id uuid primary key,owner_id uuid);
    insert into tenants values('${tenant}','${owner}'),('${other}','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    alter table tenants enable row level security;
    create policy tenant_owner on tenants for select using(owner_id=(select auth.uid()));
    grant select on tenants to authenticated,anon;
    create table orders(id uuid primary key,tenant_id uuid,order_number text,total numeric,tax numeric,delivery_fee numeric,delivery_type text,
      payment_method text,payment_breakdown jsonb,payment_status text,status text,created_at timestamptz,notes text,updated_at timestamptz);
    create table cash_closing_items(id uuid primary key,tenant_id uuid,order_id uuid,amount numeric);
    create table order_items(id uuid primary key,order_id uuid,tenant_id uuid,created_at timestamptz);
    create index idx_order_items_created on order_items(created_at);
    create index idx_order_items_created_at on order_items(created_at);
    create index idx_order_items_order on order_items(order_id);
    create index idx_order_items_order_id on order_items(order_id);
    create index idx_order_items_tenant on order_items(tenant_id);
    create index idx_order_items_tenant_id on order_items(tenant_id);
    insert into orders(id,tenant_id,order_number,total,tax,delivery_fee,delivery_type,payment_method,payment_status,status,created_at,updated_at)
      select ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,
        case when n=6 then '${other}'::uuid else '${tenant}'::uuid end,n::text,23.45,2.13,0,'takeaway',
        case when n=4 then null else 'cash' end,case when n=3 then 'pending' else 'paid' end,'completed',
        case when n=5 then '2026-12-02T00:00:00Z'::timestamptz else '2026-12-01T12:00:00Z'::timestamptz end,'2026-12-01T13:00:00Z'
      from generate_series(1,6) n;
    insert into cash_closing_items values
      (gen_random_uuid(),'${tenant}','00000000-0000-4000-8000-000000000001',23.45),
      (gen_random_uuid(),'${tenant}','00000000-0000-4000-8000-000000000001',23.45),
      (gen_random_uuid(),'${other}','00000000-0000-4000-8000-000000000002',23.45);
    insert into order_items select gen_random_uuid(),id,tenant_id,created_at from orders;
    grant select on orders,cash_closing_items to service_role;
  `)
  for (const table of tables) {
    await db.exec(`create table ${table}(id int primary key,tenant_id uuid);
      insert into ${table} values(1,'${tenant}'),(2,'${other}');
      alter table ${table} enable row level security;
      grant select,insert,update,delete on ${table} to authenticated,anon;`)
    const predicate = table.startsWith('printer')
      ? `auth.uid() in (select owner_id from tenants where tenants.id=${table}.tenant_id)`
      : 'tenant_id in (select id from tenants where owner_id=auth.uid())'
    await db.exec(`create policy fixture_owner on ${table} for all using(${predicate});`)
    if (table.startsWith('menu_')) await db.exec(`create policy fixture_public on ${table} for select using(true)`)
  }
  const old = readFileSync('supabase/migrations/20261210202617_atomic_pos_cash_closing.sql', 'utf8').split('create table if not exists')[0]
  await db.exec(old)
}, 30_000)
afterAll(async () => { await db?.close() })

describe('resource migrations preserve data and access', () => {
  it('returns identical cut rows, pagination, tenant boundaries and historical duplicates', async () => {
    const cases: [string, boolean | null, number | null, number | null][] = [
      [tenant,false,1000,0],[tenant,true,1000,0],[other,true,1000,0],
      [tenant,false,1,0],[tenant,false,1,1],[tenant,false,0,-1],
      [tenant,false,2000,1000],[tenant,null,null,null],
    ]
    const expected = []
    for (const args of cases) expected.push(await cut(...args))
    expect(expected[0]).toHaveLength(2)
    expect(expected[1]).toHaveLength(1)
    expect(expected[2]).toHaveLength(1)
    const before = await rows()
    const access = [await visibility(owner),await visibility(stranger),await visibility('', 'anon')]
    for (const migration of migrations) await db.exec(migration)
    for (let i=0;i<cases.length;i++) expect(await cut(...cases[i])).toEqual(expected[i])
    expect(await rows()).toEqual(before)
    expect([await visibility(owner),await visibility(stranger),await visibility('', 'anon')]).toEqual(access)
    expect((await db.query("select count(*)::int as n from pg_indexes where tablename='order_items'")).rows[0].n).toBe(4)
    expect((await db.query("select has_function_privilege('authenticated','public.get_unclosed_cash_orders_for_closing(uuid,timestamptz,timestamptz,boolean,integer,integer)','execute') as allowed")).rows[0].allowed).toBe(false)
  })
  it('preserves implicit WITH CHECK and denies moving inventory to another business', async () => {
    await db.exec('begin')
    try {
      await db.query("select set_config('request.jwt.claim.sub',$1,true)", [owner])
      await db.exec('set local role authenticated')
      await expect(db.query('update inventory set tenant_id=$1 where id=1', [other])).rejects.toMatchObject({ code: '42501' })
    } finally { await db.exec('rollback') }
    expect((await db.query('select tenant_id from inventory where id=1')).rows[0].tenant_id).toBe(tenant)
  })
  it('can replay safely and refuses to drop indexes that are no longer duplicates', async () => {
    for (const migration of migrations) await db.exec(migration)
    await db.exec('begin')
    try {
      await db.exec('create index idx_order_items_created_at on order_items(created_at,tenant_id)')
      await expect(db.exec(migrations[2])).rejects.toThrow('Index pair is not equivalent')
    } finally { await db.exec('rollback') }
    expect((await db.query("select count(*)::int as n from pg_indexes where tablename='order_items'")).rows[0].n).toBe(4)
  })
})
