-- ============================================================================
-- Manual payout event-balance validation based on the immutable ledger.
--
-- The previous admin_record_manual_payout event calculation summed
-- payment_audit_log wallet credits and capped refunds using the mutable
-- payments.organizer_share row. That row is overwritten when a booking is
-- rebooked, so a sale -> cancel -> rebook -> cancel event could look like it
-- still had a payable balance even when every sale had been refunded.
--
-- This version calculates event availability exclusively from:
--   * payment_sales            — one immutable row per successful capture
--   * payment_refund_history   — immutable refund terms / organizer clawbacks
--   * refund_clawbacks         — durable clawback debt, where present
--   * payout_items status      — operational settled / reserved payouts
--
-- All other validation (community lock, event lock, community wallet guard,
-- UTR deduplication, community ownership) is unchanged.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.admin_record_manual_payout(
  p_community_id uuid,
  p_amount integer,
  p_utr text,
  p_payment_method text DEFAULT 'IMPS'::text,
  p_event_id uuid DEFAULT NULL::uuid,
  p_admin_notes text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_community RECORD;
  v_event RECORD;
  v_beneficiary RECORD;
  v_payout_id UUID;
  v_normalized_utr TEXT;
  v_locked_payouts BIGINT := 0;
  v_uncommitted_balance BIGINT := 0;

  -- Event-level limits
  v_event_gross_organizer_share BIGINT := 0;
  v_event_refund_debits BIGINT := 0;
  v_event_open_refunds BIGINT := 0;
  v_event_settled_payouts BIGINT := 0;
  v_event_locked_payouts BIGINT := 0;
  v_event_available_payable BIGINT := 0;

  -- Community-level reserved refund debt
  v_community_open_refunds BIGINT := 0;
  v_community_clawback_pending BIGINT := 0;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can record manual payouts.';
  END IF;

  IF p_amount <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Payout amount must be greater than zero.');
  END IF;

  v_normalized_utr := UPPER(TRIM(COALESCE(p_utr, '')));
  IF v_normalized_utr = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'UTR / Bank transaction reference is required.');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.payout_items
    WHERE community_id = p_community_id
      AND COALESCE(event_id, '00000000-0000-0000-0000-000000000000'::UUID) = COALESCE(p_event_id, '00000000-0000-0000-0000-000000000000'::UUID)
      AND UPPER(TRIM(utr)) = v_normalized_utr
      AND status IN ('pending_confirmation', 'success')
  ) THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'duplicate_payout_utr',
      'message', 'A payout with this UTR / Bank Reference is already recorded for this event or wallet and is currently active.'
    );
  END IF;

  -- GLOBAL LOCK HIERARCHY: Level 1 community, Level 2 event.
  SELECT c.* INTO v_community
  FROM public.communities c
  WHERE c.id = p_community_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Community not found.');
  END IF;

  IF p_event_id IS NOT NULL THEN
    SELECT e.* INTO v_event
    FROM public.events e
    WHERE e.id = p_event_id
    FOR UPDATE;

    IF NOT FOUND OR v_event.deleted_at IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Event not found.');
    END IF;

    IF v_event.community_id != p_community_id THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Event does not belong to the selected community.');
    END IF;

    IF v_event.status = 'cancelling' THEN
      RETURN jsonb_build_object(
        'ok', false,
        'error', 'event_cancellation_in_progress',
        'message', 'This event is still being cancelled and refunds are in progress. Event payouts unlock after cancellation finishes.',
        'event_available_payable', 0
      );
    END IF;

    -- Immutable sale ledger: one row per successful capture. ticket_amount is
    -- the organizer share (full base price for platform-funded coupons,
    -- discounted price for organizer-funded coupons).
    SELECT COALESCE(SUM(s.ticket_amount), 0)::BIGINT
    INTO v_event_gross_organizer_share
    FROM public.payment_sales s
    WHERE s.event_id = p_event_id;

    -- Immutable refund ledger. Each refund row is linked to the sale it
    -- reverses. Refund retries may leave more than one row for the same sale,
    -- so cap the deduction per sale at that sale's organizer share.
    WITH deduped_prh AS (
      SELECT DISTINCT ON (COALESCE(prh.razorpay_refund_id, prh.id::TEXT))
        prh.id,
        prh.sale_id,
        prh.organizer_clawed,
        prh.amount,
        prh.refund_amount,
        prh.created_at
      FROM public.payment_refund_history prh
      WHERE prh.event_id = p_event_id
      ORDER BY COALESCE(prh.razorpay_refund_id, prh.id::TEXT), prh.created_at DESC
    ),
    refund_rows AS (
      SELECT
        d.sale_id,
        GREATEST(
          COALESCE(d.organizer_clawed, 0),
          COALESCE(cb.amount, 0),
          CASE
            WHEN COALESCE(d.organizer_clawed, 0) = 0 AND cb.id IS NULL AND s.id IS NOT NULL
              THEN LEAST(COALESCE(d.refund_amount, d.amount, 0), COALESCE(s.ticket_amount, 0))
            ELSE 0
          END
        )::BIGINT AS clawback
      FROM deduped_prh d
      LEFT JOIN public.payment_sales s ON s.id = d.sale_id
      LEFT JOIN public.refund_clawbacks cb ON cb.refund_id = d.id
    ),
    per_sale_clawbacks AS (
      SELECT COALESCE(SUM(LEAST(s.ticket_amount::BIGINT, rr.total_clawback)), 0)::BIGINT AS clawed
      FROM (
        SELECT sale_id, SUM(clawback) AS total_clawback
        FROM refund_rows
        WHERE sale_id IS NOT NULL
        GROUP BY sale_id
      ) rr
      JOIN public.payment_sales s ON s.id = rr.sale_id
    ),
    orphan_clawbacks AS (
      SELECT COALESCE(SUM(clawback), 0)::BIGINT AS clawed
      FROM refund_rows
      WHERE sale_id IS NULL
    )
    SELECT
      (SELECT clawed FROM per_sale_clawbacks) + (SELECT clawed FROM orphan_clawbacks)
    INTO v_event_refund_debits;

    -- All refund deductions above already include pending/claimed/failed
    -- obligations and durable clawbacks, each counted once per sale.
    v_event_open_refunds := 0;

    SELECT COALESCE(SUM(amount), 0)::BIGINT
    INTO v_event_settled_payouts
    FROM public.payout_items
    WHERE event_id = p_event_id
      AND status = 'success';

    SELECT COALESCE(SUM(amount), 0)::BIGINT
    INTO v_event_locked_payouts
    FROM public.payout_items
    WHERE event_id = p_event_id
      AND status IN ('pending_confirmation', 'disputed');

    v_event_available_payable := GREATEST(
      0,
      v_event_gross_organizer_share
        - v_event_refund_debits
        - v_event_settled_payouts
        - v_event_locked_payouts
    );

    IF p_amount > v_event_available_payable THEN
      RETURN jsonb_build_object(
        'ok', false,
        'error', 'insufficient_event_payable_balance',
        'message', format(
          'Requested payout amount (₹%s) exceeds available uncommitted event balance (₹%s). In-flight payouts and refunds still owed to customers are reserved.',
          to_char(p_amount / 100.0, 'FM999999990.00'),
          to_char(v_event_available_payable / 100.0, 'FM999999990.00')
        ),
        'event_available_payable', v_event_available_payable,
        'event_gross_earned', (v_event_gross_organizer_share - v_event_refund_debits),
        'event_refund_debits', v_event_refund_debits,
        'event_open_refunds', v_event_open_refunds,
        'event_settled_payouts', v_event_settled_payouts,
        'event_locked_payouts', v_event_locked_payouts
      );
    END IF;
  END IF;

  -- Community-level balance validation (unchanged).
  SELECT COALESCE(SUM(amount), 0) INTO v_locked_payouts
  FROM public.payout_items
  WHERE community_id = p_community_id
    AND status IN ('pending_confirmation', 'disputed');

  -- Refund debt across the whole community is reserved too (covers the
  -- "Settle Entire Wallet" scope, which must not drain upcoming refunds).
  SELECT COALESCE(SUM(GREATEST(0, LEAST(
             GREATEST(COALESCE(p.organizer_share, 0), 0),
             GREATEST(COALESCE(p.refund_amount_due, 0), 0)
           ))), 0)::BIGINT
  INTO v_community_open_refunds
  FROM public.payments p
  JOIN public.registrations r ON r.id = p.registration_id
  JOIN public.events e ON e.id = r.event_id
  WHERE e.community_id = p_community_id
    AND COALESCE(p.refund_amount_due, 0) > 0
    AND NOT EXISTS (
      SELECT 1 FROM public.refund_clawbacks cb
      WHERE cb.payment_id = p.id
    );

  -- Settled customer refunds whose organizer clawback is still short. The
  -- customer already got the money, so this share must not be paid out.
  -- Durable debt table: immune to a requote rewriting payments.organizer_share.
  SELECT COALESCE(SUM(cb.amount), 0)::BIGINT
  INTO v_community_clawback_pending
  FROM public.refund_clawbacks cb
  WHERE cb.community_id = p_community_id
    AND cb.state = 'pending';

  v_uncommitted_balance := GREATEST(0, v_community.wallet_balance - v_locked_payouts - v_community_open_refunds - v_community_clawback_pending);

  IF p_amount > v_uncommitted_balance THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'insufficient_uncommitted_balance',
      'message', format(
        'Requested payout amount (₹%s) exceeds available uncommitted wallet balance (₹%s). In-flight payouts and refunds still owed to customers are reserved.',
        to_char(p_amount / 100.0, 'FM999999990.00'),
        to_char(v_uncommitted_balance / 100.0, 'FM999999990.00')
      ),
      'uncommitted_balance', v_uncommitted_balance,
      'locked_payouts', v_locked_payouts,
      'open_refund_liability', v_community_open_refunds,
      'clawback_pending', v_community_clawback_pending,
      'stored_wallet_balance', v_community.wallet_balance
    );
  END IF;

  SELECT cb.* INTO v_beneficiary
  FROM public.community_beneficiaries cb
  WHERE cb.community_id = p_community_id
    AND cb.is_active = true
  LIMIT 1;

  INSERT INTO public.payout_items (
    community_id,
    event_id,
    amount,
    currency,
    status,
    utr,
    beneficiary_id,
    payment_method,
    admin_notes,
    recorded_by_admin
  )
  VALUES (
    p_community_id,
    p_event_id,
    p_amount,
    'INR',
    'pending_confirmation',
    v_normalized_utr,
    v_beneficiary.id,
    p_payment_method,
    p_admin_notes,
    auth.uid()
  )
  RETURNING id INTO v_payout_id;

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('manual_payout_recorded', jsonb_build_object(
    'payout_id', v_payout_id,
    'community_id', p_community_id,
    'event_id', p_event_id,
    'amount', p_amount,
    'utr', v_normalized_utr,
    'admin_id', auth.uid(),
    'locked_payouts', v_locked_payouts + p_amount,
    'open_refund_liability', v_community_open_refunds,
    'clawback_pending', v_community_clawback_pending,
    'remaining_uncommitted', v_uncommitted_balance - p_amount
  ));

  RETURN jsonb_build_object(
    'ok', true,
    'payout_id', v_payout_id,
    'amount', p_amount,
    'status', 'pending_confirmation',
    'open_refund_liability', v_community_open_refunds,
    'clawback_pending', v_community_clawback_pending,
    'uncommitted_balance', (v_uncommitted_balance - p_amount)
  );
END;
$function$;

REVOKE ALL PRIVILEGES ON FUNCTION public.admin_record_manual_payout(UUID, INTEGER, TEXT, TEXT, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_record_manual_payout(UUID, INTEGER, TEXT, TEXT, UUID, TEXT) TO authenticated, service_role;
