-- =====================================================================
-- Phase 3 · G1 — Wallet/journal drift detection + critical alert surface
-- (REC-1 automatic not click-only, REC-4 true drift vs legitimate state,
--  REC-7 distinct health states, REC-8 wallet/journal-mismatch alert,
--  REC-9 dedupe + auto-resolve on verified evidence).
--
-- Post Phase-2 the wallet IS a journal projection, so stored == Σ organizer
-- legs by construction. This is the watchdog that proves it continuously and
-- raises ONE deduplicated critical alert if the invariant ever breaks — and
-- auto-resolves it when the community balances again. A legitimate NEGATIVE
-- wallet, reserves and open obligations are NOT drift: journal_sum already
-- reflects them, so delta stays 0 and the community reads HEALTHY.
-- =====================================================================

-- Read-only classifier: stored wallet vs Σ organizer journal legs per community.
CREATE OR REPLACE FUNCTION public.reconcile_wallet_journal(p_community_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE
  v_rows jsonb;
  v_checked int := 0;
  v_inconsistent int := 0;
BEGIN
  IF NOT (public.is_admin_user() IS TRUE OR COALESCE(auth.role(),'') = 'service_role') THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can reconcile wallet/journal balances.';
  END IF;

  WITH comm AS (
    SELECT c.id, c.name, COALESCE(c.wallet_balance,0)::bigint AS stored
    FROM public.communities c
    WHERE (p_community_id IS NULL OR c.id = p_community_id)
  ),
  j AS (
    SELECT community_id, COALESCE(SUM(amount),0)::bigint AS journal_sum
    FROM public.financial_journal
    WHERE account_kind = 'organizer_wallet'
      AND (p_community_id IS NULL OR community_id = p_community_id)
    GROUP BY community_id
  ),
  merged AS (
    SELECT comm.id, comm.name, comm.stored,
           COALESCE(j.journal_sum,0) AS journal_sum,
           comm.stored - COALESCE(j.journal_sum,0) AS delta
    FROM comm LEFT JOIN j ON j.community_id = comm.id
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'community_id', id, 'name', name, 'stored', stored,
           'journal_sum', journal_sum, 'delta', delta,
           'status', CASE WHEN delta = 0 THEN 'healthy' ELSE 'inconsistency' END
         ) ORDER BY abs(delta) DESC, name), '[]'::jsonb),
         COUNT(*), COUNT(*) FILTER (WHERE delta <> 0)
    INTO v_rows, v_checked, v_inconsistent
  FROM merged;

  RETURN jsonb_build_object(
    'ok', true, 'checked_at', clock_timestamp(),
    'communities_checked', v_checked, 'inconsistent', v_inconsistent,
    'overall', CASE WHEN v_inconsistent = 0 THEN 'healthy' ELSE 'inconsistency' END,
    'communities', v_rows);
END $fn$;

-- Watchdog: open a deduplicated critical alert per drifting community and
-- auto-resolve the alert once that community balances again.
CREATE OR REPLACE FUNCTION public.detect_wallet_journal_drift()
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE
  v_report jsonb;
  v_row jsonb;
  v_opened int := 0;
  v_resolved int := 0;
  v_key text;
BEGIN
  IF NOT (public.is_admin_user() IS TRUE OR COALESCE(auth.role(),'') = 'service_role') THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can run drift detection.';
  END IF;

  v_report := public.reconcile_wallet_journal(NULL);

  -- 1. Open an alert for each inconsistency that is not already flagged.
  FOR v_row IN SELECT * FROM jsonb_array_elements(v_report->'communities') WHERE value->>'status' = 'inconsistency'
  LOOP
    v_key := 'wallet_journal_mismatch:' || (v_row->>'community_id');
    IF NOT EXISTS (
      SELECT 1 FROM public.admin_alerts
      WHERE status IN ('open','acknowledged') AND details->>'dedupe_key' = v_key
    ) THEN
      INSERT INTO public.admin_alerts (severity, category, title, details, status)
      VALUES ('critical','ops','Wallet/journal balance mismatch',
        jsonb_build_object('dedupe_key', v_key,
          'community_id', v_row->>'community_id', 'community_name', v_row->>'name',
          'stored_wallet', v_row->'stored', 'journal_sum', v_row->'journal_sum',
          'delta', v_row->'delta',
          'message', 'Stored wallet balance does not equal the sum of organizer journal legs. Investigate before any payout; correct only via an MFA + evidence journal correction.'),
        'open');
      v_opened := v_opened + 1;
    END IF;
  END LOOP;

  -- 2. Auto-resolve flagged communities that are now healthy (REC-9).
  WITH healthy_keys AS (
    SELECT 'wallet_journal_mismatch:' || (value->>'community_id') AS k
    FROM jsonb_array_elements(v_report->'communities') WHERE value->>'status' = 'healthy'
  ),
  resolved AS (
    UPDATE public.admin_alerts a
    SET status='resolved', resolved_at=clock_timestamp()
    WHERE a.status IN ('open','acknowledged')
      AND a.details->>'dedupe_key' LIKE 'wallet_journal_mismatch:%'
      AND a.details->>'dedupe_key' IN (SELECT k FROM healthy_keys)
    RETURNING 1
  )
  SELECT COUNT(*) INTO v_resolved FROM resolved;

  RETURN jsonb_build_object('ok', true,
    'communities_checked', v_report->'communities_checked',
    'inconsistent', v_report->'inconsistent',
    'alerts_opened', v_opened, 'alerts_resolved', v_resolved);
END $fn$;

REVOKE ALL ON FUNCTION public.reconcile_wallet_journal(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.detect_wallet_journal_drift() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_wallet_journal(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.detect_wallet_journal_drift() TO service_role;
