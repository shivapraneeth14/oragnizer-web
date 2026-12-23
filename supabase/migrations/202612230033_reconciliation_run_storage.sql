-- =====================================================================
-- Phase 3 · REC-01/03 — stored reconciliation results
-- The scheduled reconciliation already raises deduped admin_alerts, but the
-- Phase 3 gate also wants a persisted HISTORY of runs ("stored results, no
-- false 100% clean"). This records one summary row per scheduled run so the
-- dashboard can show when reconciliation last ran and what it found — distinct
-- from the alert rows, which track individual live discrepancies.
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.reconciliation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ran_at timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL DEFAULT 'scheduled',
  discrepancies_seen integer NOT NULL DEFAULT 0,
  alerts_opened integer NOT NULL DEFAULT 0,
  alerts_resolved integer NOT NULL DEFAULT 0,
  by_type jsonb NOT NULL DEFAULT '{}'::jsonb,
  ok boolean NOT NULL DEFAULT true
);

CREATE INDEX IF NOT EXISTS idx_reconciliation_runs_ran_at ON public.reconciliation_runs (ran_at DESC);

ALTER TABLE public.reconciliation_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS reconciliation_runs_admin_read ON public.reconciliation_runs;
CREATE POLICY reconciliation_runs_admin_read ON public.reconciliation_runs
  FOR SELECT USING (public.is_admin_user());

-- Persist a run summary each time the scheduled detector executes.
CREATE OR REPLACE FUNCTION public.detect_reconciliation_discrepancies(p_batch_limit integer DEFAULT 2000)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE
  v_report jsonb;
  v_el jsonb;
  v_type text; v_entity text; v_key text; v_sev text; v_cat text; v_title text;
  v_opened int := 0; v_resolved int := 0;
  v_seen text[] := '{}';
  v_critical text[] := ARRAY['DUPLICATE_PAYMENT_ID','DUPLICATE_REFUND_ID',
    'SPLIT_AMOUNT_MISMATCH','SALE_LEDGER_INVARIANT','REFUND_EXCEEDING_PAYMENT',
    'REFUND_EXCEEDING_CAPTURE','PENDING_EXCEEDS_WALLET','LOCKED_PAYOUTS_EXCEED_WALLET',
    'STORED_VS_PRIMARY_MISMATCH','DUPLICATE_ACTIVE_UTR'];
  v_arr text; v_cat_for text; v_by_type jsonb;
BEGIN
  IF NOT (public.is_admin_user() IS TRUE OR COALESCE(auth.role(),'') = 'service_role') THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can run reconciliation discrepancy detection.';
  END IF;

  v_report := public.run_financial_reconciliation(NULL, p_batch_limit);

  FOREACH v_arr IN ARRAY ARRAY['payment_discrepancies','refund_discrepancies','settlement_discrepancies']
  LOOP
    v_cat_for := CASE WHEN v_arr = 'settlement_discrepancies' THEN 'payout' ELSE 'payment' END;
    FOR v_el IN SELECT * FROM jsonb_array_elements(COALESCE(v_report->v_arr, '[]'::jsonb))
    LOOP
      v_type := COALESCE(v_el->>'discrepancy_type', 'UNKNOWN');
      v_entity := COALESCE(v_el->>'payment_id', v_el->>'refund_id', v_el->>'payout_id',
                           v_el->>'razorpay_payment_id', v_el->>'community_id', md5(v_el::text));
      v_key := 'recon:' || v_type || ':' || v_entity;
      v_seen := array_append(v_seen, v_key);
      v_sev := CASE WHEN v_type = ANY(v_critical) THEN 'critical' ELSE 'warning' END;
      v_cat := v_cat_for;
      v_title := 'Reconciliation: ' || v_type;

      IF NOT EXISTS (SELECT 1 FROM public.admin_alerts
                     WHERE status IN ('open','acknowledged') AND details->>'dedupe_key' = v_key) THEN
        INSERT INTO public.admin_alerts (severity, category, title, details, status)
        VALUES (v_sev, v_cat, v_title,
          jsonb_build_object('dedupe_key', v_key, 'discrepancy_type', v_type,
            'entity', v_entity, 'detail', v_el->>'discrepancy_details',
            'community_id', v_el->>'community_id', 'amount', v_el->'amount',
            'source', 'scheduled_reconciliation'),
          'open');
        v_opened := v_opened + 1;
      END IF;
    END LOOP;
  END LOOP;

  WITH resolved AS (
    UPDATE public.admin_alerts a
    SET status='resolved', resolved_at=clock_timestamp()
    WHERE a.status IN ('open','acknowledged')
      AND a.details->>'dedupe_key' LIKE 'recon:%'
      AND NOT (a.details->>'dedupe_key' = ANY(v_seen))
    RETURNING 1
  )
  SELECT COUNT(*) INTO v_resolved FROM resolved;

  -- Breakdown by discrepancy type (from the keys seen this run).
  SELECT COALESCE(jsonb_object_agg(t.type, t.cnt), '{}'::jsonb) INTO v_by_type
  FROM (
    SELECT split_part(k, ':', 2) AS type, COUNT(*) AS cnt
    FROM unnest(v_seen) AS k GROUP BY 1
  ) t;

  -- Persist the run summary (REC-03 stored results).
  INSERT INTO public.reconciliation_runs (source, discrepancies_seen, alerts_opened, alerts_resolved, by_type, ok)
  VALUES ('scheduled', COALESCE(array_length(v_seen,1),0), v_opened, v_resolved, v_by_type,
          COALESCE(array_length(v_seen,1),0) = 0);

  RETURN jsonb_build_object('ok', true,
    'discrepancies_seen', COALESCE(array_length(v_seen,1),0),
    'alerts_opened', v_opened, 'alerts_resolved', v_resolved, 'by_type', v_by_type);
END $fn$;

REVOKE ALL ON FUNCTION public.detect_reconciliation_discrepancies(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.detect_reconciliation_discrepancies(integer) TO service_role;
