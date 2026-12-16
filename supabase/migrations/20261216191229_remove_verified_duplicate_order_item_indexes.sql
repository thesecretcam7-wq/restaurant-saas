-- Only redundant, non-unique secondary indexes. Preserve every row and constraint.
-- Reject schema drift rather than dropping an index with different semantics.
set local lock_timeout = '3s';
do $migration$
declare pair record; redundant regclass; retained regclass; same boolean;
begin
  for pair in select * from (values
    ('idx_order_items_created_at', 'idx_order_items_created'),
    ('idx_order_items_order_id', 'idx_order_items_order'),
    ('idx_order_items_tenant_id', 'idx_order_items_tenant')
  ) as pairs(remove_name, keep_name) loop
    redundant := to_regclass(format('public.%I', pair.remove_name));
    if redundant is null then continue; end if;
    retained := to_regclass(format('public.%I', pair.keep_name));
    if retained is null then raise exception 'Missing replacement index %', pair.keep_name; end if;
    select a.indrelid = 'public.order_items'::regclass and a.indrelid = b.indrelid
      and a.indisvalid and b.indisvalid and a.indisready and b.indisready
      and not a.indisunique and not b.indisunique and not a.indisprimary and not b.indisprimary
      and not a.indisreplident and not b.indisreplident and not a.indisclustered
      and a.indnatts = b.indnatts and a.indnkeyatts = b.indnkeyatts
      and a.indkey = b.indkey and a.indclass = b.indclass
      and a.indcollation = b.indcollation and a.indoption = b.indoption
      and ac.relam = bc.relam and ac.reltablespace = bc.reltablespace
      and ac.reloptions is not distinct from bc.reloptions
      and a.indexprs::text is not distinct from b.indexprs::text
      and a.indpred::text is not distinct from b.indpred::text
      and not exists(select 1 from pg_constraint where conindid = redundant)
    into same
    from pg_index a join pg_class ac on ac.oid = a.indexrelid
    cross join pg_index b join pg_class bc on bc.oid = b.indexrelid
    where a.indexrelid = redundant and b.indexrelid = retained;
    if same is distinct from true then raise exception 'Index pair is not equivalent: % / %', pair.remove_name, pair.keep_name; end if;
    execute format('drop index public.%I', pair.remove_name);
  end loop;
end;
$migration$;
