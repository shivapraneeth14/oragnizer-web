-- REC-12: the payment check starts every minute and could overlap a slow run.
-- A run now takes a short lease. It ends with the run, or by itself after
-- 150 seconds if the worker dies, so a crash cannot stop later runs.
SET lock_timeout = '10s';
ALTER TABLE public.worker_health ADD COLUMN running_until timestamptz;

CREATE FUNCTION public.start_worker_run(p_worker text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $$
  WITH got AS (
    UPDATE public.worker_health SET running_until = now() + interval '150 seconds'
    WHERE worker = p_worker AND (running_until IS NULL OR running_until <= now()) RETURNING 1)
  SELECT EXISTS (SELECT 1 FROM got) $$;
REVOKE ALL ON FUNCTION public.start_worker_run(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_worker_run(text) TO service_role;

CREATE OR REPLACE FUNCTION public.record_worker_run(p_worker text, p_ok boolean, p_error text DEFAULT NULL)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $$
  UPDATE public.worker_health SET
    last_success_at = CASE WHEN p_ok THEN now() ELSE last_success_at END,
    last_failure_at = CASE WHEN p_ok THEN last_failure_at ELSE now() END,
    last_error = CASE WHEN p_ok THEN NULL ELSE left(p_error, 300) END,
    running_until = NULL
  WHERE worker = p_worker;
$$;
