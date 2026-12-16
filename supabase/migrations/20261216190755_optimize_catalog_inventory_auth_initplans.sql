-- Evaluate the same statement-constant identity once, preserving tenant access.
-- No changes to roles, commands, permissiveness, grants or row predicates.
set local lock_timeout = '3s';
do $migration$
declare p record; expression text; check_expression text; command text;
begin
  for p in select * from pg_policies where schemaname = 'public' and tablename in (
    'menu_items', 'menu_categories', 'inventory', 'customers', 'audit_logs',
    'printer_devices', 'printer_logs', 'reservations', 'product_recipes', 'stock_movements'
  ) loop
    expression := p.qual;
    check_expression := p.with_check;
    -- Skip already-wrapped expressions, including a migration replay.
    if expression like '%auth.uid()%' and expression not like '%SELECT auth.uid()%' then
      expression := replace(expression, 'auth.uid()', '(select auth.uid())');
    end if;
    if check_expression like '%auth.uid()%' and check_expression not like '%SELECT auth.uid()%' then
      check_expression := replace(check_expression, 'auth.uid()', '(select auth.uid())');
    end if;
    if expression is not distinct from p.qual and check_expression is not distinct from p.with_check then continue; end if;
    command := format('alter policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
    if expression is not null then command := command || ' using (' || expression || ')'; end if;
    if check_expression is not null then command := command || ' with check (' || check_expression || ')'; end if;
    execute command;
  end loop;
end;
$migration$;
