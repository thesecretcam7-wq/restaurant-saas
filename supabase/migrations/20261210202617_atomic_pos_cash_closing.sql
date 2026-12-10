-- Additive only. Existing closings, links, orders and payments are untouched.
set local lock_timeout = '3s';

-- Versioned read contract: old clients keep their existing RPC and column list.
create or replace function public.get_unclosed_cash_orders_for_closing(
  p_tenant_id uuid,p_start timestamptz,p_end timestamptz,
  p_paid_only boolean default false,p_limit integer default 1000,p_offset integer default 0
) returns table(id uuid,order_number text,total numeric,tax numeric,delivery_fee numeric,delivery_type text,
  payment_method text,payment_breakdown jsonb,payment_status text,status text,created_at timestamptz,notes text,updated_at timestamptz)
language sql stable security invoker set search_path=pg_catalog as $read$
  select o.id,o.order_number::text,o.total,o.tax,o.delivery_fee,o.delivery_type::text,o.payment_method::text,o.payment_breakdown,
    o.payment_status::text,o.status::text,o.created_at,o.notes,o.updated_at
  from public.orders o where o.tenant_id=p_tenant_id and o.created_at>=p_start and o.created_at<p_end
    and o.payment_method is not null and (not p_paid_only or o.payment_status='paid')
    and not exists(select 1 from public.cash_closing_items c where c.tenant_id=p_tenant_id and c.order_id=o.id)
  order by o.created_at,o.id limit least(1000,greatest(1,p_limit)) offset greatest(0,p_offset);
$read$;
revoke all on function public.get_unclosed_cash_orders_for_closing(uuid,timestamptz,timestamptz,boolean,integer,integer) from public,anon,authenticated;
grant execute on function public.get_unclosed_cash_orders_for_closing(uuid,timestamptz,timestamptz,boolean,integer,integer) to service_role;

create table if not exists public.pos_cash_closing_requests (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  request_id uuid not null,
  closing_id uuid not null references public.cash_closings(id) on delete cascade,
  intent jsonb not null,
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, request_id)
);
create index if not exists pos_cash_closing_requests_closing_idx
  on public.pos_cash_closing_requests(closing_id);
alter table public.pos_cash_closing_requests enable row level security;
revoke all on public.pos_cash_closing_requests from public, anon, authenticated;
grant select, insert on public.pos_cash_closing_requests to service_role;

-- Historical rows remain NULL, including the known July duplicates. The guard
-- marks only future inserts, so uniqueness can be enforced without deleting data.
alter table public.cash_closing_items add column if not exists pos_guarded boolean;
create unique index if not exists cash_closing_items_guarded_sale_uidx
  on public.cash_closing_items(tenant_id,order_id) where pos_guarded is true and order_id is not null;

create or replace function public.save_pos_cash_closing_atomic(
  p_tenant_id uuid, p_request_id uuid, p_intent jsonb, p_closing jsonb, p_stats jsonb
) returns jsonb language plpgsql security invoker
set search_path = pg_catalog set lock_timeout = '3s' as $closing$
declare
  replay public.pos_cash_closing_requests;
  saved public.cash_closings;
  order_ids uuid[];
  bill_ids uuid[];
  result jsonb;
begin
  if p_tenant_id is null or p_request_id is null or jsonb_typeof(p_intent) is distinct from 'object' then
    raise exception 'Invalid closing request' using errcode = '22023';
  end if;
  -- Shared by the future-insert guard below; serializes closings per business.
  perform pg_advisory_xact_lock(hashtextextended('pos-closing:' || p_tenant_id::text, 0));
  select * into replay from public.pos_cash_closing_requests
    where tenant_id = p_tenant_id and request_id = p_request_id;
  if found then
    if replay.intent is distinct from p_intent then
      return replay.response || jsonb_build_object('replayed',true);
    end if;
    return replay.response;
  end if;
  if jsonb_typeof(p_closing) is distinct from 'object' or jsonb_typeof(p_stats) is distinct from 'object'
    or (p_closing->>'tenant_id')::uuid is distinct from p_tenant_id
    or jsonb_typeof(p_stats->'closingOrders') is distinct from 'array'
    or jsonb_typeof(p_stats->'billPayments') is distinct from 'array' then
    raise exception 'Invalid closing snapshot' using errcode = '22023';
  end if;
  select coalesce(array_agg((v->>'id')::uuid), '{}'::uuid[]) into order_ids
    from jsonb_array_elements(p_stats->'closingOrders') v;
  select coalesce(array_agg((v->>'id')::uuid), '{}'::uuid[]) into bill_ids
    from jsonb_array_elements(p_stats->'billPayments') v;
  if cardinality(order_ids) <> (select count(distinct v) from unnest(order_ids) v)
    or cardinality(bill_ids) <> (select count(distinct v) from unnest(bill_ids) v) then
    raise exception 'Repeated closing entries' using errcode = '22023';
  end if;
  -- Lock in stable order. No rows from another tenant are read or modified.
  perform o.id from public.orders o where o.tenant_id = p_tenant_id and o.id = any(order_ids) order by o.id for update;
  perform b.id from public.cash_bill_payments b where b.tenant_id = p_tenant_id and b.id = any(bill_ids) order by b.id for update;
  if exists (
    select 1 from jsonb_to_recordset(p_stats->'closingOrders') as snapshot(id uuid,total numeric,payment_method text,updated_at timestamptz)
    left join public.orders o on o.id=snapshot.id and o.tenant_id=p_tenant_id
    where o.id is null or lower(btrim(coalesce(o.payment_status,''))) <> 'paid'
      or lower(btrim(coalesce(o.status,''))) = any(array['cancelled','canceled','voided','deleted','anulado','cancelado'])
      or round(o.total::numeric,2) is distinct from round(snapshot.total,2)
      or o.payment_method is distinct from snapshot.payment_method
      or o.updated_at is distinct from snapshot.updated_at
  ) then raise exception 'Closing sale changed; reload the cut' using errcode='23505'; end if;
  if exists(select 1 from public.cash_closing_items where tenant_id=p_tenant_id and order_id=any(order_ids)) then
    raise exception 'Sale is already linked to a closing' using errcode='23505';
  end if;
  if exists (
    select 1 from jsonb_to_recordset(p_stats->'billPayments') as snapshot(id uuid,amount numeric,updated_at timestamptz)
    left join public.cash_bill_payments b on b.id=snapshot.id and b.tenant_id=p_tenant_id
    where b.id is null or b.status <> 'active' or b.payment_method <> 'cash' or b.cash_closing_id is not null
      or b.amount is distinct from snapshot.amount or b.updated_at is distinct from snapshot.updated_at
  ) then raise exception 'Closing invoice changed; reload the cut' using errcode='23505'; end if;
  if round((p_closing->>'total_sales')::numeric, 2) is distinct from
      (select round(coalesce(sum(total),0)::numeric,2) from public.orders where tenant_id=p_tenant_id and id=any(order_ids))
    or round((p_stats->>'billPaymentsTotal')::numeric,2) is distinct from
      (select round(coalesce(sum(amount),0),2) from public.cash_bill_payments where tenant_id=p_tenant_id and id=any(bill_ids)) then
    raise exception 'Closing totals changed; reload the cut' using errcode = '23505';
  end if;
  -- Explicit field list prevents the JSON payload from setting IDs or extra columns.
  insert into public.cash_closings(tenant_id,staff_id,staff_name,cash_sales,card_sales,other_sales,total_sales,total_tax,total_discount,
    expected_total,actual_cash_count,difference,is_balanced,transaction_count,orders_completed,orders_cancelled,notes,
    total_delivery_fees,delivery_order_count,period_start,period_end)
  select p_tenant_id,c.staff_id,c.staff_name,c.cash_sales,c.card_sales,c.other_sales,c.total_sales,c.total_tax,c.total_discount,
    c.expected_total,c.actual_cash_count,c.difference,c.is_balanced,c.transaction_count,c.orders_completed,c.orders_cancelled,c.notes,
    c.total_delivery_fees,c.delivery_order_count,c.period_start,c.period_end
  from jsonb_populate_record(null::public.cash_closings,p_closing) c returning * into saved;

  insert into public.cash_closing_items(cash_closing_id,tenant_id,order_id,order_number,amount,payment_method,created_at)
  select saved.id,p_tenant_id,o.id,o.order_number,o.total,o.payment_method,o.created_at
    from public.orders o where o.tenant_id=p_tenant_id and o.id=any(order_ids);
  update public.cash_bill_payments set cash_closing_id=saved.id,updated_at=clock_timestamp()
    where tenant_id=p_tenant_id and id=any(bill_ids);
  result := jsonb_build_object('closing',to_jsonb(saved),'stats',p_stats,'mode',p_intent->>'mode');
  insert into public.pos_cash_closing_requests(tenant_id,request_id,closing_id,intent,response)
    values(p_tenant_id,p_request_id,saved.id,p_intent,result);
  return result;
end;
$closing$;
revoke all on function public.save_pos_cash_closing_atomic(uuid,uuid,jsonb,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.save_pos_cash_closing_atomic(uuid,uuid,jsonb,jsonb,jsonb) to service_role;

-- Protect future inserts from old clients too. No validation/rewrite of history.
create or replace function public.guard_pos_closing_sale_link() returns trigger
language plpgsql security invoker set search_path=pg_catalog set lock_timeout='3s' as $guard$
begin
  new.pos_guarded := true;
  if new.order_id is null then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('pos-closing:' || new.tenant_id::text,0));
  if not exists(select 1 from public.orders where id=new.order_id and tenant_id=new.tenant_id)
    or not exists(select 1 from public.cash_closings where id=new.cash_closing_id and tenant_id=new.tenant_id) then
    raise exception 'Invalid closing tenant scope' using errcode='23503';
  end if;
  if exists(select 1 from public.cash_closing_items where tenant_id=new.tenant_id and order_id=new.order_id) then
    raise exception 'Sale is already linked to a closing' using errcode='23505';
  end if;
  return new;
end;
$guard$;
revoke all on function public.guard_pos_closing_sale_link() from public,anon,authenticated;
create trigger guard_pos_closing_sale_link before insert on public.cash_closing_items
  for each row execute function public.guard_pos_closing_sale_link();
