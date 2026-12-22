-- ============================================================================
-- Defect CHIGZO-M-08: unify payout availability / refund liability reserves.
--
-- Single source of truth: compute_refund_liability_breakdown() derives open
-- refund and pending clawback obligations from the immutable
-- payment_refund_history / refund_clawbacks / payment_sales ledgers.
-- compute_community_payout_availability() consumes it, and admin payout
-- reconfirmation, refund liability summary, financial observability KPIs, and
-- financial reconciliation all consume the canonical availability result.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.compute_refund_liability_breakdown(
  p_community_id uuid,
  p_event_id uuid DEFAULT NULL::uuid
)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_result JSONB;
BEGIN
  WITH deduped_prh AS (
    SELECT DISTINCT ON (COALESCE(prh.razorpay_refund_id, prh.id::TEXT))
      prh.id, prh.sale_id, prh.event_id, prh.organizer_clawed, prh.refund_amount,
      prh.amount, prh.refund_status, prh.created_at
    FROM public.payment_refund_history prh
    JOIN public.events e ON e.id = prh.event_id
    WHERE e.community_id = p_community_id
      AND (p_event_id IS NULL OR prh.event_id = p_event_id)
    ORDER BY COALESCE(prh.razorpay_refund_id, prh.id::TEXT), prh.created_at DESC
  ),
  refund_row_obligations AS (
    SELECT
      d.id,
      d.sale_id,
      d.refund_status,
      GREATEST(
        COALESCE(d.organizer_clawed, 0),
        COALESCE(CASE WHEN cb.state IN ('pending', 'done') THEN cb.amount ELSE 0 END, 0),
        CASE
          WHEN COALESCE(d.organizer_clawed, 0) = 0
            AND cb.id IS NULL
            AND s.id IS NOT NULL
            THEN LEAST(COALESCE(d.refund_amount, d.amount, 0), COALESCE(s.ticket_amount, 0))
          ELSE 0
        END
      )::BIGINT AS row_obligation
    FROM deduped_prh d
    LEFT JOIN public.payment_sales s ON s.id = d.sale_id
    LEFT JOIN public.refund_clawbacks cb ON cb.refund_id = d.id AND cb.state IN ('pending', 'done')
  ),
  per_sale AS (
    SELECT
      r.sale_id,
      SUM(r.row_obligation)::BIGINT AS total_obligation,
      SUM(CASE WHEN COALESCE(r.refund_status, '') = 'processed' THEN r.row_obligation ELSE 0 END)::BIGINT AS processed_obligation
    FROM refund_row_obligations r
    WHERE r.sale_id IS NOT NULL
    GROUP BY r.sale_id
  ),
  done_debits AS (
    SELECT cb.sale_id, SUM(cb.amount)::BIGINT AS amount
    FROM public.refund_clawbacks cb
    WHERE cb.community_id = p_community_id
      AND cb.state = 'done'
      AND (p_event_id IS NULL OR cb.event_id = p_event_id)
    GROUP BY cb.sale_id
  ),
  sale_remaining AS (
    SELECT
      s.id AS sale_id,
      LEAST(GREATEST(s.ticket_amount::BIGINT, 0), COALESCE(ps.total_obligation, 0)) AS obligation,
      LEAST(GREATEST(s.ticket_amount::BIGINT, 0), COALESCE(ps.processed_obligation, 0)) AS processed_obligation,
      COALESCE(dd.amount, 0)::BIGINT AS done_amount
    FROM public.payment_sales s
    LEFT JOIN per_sale ps ON ps.sale_id = s.id
    LEFT JOIN done_debits dd ON dd.sale_id = s.id
    WHERE s.community_id = p_community_id
      AND (p_event_id IS NULL OR s.event_id = p_event_id)
  ),
  sale_liability AS (
    SELECT
      sale_id,
      GREATEST(0, obligation - done_amount)::BIGINT AS total_remaining,
      GREATEST(0, LEAST(obligation, processed_obligation) - done_amount)::BIGINT AS processed_remaining
    FROM sale_remaining
    WHERE obligation > 0
  ),
  sale_totals AS (
    SELECT
      COALESCE(SUM(total_remaining - processed_remaining), 0)::BIGINT AS open_refunds,
      COUNT(*) FILTER (WHERE total_remaining - processed_remaining > 0)::INTEGER AS open_refund_count,
      COALESCE(SUM(processed_remaining), 0)::BIGINT AS clawback_pending,
      COUNT(*) FILTER (WHERE processed_remaining > 0)::INTEGER AS clawback_pending_count
    FROM sale_liability
  ),
  orphan_rows AS (
    SELECT
      GREATEST(COALESCE(d.organizer_clawed, 0), 0)::BIGINT AS remaining,
      COALESCE(d.refund_status, '') = 'processed' AS is_processed
    FROM deduped_prh d
    WHERE d.sale_id IS NULL
  ),
  orphan_totals AS (
    SELECT
      COALESCE(SUM(CASE WHEN NOT is_processed THEN remaining ELSE 0 END), 0)::BIGINT AS open_refunds,
      COUNT(*) FILTER (WHERE NOT is_processed AND remaining > 0)::INTEGER AS open_refund_count,
      COALESCE(SUM(CASE WHEN is_processed THEN remaining ELSE 0 END), 0)::BIGINT AS clawback_pending,
      COUNT(*) FILTER (WHERE is_processed AND remaining > 0)::INTEGER AS clawback_pending_count
    FROM orphan_rows
    WHERE remaining > 0
  )
  SELECT jsonb_build_object(
    'open_refunds', (st.open_refunds + ot.open_refunds)::BIGINT,
    'open_refund_count', (st.open_refund_count + ot.open_refund_count)::INTEGER,
    'clawback_pending', (st.clawback_pending + ot.clawback_pending)::BIGINT,
    'clawback_pending_count', (st.clawback_pending_count + ot.clawback_pending_count)::INTEGER,
    'total_liability', (st.open_refunds + ot.open_refunds + st.clawback_pending + ot.clawback_pending)::BIGINT
  )
  INTO v_result
  FROM sale_totals st
  CROSS JOIN orphan_totals ot;

  RETURN COALESCE(v_result, jsonb_build_object(
    'open_refunds', 0, 'open_refund_count', 0,
    'clawback_pending', 0, 'clawback_pending_count', 0,
    'total_liability', 0
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.compute_refund_liability_breakdown(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_refund_liability_breakdown(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.compute_community_payout_availability(
  p_community_id uuid,
  p_exclude_payout_id uuid DEFAULT NULL::uuid
)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_wallet BIGINT := 0;
  v_locked BIGINT := 0;
  v_liability JSONB;
  v_clawback_remaining BIGINT := 0;
  v_open_refund_liability BIGINT := 0;
  v_uncommitted BIGINT := 0;
BEGIN
  SELECT COALESCE(wallet_balance, 0)::BIGINT INTO v_wallet
  FROM public.communities WHERE id = p_community_id;

  SELECT COALESCE(SUM(amount), 0)::BIGINT INTO v_locked
  FROM public.payout_items
  WHERE community_id = p_community_id
    AND status IN ('pending_confirmation', 'disputed')
    AND (p_exclude_payout_id IS NULL OR id <> p_exclude_payout_id);

  v_liability := public.compute_refund_liability_breakdown(p_community_id, NULL);
  v_open_refund_liability := COALESCE((v_liability->>'open_refunds')::BIGINT, 0);
  v_clawback_remaining := COALESCE((v_liability->>'total_liability')::BIGINT, 0);

  v_uncommitted := GREATEST(0, v_wallet - v_locked - v_clawback_remaining);

  RETURN jsonb_build_object(
    'stored_wallet_balance', v_wallet,
    'locked_payouts', v_locked,
    'pending_clawback_liability', v_clawback_remaining,
    'pending_clawback_count', (
      COALESCE((v_liability->>'open_refund_count')::INTEGER, 0)
      + COALESCE((v_liability->>'clawback_pending_count')::INTEGER, 0)
    ),
    'open_refund_liability', v_open_refund_liability,
    'open_refund_count', COALESCE((v_liability->>'open_refund_count')::INTEGER, 0),
    'uncommitted_balance', v_uncommitted
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.compute_community_payout_availability(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_community_payout_availability(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_refund_liability_summary(
  p_community_id uuid,
  p_event_id uuid DEFAULT NULL::uuid
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can view refund liabilities.';
  END IF;

  RETURN public.compute_refund_liability_breakdown(p_community_id, p_event_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_refund_liability_summary(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_refund_liability_summary(uuid, uuid) TO authenticated, service_role;


CREATE OR REPLACE FUNCTION public.admin_request_payout_reconfirmation(p_payout_id uuid, p_admin_notes text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_payout_community_id UUID;
  v_community RECORD;
  v_payout RECORD;
  v_clean_notes TEXT;
  v_event_avail JSONB;
  v_comm_avail JSONB;
  v_event_available BIGINT := 0;
  v_uncommitted_balance BIGINT := 0;
  v_locked_payouts BIGINT := 0;
  v_clawback_pending BIGINT := 0;
  v_open_refund_liability BIGINT := 0;
  v_stored_wallet BIGINT := 0;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can request payout reconfirmation.';
  END IF;

  v_clean_notes := TRIM(COALESCE(p_admin_notes, ''));
  IF LENGTH(v_clean_notes) < 10 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Resolution audit notes are required (minimum 10 characters).');
  END IF;

  SELECT pi.community_id INTO v_payout_community_id
  FROM public.payout_items pi
  WHERE pi.id = p_payout_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.');
  END IF;

  -- Level 1: Lock community row FOR UPDATE
  SELECT c.* INTO v_community
  FROM public.communities c
  WHERE c.id = v_payout_community_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Community not found.');
  END IF;

  -- Level 3: Lock payout_items row FOR UPDATE
  SELECT pi.* INTO v_payout
  FROM public.payout_items pi
  WHERE pi.id = p_payout_id
  FOR UPDATE;

  IF v_payout.status != 'disputed' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'invalid_payout_status',
      'message', format('Only disputed payouts can be reconfirmed (current status: %s).', v_payout.status)
    );
  END IF;

  -- Event-level availability (when payout is scoped to an event): same
  -- canonical formula used for manual payout recording / reissue.
  IF v_payout.event_id IS NOT NULL THEN
    v_event_avail := public.compute_event_payout_availability(v_payout.event_id, p_payout_id);
    v_event_available := COALESCE((v_event_avail->>'available_payable')::BIGINT, 0);
    IF v_payout.amount > v_event_available THEN
      RETURN jsonb_build_object(
        'ok', false,
        'error', 'insufficient_event_payable_balance',
        'message', format(
          'Requested payout amount (₹%s) exceeds available uncommitted event balance (₹%s). In-flight payouts and refunds still owed to customers are reserved.',
          to_char(v_payout.amount / 100.0, 'FM999999990.00'),
          to_char(v_event_available / 100.0, 'FM999999990.00')
        ),
        'event_available_payable', v_event_available,
        'event_gross_earned', COALESCE((v_event_avail->>'gross_organizer_share')::BIGINT, 0) - COALESCE((v_event_avail->>'refund_debits')::BIGINT, 0),
        'event_refund_debits', COALESCE((v_event_avail->>'refund_debits')::BIGINT, 0),
        'event_open_refunds', 0,
        'event_settled_payouts', COALESCE((v_event_avail->>'settled_payouts')::BIGINT, 0),
        'event_locked_payouts', COALESCE((v_event_avail->>'locked_payouts')::BIGINT, 0),
        'attended_retained_share', COALESCE((v_event_avail->>'attended_retained_share')::BIGINT, 0)
      );
    END IF;
  END IF;

  -- Level 2: community canonical uncommitted balance, excluding this payout
  -- from locked payouts and reserving pending refund/clawback liabilities.
  v_comm_avail := public.compute_community_payout_availability(v_payout_community_id, p_payout_id);
  v_uncommitted_balance := COALESCE((v_comm_avail->>'uncommitted_balance')::BIGINT, 0);
  v_locked_payouts := COALESCE((v_comm_avail->>'locked_payouts')::BIGINT, 0);
  v_clawback_pending := COALESCE((v_comm_avail->>'pending_clawback_liability')::BIGINT, 0);
  v_open_refund_liability := COALESCE((v_comm_avail->>'open_refund_liability')::BIGINT, 0);
  v_stored_wallet := COALESCE((v_comm_avail->>'stored_wallet_balance')::BIGINT, 0);

  IF v_payout.amount > v_uncommitted_balance THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'insufficient_uncommitted_balance',
      'message', format('Cannot request reconfirmation: ₹%s exceeds available uncommitted wallet balance (%s paise).', v_payout.amount, v_uncommitted_balance),
      'uncommitted_balance', v_uncommitted_balance,
      'locked_payouts', v_locked_payouts,
      'pending_clawback_liability', v_clawback_pending,
      'clawback_pending', v_clawback_pending,
      'open_refund_liability', v_open_refund_liability,
      'stored_wallet_balance', v_stored_wallet
    );
  END IF;

  -- Update the same row: move to pending_confirmation
  UPDATE public.payout_items
  SET status = 'pending_confirmation',
      resolution_notes = 'Re-confirmation requested: ' || v_clean_notes,
      resolved_at = NULL,
      updated_at = now()
  WHERE id = p_payout_id;

  -- Audit
  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('payout_reconfirmation_requested', jsonb_build_object(
    'payout_id', p_payout_id,
    'community_id', v_payout_community_id,
    'amount', v_payout.amount,
    'utr', v_payout.utr,
    'admin_id', auth.uid(),
    'notes', v_clean_notes,
    'pending_clawback_liability', v_clawback_pending,
    'uncommitted_balance', v_uncommitted_balance - v_payout.amount
  ));

  RETURN jsonb_build_object(
    'ok', true,
    'payout_id', p_payout_id,
    'amount', v_payout.amount,
    'status', 'pending_confirmation',
    'message', 'Re-confirmation requested. The organizer will receive a confirmation request.'
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_request_payout_reconfirmation(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_request_payout_reconfirmation(uuid, text) TO authenticated, service_role;


CREATE OR REPLACE FUNCTION public.get_financial_observability_kpis()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_is_authorized BOOLEAN;
  v_stored_wallet BIGINT := 0;
  v_pending_payouts BIGINT := 0;
  v_disputed_payouts BIGINT := 0;
  v_disputed_count INTEGER := 0;
  v_total_communities INTEGER := 0;
  v_pending_queue_count INTEGER := 0;
  v_total_pending_clawbacks BIGINT := 0;
  v_total_uncommitted BIGINT := 0;
  v_system_health TEXT := 'HEALTHY';
BEGIN
  -- Strict privilege check: Platform admin or service_role
  v_is_authorized := (
    public.is_admin_user() IS TRUE
    OR COALESCE(auth.role(), '') = 'service_role'
  );

  IF v_is_authorized IS NOT TRUE THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can view financial observability KPIs.';
  END IF;

  -- 1. Communities wallet balance + canonical availability reserves
  SELECT
    COALESCE(SUM(COALESCE(c.wallet_balance, 0)), 0)::BIGINT,
    COUNT(*)::INTEGER,
    COALESCE(SUM(COALESCE((av.avail->>'pending_clawback_liability')::BIGINT, 0)), 0)::BIGINT,
    COALESCE(SUM(COALESCE((av.avail->>'uncommitted_balance')::BIGINT, 0)), 0)::BIGINT
  INTO v_stored_wallet, v_total_communities, v_total_pending_clawbacks, v_total_uncommitted
  FROM public.communities c
  CROSS JOIN LATERAL (
    SELECT public.compute_community_payout_availability(c.id, NULL) AS avail
  ) av;

  -- 2. Payout states
  SELECT
    COALESCE(SUM(CASE WHEN status = 'pending_confirmation' THEN amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN status = 'disputed' THEN amount ELSE 0 END), 0),
    COUNT(*) FILTER (WHERE status = 'disputed')
  INTO v_pending_payouts, v_disputed_payouts, v_disputed_count
  FROM public.payout_items;

  -- 3. Incomplete cancellation / refund tasks
  SELECT COUNT(*)
  INTO v_pending_queue_count
  FROM public.refund_task_queue
  WHERE status IN ('failed', 'uncertain', 'manual_review');

  -- Health classification
  IF v_disputed_count > 0 OR v_pending_queue_count > 0 THEN
    v_system_health := 'WARNING';
  END IF;

  IF (v_pending_payouts + v_disputed_payouts + v_total_pending_clawbacks) > v_stored_wallet THEN
    v_system_health := 'CRITICAL';
  END IF;

  RETURN jsonb_build_object(
    'system_health', v_system_health,
    'total_stored_wallet_paise', v_stored_wallet,
    'total_pending_payouts_paise', v_pending_payouts,
    'total_disputed_payouts_paise', v_disputed_payouts,
    'total_pending_clawbacks_paise', v_total_pending_clawbacks,
    'total_uncommitted_payable_paise', v_total_uncommitted,
    'disputed_payouts_count', v_disputed_count,
    'alert_queue_tasks_count', v_pending_queue_count,
    'total_communities_count', v_total_communities,
    'timestamp', clock_timestamp()
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.get_financial_observability_kpis() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_financial_observability_kpis() TO authenticated, service_role;


CREATE OR REPLACE FUNCTION public.run_financial_reconciliation_base(p_community_id uuid DEFAULT NULL::uuid, p_batch_limit integer DEFAULT 1000)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_is_authorized BOOLEAN;
  v_timestamp TIMESTAMPTZ := clock_timestamp();
  v_total_communities INTEGER := 0;
  v_clean_communities INTEGER := 0;
  v_discrepant_communities INTEGER := 0;
  v_total_payments INTEGER := 0;
  v_total_refunds INTEGER := 0;
  v_total_payouts INTEGER := 0;

  -- Global aggregates
  v_gross_revenue_paise BIGINT := 0;
  v_platform_fee_paise BIGINT := 0;
  v_organizer_share_paise BIGINT := 0;
  v_customer_refunds_paise BIGINT := 0;
  v_organizer_refund_debits_paise BIGINT := 0;
  v_confirmed_payouts_paise BIGINT := 0;
  v_pending_payouts_paise BIGINT := 0;
  v_disputed_payouts_paise BIGINT := 0;
  v_total_stored_wallet_paise BIGINT := 0;
  v_total_uncommitted_payable_paise BIGINT := 0;

  v_community_recon JSONB := '[]'::JSONB;
  v_payment_discrepancies JSONB := '[]'::JSONB;
  v_refund_discrepancies JSONB := '[]'::JSONB;
  v_settlement_discrepancies JSONB := '[]'::JSONB;
BEGIN
  -- Strict privilege check: Platform admin or service_role
  v_is_authorized := (
    public.is_admin_user() IS TRUE
    OR COALESCE(auth.role(), '') = 'service_role'
  );

  IF v_is_authorized IS NOT TRUE THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can run financial reconciliation.';
  END IF;

  -- --------------------------------------------------------------------------
  -- 1. THREE-WAY WALLET RECONCILIATION PER COMMUNITY
  -- --------------------------------------------------------------------------
  WITH target_communities AS (
    SELECT c.id, c.name, COALESCE(c.wallet_balance, 0) AS stored_wallet
    FROM public.communities c
    WHERE (p_community_id IS NULL OR c.id = p_community_id)
    ORDER BY c.name ASC
    LIMIT p_batch_limit
  ),
  community_availability AS (
    SELECT tc.id AS comm_id,
           public.compute_community_payout_availability(tc.id, NULL) AS avail
    FROM target_communities tc
  ),
  community_audit_credits AS (
    SELECT
      (pal.details->>'community_id')::UUID AS comm_id,
      COALESCE(SUM((pal.details->>'amount')::BIGINT), 0) AS total_credits
    FROM public.payment_audit_log pal
    WHERE pal.action IN ('wallet_credited', 'payout_stuck_refunded', 'wallet_refunded')
      AND pal.details->>'community_id' IS NOT NULL
      AND (p_community_id IS NULL OR (pal.details->>'community_id')::UUID = p_community_id)
    GROUP BY (pal.details->>'community_id')::UUID
  ),
  community_audit_debits AS (
    SELECT
      (pal.details->>'community_id')::UUID AS comm_id,
      COALESCE(SUM((pal.details->>'amount')::BIGINT), 0) AS total_debits
    FROM public.payment_audit_log pal
    WHERE pal.action = 'wallet_debited'
      AND pal.details->>'community_id' IS NOT NULL
      AND (p_community_id IS NULL OR (pal.details->>'community_id')::UUID = p_community_id)
    GROUP BY (pal.details->>'community_id')::UUID
  ),
  community_sales_earned AS (
    SELECT
      (pal.details->>'community_id')::UUID AS comm_id,
      COALESCE(SUM((pal.details->>'amount')::BIGINT), 0) AS organizer_sales_earned
    FROM public.payment_audit_log pal
    WHERE pal.action = 'wallet_credited'
      AND pal.details->>'community_id' IS NOT NULL
      AND (p_community_id IS NULL OR (pal.details->>'community_id')::UUID = p_community_id)
    GROUP BY (pal.details->>'community_id')::UUID
  ),
  community_primary_sales AS (
    SELECT
      s.community_id AS comm_id,
      COALESCE(SUM(s.ticket_amount), 0)::BIGINT AS organizer_sales_earned,
      COALESCE(SUM(s.gross_amount), 0)::BIGINT AS gross_sales,
      COALESCE(SUM(s.platform_fee), 0)::BIGINT AS platform_fees_collected,
      COUNT(s.id) AS payment_count
    FROM public.payment_sales s
    WHERE (p_community_id IS NULL OR s.community_id = p_community_id)
    GROUP BY s.community_id
  ),
  deduped_prh AS (
    SELECT DISTINCT ON (COALESCE(prh.razorpay_refund_id, prh.id::TEXT))
      prh.*
    FROM public.payment_refund_history prh
    ORDER BY COALESCE(prh.razorpay_refund_id, prh.id::TEXT), prh.created_at DESC
  ),
  ranked_refunds AS (
    SELECT d.*,
      CASE
        WHEN d.sale_id IS NULL THEN 1
        ELSE ROW_NUMBER() OVER (
          PARTITION BY d.sale_id
          ORDER BY
            CASE COALESCE(d.refund_status, 'processed')
              WHEN 'processed' THEN 0
              WHEN 'pending' THEN 1
              WHEN 'queued' THEN 1
              WHEN 'requested' THEN 1
              WHEN 'failed' THEN 2
              ELSE 3
            END,
            d.created_at DESC,
            d.id DESC
        )
      END AS sale_rank
    FROM deduped_prh d
  ),
  effective_prh AS (
    SELECT * FROM ranked_refunds WHERE sale_id IS NULL OR sale_rank = 1
  ),
  calculated_refund_debits AS (
    SELECT
      d.id,
      d.payment_id,
      COALESCE(d.community_id, e.community_id) AS comm_id,
      COALESCE(d.refund_amount, d.amount) AS customer_refund_amount,
      GREATEST(0, LEAST(
        COALESCE(s.ticket_amount, 0),
        COALESCE(
          NULLIF(d.organizer_clawed, 0),
          LEAST(COALESCE(d.refund_amount, d.amount, 0), COALESCE(s.ticket_amount, 0))
        )
      ))::BIGINT AS organizer_refund_debit
    FROM effective_prh d
    JOIN public.events e ON e.id = d.event_id
    LEFT JOIN public.payment_sales s ON s.id = d.sale_id
    WHERE (p_community_id IS NULL OR e.community_id = p_community_id)
  ),
  community_refund_totals AS (
    SELECT
      crd.comm_id,
      COALESCE(SUM(crd.customer_refund_amount), 0)::BIGINT AS total_customer_refunds,
      COALESCE(SUM(crd.organizer_refund_debit), 0)::BIGINT AS total_organizer_refund_debits,
      COUNT(crd.id) AS refund_count
    FROM calculated_refund_debits crd
    GROUP BY crd.comm_id
  ),
  community_payout_totals AS (
    SELECT
      pi.community_id AS comm_id,
      COALESCE(SUM(CASE WHEN pi.status = 'success' THEN pi.amount ELSE 0 END), 0)::BIGINT AS confirmed_payouts,
      COALESCE(SUM(CASE WHEN pi.status = 'pending_confirmation' THEN pi.amount ELSE 0 END), 0)::BIGINT AS pending_payouts,
      COALESCE(SUM(CASE WHEN pi.status = 'disputed' THEN pi.amount ELSE 0 END), 0)::BIGINT AS disputed_payouts,
      COUNT(pi.id) AS payout_count
    FROM public.payout_items pi
    WHERE (p_community_id IS NULL OR pi.community_id = p_community_id)
    GROUP BY pi.community_id
  ),
  community_reconciled AS (
    SELECT
      tc.id AS community_id,
      tc.name AS community_name,
      tc.stored_wallet::BIGINT AS stored_wallet_balance,
      (COALESCE(cac.total_credits, 0) - COALESCE(cad.total_debits, 0))::BIGINT AS audit_ledger_balance,
      (COALESCE(cps.organizer_sales_earned, 0) - COALESCE(crt.total_organizer_refund_debits, 0) - COALESCE(cpt.confirmed_payouts, 0))::BIGINT AS primary_transaction_balance,
      COALESCE(cpt.pending_payouts, 0)::BIGINT AS in_flight_pending_payouts,
      COALESCE(cpt.disputed_payouts, 0)::BIGINT AS disputed_payouts,
      COALESCE((ca.avail->>'pending_clawback_liability')::BIGINT, 0)::BIGINT AS pending_clawback_liability,
      COALESCE((ca.avail->>'uncommitted_balance')::BIGINT, 0)::BIGINT AS uncommitted_wallet_balance,
      COALESCE(cps.gross_sales, 0)::BIGINT AS gross_sales,
      COALESCE(cps.platform_fees_collected, 0)::BIGINT AS platform_fees,
      COALESCE(cps.organizer_sales_earned, 0)::BIGINT AS organizer_sales_earned,
      COALESCE(crt.total_customer_refunds, 0)::BIGINT AS customer_refunds,
      COALESCE(crt.total_organizer_refund_debits, 0)::BIGINT AS organizer_refund_debits,
      COALESCE(cpt.confirmed_payouts, 0)::BIGINT AS confirmed_payouts,
      COALESCE(cps.payment_count, 0) AS payment_count,
      COALESCE(crt.refund_count, 0) AS refund_count,
      COALESCE(cpt.payout_count, 0) AS payout_count
    FROM target_communities tc
    LEFT JOIN community_availability ca ON ca.comm_id = tc.id
    LEFT JOIN community_audit_credits cac ON cac.comm_id = tc.id
    LEFT JOIN community_audit_debits cad ON cad.comm_id = tc.id
    LEFT JOIN community_primary_sales cps ON cps.comm_id = tc.id
    LEFT JOIN community_sales_earned cse ON cse.comm_id = tc.id
    LEFT JOIN community_refund_totals crt ON crt.comm_id = tc.id
    LEFT JOIN community_payout_totals cpt ON cpt.comm_id = tc.id
  ),
  evaluated_communities AS (
    SELECT
      cr.*,
      (cr.stored_wallet_balance - cr.audit_ledger_balance)::BIGINT AS stored_vs_ledger_diff,
      (cr.stored_wallet_balance - cr.primary_transaction_balance)::BIGINT AS stored_vs_primary_diff,
      (cr.audit_ledger_balance - cr.primary_transaction_balance)::BIGINT AS ledger_vs_primary_diff,
      CASE
        WHEN cr.stored_wallet_balance = cr.primary_transaction_balance
         AND cr.stored_wallet_balance = cr.audit_ledger_balance
         AND (cr.in_flight_pending_payouts + cr.disputed_payouts) <= cr.stored_wallet_balance
         AND cr.disputed_payouts = 0
        THEN 'CLEAN'
        ELSE 'DISCREPANCY'
      END AS status,
      ARRAY_REMOVE(ARRAY[
        CASE WHEN cr.stored_wallet_balance != cr.primary_transaction_balance THEN 'STORED_VS_PRIMARY_MISMATCH' END,
        CASE WHEN cr.stored_wallet_balance = cr.primary_transaction_balance AND cr.audit_ledger_balance != cr.stored_wallet_balance THEN 'LEGACY_UNAUDITED_CREDITS' END,
        CASE WHEN (cr.in_flight_pending_payouts + cr.disputed_payouts) > cr.stored_wallet_balance THEN 'LOCKED_PAYOUTS_EXCEED_WALLET' END,
        CASE WHEN cr.disputed_payouts > 0 THEN 'HAS_DISPUTED_PAYOUTS' END
      ], NULL) AS discrepancy_types
    FROM community_reconciled cr
  )
  SELECT
    COALESCE(jsonb_agg(
      jsonb_build_object(
        'community_id', ec.community_id,
        'community_name', ec.community_name,
        'stored_wallet_balance', ec.stored_wallet_balance,
        'audit_ledger_balance', ec.audit_ledger_balance,
        'primary_transaction_balance', ec.primary_transaction_balance,
        'in_flight_pending_payouts', ec.in_flight_pending_payouts,
        'disputed_payouts', ec.disputed_payouts,
        'pending_clawback_liability', ec.pending_clawback_liability,
        'uncommitted_wallet_balance', ec.uncommitted_wallet_balance,
        'status', ec.status,
        'stored_vs_ledger_diff', ec.stored_vs_ledger_diff,
        'stored_vs_primary_diff', ec.stored_vs_primary_diff,
        'ledger_vs_primary_diff', ec.ledger_vs_primary_diff,
        'discrepancy_types', ec.discrepancy_types,
        'metrics', jsonb_build_object(
          'gross_sales', ec.gross_sales,
          'platform_fees', ec.platform_fees,
          'organizer_sales_earned', ec.organizer_sales_earned,
          'customer_refunds', ec.customer_refunds,
          'organizer_refund_debits', ec.organizer_refund_debits,
          'confirmed_payouts', ec.confirmed_payouts,
          'payment_count', ec.payment_count,
          'refund_count', ec.refund_count,
          'payout_count', ec.payout_count
        )
      )
      ORDER BY
        CASE WHEN ec.status = 'DISCREPANCY' THEN 0 ELSE 1 END,
        ec.community_name ASC
    ), '[]'::JSONB),
    COUNT(*),
    COUNT(*) FILTER (WHERE ec.status = 'CLEAN'),
    COUNT(*) FILTER (WHERE ec.status = 'DISCREPANCY'),
    COALESCE(SUM(ec.gross_sales), 0),
    COALESCE(SUM(ec.platform_fees), 0),
    COALESCE(SUM(ec.organizer_sales_earned), 0),
    COALESCE(SUM(ec.customer_refunds), 0),
    COALESCE(SUM(ec.organizer_refund_debits), 0),
    COALESCE(SUM(ec.confirmed_payouts), 0),
    COALESCE(SUM(ec.in_flight_pending_payouts), 0),
    COALESCE(SUM(ec.disputed_payouts), 0),
    COALESCE(SUM(ec.stored_wallet_balance), 0),
    COALESCE(SUM(ec.uncommitted_wallet_balance), 0),
    COALESCE(SUM(ec.payment_count), 0),
    COALESCE(SUM(ec.refund_count), 0),
    COALESCE(SUM(ec.payout_count), 0)
  INTO
    v_community_recon,
    v_total_communities,
    v_clean_communities,
    v_discrepant_communities,
    v_gross_revenue_paise,
    v_platform_fee_paise,
    v_organizer_share_paise,
    v_customer_refunds_paise,
    v_organizer_refund_debits_paise,
    v_confirmed_payouts_paise,
    v_pending_payouts_paise,
    v_disputed_payouts_paise,
    v_total_stored_wallet_paise,
    v_total_uncommitted_payable_paise,
    v_total_payments,
    v_total_refunds,
    v_total_payouts
  FROM evaluated_communities ec;

  -- --------------------------------------------------------------------------
  -- 2. PAYMENT DISCREPANCY AUDIT
  -- --------------------------------------------------------------------------
  WITH flagged_payments AS (
    -- 2.1 Orphan Payments (no registration)
    SELECT
      p.id AS payment_id,
      p.razorpay_payment_id,
      p.amount,
      p.status,
      'ORPHAN_PAYMENT' AS discrepancy_type,
      'Payment record exists without a corresponding registration' AS discrepancy_details,
      NULL::UUID AS community_id,
      p.created_at
    FROM public.payments p
    WHERE p.registration_id IS NULL
       OR NOT EXISTS (SELECT 1 FROM public.registrations r WHERE r.id = p.registration_id)

    UNION ALL

    -- 2.2 Payment Without Confirmed Registration
    SELECT
      p.id AS payment_id,
      p.razorpay_payment_id,
      p.amount,
      p.status,
      'PAYMENT_WITHOUT_CONFIRMED_REGISTRATION' AS discrepancy_type,
      ('Payment marked success but registration status is ' || COALESCE(r.status, 'missing')) AS discrepancy_details,
      e.community_id,
      p.created_at
    FROM public.payments p
    JOIN public.registrations r ON r.id = p.registration_id
    JOIN public.events e ON e.id = r.event_id
    WHERE p.status = 'success'
      AND r.status NOT IN ('confirmed', 'attended', 'cancelled')
      AND (p_community_id IS NULL OR e.community_id = p_community_id)

    UNION ALL

    -- 2.3 Duplicate Payment IDs
    SELECT
      p.id AS payment_id,
      p.razorpay_payment_id,
      p.amount,
      p.status,
      'DUPLICATE_PAYMENT_ID' AS discrepancy_type,
      ('Duplicate razorpay_payment_id reused across multiple payment rows: ' || p.razorpay_payment_id) AS discrepancy_details,
      e.community_id,
      p.created_at
    FROM public.payments p
    LEFT JOIN public.registrations r ON r.id = p.registration_id
    LEFT JOIN public.events e ON e.id = r.event_id
    WHERE p.razorpay_payment_id IS NOT NULL
      AND (p_community_id IS NULL OR e.community_id = p_community_id)
      AND EXISTS (
        SELECT 1 FROM public.payments p2
        WHERE p2.razorpay_payment_id = p.razorpay_payment_id
          AND p2.id <> p.id
      )

    UNION ALL

    -- 2.4 Currency Amount / Fee Split Mismatch
    SELECT
      p.id AS payment_id,
      p.razorpay_payment_id,
      p.amount,
      p.status,
      'SPLIT_AMOUNT_MISMATCH' AS discrepancy_type,
      ('Total amount ' || p.amount || ' != organizer_share ' || COALESCE(p.organizer_share, 0) || ' + platform_fee ' || COALESCE(p.platform_fee, 0)) AS discrepancy_details,
      e.community_id,
      p.created_at
    FROM public.payments p
    JOIN public.registrations r ON r.id = p.registration_id
    JOIN public.events e ON e.id = r.event_id
    WHERE (p.organizer_share IS NOT NULL OR p.platform_fee IS NOT NULL)
      AND p.amount <> (COALESCE(p.organizer_share, 0) + COALESCE(p.platform_fee, 0))
      AND (p_community_id IS NULL OR e.community_id = p_community_id)

    UNION ALL

    -- 2.5 Stuck Pending Payments (> 24 hours)
    SELECT
      p.id AS payment_id,
      p.razorpay_payment_id,
      p.amount,
      p.status,
      'STUCK_PENDING_PAYMENT' AS discrepancy_type,
      ('Payment pending for > 24 hours without capture or cleanup (created ' || to_char(p.created_at, 'YYYY-MM-DD HH24:MI:SS') || ')') AS discrepancy_details,
      e.community_id,
      p.created_at
    FROM public.payments p
    LEFT JOIN public.registrations r ON r.id = p.registration_id
    LEFT JOIN public.events e ON e.id = r.event_id
    WHERE p.status = 'pending'
      AND p.created_at < (clock_timestamp() - INTERVAL '24 hours')
      AND (p_community_id IS NULL OR e.community_id = p_community_id)

    UNION ALL

    -- 2.6 Legacy Unpartitioned Payment Splits
    SELECT
      p.id AS payment_id,
      p.razorpay_payment_id,
      p.amount,
      p.status,
      'LEGACY_UNPARTITIONED_SPLIT' AS discrepancy_type,
      'Payment confirmed without persisted checkout-time split columns (platform_fee or organizer_share NULL)' AS discrepancy_details,
      e.community_id,
      p.created_at
    FROM public.payments p
    JOIN public.registrations r ON r.id = p.registration_id
    JOIN public.events e ON e.id = r.event_id
    WHERE p.status = 'success'
      AND (p.platform_fee IS NULL OR p.organizer_share IS NULL)
      AND (p_community_id IS NULL OR e.community_id = p_community_id)
  )
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'payment_id', fp.payment_id,
      'razorpay_payment_id', fp.razorpay_payment_id,
      'amount', fp.amount,
      'status', fp.status,
      'discrepancy_type', fp.discrepancy_type,
      'discrepancy_details', fp.discrepancy_details,
      'community_id', fp.community_id,
      'created_at', fp.created_at
    )
    ORDER BY fp.created_at DESC
  ), '[]'::JSONB)
  INTO v_payment_discrepancies
  FROM flagged_payments fp;

  -- --------------------------------------------------------------------------
  -- 3. REFUND DISCREPANCY AUDIT
  -- --------------------------------------------------------------------------
  WITH flagged_refunds AS (
    -- 3.1 Orphan Refund History
    SELECT
      prh.id AS refund_history_id,
      prh.payment_id,
      prh.razorpay_refund_id,
      prh.amount,
      'ORPHAN_REFUND' AS discrepancy_type,
      'Refund history record without corresponding payment row' AS discrepancy_details,
      prh.created_at
    FROM public.payment_refund_history prh
    WHERE prh.payment_id IS NULL
       OR NOT EXISTS (SELECT 1 FROM public.payments p WHERE p.id = prh.payment_id)

    UNION ALL

    -- 3.2 Refund Exceeding Payment Amount
    SELECT
      prh.id AS refund_history_id,
      prh.payment_id,
      prh.razorpay_refund_id,
      prh.amount,
      'REFUND_EXCEEDING_PAYMENT' AS discrepancy_type,
      ('Refund amount ' || prh.amount || ' exceeds original payment amount ' || p.amount) AS discrepancy_details,
      prh.created_at
    FROM public.payment_refund_history prh
    JOIN public.payments p ON p.id = prh.payment_id
    LEFT JOIN public.events e ON e.id = prh.event_id
    WHERE prh.amount > p.amount
      AND (p_community_id IS NULL OR e.community_id = p_community_id)

    UNION ALL

    -- 3.3 Duplicate Refund Reference ID
    SELECT
      prh.id AS refund_history_id,
      prh.payment_id,
      prh.razorpay_refund_id,
      prh.amount,
      'DUPLICATE_REFUND_ID' AS discrepancy_type,
      ('Duplicate razorpay_refund_id reused: ' || prh.razorpay_refund_id) AS discrepancy_details,
      prh.created_at
    FROM public.payment_refund_history prh
    LEFT JOIN public.events e ON e.id = prh.event_id
    WHERE prh.razorpay_refund_id IS NOT NULL
      AND (p_community_id IS NULL OR e.community_id = p_community_id)
      AND EXISTS (
        SELECT 1 FROM public.payment_refund_history prh2
        WHERE prh2.razorpay_refund_id = prh.razorpay_refund_id
          AND prh2.id <> prh.id
      )

    UNION ALL

    -- 3.4 Stuck Pending / Failed Cancellation Queue Tasks
    SELECT
      rtq.id AS refund_history_id,
      rtq.payment_id,
      rtq.razorpay_refund_id,
      rtq.amount,
      ('CANCELLATION_QUEUE_' || UPPER(rtq.status)) AS discrepancy_type,
      ('Queue task stuck or exhausted retries: attempt ' || rtq.attempt_count || '/' || rtq.max_attempts || ' — ' || COALESCE(rtq.error_message, 'no error logged')) AS discrepancy_details,
      rtq.created_at
    FROM public.refund_task_queue rtq
    LEFT JOIN public.events e ON e.id = rtq.event_id
    WHERE (
        rtq.status IN ('failed', 'uncertain', 'manual_review')
        OR (rtq.status = 'pending' AND rtq.created_at < (clock_timestamp() - INTERVAL '24 hours'))
        OR rtq.attempt_count >= rtq.max_attempts
      )
      AND (p_community_id IS NULL OR e.community_id = p_community_id)

    UNION ALL

    -- 3.5 Clawback settled while the linked customer refund is not processed
    SELECT
      cb.refund_id AS refund_history_id,
      cb.payment_id,
      h.razorpay_refund_id,
      cb.amount,
      'CLAWBACK_WITHOUT_PROCESSED_REFUND' AS discrepancy_type,
      ('Organizer clawback of ' || cb.amount || ' marked done while linked refund status is ' || COALESCE(h.refund_status, 'missing')) AS discrepancy_details,
      cb.created_at
    FROM public.refund_clawbacks cb
    JOIN public.payment_refund_history h ON h.id = cb.refund_id
    LEFT JOIN public.events e ON e.id = h.event_id
    WHERE cb.state = 'done'
      AND COALESCE(h.refund_status, '') <> 'processed'
      AND (p_community_id IS NULL OR e.community_id = p_community_id)
  )
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'refund_history_id', fr.refund_history_id,
      'payment_id', fr.payment_id,
      'razorpay_refund_id', fr.razorpay_refund_id,
      'amount', fr.amount,
      'discrepancy_type', fr.discrepancy_type,
      'discrepancy_details', fr.discrepancy_details,
      'created_at', fr.created_at
    )
    ORDER BY fr.created_at DESC
  ), '[]'::JSONB)
  INTO v_refund_discrepancies
  FROM flagged_refunds fr;

  -- --------------------------------------------------------------------------
  -- 4. SETTLEMENT DISCREPANCY AUDIT
  -- --------------------------------------------------------------------------
  WITH flagged_settlements AS (
    -- 4.1 Pending Payouts Exceeding Current Wallet Balance
    SELECT
      pi.id AS settlement_id,
      pi.community_id,
      pi.event_id,
      pi.amount,
      pi.status,
      pi.utr,
      'PENDING_EXCEEDS_WALLET' AS discrepancy_type,
      ('In-flight pending payout ' || pi.amount || ' exceeds current community wallet ' || c.wallet_balance) AS discrepancy_details,
      pi.created_at
    FROM public.payout_items pi
    JOIN public.communities c ON c.id = pi.community_id
    WHERE pi.status = 'pending_confirmation'
      AND pi.amount > c.wallet_balance
      AND (p_community_id IS NULL OR pi.community_id = p_community_id)

    UNION ALL

    -- 4.2 Disputed Manual Payouts
    SELECT
      pi.id AS settlement_id,
      pi.community_id,
      pi.event_id,
      pi.amount,
      pi.status,
      pi.utr,
      'DISPUTED_PAYOUT' AS discrepancy_type,
      ('Payout disputed by organizer: ' || COALESCE(pi.dispute_reason, 'No reason specified')) AS discrepancy_details,
      pi.created_at
    FROM public.payout_items pi
    WHERE pi.status = 'disputed'
      AND (p_community_id IS NULL OR pi.community_id = p_community_id)

    UNION ALL

    -- 4.3 Duplicate Normalized UTRs (global safety check; index prevents new ones)
    SELECT
      pi1.id AS settlement_id,
      pi1.community_id,
      pi1.event_id,
      pi1.amount,
      pi1.status,
      pi1.utr,
      'DUPLICATE_ACTIVE_UTR' AS discrepancy_type,
      ('UTR ' || pi1.utr || ' is recorded across multiple payout items') AS discrepancy_details,
      pi1.created_at
    FROM public.payout_items pi1
    JOIN public.payout_items pi2
      ON UPPER(BTRIM(COALESCE(pi2.utr, ''))) = UPPER(BTRIM(COALESCE(pi1.utr, '')))
      AND pi2.id <> pi1.id
    WHERE pi1.utr IS NOT NULL
      AND BTRIM(pi1.utr) <> ''
      AND (p_community_id IS NULL OR pi1.community_id = p_community_id)
  )
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'settlement_id', fs.settlement_id,
      'community_id', fs.community_id,
      'event_id', fs.event_id,
      'amount', fs.amount,
      'status', fs.status,
      'utr', fs.utr,
      'discrepancy_type', fs.discrepancy_type,
      'discrepancy_details', fs.discrepancy_details,
      'created_at', fs.created_at
    )
    ORDER BY fs.created_at DESC
  ), '[]'::JSONB)
  INTO v_settlement_discrepancies
  FROM flagged_settlements fs;

  -- --------------------------------------------------------------------------
  -- 5. ASSEMBLE FINAL AUDIT REPORT
  -- --------------------------------------------------------------------------
  RETURN jsonb_build_object(
    'reconciliation_timestamp', v_timestamp,
    'summary', jsonb_build_object(
      'total_communities_audited', v_total_communities,
      'clean_communities_count', v_clean_communities,
      'discrepant_communities_count', v_discrepant_communities,
      'total_payments_audited', v_total_payments,
      'total_refunds_audited', v_total_refunds,
      'total_payouts_audited', v_total_payouts,
      'total_discrepancies_found', (
        v_discrepant_communities +
        jsonb_array_length(v_payment_discrepancies) +
        jsonb_array_length(v_refund_discrepancies) +
        jsonb_array_length(v_settlement_discrepancies)
      )
    ),
    'settlement_overview', jsonb_build_object(
      'gross_revenue_paise', v_gross_revenue_paise,
      'platform_fee_paise', v_platform_fee_paise,
      'organizer_share_paise', v_organizer_share_paise,
      'customer_refunds_paise', v_customer_refunds_paise,
      'organizer_refund_debits_paise', v_organizer_refund_debits_paise,
      'confirmed_payouts_paise', v_confirmed_payouts_paise,
      'pending_payouts_paise', v_pending_payouts_paise,
      'disputed_payouts_paise', v_disputed_payouts_paise,
      'total_stored_wallet_paise', v_total_stored_wallet_paise,
      'total_uncommitted_payable_paise', v_total_uncommitted_payable_paise
    ),
    'three_way_wallet_reconciliation', v_community_recon,
    'payment_discrepancies', v_payment_discrepancies,
    'refund_discrepancies', v_refund_discrepancies,
    'settlement_discrepancies', v_settlement_discrepancies
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.run_financial_reconciliation_base(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_financial_reconciliation_base(uuid, integer) TO service_role;
