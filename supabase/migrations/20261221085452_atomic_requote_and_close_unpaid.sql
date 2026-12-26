-- ============================================================================
-- CLUVO — Atomic re-quote reset + unpaid checkout close transaction
-- ============================================================================

CREATE OR REPLACE FUNCTION public.prepare_payment_order(
  p_payment_id UUID,
  p_registration_id UUID,
  p_user_id UUID,
  p_event_id UUID,
  p_community_id UUID,
  p_coupon_id UUID,
  p_code TEXT,
  p_discount_amount INTEGER,
  p_receipt TEXT,
  p_expires_at TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_event public.events%ROWTYPE;
  v_community public.communities%ROWTYPE;
  v_coupon public.coupons%ROWTYPE;
  v_cfg public.platform_pricing_config%ROWTYPE;
  v_base INTEGER;
  v_fee_net INTEGER;
  v_gst INTEGER;
  v_fee_total INTEGER;
  v_raw INTEGER;
  v_discount INTEGER;
  v_max_safe INTEGER;
  v_customer INTEGER;
  v_funding TEXT;
  v_organizer INTEGER;
  v_promo INTEGER;
  v_amount INTEGER;
  v_usage INTEGER;
  v_user_usage INTEGER;
  v_existing public.payment_orders%ROWTYPE;
  v_unresolved public.payment_orders%ROWTYPE;
  v_order public.payment_orders%ROWTYPE;
BEGIN
  SELECT * INTO v_cfg FROM public.platform_pricing_config WHERE id = TRUE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Pricing configuration is unavailable', 'code', 'pricing_config_missing');
  END IF;
  IF NOT v_cfg.coupons_enabled AND p_coupon_id IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'Coupons are temporarily unavailable. Please try again later.', 'code', 'coupons_disabled');
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_payment.registration_id <> p_registration_id THEN
    RETURN jsonb_build_object('error', 'Payment record not found', 'code', 'payment_not_found');
  END IF;
  IF v_payment.status = 'success' THEN
    RETURN jsonb_build_object('error', 'This booking is already paid', 'code', 'already_paid');
  END IF;

  -- A completed refund / closed failed attempt may be re-quoted. An in-flight
  -- or unsettled refund debt must block it until resolved.
  IF v_payment.status IN ('refunded', 'failed') THEN
    IF v_payment.refund_claim_state = 'claimed'
       OR (v_payment.refund_status IS NOT NULL
           AND v_payment.refund_status NOT IN ('processed', 'failed'))
       OR (v_payment.refund_amount_due IS NOT NULL AND v_payment.refund_amount_due > 0
           AND NOT (v_payment.refund_status = 'processed')) THEN
      RETURN jsonb_build_object('error', 'A refund for the previous booking is still in progress', 'code', 'refund_in_progress');
    END IF;
  END IF;

  SELECT * INTO v_unresolved FROM public.payment_orders
  WHERE payment_id = p_payment_id
    AND provider_status = 'uncertain'
    AND local_status NOT IN ('failed', 'won', 'superseded', 'duplicate_capture', 'refund_required')
  ORDER BY created_at DESC LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'error', 'Your previous payment attempt is still being confirmed. Please wait a moment before trying again.',
      'code', 'previous_order_unresolved',
      'order_id', v_unresolved.id
    );
  END IF;

  SELECT * INTO v_event FROM public.events WHERE id = p_event_id FOR SHARE;
  SELECT * INTO v_community FROM public.communities WHERE id = p_community_id;
  IF v_event.id IS NULL OR v_event.community_id <> p_community_id OR v_event.price <= 0
     OR v_event.deleted_at IS NOT NULL
     OR v_event.status <> 'published'
     OR (v_event.start_date IS NOT NULL AND v_event.start_date < now()) THEN
    RETURN jsonb_build_object('error', 'This event is not available for paid checkout', 'code', 'event_unavailable');
  END IF;

  v_base := v_event.price;
  v_fee_net := round(v_base * COALESCE(v_community.commission_percent, 6) / 100.0)::INTEGER;
  v_gst := round(v_fee_net * v_cfg.gst_percent / 100.0)::INTEGER;
  v_fee_total := v_fee_net + v_gst;

  IF NOT v_cfg.coupons_enabled AND p_coupon_id IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'Coupons are temporarily unavailable.', 'code', 'coupons_disabled');
  END IF;

  v_discount := 0;
  v_funding := NULL;
  v_organizer := v_base;
  v_promo := 0;

  IF p_coupon_id IS NOT NULL THEN
    SELECT * INTO v_coupon FROM public.coupons WHERE id = p_coupon_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('error', 'Coupon was not found', 'code', 'coupon_not_found');
    END IF;

    -- Compute the current snapshot first. A valid live order with exactly the
    -- same snapshot can be reused even if the coupon was later paused/archived;
    -- those status changes only block NEW reservations.
    IF v_coupon.discount_type = 'percentage' THEN
      v_raw := floor(v_base * v_coupon.discount_value / 100.0)::INTEGER;
    ELSE
      v_raw := v_coupon.discount_value;
    END IF;
    IF v_coupon.max_discount_amount IS NOT NULL THEN
      v_raw := LEAST(v_raw, v_coupon.max_discount_amount);
    END IF;
    v_max_safe := LEAST(v_base - 1, v_base + v_fee_total - 100);
    v_discount := GREATEST(0, LEAST(v_raw, v_max_safe));

    v_funding := CASE WHEN v_coupon.creator_type = 'admin' THEN 'platform' ELSE 'organizer' END;
    IF v_funding = 'platform' THEN
      v_organizer := v_base;
      v_promo := v_discount;
    ELSE
      v_organizer := v_base - v_discount;
      v_promo := 0;
    END IF;
    p_code := v_coupon.code;
  END IF;

  v_customer := v_base - v_discount;
  v_amount := v_customer + v_fee_total;
  IF v_amount < 100 THEN
    RETURN jsonb_build_object('error', 'The payable amount is below the minimum payment amount', 'code', 'below_minimum_payment');
  END IF;

  -- Exact same live quote: reuse it instead of creating a duplicate order.
  SELECT * INTO v_existing FROM public.payment_orders
  WHERE payment_id = p_payment_id
    AND local_status IN ('creating', 'active')
    AND expires_at > now()
  ORDER BY created_at DESC LIMIT 1;
  IF FOUND
     AND v_existing.coupon_id IS NOT DISTINCT FROM p_coupon_id
     AND v_existing.base_ticket_amount = v_base
     AND v_existing.discount_amount = v_discount
     AND v_existing.customer_ticket_amount = v_customer
     AND v_existing.platform_fee_net = v_fee_net
     AND v_existing.platform_fee_gst = v_gst
     AND v_existing.platform_fee = v_fee_total
     AND v_existing.organizer_share = v_organizer
     AND v_existing.platform_coupon_cost = v_promo
     AND v_existing.amount = v_amount
     AND v_existing.currency = 'INR' THEN
    RETURN jsonb_build_object('ok', true, 'reused', true, 'order', to_jsonb(v_existing));
  END IF;

  -- New reservations require the coupon to still be active/applicable and
  -- within limits. Reused locked orders returned above bypass these checks.
  IF p_coupon_id IS NOT NULL THEN
    IF v_coupon.status <> 'active' THEN
      RETURN jsonb_build_object('error', 'This coupon is no longer active', 'code', 'coupon_inactive');
    END IF;
    IF now() < v_coupon.valid_from THEN
      RETURN jsonb_build_object('error', 'This coupon is not active yet', 'code', 'coupon_not_started');
    END IF;
    IF v_coupon.valid_until IS NOT NULL AND now() > v_coupon.valid_until THEN
      RETURN jsonb_build_object('error', 'This coupon has expired', 'code', 'coupon_expired');
    END IF;
    IF NOT public.coupon_is_applicable_to_event(v_coupon.id, p_event_id, p_community_id) THEN
      RETURN jsonb_build_object('error', 'This coupon is not valid for this event', 'code', 'coupon_scope_mismatch');
    END IF;
    IF v_base < v_coupon.min_ticket_amount THEN
      RETURN jsonb_build_object('error', 'This coupon requires a higher ticket price', 'code', 'coupon_min_ticket');
    END IF;
    IF v_discount <= 0 OR v_discount <> p_discount_amount THEN
      RETURN jsonb_build_object('error', 'This coupon cannot be applied to this ticket', 'code', 'coupon_no_discount');
    END IF;

    SELECT COUNT(*) INTO v_usage FROM public.coupon_redemptions
    WHERE coupon_id = v_coupon.id AND status IN ('reserved', 'redeemed', 'refunded');
    IF v_coupon.max_uses IS NOT NULL AND v_usage >= v_coupon.max_uses THEN
      RETURN jsonb_build_object('error', 'This coupon has reached its usage limit', 'code', 'coupon_exhausted');
    END IF;
    IF v_coupon.max_uses_per_user IS NOT NULL THEN
      SELECT COUNT(*) INTO v_user_usage FROM public.coupon_redemptions
      WHERE coupon_id = v_coupon.id AND user_id = p_user_id
        AND status IN ('reserved', 'redeemed', 'refunded');
      IF v_user_usage >= v_coupon.max_uses_per_user THEN
        RETURN jsonb_build_object('error', 'You have already used this coupon the maximum number of times', 'code', 'coupon_user_limit');
      END IF;
    END IF;
  END IF;

  -- Any other live local order is retained in history and locally superseded.
  FOR v_existing IN
    SELECT * FROM public.payment_orders
    WHERE payment_id = p_payment_id
      AND local_status IN ('creating', 'active', 'provider_uncertain')
    FOR UPDATE
  LOOP
    UPDATE public.payment_orders
    SET local_status = 'superseded', updated_at = now()
    WHERE id = v_existing.id;
    UPDATE public.coupon_redemptions
    SET status = 'released', released_at = now(), updated_at = now()
    WHERE payment_order_id = v_existing.id AND status = 'reserved';
  END LOOP;

  INSERT INTO public.payment_orders (
    payment_id, registration_id, user_id, event_id, community_id, coupon_id,
    coupon_code_snapshot, coupon_funding_source, base_ticket_amount, discount_amount,
    customer_ticket_amount, platform_fee_net, platform_fee_gst, platform_fee,
    organizer_share, platform_coupon_cost, amount, currency, receipt, attempt_no,
    local_status, provider_status, expires_at, created_at, updated_at
  ) VALUES (
    p_payment_id, p_registration_id, p_user_id, p_event_id, p_community_id, p_coupon_id,
    CASE WHEN p_coupon_id IS NOT NULL THEN p_code END, v_funding,
    v_base, v_discount, v_customer, v_fee_net, v_gst, v_fee_total,
    v_organizer, v_promo, v_amount, 'INR', p_receipt,
    COALESCE((SELECT MAX(attempt_no) FROM public.payment_orders WHERE payment_id = p_payment_id), 0) + 1,
    'creating', 'unknown', p_expires_at, now(), now()
  ) RETURNING * INTO v_order;

  IF p_coupon_id IS NOT NULL THEN
    INSERT INTO public.coupon_redemptions (
      coupon_id, payment_order_id, payment_id, registration_id, user_id,
      event_id, community_id, status, discount_amount, funding_source, expires_at
    ) VALUES (
      p_coupon_id, v_order.id, p_payment_id, p_registration_id, p_user_id,
      p_event_id, p_community_id, 'reserved', v_discount, v_funding, p_expires_at
    );
    UPDATE public.coupons
    SET first_reserved_at = COALESCE(first_reserved_at, now()), updated_at = now()
    WHERE id = p_coupon_id;
  END IF;

  -- Archive stale refund/attempt markers for the mutable workspace row only
  -- AFTER every coupon/order validation above has succeeded.
  IF v_payment.razorpay_payment_id IS NOT NULL
     OR v_payment.refund_status IS NOT NULL
     OR v_payment.refund_claim_state NOT IN ('none', '')
     OR v_payment.refund_reason IS NOT NULL
     OR v_payment.refunded_amount IS NOT NULL THEN
    INSERT INTO public.payment_audit_log (action, payment_id, details)
    VALUES ('payment_reused_after_refund', p_payment_id, jsonb_build_object(
      'prior_status', v_payment.status,
      'prior_refund_status', v_payment.refund_status,
      'prior_razorpay_payment_id', v_payment.razorpay_payment_id,
      'prior_razorpay_refund_id', v_payment.razorpay_refund_id,
      'prior_refunded_amount', v_payment.refunded_amount,
      'prior_refund_claim_state', v_payment.refund_claim_state,
      'prior_refund_reason', v_payment.refund_reason,
      'prior_refund_amount_due', v_payment.refund_amount_due,
      'prior_refund_attempt_count', v_payment.refund_attempt_count,
      'prior_refund_clawback_state', v_payment.refund_clawback_state,
      'new_payment_order_id', v_order.id
    ));
  END IF;

  UPDATE public.payments
  SET razorpay_order_id = NULL,
      razorpay_payment_id = NULL,
      amount = v_amount,
      platform_fee = v_fee_total,
      platform_fee_gst = v_gst,
      -- organizer_share is the "confirmed sale" marker used by refund policy;
      -- leave it NULL until confirm_payment_order writes the sale.
      organizer_share = NULL,
      ticket_price = 0,
      coupon_id = p_coupon_id,
      coupon_code_snapshot = CASE WHEN p_coupon_id IS NOT NULL THEN p_code END,
      coupon_funding_source = v_funding,
      base_ticket_amount = v_base,
      discount_amount = v_discount,
      customer_ticket_amount = v_customer,
      platform_coupon_cost = v_promo,
      active_payment_order_id = v_order.id,
      status = 'pending',
      failure_reason = NULL,
      -- refund_clawback_state is intentionally preserved: a durable debt must
      -- survive re-quotes/rebooking.
      refund_status = NULL,
      razorpay_refund_id = NULL,
      refunded_amount = NULL,
      refund_claim_state = 'none',
      refund_claim_at = NULL,
      refund_reason = NULL,
      refund_amount_due = NULL,
      refund_attempt_count = 0,
      created_at = now(),
      updated_at = now()
  WHERE id = p_payment_id;

  RETURN jsonb_build_object('ok', true, 'reused', false, 'order', to_jsonb(v_order));
END;
$$;

CREATE OR REPLACE FUNCTION public.close_unpaid_payment_orders(
  p_registration_id UUID,
  p_reason TEXT DEFAULT 'event_cancelled'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_event_id UUID;
  v_payment_id UUID;
  v_reg_status TEXT;
  v_order public.payment_orders%ROWTYPE;
  v_closed INTEGER := 0;
BEGIN
  SELECT r.event_id, p.id, r.status
  INTO v_event_id, v_payment_id, v_reg_status
  FROM public.registrations r
  LEFT JOIN public.payments p ON p.registration_id = r.id
  WHERE r.id = p_registration_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Registration not found');
  END IF;

  IF v_event_id IS NOT NULL THEN
    PERFORM 1 FROM public.events WHERE id = v_event_id FOR UPDATE;
  END IF;
  PERFORM 1 FROM public.registrations WHERE id = p_registration_id FOR UPDATE;
  IF v_payment_id IS NOT NULL THEN
    PERFORM 1 FROM public.payments WHERE id = v_payment_id FOR UPDATE;
  END IF;

  FOR v_order IN
    SELECT * FROM public.payment_orders
    WHERE registration_id = p_registration_id
      AND local_status IN ('creating', 'active', 'provider_uncertain')
    FOR UPDATE
  LOOP
    UPDATE public.payment_orders
    SET local_status = 'failed', updated_at = now()
    WHERE id = v_order.id;

    UPDATE public.coupon_redemptions
    SET status = 'released', released_at = COALESCE(released_at, now()), updated_at = now()
    WHERE payment_order_id = v_order.id AND status = 'reserved';

    v_closed := v_closed + 1;
  END LOOP;

  IF v_payment_id IS NOT NULL THEN
    UPDATE public.payments
    SET status = 'failed',
        failure_reason = COALESCE(failure_reason, p_reason),
        updated_at = now()
    WHERE id = v_payment_id AND status = 'pending';
  END IF;

  IF v_reg_status IN ('pending', 'expired') THEN
    UPDATE public.registrations
    SET status = 'cancelled', hold_expires_at = NULL, updated_at = now()
    WHERE id = p_registration_id;
  END IF;

  INSERT INTO public.payment_audit_log (action, payment_id, details)
  VALUES ('unpaid_orders_closed', v_payment_id, jsonb_build_object(
    'registration_id', p_registration_id,
    'event_id', v_event_id,
    'reason', p_reason,
    'orders_closed', v_closed
  ));

  RETURN jsonb_build_object('ok', true, 'orders_closed', v_closed);
END;
$$;

REVOKE ALL ON FUNCTION public.prepare_payment_order(UUID, UUID, UUID, UUID, UUID, UUID, TEXT, INTEGER, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prepare_payment_order(UUID, UUID, UUID, UUID, UUID, UUID, TEXT, INTEGER, TEXT, TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.close_unpaid_payment_orders(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.close_unpaid_payment_orders(UUID, TEXT) TO service_role;
