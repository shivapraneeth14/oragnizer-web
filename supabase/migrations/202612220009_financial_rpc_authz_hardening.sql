-- ============================================================================
-- Defect CHIGZO-H-01: Financial RPC authorization hardening.
--
-- Fixes NULL fail-open auth in get_wallet_statement,
-- get_financial_observability_kpis and run_financial_reconciliation_base, and
-- adds an explicit admin/service-role gate to run_financial_reconciliation.
-- All gates are fail-closed and use auth.role() / is_admin_user() IS TRUE.
--
-- Also revokes direct authenticated execution of the internal
-- run_financial_reconciliation_base helper (the SECURITY DEFINER wrapper can
-- still call it as owner postgres). Preserves the CHIGZO-C-02
-- CLAWBACK_WITHOUT_PROCESSED_REFUND check and all function contracts.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.get_wallet_statement(p_community_id uuid, p_event_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_result JSONB;
  v_balance INTEGER;
BEGIN
  IF NOT (
    public.is_admin_user() IS TRUE
    OR public.is_community_finance_reader(p_community_id) IS TRUE
    OR COALESCE(auth.role(), '') = 'service_role'
  ) THEN
    RAISE EXCEPTION 'Unauthorized: You do not have permission to view the wallet statement.';
  END IF;

  SELECT COALESCE(wallet_balance, 0) INTO v_balance
  FROM public.communities
  WHERE id = p_community_id;

  WITH transactions AS (
    -- Immutable sale ledger credits (organizer share credited on capture)
    SELECT
      s.captured_at AS created_at,
      'credit'::TEXT AS ttype,
      GREATEST(s.ticket_amount, 0) AS net_amount,
      GREATEST(s.ticket_amount, 0) AS credit_amount,
      NULL::INTEGER AS debit_amount,
      'Payment received'::TEXT AS description,
      s.payment_id AS payment_id,
      NULL::UUID AS payout_id,
      s.event_id AS event_id,
      NULL::TEXT AS status,
      NULL::TEXT AS cashfree_ref,
      NULL::TEXT AS cashfree_status,
      NULL::TEXT AS utr,
      NULL::TEXT AS reason,
      NULL::BOOLEAN AS refunded,
      NULL::TIMESTAMPTZ AS refunded_at
    FROM public.payment_sales s
    WHERE s.community_id = p_community_id
      AND (p_event_id IS NULL OR s.event_id = p_event_id)

    UNION ALL

    -- Completed organizer refund clawbacks (actual wallet debits)
    SELECT
      COALESCE(cb.settled_at, cb.created_at) AS created_at,
      'refund'::TEXT AS ttype,
      -GREATEST(cb.amount, 0) AS net_amount,
      NULL::INTEGER AS credit_amount,
      GREATEST(cb.amount, 0) AS debit_amount,
      ('Refund: ' || COALESCE(h.refund_reason, 'Payment refunded'))::TEXT AS description,
      cb.payment_id AS payment_id,
      NULL::UUID AS payout_id,
      cb.event_id AS event_id,
      h.refund_status AS status,
      NULL::TEXT AS cashfree_ref,
      NULL::TEXT AS cashfree_status,
      NULL::TEXT AS utr,
      h.refund_reason AS reason,
      NULL::BOOLEAN AS refunded,
      NULL::TIMESTAMPTZ AS refunded_at
    FROM public.refund_clawbacks cb
    LEFT JOIN public.payment_refund_history h ON h.id = cb.refund_id
    WHERE cb.community_id = p_community_id
      AND cb.state = 'done'
      AND (p_event_id IS NULL OR cb.event_id = p_event_id)

    UNION ALL

    -- Successful manual payouts only (pending/disputed are reserved, not debited)
    SELECT
      COALESCE(pi.confirmed_at, pi.updated_at, pi.created_at) AS created_at,
      'debit'::TEXT AS ttype,
      -pi.amount AS net_amount,
      NULL::INTEGER AS credit_amount,
      pi.amount AS debit_amount,
      ('Withdrawal → ' || COALESCE(cb.label, cb.account_holder, 'Bank account'))::TEXT AS description,
      NULL::UUID AS payment_id,
      pi.id AS payout_id,
      NULL::UUID AS event_id,
      pi.status AS status,
      pi.cashfree_payout_id AS cashfree_ref,
      pi.cashfree_status AS cashfree_status,
      pi.utr AS utr,
      COALESCE(pi.status_reason, pi.error_message) AS reason,
      FALSE AS refunded,
      NULL::TIMESTAMPTZ AS refunded_at
    FROM public.payout_items pi
    LEFT JOIN public.community_beneficiaries cb ON cb.id = pi.beneficiary_id
    WHERE pi.community_id = p_community_id
      AND pi.status = 'success'
      AND p_event_id IS NULL
  ),
  totals AS (
    SELECT COALESCE(SUM(net_amount), 0) AS total_net FROM transactions
  ),
  with_balance AS (
    SELECT t.*,
      COALESCE(v_balance, 0) - totals.total_net
        + SUM(t.net_amount) OVER (
            ORDER BY t.created_at, CASE WHEN t.ttype = 'credit' THEN 0 ELSE 1 END
          ) AS running_balance
    FROM transactions t, totals
  )
  SELECT jsonb_agg(
    jsonb_build_object(
      'created_at', w.created_at,
      'type', w.ttype,
      'credit_amount', w.credit_amount,
      'debit_amount', w.debit_amount,
      'amount', ABS(w.net_amount),
      'description', w.description,
      'payment_id', w.payment_id,
      'payout_id', w.payout_id,
      'event_id', w.event_id,
      'status', w.status,
      'cashfree_ref', w.cashfree_ref,
      'cashfree_status', w.cashfree_status,
      'utr', w.utr,
      'reason', w.reason,
      'refunded', w.refunded,
      'refunded_at', w.refunded_at,
      'running_balance', w.running_balance
    )
    ORDER BY w.created_at ASC
  ) INTO v_result
  FROM with_balance w;

  RETURN COALESCE(v_result, '[]'::JSONB);
END;
$function$;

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

  -- 1. Communities wallet balance
  SELECT
    COALESCE(SUM(wallet_balance), 0),
    COUNT(*)
  INTO v_stored_wallet, v_total_communities
  FROM public.communities;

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

  IF (v_pending_payouts + v_disputed_payouts) > v_stored_wallet THEN
    v_system_health := 'CRITICAL';
  END IF;

  RETURN jsonb_build_object(
    'system_health', v_system_health,
    'total_stored_wallet_paise', v_stored_wallet,
    'total_pending_payouts_paise', v_pending_payouts,
    'total_disputed_payouts_paise', v_disputed_payouts,
    'total_uncommitted_payable_paise', GREATEST(0, (v_stored_wallet - v_pending_payouts - v_disputed_payouts)),
    'disputed_payouts_count', v_disputed_count,
    'alert_queue_tasks_count', v_pending_queue_count,
    'total_communities_count', v_total_communities,
    'timestamp', clock_timestamp()
  );
END;
$function$;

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
      GREATEST(0, (tc.stored_wallet - COALESCE(cpt.pending_payouts, 0) - COALESCE(cpt.disputed_payouts, 0)))::BIGINT AS uncommitted_wallet_balance,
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

CREATE OR REPLACE FUNCTION public.run_financial_reconciliation(p_community_id uuid DEFAULT NULL::uuid, p_batch_limit integer DEFAULT 1000)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_base JSONB;
  v_payments JSONB;
  v_sale_disc JSONB;
  v_refunds JSONB;
  v_overview JSONB;
  v_summary JSONB;
  v_gross BIGINT := 0;
  v_fee_total BIGINT := 0;
  v_fee_gst BIGINT := 0;
  v_fee_net BIGINT := 0;
  v_organizer BIGINT := 0;
  v_promo BIGINT := 0;
  v_refunds_total BIGINT := 0;
  v_clawed BIGINT := 0;
  v_promo_reversed BIGINT := 0;
  v_pending_refunds BIGINT := 0;
  v_total_disc INTEGER;
BEGIN
  -- Fail-closed defense-in-depth gate (base also enforces this).
  IF NOT (
    public.is_admin_user() IS TRUE
    OR COALESCE(auth.role(), '') = 'service_role'
  ) THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can run financial reconciliation.';
  END IF;

  v_base := public.run_financial_reconciliation_base(p_community_id, p_batch_limit);

  -- Remove the obsolete amount = organizer_share + fee check for confirmed
  -- platform-funded sales and for unconfirmed/failed payment rows.
  SELECT COALESCE(jsonb_agg(tx), '[]'::JSONB)
  INTO v_payments
  FROM jsonb_array_elements(COALESCE(v_base->'payment_discrepancies', '[]'::JSONB)) AS tx
  WHERE NOT (
    tx->>'discrepancy_type' = 'SPLIT_AMOUNT_MISMATCH'
    AND (
      EXISTS (
        SELECT 1 FROM public.payment_sales s
        WHERE s.payment_id = (tx->>'payment_id')::UUID
          AND s.gross_amount + s.platform_coupon_cost = s.ticket_amount + s.platform_fee
      )
      OR EXISTS (
        SELECT 1 FROM public.payments p
        WHERE p.id = (tx->>'payment_id')::UUID AND p.status <> 'success'
      )
    )
  );

  -- New immutable-sale invariant audit.
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'payment_id', s.payment_id,
    'razorpay_payment_id', s.razorpay_payment_id,
    'amount', s.gross_amount,
    'status', 'success',
    'discrepancy_type', 'SALE_LEDGER_INVARIANT',
    'discrepancy_details',
      'Sale ledger invariant failed: gross + promo != organizer share + fee, or discount split invalid',
    'community_id', s.community_id,
    'created_at', s.captured_at
  ) ORDER BY s.captured_at DESC), '[]'::JSONB)
  INTO v_sale_disc
  FROM public.payment_sales s
  WHERE (p_community_id IS NULL OR s.community_id = p_community_id)
    AND (
      s.gross_amount + s.platform_coupon_cost <> s.ticket_amount + s.platform_fee
      OR s.gross_amount <> s.customer_ticket_amount + s.platform_fee
      OR s.platform_fee <> (s.platform_fee - s.platform_fee_gst) + s.platform_fee_gst
      OR (s.base_ticket_amount > 0 AND s.customer_ticket_amount <> s.base_ticket_amount - s.discount_amount)
    );

  v_payments := v_payments || v_sale_disc;

  -- Refund discrepancies using the capture/order source amount, not the
  -- mutable/reused booking payment row.
  WITH refund_rows AS (
    SELECT
      prh.*,
      COALESCE(prh.community_id, e.community_id) AS resolved_community_id,
      COALESCE(po.amount, ps.gross_amount, p.amount) AS source_amount,
      EXISTS (SELECT 1 FROM public.payments p2 WHERE p2.id = prh.payment_id) AS payment_exists
    FROM public.payment_refund_history prh
    LEFT JOIN public.events e ON e.id = prh.event_id
    LEFT JOIN public.payment_orders po ON po.id = prh.payment_order_id
    LEFT JOIN public.payment_sales ps ON ps.id = prh.sale_id
    LEFT JOIN public.payments p ON p.id = prh.payment_id
  ),
  issues AS (
    SELECT r.id AS refund_history_id, r.payment_id, r.razorpay_refund_id,
           COALESCE(r.refund_amount, r.amount) AS amount,
           'ORPHAN_REFUND'::TEXT AS discrepancy_type,
           'Refund history record without corresponding payment row'::TEXT AS discrepancy_details,
           r.created_at
    FROM refund_rows r
    WHERE NOT r.payment_exists

    UNION ALL

    SELECT r.id, r.payment_id, r.razorpay_refund_id,
           COALESCE(r.refund_amount, r.amount),
           'REFUND_EXCEEDING_SOURCE'::TEXT,
           ('Refund amount ' || COALESCE(r.refund_amount, r.amount) || ' exceeds source payment amount ' || COALESCE(r.source_amount, 0))::TEXT,
           r.created_at
    FROM refund_rows r
    WHERE r.payment_exists
      AND COALESCE(r.refund_amount, r.amount) > COALESCE(r.source_amount, COALESCE(r.refund_amount, r.amount))

    UNION ALL

    SELECT r.id, r.payment_id, r.razorpay_refund_id,
           COALESCE(r.refund_amount, r.amount),
           'DUPLICATE_REFUND_ID'::TEXT,
           ('Duplicate razorpay_refund_id reused: ' || r.razorpay_refund_id)::TEXT,
           r.created_at
    FROM refund_rows r
    WHERE r.razorpay_refund_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.payment_refund_history r2
        WHERE r2.razorpay_refund_id = r.razorpay_refund_id AND r2.id <> r.id
      )

    UNION ALL

    SELECT r.id, r.payment_id, r.razorpay_refund_id,
           COALESCE(r.refund_amount, r.amount),
           'CAPTURE_REFUND_HAS_BOOKING_EFFECTS'::TEXT,
           'Extra-capture refund obligation must not keep fee, clawback or promo reversal'::TEXT,
           r.created_at
    FROM refund_rows r
    WHERE r.source = 'extra_capture'
      AND (r.fee_kept <> 0 OR r.organizer_clawed <> 0 OR r.platform_coupon_cost_reversed <> 0)

    UNION ALL

    SELECT cb.refund_id, cb.payment_id, h.razorpay_refund_id,
           cb.amount,
           'CLAWBACK_WITHOUT_PROCESSED_REFUND'::TEXT,
           ('Organizer clawback of ' || cb.amount || ' marked done while linked refund status is ' || COALESCE(h.refund_status, 'missing'))::TEXT,
           cb.created_at
    FROM public.refund_clawbacks cb
    JOIN public.payment_refund_history h ON h.id = cb.refund_id
    WHERE cb.state = 'done'
      AND COALESCE(h.refund_status, '') <> 'processed'
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'refund_history_id', i.refund_history_id,
    'payment_id', i.payment_id,
    'razorpay_refund_id', i.razorpay_refund_id,
    'amount', i.amount,
    'discrepancy_type', i.discrepancy_type,
    'discrepancy_details', i.discrepancy_details,
    'created_at', i.created_at
  ) ORDER BY i.created_at DESC), '[]'::JSONB)
  INTO v_refunds
  FROM issues i
  JOIN refund_rows rr ON rr.id = i.refund_history_id
  WHERE p_community_id IS NULL OR rr.resolved_community_id = p_community_id;

  -- Overview totals from immutable sale/refund ledgers.
  SELECT
    COALESCE(SUM(s.gross_amount), 0),
    COALESCE(SUM(s.platform_fee), 0),
    COALESCE(SUM(s.platform_fee_gst), 0),
    COALESCE(SUM(s.ticket_amount), 0),
    COALESCE(SUM(s.platform_coupon_cost), 0)
  INTO v_gross, v_fee_total, v_fee_gst, v_organizer, v_promo
  FROM public.payment_sales s
  WHERE p_community_id IS NULL OR s.community_id = p_community_id;

  v_fee_net := GREATEST(v_fee_total - v_fee_gst, 0);

  SELECT
    COALESCE(SUM(COALESCE(r.refund_amount, r.amount)), 0),
    COALESCE(SUM(r.organizer_clawed), 0),
    COALESCE(SUM(r.platform_coupon_cost_reversed), 0),
    COALESCE(SUM(CASE WHEN r.refund_status <> 'processed' THEN COALESCE(r.refund_amount, r.amount) ELSE 0 END), 0)
  INTO v_refunds_total, v_clawed, v_promo_reversed, v_pending_refunds
  FROM public.payment_refund_history r
  LEFT JOIN public.events e ON e.id = r.event_id
  WHERE p_community_id IS NULL OR COALESCE(r.community_id, e.community_id) = p_community_id;

  v_overview := COALESCE(v_base->'settlement_overview', '{}'::JSONB) || jsonb_build_object(
    'gross_revenue_paise', v_gross,
    'platform_fee_paise', v_fee_total,
    'platform_fee_net_paise', v_fee_net,
    'gst_liability_paise', v_fee_gst,
    'platform_promo_cost_paise', v_promo,
    'platform_promo_reversed_paise', v_promo_reversed,
    'platform_net_revenue_paise', v_fee_net - v_promo + v_promo_reversed,
    'organizer_share_paise', v_organizer,
    'customer_refunds_paise', v_refunds_total,
    'pending_refunds_liability_paise', v_pending_refunds,
    'organizer_refund_debits_paise', v_clawed
  );

  v_summary := COALESCE(v_base->'summary', '{}'::JSONB);
  v_total_disc := COALESCE((v_summary->>'discrepant_communities_count')::INTEGER, 0)
    + jsonb_array_length(v_payments)
    + jsonb_array_length(v_refunds)
    + jsonb_array_length(COALESCE(v_base->'settlement_discrepancies', '[]'::JSONB));
  v_summary := v_summary || jsonb_build_object('total_discrepancies_found', v_total_disc);

  RETURN v_base || jsonb_build_object(
    'summary', v_summary,
    'settlement_overview', v_overview,
    'payment_discrepancies', v_payments,
    'refund_discrepancies', v_refunds
  );
END;
$function$;

-- Preserve/apply least-privilege execution grants.
REVOKE ALL ON FUNCTION public.get_wallet_statement(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_wallet_statement(uuid, uuid) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.get_financial_observability_kpis() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_financial_observability_kpis() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.run_financial_reconciliation(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.run_financial_reconciliation(uuid, integer) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.run_financial_reconciliation_base(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_financial_reconciliation_base(uuid, integer) TO service_role;
