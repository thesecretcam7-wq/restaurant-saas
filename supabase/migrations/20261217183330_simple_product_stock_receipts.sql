-- Opt-in stock entry for an existing menu product. No backfill or quantity changes.
-- The small request journal makes ambiguous retries independent of later link edits.
create table public.inventory_product_receipts (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  request_id uuid not null,
  menu_item_id uuid not null,
  inventory_id uuid not null,
  quantity numeric(12,3) not null check(quantity>0),
  primary key(tenant_id,request_id)
);
alter table public.inventory_product_receipts enable row level security;
revoke all on public.inventory_product_receipts from public,anon,authenticated;
grant select,insert on public.inventory_product_receipts to service_role;
create policy service_only on public.inventory_product_receipts for all to service_role using(true) with check(true);

create function public.receive_product_stock(
  p_tenant_id uuid,p_menu_item_id uuid,p_quantity numeric,p_request_id uuid,p_created_by text
) returns jsonb language plpgsql security invoker set search_path=pg_catalog as $receive$
declare
  prior public.inventory_product_receipts;
  item public.inventory;
  menu_name text;
  current_link public.inventory_sale_links;
  candidate_count integer;
  result jsonb;
  replayed boolean := false;
begin
  if p_tenant_id is null or p_menu_item_id is null or p_request_id is null
    or p_quantity is null or p_quantity::text in ('NaN','Infinity','-Infinity')
    or p_quantity<=0 or p_quantity>999999999 or trunc(p_quantity)<>p_quantity then
    raise exception 'INVALID_QUANTITY' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('stock-receipt:'||p_tenant_id::text||':'||p_request_id::text,0));
  select * into prior from public.inventory_product_receipts where tenant_id=p_tenant_id and request_id=p_request_id;
  if found then
    if prior.menu_item_id<>p_menu_item_id or prior.quantity<>p_quantity then
      raise exception 'REQUEST_REUSED' using errcode='22023';
    end if;
    select * into item from public.inventory where tenant_id=p_tenant_id and id=prior.inventory_id;
    if not found then raise exception 'INVENTORY_NOT_FOUND' using errcode='P0002'; end if;
    replayed:=true;
  else
    perform pg_advisory_xact_lock(hashtextextended('stock-link:'||p_tenant_id::text||':'||p_menu_item_id::text,0));
    select name into menu_name from public.menu_items where tenant_id=p_tenant_id and id=p_menu_item_id;
    if not found or coalesce(trim(menu_name),'')='' then raise exception 'PRODUCT_NOT_FOUND' using errcode='P0002'; end if;
    if exists(select 1 from public.product_recipes where tenant_id=p_tenant_id and menu_item_id=p_menu_item_id) then
      raise exception 'PRODUCT_HAS_RECIPE' using errcode='23505';
    end if;
    select * into current_link from public.inventory_sale_links
      where tenant_id=p_tenant_id and menu_item_id=p_menu_item_id and ends_at is null;
    if found then
      if current_link.units_per_sale<>1 then raise exception 'ADVANCED_STOCK_CONFIG' using errcode='23505'; end if;
      select * into item from public.inventory where tenant_id=p_tenant_id and id=current_link.inventory_id for update;
      if not found then raise exception 'INVENTORY_NOT_FOUND' using errcode='P0002'; end if;
    else
      -- Reuse a single existing same-name row; never guess between duplicate rows.
      select count(*) into candidate_count from public.inventory i
        where i.tenant_id=p_tenant_id and lower(trim(i.product_name))=lower(trim(menu_name));
      if candidate_count>1 then raise exception 'AMBIGUOUS_STOCK' using errcode='23505'; end if;
      if candidate_count=1 then
        select * into item from public.inventory i
          where i.tenant_id=p_tenant_id and lower(trim(i.product_name))=lower(trim(menu_name)) for update;
        if exists(select 1 from public.inventory_sale_links where tenant_id=p_tenant_id and inventory_id=item.id and ends_at is null) then
          raise exception 'ADVANCED_STOCK_CONFIG' using errcode='23505';
        end if;
      else
        insert into public.inventory(tenant_id,product_name,unit,current_stock,min_stock,max_stock,cost_per_unit)
          values(p_tenant_id,menu_name,'unidad',0,0,0,0) returning * into item;
      end if;
    end if;
    if exists(select 1 from public.product_recipes where tenant_id=p_tenant_id and inventory_id=item.id) then
      raise exception 'ADVANCED_STOCK_CONFIG' using errcode='23505';
    end if;
    -- Only infer units for an untouched, empty menu placeholder. Established stock keeps its measure.
    if item.unit is null and coalesce(item.current_stock,0)=0 and coalesce(item.cost_per_unit,0)=0
      and not exists(select 1 from public.stock_movements where tenant_id=p_tenant_id and inventory_id=item.id) then
      update public.inventory set unit='unidad' where tenant_id=p_tenant_id and id=item.id returning * into item;
    end if;
    if item.unit is distinct from 'unidad' then raise exception 'ADVANCED_STOCK_CONFIG' using errcode='23505'; end if;
    if exists(select 1 from public.stock_movements where tenant_id=p_tenant_id and inventory_id=item.id and reference_id='inventory-manual:'||p_request_id::text) then
      raise exception 'REQUEST_REUSED' using errcode='22023';
    end if;
    perform public.link_inventory_sale_product(p_tenant_id,item.id,p_menu_item_id,1);
    result:=public.record_inventory_movement(p_tenant_id,item.id,'purchase',p_quantity,p_request_id,null,'Unidades añadidas de un producto del TPV',p_created_by);
    insert into public.inventory_product_receipts(tenant_id,request_id,menu_item_id,inventory_id,quantity)
      values(p_tenant_id,p_request_id,p_menu_item_id,item.id,p_quantity);
    select * into item from public.inventory where tenant_id=p_tenant_id and id=item.id;
  end if;
  return jsonb_build_object('updated',to_jsonb(item)||jsonb_build_object('sale_links',coalesce((
    select jsonb_agg(jsonb_build_object('menu_item_id',menu_item_id,'units_per_sale',units_per_sale,'starts_at',starts_at))
      from public.inventory_sale_links where tenant_id=p_tenant_id and inventory_id=item.id and ends_at is null
  ),'[]'::jsonb)),'replayed',replayed);
end;
$receive$;
revoke all on function public.receive_product_stock(uuid,uuid,numeric,uuid,text) from public,anon,authenticated;
grant execute on function public.receive_product_stock(uuid,uuid,numeric,uuid,text) to service_role;
