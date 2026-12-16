-- Restore the parameter-aware planning already used by the original cut RPC.
-- The versioned RPC added updated_at but accidentally reverted to LANGUAGE sql.
-- No result columns, filters, ordering, limits, privileges or data are changed.
set local lock_timeout = '3s';

create or replace function public.get_unclosed_cash_orders_for_closing(
  p_tenant_id uuid, p_start timestamptz, p_end timestamptz,
  p_paid_only boolean default false, p_limit integer default 1000, p_offset integer default 0
) returns table(id uuid, order_number text, total numeric, tax numeric, delivery_fee numeric,
  delivery_type text, payment_method text, payment_breakdown jsonb, payment_status text,
  status text, created_at timestamptz, notes text, updated_at timestamptz)
language plpgsql stable security invoker set search_path = pg_catalog as $read$
begin
  return query execute $query$
    select o.id, o.order_number::text, o.total, o.tax, o.delivery_fee, o.delivery_type::text,
      o.payment_method::text, o.payment_breakdown, o.payment_status::text, o.status::text,
      o.created_at, o.notes, o.updated_at
    from public.orders o
    where o.tenant_id = $1 and o.created_at >= $2 and o.created_at < $3
      and o.payment_method is not null and (not $4 or o.payment_status = 'paid')
      and not exists (
        select 1 from public.cash_closing_items c where c.tenant_id = $1 and c.order_id = o.id
      )
    order by o.created_at, o.id limit $5 offset $6
  $query$ using p_tenant_id, p_start, p_end, p_paid_only,
    least(1000, greatest(1, p_limit)), greatest(0, p_offset);
end;
$read$;
revoke all on function public.get_unclosed_cash_orders_for_closing(uuid,timestamptz,timestamptz,boolean,integer,integer) from public, anon, authenticated;
grant execute on function public.get_unclosed_cash_orders_for_closing(uuid,timestamptz,timestamptz,boolean,integer,integer) to service_role;
