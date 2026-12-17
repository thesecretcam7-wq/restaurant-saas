-- Opt-in direct stock control. No historical sale, quantity or payment is changed.
set local lock_timeout = '3s';
create schema if not exists eccofood_private;
revoke all on schema eccofood_private from public, anon, authenticated;

alter table public.inventory add column if not exists last_counted_at timestamptz;

create table public.inventory_sale_links (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  menu_item_id uuid not null references public.menu_items(id) on delete cascade,
  inventory_id uuid not null references public.inventory(id),
  units_per_sale numeric(12,3) not null check (units_per_sale > 0),
  starts_at timestamptz not null default clock_timestamp(),
  ends_at timestamptz,
  check (ends_at is null or ends_at>=starts_at)
);
create unique index inventory_sale_links_active_product_uidx on public.inventory_sale_links(tenant_id,menu_item_id) where ends_at is null;
create index inventory_sale_links_product_time_idx on public.inventory_sale_links(tenant_id,menu_item_id,starts_at);
create index inventory_sale_links_inventory_idx on public.inventory_sale_links(inventory_id,tenant_id);

-- Immutable per-sale conversion rates; applied_quantity is the outstanding debit.
-- Preserves returns even if the live product link is later removed.
create table public.order_inventory_lines (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  menu_item_id uuid not null,
  inventory_id uuid not null references public.inventory(id),
  units_per_sale numeric(12,3) not null check (units_per_sale > 0),
  applied_quantity numeric(16,3) not null check (applied_quantity >= 0),
  primary key (tenant_id,order_id,menu_item_id)
);
create index order_inventory_lines_order_idx on public.order_inventory_lines(order_id);
create index order_inventory_lines_inventory_idx on public.order_inventory_lines(inventory_id);
alter table public.inventory_sale_links enable row level security;
alter table public.order_inventory_lines enable row level security;
revoke all on public.inventory_sale_links,public.order_inventory_lines from public,anon,authenticated;
grant select,insert,update,delete on public.inventory_sale_links,public.order_inventory_lines to service_role;
create policy service_only on public.inventory_sale_links for all to service_role using(true) with check(true);
create policy service_only on public.order_inventory_lines for all to service_role using(true) with check(true);

create function public.link_inventory_sale_product(p_tenant_id uuid,p_inventory_id uuid,p_menu_item_id uuid,p_units numeric)
returns jsonb language plpgsql security invoker set search_path=pg_catalog as $link$
declare existing public.inventory_sale_links; item public.inventory; changed_at timestamptz;
begin
  if p_units is null or p_units::text in ('NaN','Infinity','-Infinity') or p_units<=0
    or p_units>999999999.999 or round(p_units,3)<>p_units then
    raise exception 'INVALID_QUANTITY' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('stock-link:'||p_tenant_id::text||':'||p_menu_item_id::text,0));
  select * into item from public.inventory where tenant_id=p_tenant_id and id=p_inventory_id;
  if not found or item.unit is null or not exists(select 1 from public.menu_items where tenant_id=p_tenant_id and id=p_menu_item_id) then
    raise exception 'INVALID_STOCK_LINK' using errcode='22023';
  end if;
  if exists(select 1 from public.product_recipes where tenant_id=p_tenant_id and menu_item_id=p_menu_item_id) then
    raise exception 'PRODUCT_HAS_RECIPE' using errcode='23505';
  end if;
  select * into existing from public.inventory_sale_links where tenant_id=p_tenant_id and menu_item_id=p_menu_item_id and ends_at is null;
  if found then
    if existing.inventory_id<>p_inventory_id then raise exception 'PRODUCT_ALREADY_LINKED' using errcode='23505'; end if;
    if existing.units_per_sale=p_units then return to_jsonb(existing); end if;
    changed_at:=clock_timestamp();
    update public.inventory_sale_links set ends_at=changed_at where id=existing.id;
  end if;
  insert into public.inventory_sale_links(tenant_id,inventory_id,menu_item_id,units_per_sale,starts_at)
    values(p_tenant_id,p_inventory_id,p_menu_item_id,p_units,coalesce(changed_at,clock_timestamp())) returning * into existing;
  return to_jsonb(existing);
end;
$link$;
revoke all on function public.link_inventory_sale_product(uuid,uuid,uuid,numeric) from public,anon,authenticated;
grant execute on function public.link_inventory_sale_product(uuid,uuid,uuid,numeric) to service_role;

create function public.unlink_inventory_sale_product(p_tenant_id uuid,p_inventory_id uuid,p_menu_item_id uuid)
returns void language plpgsql security invoker set search_path=pg_catalog as $unlink$
begin
  perform pg_advisory_xact_lock(hashtextextended('stock-link:'||p_tenant_id::text||':'||p_menu_item_id::text,0));
  update public.inventory_sale_links set ends_at=clock_timestamp()
    where tenant_id=p_tenant_id and inventory_id=p_inventory_id and menu_item_id=p_menu_item_id and ends_at is null;
end;
$unlink$;
revoke all on function public.unlink_inventory_sale_product(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.unlink_inventory_sale_product(uuid,uuid,uuid) to service_role;

-- A product uses either a direct stock link or its existing ingredient recipe.
-- SECURITY DEFINER is restricted to internal triggers, with tenant-qualified parents.
create function eccofood_private.guard_inventory_recipe() returns trigger
language plpgsql security definer set search_path=pg_catalog as $guard$
begin
  perform pg_advisory_xact_lock(hashtextextended('stock-link:'||new.tenant_id::text||':'||new.menu_item_id::text,0));
  if not exists(select 1 from public.menu_items where tenant_id=new.tenant_id and id=new.menu_item_id)
    or not exists(select 1 from public.inventory where tenant_id=new.tenant_id and id=new.inventory_id) then
    raise exception 'INVALID_RECIPE_TENANT' using errcode='23514';
  end if;
  if exists(select 1 from public.inventory_sale_links where tenant_id=new.tenant_id and menu_item_id=new.menu_item_id and ends_at is null) then
    raise exception 'PRODUCT_HAS_DIRECT_STOCK_LINK' using errcode='23505';
  end if;
  return new;
end;
$guard$;
revoke all on function eccofood_private.guard_inventory_recipe() from public,anon,authenticated;
create trigger guard_inventory_recipe before insert or update on public.product_recipes
  for each row execute function eccofood_private.guard_inventory_recipe();

create function eccofood_private.sync_direct_order_inventory() returns trigger
language plpgsql security definer set search_path=pg_catalog as $stock$
declare
  sale public.orders; paid boolean; quantities jsonb := '{}'::jsonb;
  work jsonb; line record; item record; target numeric;
begin
  if tg_op='DELETE' then sale:=old;
  else
    sale:=new;
    if tg_op='UPDATE' then
      if old.tenant_id is distinct from new.tenant_id then raise exception 'ORDER_TENANT_CHANGED' using errcode='23514'; end if;
      if old.items is not distinct from new.items and old.payment_status is not distinct from new.payment_status
        and old.status is not distinct from new.status then return new; end if;
    end if;
  end if;
  paid:=tg_op<>'DELETE' and lower(coalesce(sale.payment_status,''))='paid'
    and lower(coalesce(sale.status,'')) not in ('cancelled','canceled','voided','deleted','anulado','cancelado');
  if paid then
    select coalesce(jsonb_object_agg(menu_id,quantity),'{}'::jsonb) into quantities from (
      select menu_id,sum(quantity) as quantity from (
        select coalesce(v->>'menu_item_id',v->>'item_id',v->>'id') as menu_id,
          case when coalesce(v->>'qty',v->>'quantity','1') ~ '^[0-9]+([.][0-9]+)?$'
            then (coalesce(v->>'qty',v->>'quantity','1'))::numeric else 0 end as quantity
        from jsonb_array_elements(case when jsonb_typeof(sale.items)='array' then sale.items else '[]'::jsonb end)v
        where coalesce(v->>'menu_item_id',v->>'item_id',v->>'id') ~* '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
          and coalesce(v->>'is_manual','false')<>'true'
      ) parsed where quantity>0 group by menu_id
    ) totals;
  end if;
  select jsonb_agg(to_jsonb(x)) into work from (
    select s.menu_item_id,s.inventory_id,s.units_per_sale,s.applied_quantity,false as fresh
      from public.order_inventory_lines s where s.tenant_id=sale.tenant_id and s.order_id=sale.id
    union all
    select l.menu_item_id,l.inventory_id,l.units_per_sale,0::numeric,true
      from public.inventory_sale_links l join public.inventory i on i.id=l.inventory_id and i.tenant_id=l.tenant_id
      where paid and l.tenant_id=sale.tenant_id and quantities ? l.menu_item_id::text
        and sale.created_at>=l.starts_at and (l.ends_at is null or sale.created_at<l.ends_at)
        and (i.last_counted_at is null or sale.created_at>=i.last_counted_at)
        and not exists(select 1 from public.order_inventory_lines s
          where s.tenant_id=sale.tenant_id and s.order_id=sale.id and s.menu_item_id=l.menu_item_id)
  )x;
  if work is null then if tg_op='DELETE' then return old; else return new; end if; end if;
  -- Stable lock order across multi-product sales; serialize with manual recounts.
  perform i.id from public.inventory i where i.tenant_id=sale.tenant_id and i.id in (
    select (v->>'inventory_id')::uuid from jsonb_array_elements(work)v
  ) order by i.id for update;
  -- A recount may have committed while these locks were being acquired.
  select jsonb_agg(v) into work from jsonb_array_elements(work)v
    join public.inventory i on i.id=(v->>'inventory_id')::uuid and i.tenant_id=sale.tenant_id
    where not (v->>'fresh')::boolean or i.last_counted_at is null or sale.created_at>=i.last_counted_at;
  if work is null then if tg_op='DELETE' then return old; else return new; end if; end if;
  for item in
    select inventory_id,sum(round(coalesce((quantities->>menu_item_id::text)::numeric,0)*units_per_sale,3)-applied_quantity) as delta
    from jsonb_to_recordset(work) as x(menu_item_id uuid,inventory_id uuid,units_per_sale numeric,applied_quantity numeric)
    group by inventory_id order by inventory_id
  loop
    if item.delta=0 then continue; end if;
    -- A payment already received must remain recordable when a count is wrong.
    -- Negative stock remains visible for correction; it is never clamped to zero.
    update public.inventory set current_stock=coalesce(current_stock,0)-item.delta,updated_at=clock_timestamp()
      where tenant_id=sale.tenant_id and id=item.inventory_id;
    if not found then raise exception 'STOCK_LINK_ITEM_MISSING' using errcode='23514'; end if;
    insert into public.stock_movements(tenant_id,inventory_id,movement_type,quantity,notes,reference_id,created_by)
      values(sale.tenant_id,item.inventory_id,case when item.delta>0 then 'sale' else 'return' end,abs(item.delta),
        case when item.delta>0 then 'Descuento automático por venta ' else 'Devolución por cambio o anulación ' end||coalesce(sale.order_number::text,sale.id::text),sale.id::text,'system');
    update public.stock_alerts set is_resolved=true where tenant_id=sale.tenant_id and inventory_id=item.inventory_id and is_resolved=false;
    insert into public.stock_alerts(tenant_id,inventory_id,alert_type)
      select sale.tenant_id,i.id,case when i.current_stock<=0 then 'out_of_stock' else 'low_stock' end
      from public.inventory i where i.tenant_id=sale.tenant_id and i.id=item.inventory_id and i.current_stock<=coalesce(i.min_stock,0);
  end loop;
  for line in select * from jsonb_to_recordset(work) as x(menu_item_id uuid,inventory_id uuid,units_per_sale numeric,applied_quantity numeric)
  loop
    target:=round(coalesce((quantities->>line.menu_item_id::text)::numeric,0)*line.units_per_sale,3);
    if target=line.applied_quantity then continue; end if;
    insert into public.order_inventory_lines(tenant_id,order_id,menu_item_id,inventory_id,units_per_sale,applied_quantity)
      values(sale.tenant_id,sale.id,line.menu_item_id,line.inventory_id,line.units_per_sale,target)
      on conflict(tenant_id,order_id,menu_item_id) do update set applied_quantity=excluded.applied_quantity;
  end loop;
  if tg_op='DELETE' then return old; else return new; end if;
end;
$stock$;
revoke all on function eccofood_private.sync_direct_order_inventory() from public,anon,authenticated;
create trigger sync_direct_order_inventory after insert or update of items,payment_status,status,tenant_id on public.orders
  for each row execute function eccofood_private.sync_direct_order_inventory();
create trigger return_direct_order_inventory before delete on public.orders
  for each row execute function eccofood_private.sync_direct_order_inventory();

-- Recounts establish a physical baseline for delayed offline uploads. A zero
-- difference is also an idempotent count event; receipts may reduce negative stock.
create or replace function public.record_inventory_movement(
  p_tenant_id uuid, p_inventory_id uuid, p_type text, p_quantity numeric,
  p_request_id uuid, p_expected_stock numeric default null,
  p_notes text default null, p_created_by text default null
) returns jsonb language plpgsql security invoker set search_path = pg_catalog as $$
declare
  item public.inventory%rowtype;
  prior public.stock_movements%rowtype;
  movement public.stock_movements%rowtype;
  next_stock numeric;
  delta numeric;
  ref text := 'inventory-manual:' || p_request_id::text;
begin
  if p_request_id is null or p_type not in ('purchase','sale','damage','return','adjustment')
    or p_type is null or p_quantity is null or p_quantity::text in ('NaN','Infinity','-Infinity')
    or p_quantity < 0 or p_quantity > 999999999.999 or round(p_quantity,3) <> p_quantity
    or (p_quantity = 0 and p_type <> 'adjustment') then
    raise exception 'INVALID_QUANTITY' using errcode='22023';
  end if;
  select * into item from public.inventory where tenant_id=p_tenant_id and id=p_inventory_id for update;
  if not found then raise exception 'INVENTORY_NOT_FOUND' using errcode='P0002'; end if;
  select * into prior from public.stock_movements
    where tenant_id=p_tenant_id and inventory_id=p_inventory_id and reference_id=ref limit 1;
  if found then
    if prior.movement_type <> p_type or
      (p_type <> 'adjustment' and prior.quantity <> p_quantity) or
      (p_type='adjustment' and (p_expected_stock is null or prior.quantity <> p_quantity-p_expected_stock)) then
      raise exception 'REQUEST_REUSED' using errcode='22023';
    end if;
    return jsonb_build_object('updated',to_jsonb(item),'movement',to_jsonb(prior),'replayed',true);
  end if;
  if p_type='adjustment' and (p_expected_stock is null or coalesce(item.current_stock,0) is distinct from p_expected_stock) then
    raise exception 'STOCK_CHANGED' using errcode='P0001';
  end if;
  next_stock := case when p_type='adjustment' then p_quantity
    when p_type in ('sale','damage') then coalesce(item.current_stock,0)-p_quantity
    else coalesce(item.current_stock,0)+p_quantity end;
  if next_stock < 0 and p_type not in ('purchase','return') then raise exception 'INSUFFICIENT_STOCK' using errcode='22023'; end if;
  if next_stock > 999999999.999 then raise exception 'INVALID_QUANTITY' using errcode='22023'; end if;
  delta := next_stock-coalesce(item.current_stock,0);
  if delta=0 and p_type<>'adjustment' then return jsonb_build_object('updated',to_jsonb(item),'movement',null,'unchanged',true); end if;
  update public.inventory set current_stock=next_stock,updated_at=now(),
    last_counted_at=case when p_type='adjustment' then clock_timestamp() else last_counted_at end
    where tenant_id=p_tenant_id and id=p_inventory_id returning * into item;
  insert into public.stock_movements(tenant_id,inventory_id,movement_type,quantity,notes,reference_id,created_by)
    values(p_tenant_id,p_inventory_id,p_type,case when p_type='adjustment' then delta else p_quantity end,
      left(coalesce(p_notes,''),500),ref,left(coalesce(p_created_by,''),160)) returning * into movement;
  update public.stock_alerts set is_resolved=true
    where tenant_id=p_tenant_id and inventory_id=p_inventory_id and is_resolved=false;
  if next_stock <= coalesce(item.min_stock,0) then
    insert into public.stock_alerts(tenant_id,inventory_id,alert_type)
      values(p_tenant_id,p_inventory_id,case when next_stock=0 then 'out_of_stock' else 'low_stock' end);
  end if;
  return jsonb_build_object('updated',to_jsonb(item),'movement',to_jsonb(movement),'replayed',false);
end;
$$;
revoke all on function public.record_inventory_movement(uuid,uuid,text,numeric,uuid,numeric,text,text) from public,anon,authenticated;
grant execute on function public.record_inventory_movement(uuid,uuid,text,numeric,uuid,numeric,text,text) to service_role;
