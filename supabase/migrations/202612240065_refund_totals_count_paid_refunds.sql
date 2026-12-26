-- LED-14: the audit panel's refund totals count only refunds that were paid.
-- Open and failed ones are shown as still owed (pending_refunds_liability_paise).
SET lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.run_financial_reconciliation(p_community_id uuid DEFAULT NULL::uuid, p_batch_limit bigint DEFAULT 1000)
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
  v_total_disc bigint;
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

    SELECT * FROM (
      WITH capture_rollup AS (
        SELECT r.*,
          ROW_NUMBER() OVER (
            PARTITION BY COALESCE(r.sale_id::text, r.payment_order_id::text, r.payment_id::text)
            ORDER BY r.created_at DESC, r.id DESC
          ) AS rn,
          SUM(COALESCE(r.refund_amount, r.amount, 0)) OVER (
            PARTITION BY COALESCE(r.sale_id::text, r.payment_order_id::text, r.payment_id::text)
          )::BIGINT AS capture_refund_total
        FROM refund_rows r
      )
      SELECT
        id, payment_id, razorpay_refund_id,
        capture_refund_total AS amount,
        'REFUND_EXCEEDING_CAPTURE'::TEXT AS discrepancy_type,
        ('Cumulative refund total ' || capture_refund_total || ' exceeds capture source amount ' || COALESCE(source_amount, 0))::TEXT AS discrepancy_details,
        created_at
      FROM capture_rollup
      WHERE rn = 1 AND payment_exists AND COALESCE(source_amount, 0) > 0 AND capture_refund_total > source_amount
    ) cumulative_refunds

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
    COALESCE(SUM(COALESCE(r.refund_amount, r.amount)) FILTER (WHERE r.refund_status = 'processed'), 0),
    COALESCE(SUM(r.organizer_clawed) FILTER (WHERE r.refund_status = 'processed'), 0),
    COALESCE(SUM(r.platform_coupon_cost_reversed) FILTER (WHERE r.refund_status = 'processed'), 0),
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
  v_total_disc := COALESCE((v_summary->>'discrepant_communities_count')::bigint, 0)
    + jsonb_array_length(v_payments)
    + jsonb_array_length(v_refunds)
    + jsonb_array_length(COALESCE(v_base->'settlement_discrepancies', '[]'::JSONB));
  v_summary := v_summary || jsonb_build_object('total_discrepancies_found', v_total_disc,
    -- REC-14: say so when the batch limit left communities unchecked.
    'truncated', p_community_id IS NULL AND (SELECT COUNT(*) FROM public.communities) > p_batch_limit);

  RETURN v_base || jsonb_build_object(
    'summary', v_summary,
    'settlement_overview', v_overview,
    'payment_discrepancies', v_payments,
    'refund_discrepancies', v_refunds
  );
END;
$function$;
