import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'
import { calculateCurrentCashClosingStats, saveCashClosingWithServiceClient } from '../cash-closing-server'

const tenant = '11111111-1111-4111-8111-111111111111', other = '22222222-2222-4222-8222-222222222222'
const order = '33333333-3333-4333-8333-333333333333', invoice = '44444444-4444-4444-8444-444444444444'
const request = '55555555-5555-4555-8555-555555555555', stamp = '2026-12-10T18:00:00Z'
let db: PGlite
const intent = { mode: 'current', actualCashCount: 7, notes: '' }
const closing = { tenant_id: tenant, staff_name: 'Fixture', cash_sales: 10, card_sales: 0, other_sales: 0, total_sales: 10,
  total_tax: 1, total_discount: 0, expected_total: 7, actual_cash_count: 7, difference: 0, is_balanced: true,
  transaction_count: 1, orders_completed: 1, orders_cancelled: 0, notes: '', total_delivery_fees: 0, delivery_order_count: 0,
  period_start: '2026-12-10T05:00:00Z', period_end: '2026-12-11T05:00:00Z' }
const stats = { totalSales: 10, billPaymentsTotal: 3, closingOrders: [{ id: order, total: 10, payment_method: 'cash', updated_at: stamp }],
  billPayments: [{ id: invoice, amount: 3, updated_at: stamp }] }
async function save(id = request, data = stats, header = closing, scope = tenant) {
  const result = await db.query<{ result: any }>('select public.save_pos_cash_closing_atomic($1,$2,$3,$4,$5) as result', [scope, id, intent, header, data])
  return result.rows[0].result
}
const count = async (table: string) => Number((await db.query<{ n: number }>(`select count(*) as n from public.${table}`)).rows[0].n)

const fixtureSQL = `
    create role anon; create role authenticated; create role service_role bypassrls;
    create table public.tenants(id uuid primary key);
    create table public.orders(id uuid primary key,tenant_id uuid not null references tenants(id),order_number text,total numeric,payment_status text,status text,payment_method text,updated_at timestamptz,created_at timestamptz default now(),tax numeric default 1,delivery_fee numeric default 0,delivery_type text default 'takeaway',payment_breakdown jsonb,notes text);
    create table public.cash_closings(id uuid primary key default gen_random_uuid(),tenant_id uuid not null references tenants(id),staff_id uuid,staff_name text not null,
      cash_sales numeric,card_sales numeric,other_sales numeric,total_sales numeric,total_tax numeric,total_discount numeric,expected_total numeric,actual_cash_count numeric,
      difference numeric,is_balanced boolean,transaction_count int,orders_completed int,orders_cancelled int,notes text,total_delivery_fees numeric,delivery_order_count int,
      period_start timestamptz,period_end timestamptz,closed_at timestamptz default now(),created_at timestamptz default now(),updated_at timestamptz default now());
    create table public.cash_closing_items(id uuid primary key default gen_random_uuid(),tenant_id uuid references tenants(id),cash_closing_id uuid references cash_closings(id),order_id uuid references orders(id),order_number text,amount numeric,payment_method text,created_at timestamptz);
    create table public.cash_bill_payments(id uuid primary key,tenant_id uuid references tenants(id),cash_closing_id uuid references cash_closings(id),amount numeric check(amount>0),status text,payment_method text,updated_at timestamptz);
    insert into tenants values('${tenant}'),('${other}');
    insert into orders(id,tenant_id,total,payment_status,status,payment_method,updated_at) values('${order}','${tenant}',10,'paid','completed','cash','${stamp}');
    insert into cash_bill_payments values('${invoice}','${tenant}',null,3,'active','cash','${stamp}');
    create table public.pos_carts(id uuid primary key default gen_random_uuid(),tenant_id uuid,cart_session_id text,items jsonb,discount numeric,discount_code text,subtotal numeric,total numeric,payment_method text,pos_mode text,
      selected_staff_id uuid,selected_staff_name text,selected_table_id uuid,selected_table_number int,cart_context jsonb,abandoned_at timestamptz,updated_at timestamptz default now());
    create function public.update_pos_carts_updated_at() returns trigger language plpgsql as $$begin new.updated_at=clock_timestamp(); return new; end$$;
    create trigger update_pos_carts_updated_at before update on public.pos_carts for each row execute function public.update_pos_carts_updated_at();
  `

beforeAll(async () => {
  db = new PGlite()
  await db.exec(fixtureSQL)
  await db.exec(readFileSync('supabase/migrations/20261210202617_atomic_pos_cash_closing.sql', 'utf8'))
  await db.exec(readFileSync('supabase/migrations/20261210202630_skip_unchanged_pos_cart_writes.sql', 'utf8'))
  await db.exec(readFileSync('supabase/migrations/20261216190748_restore_versioned_closing_custom_plans.sql', 'utf8'))
  await db.exec('grant select,insert,update on tenants,orders,cash_closings,cash_closing_items,cash_bill_payments,pos_carts to service_role')
}, 30_000)
afterAll(async () => { await db?.close() })

describe('isolated PostgreSQL closing transaction', () => {
  it('keeps existing duplicate historical links unchanged when the migration is applied', async () => {
    const historical = new PGlite()
    try {
      await historical.exec(fixtureSQL)
      const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
      await historical.exec(`insert into cash_closings(id,tenant_id,staff_name) values('${a}','${tenant}','Historical'),('${b}','${tenant}','Historical');
        insert into cash_closing_items(tenant_id,cash_closing_id,order_id,amount) values('${tenant}','${a}','${order}',10),('${tenant}','${b}','${order}',10);`)
      const before = (await historical.query('select id,tenant_id,cash_closing_id,order_id,amount from cash_closing_items order by id')).rows
      await historical.exec(readFileSync('supabase/migrations/20261210202617_atomic_pos_cash_closing.sql', 'utf8'))
      expect((await historical.query('select id,tenant_id,cash_closing_id,order_id,amount from cash_closing_items order by id')).rows).toEqual(before)
      expect((await historical.query('select pos_guarded from cash_closing_items')).rows.every(row => row.pos_guarded === null)).toBe(true)
      await expect(historical.query('insert into cash_closing_items(tenant_id,cash_closing_id,order_id,amount) values($1,$2,$3,10)', [tenant,a,order])).rejects.toMatchObject({ code: '23505' })
    } finally { await historical.close() }
  }, 30_000)
  it('rolls back the header, links and invoice when a later write fails', async () => {
    await db.exec(`create function fail_invoice() returns trigger language plpgsql as $$begin raise exception 'fixture failure'; end$$;
      create trigger fail_invoice before update on cash_bill_payments for each row execute function fail_invoice();`)
    try { await expect(save()).rejects.toMatchObject({ message: 'fixture failure' }) }
    finally { await db.exec('drop trigger fail_invoice on cash_bill_payments; drop function fail_invoice();') }
    expect(await count('cash_closings')).toBe(0)
    expect(await count('cash_closing_items')).toBe(0)
    expect(await count('pos_cash_closing_requests')).toBe(0)
    expect((await db.query('select cash_closing_id from cash_bill_payments')).rows[0]).toEqual({ cash_closing_id: null })
  })

  it('rejects another tenant and a changed snapshot without any partial records', async () => {
    await expect(save(request, stats, { ...closing, tenant_id: other }, other)).rejects.toMatchObject({ code: '23505' })
    await expect(save(request, { ...stats, closingOrders: [{ ...stats.closingOrders[0], total: 99 }] })).rejects.toMatchObject({ code: '23505' })
    expect(await count('cash_closings')).toBe(0)
  })

  it('integrates the actual server calculation and RPC payload with PostgreSQL', async () => {
    await db.exec('begin')
    try {
      await db.query('update orders set delivery_fee=2,delivery_type=$1 where id=$2', ['delivery',order])
      const client = createClient('https://fixture.supabase.co', 'fixture', { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: async (input, init) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/restaurant_settings')) return Response.json({ timezone: 'UTC', country: 'ES' })
        if (url.pathname.endsWith('/cash_closings')) return Response.json(null)
        if (url.pathname.endsWith('/cash_bill_payments')) return Response.json((await db.query('select * from cash_bill_payments')).rows)
        const args = JSON.parse(String(init?.body))
        if (url.pathname.endsWith('/get_unclosed_cash_orders_for_closing')) {
          return Response.json((await db.query('select * from get_unclosed_cash_orders_for_closing($1,$2,$3,$4,$5,$6)',
            [args.p_tenant_id,args.p_start,args.p_end,args.p_paid_only,args.p_limit,args.p_offset])).rows)
        }
        expect(url.pathname).toBe('/rest/v1/rpc/save_pos_cash_closing_atomic')
        return Response.json((await db.query<{ result: unknown }>('select save_pos_cash_closing_atomic($1,$2,$3,$4,$5) as result',
          [args.p_tenant_id,args.p_request_id,args.p_intent,args.p_closing,args.p_stats])).rows[0].result)
      } } })
      const snapshot = await calculateCurrentCashClosingStats(client, tenant)
      const saved = await saveCashClosingWithServiceClient(client, tenant, null, 'Fixture', { ...snapshot, actualCashCount: 7, notes: '' }, request, intent)
      expect(saved.closing).toMatchObject({ cash_sales: 10, card_sales: 0, expected_total: 7, actual_cash_count: 7, total_tax: 1, total_delivery_fees: 2, delivery_order_count: 1 })
      expect(saved.stats.closingOrders[0].updated_at).toBeTruthy()
      expect(await count('cash_closing_items')).toBe(1)
    } finally { await db.exec('rollback') }
    expect(await count('cash_closings')).toBe(0)
  })

  it('commits once, preserves all amounts and returns the same confirmation on retry', async () => {
    await db.exec('set role service_role')
    let first: any, replay: any
    try { [first,replay] = await Promise.all([save(),save()]) } finally { await db.exec('reset role') }
    expect(replay).toEqual(first)
    expect(first.closing).toMatchObject({ total_sales: 10, actual_cash_count: 7, expected_total: 7, total_tax: 1 })
    expect(await count('cash_closings')).toBe(1)
    expect(await count('cash_closing_items')).toBe(1)
    expect((await db.query('select cash_closing_id from cash_bill_payments')).rows[0]).toEqual({ cash_closing_id: first.closing.id })
    expect((await db.query('select total from orders')).rows[0]).toEqual({ total: '10' })
    const changedIntent = (await db.query<{ result: any }>('select save_pos_cash_closing_atomic($1,$2,$3,$4,$5) as result',
      [tenant, request, { ...intent, actualCashCount: 99 }, closing, stats])).rows[0].result
    expect(changedIntent.replayed).toBe(true)
    expect(changedIntent.closing.actual_cash_count).toBe(7)
    await expect(save('66666666-6666-4666-8666-666666666666')).rejects.toMatchObject({ code: '23505' })
    expect(await count('cash_closings')).toBe(1)
  })

  it('restricts replay records and the RPC to the service role; RLS remains enabled', async () => {
    const { rows } = await db.query<{ allowed: boolean }>(`select has_function_privilege('anon','public.save_pos_cash_closing_atomic(uuid,uuid,jsonb,jsonb,jsonb)','execute') as allowed
      union all select has_table_privilege('authenticated','public.pos_cash_closing_requests','select')`)
    expect(rows.every(row => row.allowed === false)).toBe(true)
    expect((await db.query(`select relrowsecurity from pg_class where oid='public.pos_cash_closing_requests'::regclass`)).rows[0]).toEqual({ relrowsecurity: true })
  })

  it('preserves zero-sales closings without inventing orders or invoice entries', async () => {
    const empty = { ...stats, totalSales: 0, billPaymentsTotal: 0, closingOrders: [], billPayments: [] }
    const response = await save('99999999-9999-4999-8999-999999999999', empty, { ...closing, total_sales: 0, cash_sales: 0, total_tax: 0, expected_total: 0, difference: -7, is_balanced: false, transaction_count: 0, orders_completed: 0 })
    expect(response.stats.closingOrders).toEqual([])
    expect(await count('cash_closing_items')).toBe(1)
  })
})

describe('cart no-op writes in isolated PostgreSQL', () => {
  it('acknowledges identical state without updating timestamps and preserves abandoned carts', async () => {
    const payload = { items: [{ name: 'Fixture', price: 2, quantity: 1 }], discount: 0, subtotal: 2, total: 2, payment_method: 'cash', pos_mode: 'simple', cart_context: { version: 1 } }
    const mutate = (mode: string, id: string | null, cart = payload) => db.query<{ id: string }>('select * from mutate_pos_cart($1,$2,$3,$4,$5)', [tenant, 'session-fixture', mode, id, cart])
    const id = (await mutate('create', null)).rows[0].id
    const before = (await db.query('select updated_at from pos_carts where id=$1', [id])).rows[0]
    for (let i = 0; i < 30; i++) expect((await mutate('update', id)).rows[0].id).toBe(id)
    expect((await db.query('select updated_at from pos_carts where id=$1', [id])).rows[0]).toEqual(before)
    await mutate('update', id, { ...payload, total: 3 })
    expect((await db.query('select total from pos_carts where id=$1', [id])).rows[0]).toEqual({ total: '3' })
    await mutate('clear', null)
    expect((await mutate('update', id)).rows).toHaveLength(0)
    expect(await count('pos_carts')).toBe(1)
  })
})
