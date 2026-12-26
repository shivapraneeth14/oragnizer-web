-- Read-only. Names what a finished deployment is missing (DEP-06).
select 'scheduled job missing: ' || j as problem
  from unnest(array['invoke-reconcile-payments', 'invoke-cancellation-worker', 'purge-deleted-accounts',
                    'lapse-cancellation-requests', 'check-worker-health', 'prune-rate-limits']) j
 where not exists (select 1 from cron.job c where c.jobname = j and c.active)
union all
select 'Vault secret missing: ' || s from unnest(array['project_url', 'reconcile_service_key', 'purge_secret']) s
 where not exists (select 1 from vault.secrets v where v.name = s)
union all
select 'table without row level security: ' || relname from pg_class
 where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity
union all
select 'client may truncate: ' || c.relname from pg_class c, unnest(array['anon', 'authenticated']) r
 where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and has_table_privilege(r, c.oid, 'TRUNCATE');
