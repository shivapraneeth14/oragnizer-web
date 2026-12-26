-- pg_cron never cleans its own run history. On production it had grown to 135 MB
-- of a 162 MB database. Keep the last 7 days. Only job history is deleted.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule('prune-job-logs', '23 21 * * *',
      $c$delete from cron.job_run_details where start_time < now() - interval '7 days'$c$);
  END IF;
END $$;
