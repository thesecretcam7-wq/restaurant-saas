-- Run once during an incident, before a restart, using an authorized admin.
-- Does not terminate sessions, change settings globally or read customer rows.
-- If the management connection itself times out, preserve that error as evidence.
begin read only;
set local statement_timeout = '4s';
set local lock_timeout = '1s';

select now() as observed_at, pg_postmaster_start_time() as database_started,
       current_setting('max_connections') as max_connections;

select pid, usename, application_name, state, wait_event_type, wait_event,
       extract(epoch from now() - backend_start)::int as connection_seconds,
       extract(epoch from now() - xact_start)::int as transaction_seconds,
       extract(epoch from now() - state_change)::int as state_seconds,
       backend_xid is not null as assigned_write_transaction
from pg_stat_activity
where backend_type = 'client backend'
order by xact_start nulls last, backend_start
limit 100;

select datname, numbackends, xact_commit, xact_rollback, blks_read, blks_hit,
       temp_files, temp_bytes, deadlocks, stats_reset
from pg_stat_database;

-- Query identifiers/counters only: no SQL text, literals or customer data.
select queryid, calls, round(total_exec_time::numeric, 1) as total_ms,
       round(max_exec_time::numeric, 1) as max_ms,
       shared_blks_read, shared_blks_hit, temp_blks_read, temp_blks_written
from pg_stat_statements
order by total_exec_time desc
limit 20;

rollback;
