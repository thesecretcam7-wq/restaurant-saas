-- PostgREST 14.5 repeatedly failed its own schema/timezone startup queries
-- with SQLSTATE 57014 under authenticator's 8s budget after the 2026-12-19
-- restart, while direct business-data reads succeeded. PGRST002 kept REST down.
-- Give only internal startup/catalog work more time. Keep request budgets:
-- anon=3s, authenticated=8s (unchanged); service_role inherited 8s previously.
do $budget$
begin
  if not exists (
    select 1 from pg_roles r cross join lateral unnest(r.rolconfig) s(setting)
    where r.rolname='service_role' and s.setting like 'statement_timeout=%'
  ) then
    alter role service_role set statement_timeout='8s';
  end if;
end;
$budget$;
alter role authenticator set statement_timeout='30s';
notify pgrst, 'reload config';
