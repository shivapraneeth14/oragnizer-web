-- WAL rule 22: a wallet correction is a line on both statements, so the balance explains itself.
-- WAL rule 20: Chigzo's promotion cost and net revenue leave the organizer's statement and sales rows.
SET lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.get_admin_financial_statement_base(p_community_id uuid, p_event_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_result JSONB;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can view the full financial ledger.';
  END IF;

  WITH deduped_prh AS (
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
  calculated_refunds AS (
    SELECT
      d.created_at,
      d.id AS transaction_id,
      'refund'::TEXT AS transaction_type,
      COALESCE(d.refund_status, 'processed') AS status,
      ('Refund: ' || COALESCE(d.refund_reason, 'Ticket cancelled'))::TEXT AS description,
      d.razorpay_refund_id AS reference_id,
      d.payment_id::TEXT AS secondary_ref,
      COALESCE(
        NULLIF(TRIM(COALESCE(prof.first_name, '') || ' ' || COALESCE(prof.last_name, '')), ''),
        NULLIF(prof.username, ''),
        prof.email,
        'Attendee'
      ) AS attendee_name,
      prof.email AS attendee_email,
      NULL::TEXT AS attendee_phone,
      r.id AS registration_id,
      d.event_id AS event_id,
      e.title AS event_title,
      'Refunded'::TEXT AS check_in_status,
      COALESCE(s.gross_amount, d.payment_amount, d.amount) AS gross_amount,
      COALESCE(d.platform_fee, 0) AS platform_fee,
      COALESCE(
        NULLIF(d.organizer_clawed, 0),
        CASE WHEN s.id IS NOT NULL
          THEN LEAST(COALESCE(d.refund_amount, d.amount, 0), GREATEST(COALESCE(s.ticket_amount, 0), 0))
          ELSE 0 END
      )::bigint AS organizer_share,
      0::bigint AS money_in,
      COALESCE(
        NULLIF(d.organizer_clawed, 0),
        CASE WHEN s.id IS NOT NULL
          THEN LEAST(COALESCE(d.refund_amount, d.amount, 0), GREATEST(COALESCE(s.ticket_amount, 0), 0))
          ELSE 0 END
      )::bigint AS money_out,
      0::bigint AS wallet_debit_amount,
      0::bigint AS reserved_amount,
      NULL::UUID AS replaces_payout_id,
      d.refund_reason AS refund_reason,
      NULL::TEXT AS admin_notes,
      'razorpay'::TEXT AS payment_method,
      NULL::JSONB AS bank_details,
      NULL::TIMESTAMPTZ AS confirmed_at,
      NULL::TEXT AS resolution_notes,
      NULL::TIMESTAMPTZ AS resolved_at
    FROM effective_prh d
    JOIN public.registrations r ON r.id = d.registration_id
    JOIN public.events e ON e.id = d.event_id
    LEFT JOIN public.payment_sales s ON s.id = d.sale_id
    LEFT JOIN public.profiles prof ON prof.id = r.user_id
    WHERE e.community_id = p_community_id
      AND (p_event_id IS NULL OR d.event_id = p_event_id)
  ),
  raw_transactions AS (
    -- Flow 1: Confirmed Ticket Sales (immutable payment_sales ledger)
    SELECT
      s.captured_at AS created_at,
      s.id AS transaction_id,
      'ticket_sale'::TEXT AS transaction_type,
      'success'::TEXT AS status,
      'Ticket Purchase'::TEXT AS description,
      s.razorpay_payment_id AS reference_id,
      s.razorpay_order_id AS secondary_ref,
      COALESCE(
        NULLIF(TRIM(COALESCE(prof.first_name, '') || ' ' || COALESCE(prof.last_name, '')), ''),
        NULLIF(prof.username, ''),
        prof.email,
        'Attendee'
      ) AS attendee_name,
      prof.email AS attendee_email,
      NULL::TEXT AS attendee_phone,
      r.id AS registration_id,
      s.event_id AS event_id,
      e.title AS event_title,
      CASE
        WHEN r.checked_in THEN 'Attended'
        WHEN r.status = 'cancelled' THEN 'Cancelled'
        ELSE 'Confirmed'
      END AS check_in_status,
      s.gross_amount AS gross_amount,
      s.platform_fee AS platform_fee,
      s.ticket_amount AS organizer_share,
      s.ticket_amount AS money_in,
      0::bigint AS money_out,
      0::bigint AS wallet_debit_amount,
      0::bigint AS reserved_amount,
      NULL::UUID AS replaces_payout_id,
      NULL::TEXT AS refund_reason,
      NULL::TEXT AS admin_notes,
      'razorpay'::TEXT AS payment_method,
      NULL::JSONB AS bank_details,
      NULL::TIMESTAMPTZ AS confirmed_at,
      NULL::TEXT AS resolution_notes,
      NULL::TIMESTAMPTZ AS resolved_at
    FROM public.payment_sales s
    JOIN public.registrations r ON r.id = s.registration_id
    JOIN public.events e ON e.id = s.event_id
    LEFT JOIN public.profiles prof ON prof.id = s.user_id
    WHERE s.community_id = p_community_id
      AND (p_event_id IS NULL OR s.event_id = p_event_id)

    UNION ALL

    -- Flow 2: Verified Customer Refunds
    SELECT * FROM calculated_refunds

    UNION ALL

    -- Flow 3: Manual Payouts & Transfers
    SELECT
      pi.created_at,
      pi.id AS transaction_id,
      CASE
        WHEN pi.status = 'success' THEN 'payout_confirmed'
        WHEN pi.status = 'disputed' THEN 'payout_disputed'
        WHEN pi.status = 'cancelled' THEN 'payout_cancelled'
        ELSE 'payout_pending'
      END::TEXT AS transaction_type,
      pi.status AS status,
      ('Payout → ' || COALESCE(cb.label, cb.account_holder, 'Bank Transfer'))::TEXT AS description,
      pi.utr AS reference_id,
      pi.id::TEXT AS secondary_ref,
      COALESCE(cb.account_holder, 'Beneficiary') AS attendee_name,
      NULL::TEXT AS attendee_email,
      NULL::TEXT AS attendee_phone,
      NULL::UUID AS registration_id,
      pi.event_id AS event_id,
      e.title AS event_title,
      pi.status AS check_in_status,
      pi.amount AS gross_amount,
      0::bigint AS platform_fee,
      pi.amount AS organizer_share,
      0::bigint AS money_in,
      CASE
        WHEN pi.status = 'success' THEN pi.amount
        ELSE 0
      END::bigint AS money_out,
      CASE
        WHEN pi.status = 'success' THEN pi.amount
        ELSE 0 END AS wallet_debit_amount,
      CASE
        WHEN pi.status IN ('pending_confirmation', 'disputed') THEN pi.amount
        ELSE 0 END AS reserved_amount,
      pi.replaces_payout_id AS replaces_payout_id,
      pi.dispute_reason AS refund_reason,
      pi.admin_notes AS admin_notes,
      COALESCE(pi.payment_method, 'bank_transfer') AS payment_method,
      CASE WHEN cb.id IS NOT NULL THEN
        jsonb_build_object(
          'account_holder', cb.account_holder,
          'bank_account_number', cb.bank_account_number,
          'bank_ifsc', cb.bank_ifsc,
          'label', cb.label
        )
      ELSE NULL END AS bank_details,
      pi.confirmed_at AS confirmed_at,
      pi.resolution_notes AS resolution_notes,
      pi.resolved_at AS resolved_at
    FROM public.payout_items pi
    LEFT JOIN public.community_beneficiaries cb ON cb.id = pi.beneficiary_id
    LEFT JOIN public.events e ON e.id = pi.event_id
    WHERE pi.community_id = p_community_id
      AND (p_event_id IS NULL OR pi.event_id = p_event_id)

    UNION ALL

    -- Flow 4: Audited wallet corrections. They belong to the community, not to one event.
    SELECT
      wc.created_at, wc.id, 'wallet_correction'::TEXT, 'success'::TEXT,
      CASE WHEN wc.dispute_id IS NOT NULL THEN 'Customer dispute' ELSE 'Wallet correction' END::TEXT,
      wc.evidence, NULL::TEXT, 'Chigzo'::TEXT, NULL::TEXT, NULL::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, 'success'::TEXT,
      abs(wc.amount), 0::bigint, wc.amount, GREATEST(wc.amount, 0), GREATEST(-wc.amount, 0), GREATEST(-wc.amount, 0), 0::bigint,
      NULL::UUID, wc.reason, NULL::TEXT, 'correction'::TEXT, NULL::JSONB, NULL::TIMESTAMPTZ, NULL::TEXT, NULL::TIMESTAMPTZ
    FROM public.wallet_corrections wc
    WHERE wc.community_id = p_community_id AND wc.amount <> 0 AND p_event_id IS NULL
  ),
  with_running_balance AS (
    SELECT
      rt.*,
      SUM(
        rt.money_in - CASE
          WHEN rt.transaction_type = 'refund' OR rt.status IN ('success', 'processed') THEN rt.money_out
          ELSE 0
        END
      ) OVER (ORDER BY rt.created_at ASC, rt.transaction_id ASC) AS running_balance
    FROM raw_transactions rt
  )
  SELECT jsonb_agg(
    jsonb_build_object(
      'transaction_id', w.transaction_id,
      'created_at', w.created_at,
      'transaction_type', w.transaction_type,
      'status', w.status,
      'description', w.description,
      'reference_id', w.reference_id,
      'secondary_ref', w.secondary_ref,
      'attendee_name', w.attendee_name,
      'attendee_email', w.attendee_email,
      'attendee_phone', w.attendee_phone,
      'registration_id', w.registration_id,
      'event_id', w.event_id,
      'event_title', w.event_title,
      'check_in_status', w.check_in_status,
      'gross_amount', w.gross_amount,
      'platform_fee', w.platform_fee,
      'organizer_share', w.organizer_share,
      'money_in', w.money_in,
      'money_out', w.money_out,
      'wallet_debit_amount', w.wallet_debit_amount,
      'reserved_amount', w.reserved_amount,
      'replaces_payout_id', w.replaces_payout_id,
      'running_balance', w.running_balance,
      'refund_reason', w.refund_reason,
      'admin_notes', w.admin_notes,
      'payment_method', w.payment_method,
      'bank_details', w.bank_details,
      'confirmed_at', w.confirmed_at,
      'resolution_notes', w.resolution_notes,
      'resolved_at', w.resolved_at
    )
    ORDER BY w.created_at DESC
  ) INTO v_result
  FROM with_running_balance w;

  RETURN COALESCE(v_result, '[]'::JSONB);
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_organizer_financial_statement_base(p_community_id uuid, p_event_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_result JSONB;
BEGIN
  IF NOT public.is_community_finance_reader(p_community_id) THEN
    RAISE EXCEPTION 'Unauthorized: Only community organizers and team can view community financials.';
  END IF;

  WITH deduped_prh AS (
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
  calculated_refunds AS (
    SELECT
      d.created_at,
      d.id AS transaction_id,
      'refund'::TEXT AS transaction_type,
      COALESCE(d.refund_status, 'processed') AS status,
      ('Refund: ' || COALESCE(d.refund_reason, 'Ticket cancelled'))::TEXT AS description,
      d.razorpay_refund_id AS reference_id,
      d.payment_id::TEXT AS secondary_ref,
      COALESCE(
        NULLIF(TRIM(COALESCE(prof.first_name, '') || ' ' || COALESCE(prof.last_name, '')), ''),
        NULLIF(prof.username, ''),
        prof.email,
        'Attendee'
      ) AS attendee_name,
      prof.email AS attendee_email,
      NULL::TEXT AS attendee_phone,
      r.id AS registration_id,
      d.event_id AS event_id,
      e.title AS event_title,
      'Refunded'::TEXT AS check_in_status,
      COALESCE(s.gross_amount, d.payment_amount, d.amount) AS gross_amount,
      COALESCE(d.platform_fee, 0) AS platform_fee,
      COALESCE(
        NULLIF(d.organizer_clawed, 0),
        CASE WHEN s.id IS NOT NULL
          THEN LEAST(COALESCE(d.refund_amount, d.amount, 0), GREATEST(COALESCE(s.ticket_amount, 0), 0))
          ELSE 0 END
      )::bigint AS organizer_share,
      0::bigint AS money_in,
      COALESCE(
        NULLIF(d.organizer_clawed, 0),
        CASE WHEN s.id IS NOT NULL
          THEN LEAST(COALESCE(d.refund_amount, d.amount, 0), GREATEST(COALESCE(s.ticket_amount, 0), 0))
          ELSE 0 END
      )::bigint AS money_out,
      0::bigint AS wallet_debit_amount,
      0::bigint AS reserved_amount,
      NULL::UUID AS replaces_payout_id,
      d.refund_reason AS refund_reason,
      NULL::TEXT AS admin_notes,
      'razorpay'::TEXT AS payment_method,
      NULL::JSONB AS bank_details,
      NULL::TIMESTAMPTZ AS confirmed_at,
      NULL::TEXT AS resolution_notes,
      NULL::TIMESTAMPTZ AS resolved_at
    FROM effective_prh d
    JOIN public.registrations r ON r.id = d.registration_id
    JOIN public.events e ON e.id = d.event_id
    LEFT JOIN public.payment_sales s ON s.id = d.sale_id
    LEFT JOIN public.profiles prof ON prof.id = r.user_id
    WHERE e.community_id = p_community_id
      AND (p_event_id IS NULL OR d.event_id = p_event_id)
  ),
  raw_transactions AS (
    -- Flow 1: Confirmed Ticket Sales (immutable payment_sales ledger)
    SELECT
      s.captured_at AS created_at,
      s.id AS transaction_id,
      'ticket_sale'::TEXT AS transaction_type,
      'success'::TEXT AS status,
      'Ticket Purchase'::TEXT AS description,
      s.razorpay_payment_id AS reference_id,
      s.razorpay_order_id AS secondary_ref,
      COALESCE(
        NULLIF(TRIM(COALESCE(prof.first_name, '') || ' ' || COALESCE(prof.last_name, '')), ''),
        NULLIF(prof.username, ''),
        prof.email,
        'Attendee'
      ) AS attendee_name,
      prof.email AS attendee_email,
      NULL::TEXT AS attendee_phone,
      r.id AS registration_id,
      s.event_id AS event_id,
      e.title AS event_title,
      CASE
        WHEN r.checked_in THEN 'Attended'
        WHEN r.status = 'cancelled' THEN 'Cancelled'
        ELSE 'Confirmed'
      END AS check_in_status,
      s.gross_amount AS gross_amount,
      s.platform_fee AS platform_fee,
      s.ticket_amount AS organizer_share,
      s.ticket_amount AS money_in,
      0::bigint AS money_out,
      0::bigint AS wallet_debit_amount,
      0::bigint AS reserved_amount,
      NULL::UUID AS replaces_payout_id,
      NULL::TEXT AS refund_reason,
      NULL::TEXT AS admin_notes,
      'razorpay'::TEXT AS payment_method,
      NULL::JSONB AS bank_details,
      NULL::TIMESTAMPTZ AS confirmed_at,
      NULL::TEXT AS resolution_notes,
      NULL::TIMESTAMPTZ AS resolved_at
    FROM public.payment_sales s
    JOIN public.registrations r ON r.id = s.registration_id
    JOIN public.events e ON e.id = s.event_id
    LEFT JOIN public.profiles prof ON prof.id = s.user_id
    WHERE s.community_id = p_community_id
      AND (p_event_id IS NULL OR s.event_id = p_event_id)

    UNION ALL

    -- Flow 2: Verified Customer Refunds
    SELECT * FROM calculated_refunds

    UNION ALL

    -- Flow 3: Manual Payouts & Transfers
    SELECT
      pi.created_at,
      pi.id AS transaction_id,
      CASE
        WHEN pi.status = 'success' THEN 'payout_confirmed'
        WHEN pi.status = 'disputed' THEN 'payout_disputed'
        WHEN pi.status = 'cancelled' THEN 'payout_cancelled'
        ELSE 'payout_pending'
      END::TEXT AS transaction_type,
      pi.status AS status,
      ('Payout → ' || COALESCE(cb.label, cb.account_holder, 'Settlement'))::TEXT AS description,
      pi.utr AS reference_id,
      pi.id::TEXT AS secondary_ref,
      COALESCE(cb.account_holder, 'Beneficiary') AS attendee_name,
      NULL::TEXT AS attendee_email,
      NULL::TEXT AS attendee_phone,
      NULL::UUID AS registration_id,
      pi.event_id AS event_id,
      e.title AS event_title,
      pi.status AS check_in_status,
      pi.amount AS gross_amount,
      0::bigint AS platform_fee,
      pi.amount AS organizer_share,
      0::bigint AS money_in,
      CASE
        WHEN pi.status = 'success' THEN pi.amount
        ELSE 0
      END::bigint AS money_out,
      CASE
        WHEN pi.status = 'success' THEN pi.amount
        ELSE 0 END AS wallet_debit_amount,
      CASE
        WHEN pi.status IN ('pending_confirmation', 'disputed') THEN pi.amount
        ELSE 0 END AS reserved_amount,
      pi.replaces_payout_id AS replaces_payout_id,
      pi.dispute_reason AS refund_reason,
      pi.admin_notes AS admin_notes,
      COALESCE(pi.payment_method, 'bank_transfer') AS payment_method,
      CASE WHEN cb.id IS NOT NULL THEN
        jsonb_build_object(
          'account_holder', cb.account_holder,
          'bank_account_number', cb.bank_account_number,
          'bank_ifsc', cb.bank_ifsc,
          'label', cb.label
        )
      ELSE NULL END AS bank_details,
      pi.confirmed_at AS confirmed_at,
      pi.resolution_notes AS resolution_notes,
      pi.resolved_at AS resolved_at
    FROM public.payout_items pi
    LEFT JOIN public.community_beneficiaries cb ON cb.id = pi.beneficiary_id
    LEFT JOIN public.events e ON e.id = pi.event_id
    WHERE pi.community_id = p_community_id
      AND (p_event_id IS NULL OR pi.event_id = p_event_id)

    UNION ALL

    -- Flow 4: Audited wallet corrections. They belong to the community, not to one event.
    SELECT
      wc.created_at, wc.id, 'wallet_correction'::TEXT, 'success'::TEXT,
      CASE WHEN wc.dispute_id IS NOT NULL THEN 'Customer dispute' ELSE 'Wallet correction' END::TEXT,
      NULL::TEXT, NULL::TEXT, 'Chigzo'::TEXT, NULL::TEXT, NULL::TEXT, NULL::UUID, NULL::UUID, NULL::TEXT, 'success'::TEXT,
      abs(wc.amount), 0::bigint, wc.amount, GREATEST(wc.amount, 0), GREATEST(-wc.amount, 0), GREATEST(-wc.amount, 0), 0::bigint,
      NULL::UUID, wc.reason, NULL::TEXT, 'correction'::TEXT, NULL::JSONB, NULL::TIMESTAMPTZ, NULL::TEXT, NULL::TIMESTAMPTZ
    FROM public.wallet_corrections wc
    WHERE wc.community_id = p_community_id AND wc.amount <> 0 AND p_event_id IS NULL
  ),
  with_running_balance AS (
    SELECT
      rt.*,
      SUM(
        rt.money_in - CASE
          WHEN rt.transaction_type = 'refund' OR rt.status IN ('success', 'processed') THEN rt.money_out
          ELSE 0
        END
      ) OVER (ORDER BY rt.created_at ASC, rt.transaction_id ASC) AS running_balance
    FROM raw_transactions rt
  )
  SELECT jsonb_agg(
    jsonb_build_object(
      'transaction_id', w.transaction_id,
      'created_at', w.created_at,
      'transaction_type', w.transaction_type,
      'status', w.status,
      'description', w.description,
      'reference_id', w.reference_id,
      'secondary_ref', w.secondary_ref,
      'attendee_name', w.attendee_name,
      'attendee_email', w.attendee_email,
      'attendee_phone', w.attendee_phone,
      'registration_id', w.registration_id,
      'event_id', w.event_id,
      'event_title', w.event_title,
      'check_in_status', w.check_in_status,
      'gross_amount', w.gross_amount,
      'platform_fee', w.platform_fee,
      'organizer_share', w.organizer_share,
      'money_in', w.money_in,
      'money_out', w.money_out,
      'wallet_debit_amount', COALESCE(w.wallet_debit_amount, 0),
      'reserved_amount', COALESCE(w.reserved_amount, 0),
      'replaces_payout_id', w.replaces_payout_id,
      'running_balance', w.running_balance,
      'refund_reason', w.refund_reason,
      'admin_notes', w.admin_notes,
      'payment_method', w.payment_method,
      'bank_details', w.bank_details,
      'confirmed_at', w.confirmed_at,
      'resolution_notes', w.resolution_notes,
      'resolved_at', w.resolved_at
    )
    ORDER BY w.created_at DESC
  ) INTO v_result
  FROM with_running_balance w;

  RETURN COALESCE(v_result, '[]'::JSONB);
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_organizer_financial_statement(p_community_id uuid, p_event_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_base JSONB;
  v_result JSONB;
BEGIN
  v_base := public.get_organizer_financial_statement_base(p_community_id, p_event_id);

  SELECT COALESCE(jsonb_agg(
    CASE
      WHEN e.tx->>'transaction_type' = 'ticket_sale' AND s.id IS NOT NULL THEN
        e.tx || jsonb_build_object(
          'base_ticket_amount', COALESCE(NULLIF(s.base_ticket_amount, 0), s.ticket_amount),
          'discount_amount', s.discount_amount,
          'customer_ticket_amount', COALESCE(NULLIF(s.customer_ticket_amount, 0), s.ticket_amount),
          'platform_fee_net', GREATEST(s.platform_fee - s.platform_fee_gst, 0),
          'platform_fee_gst', s.platform_fee_gst,
          'platform_fee_total', s.platform_fee,
          'coupon_id', s.coupon_id,
          'coupon_code_snapshot', s.coupon_code_snapshot,
          'coupon_funding_source', s.coupon_funding_source
        )
      WHEN e.tx->>'transaction_type' = 'refund' AND h.id IS NOT NULL THEN
        e.tx || jsonb_build_object(
          'refund_amount', COALESCE(h.refund_amount, h.amount),
          'fee_kept', h.fee_kept,
          'organizer_clawed', h.organizer_clawed,
          'refund_source', h.source,
          'refund_status_detail', h.refund_status
        )
      ELSE e.tx
    END
    ORDER BY e.ord
  ), '[]'::JSONB)
  INTO v_result
  FROM jsonb_array_elements(COALESCE(v_base, '[]'::JSONB)) WITH ORDINALITY AS e(tx, ord)
  LEFT JOIN public.payment_sales s
    ON e.tx->>'transaction_type' = 'ticket_sale'
   AND s.id::TEXT = e.tx->>'transaction_id'
  LEFT JOIN public.payment_refund_history h
    ON e.tx->>'transaction_type' = 'refund'
   AND h.id::TEXT = e.tx->>'transaction_id';

  RETURN v_result;
END;
$function$;

REVOKE SELECT ON public.payment_sales FROM authenticated;
GRANT SELECT (id, payment_id, registration_id, event_id, community_id, user_id, razorpay_order_id, razorpay_payment_id, attempt_count, currency, gross_amount, ticket_amount, platform_fee, platform_fee_gst, captured_at, source, created_at, base_ticket_amount, discount_amount, customer_ticket_amount, coupon_id, coupon_code_snapshot, coupon_funding_source, payment_order_id) ON public.payment_sales TO authenticated;
