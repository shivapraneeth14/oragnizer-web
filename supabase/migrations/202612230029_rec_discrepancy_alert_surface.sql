-- =====================================================================
-- Phase 3 · G2/G3 — automatic reconciliation alert surface
-- (REC-1 automatic not click-only, REC-2 capture discrepancies, REC-5 payout/
--  settlement discrepancies, REC-8 critical-alert list, REC-9 dedupe + resolve).
--
-- run_financial_reconciliation already DETECTS payment/refund/settlement
-- discrepancies (DUPLICATE_PAYMENT_ID, SPLIT_AMOUNT_MISMATCH,
-- SALE_LEDGER_INVARIANT, ORPHAN_PAYMENT, STUCK_PENDING_PAYMENT,
-- REFUND_EXCEEDING_CAPTURE, DISPUTED_PAYOUT, …) but only returns them to the
-- dashboard. This turns them into one deduplicated admin_alerts row per
-- (type, entity) that auto-resolves when the discrepancy clears — so the
-- scheduled job surfaces them without an admin clicking "Run reconciliation".
-- Duplicate captures are additionally prevented structurally by
-- uq_payments_razorpay_payment_id + payment_sales_capture_uniq.
-- =====================================================================

CREATE OR REPLACE FUNCTION public.detect_reconciliation_discrepancies(p_batch_limit integer DEFAULT 2000)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE
  v_report jsonb;
  v_el jsonb;
  v_type text; v_entity text; v_key text; v_sev text; v_cat text; v_title text;
  v_opened int := 0; v_resolved int := 0;
  v_seen text[] := '{}';
  -- money-correctness types -> critical; operational/legacy -> warning.
  v_critical text[] := ARRAY['DUPLICATE_PAYMENT_ID','DUPLICATE_REFUND_ID',
    'SPLIT_AMOUNT_MISMATCH','SALE_LEDGER_INVARIANT','REFUND_EXCEEDING_PAYMENT',
    'REFUND_EXCEEDING_CAPTURE','PENDING_EXCEEDS_WALLET','LOCKED_PAYOUTS_EXCEED_WALLET',
    'STORED_VS_PRIMARY_MISMATCH','DUPLICATE_ACTIVE_UTR'];
  v_arr text; v_cat_for text;
BEGIN
  IF NOT (public.is_admin_user() IS TRUE OR COALESCE(auth.role(),'') = 'service_role') THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can run reconciliation discrepancy detection.';
  END IF;

  v_report := public.run_financial_reconciliation(NULL, p_batch_limit);

  -- Walk payment + refund (category 'payment') and settlement (category 'payout').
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

  -- Auto-resolve reconciliation alerts whose discrepancy no longer appears.
  WITH resolved AS (
    UPDATE public.admin_alerts a
    SET status='resolved', resolved_at=clock_timestamp()
    WHERE a.status IN ('open','acknowledged')
      AND a.details->>'dedupe_key' LIKE 'recon:%'
      AND NOT (a.details->>'dedupe_key' = ANY(v_seen))
    RETURNING 1
  )
  SELECT COUNT(*) INTO v_resolved FROM resolved;

  RETURN jsonb_build_object('ok', true,
    'discrepancies_seen', COALESCE(array_length(v_seen,1),0),
    'alerts_opened', v_opened, 'alerts_resolved', v_resolved);
END $fn$;

REVOKE ALL ON FUNCTION public.detect_reconciliation_discrepancies(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.detect_reconciliation_discrepancies(integer) TO service_role;
