-- ============================================================================
-- CLUVO — Unified confirmation, late capture and coupon-aware refunds
-- ============================================================================

CREATE OR REPLACE FUNCTION public.confirm_payment_order(
  p_payment_id UUID,
  p_razorpay_order_id TEXT DEFAULT NULL,
  p_expected_amount INTEGER DEFAULT NULL,
  p_expected_currency TEXT DEFAULT 'INR',
  p_razorpay_payment_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_reg public.registrations%ROWTYPE;
  v_event public.events%ROWTYPE;
  v_community public.communities%ROWTYPE;
  v_order public.payment_orders%ROWTYPE;
  v_has_order BOOLEAN := FALSE;
  v_redemption public.coupon_redemptions%ROWTYPE;
  v_has_redemption BOOLEAN := FALSE;
  v_coupon public.coupons%ROWTYPE;
  v_capture_id TEXT;
  v_expected_amount INTEGER;
  v_expected_currency TEXT;
  v_updated INTEGER;
  v_sale_id UUID;
  v_usage INTEGER;
  v_user_usage INTEGER;
  v_other_holds INTEGER;
  v_late BOOLEAN := FALSE;
  v_refund_reason TEXT;
  v_should_refund BOOLEAN := FALSE;
  v_base INTEGER;
  v_discount INTEGER;
  v_customer INTEGER;
  v_fee_net INTEGER;
  v_gst INTEGER;
  v_fee_total INTEGER;
  v_organizer INTEGER;
  v_promo INTEGER;
  v_platform_fee INTEGER;
  v_coupon_code TEXT;
  v_funding TEXT;
  v_order_id UUID;
BEGIN
  SET LOCAL lock_timeout = '5s';

  SELECT p.registration_id, r.event_id
  INTO v_reg.id, v_event.id
  FROM public.payments p
  JOIN public.registrations r ON r.id = p.registration_id
  WHERE p.id = p_payment_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment or registration not found', 'code', 'payment_not_found');
  END IF;

  -- Fixed lock order: event → registration → payment → order → coupon.
  SELECT * INTO v_event FROM public.events WHERE id = v_event.id FOR UPDATE;
  SELECT * INTO v_reg FROM public.registrations WHERE id = v_reg.id FOR UPDATE;
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;

  IF p_razorpay_order_id IS NOT NULL THEN
    SELECT * INTO v_order FROM public.payment_orders
    WHERE payment_id = p_payment_id AND razorpay_order_id = p_razorpay_order_id
    LIMIT 1 FOR UPDATE;
    v_has_order := FOUND;
  END IF;

  IF NOT v_has_order AND p_razorpay_payment_id IS NOT NULL THEN
    SELECT * INTO v_order FROM public.payment_orders
    WHERE razorpay_payment_id = p_razorpay_payment_id
    LIMIT 1 FOR UPDATE;
    IF FOUND AND v_order.payment_id = p_payment_id THEN
      v_has_order := TRUE;
    END IF;
  END IF;

  IF NOT v_has_order AND v_payment.active_payment_order_id IS NOT NULL THEN
    SELECT * INTO v_order FROM public.payment_orders
    WHERE id = v_payment.active_payment_order_id FOR UPDATE;
    v_has_order := FOUND;
  END IF;

  IF NOT v_has_order AND v_payment.razorpay_order_id IS NOT NULL THEN
    SELECT * INTO v_order FROM public.payment_orders
    WHERE payment_id = p_payment_id AND razorpay_order_id = v_payment.razorpay_order_id
    LIMIT 1 FOR UPDATE;
    v_has_order := FOUND;
  END IF;

  v_capture_id := COALESCE(p_razorpay_payment_id, v_payment.razorpay_payment_id);
  IF v_capture_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Razorpay payment id is required to confirm a booking', 'code', 'missing_capture');
  END IF;

  -- A capture already used by any other confirmed sale is a duplicate capture.
  IF EXISTS (SELECT 1 FROM public.payment_sales WHERE razorpay_payment_id = v_capture_id) THEN
    IF v_payment.status IN ('success', 'refunded') AND v_payment.razorpay_payment_id = v_capture_id THEN
      RETURN jsonb_build_object('action', 'skipped', 'payment_id', p_payment_id, 'reason', 'already_confirmed');
    END IF;
    RETURN jsonb_build_object(
      'action', 'refund_required', 'reason', 'duplicate_capture',
      'payment_id', p_payment_id, 'payment_order_id', v_order.id
    );
  END IF;

  -- If the booking has already been fulfilled by another capture, this is a
  -- duplicate capture and must receive a full refund without affecting it.
  IF v_payment.status IN ('success', 'refunded') THEN
    IF v_payment.razorpay_payment_id = v_capture_id THEN
      RETURN jsonb_build_object('action', 'skipped', 'payment_id', p_payment_id, 'reason', 'already_confirmed');
    END IF;
    RETURN jsonb_build_object(
      'action', 'refund_required', 'reason', 'duplicate_capture',
      'payment_id', p_payment_id, 'payment_order_id', v_order.id
    );
  END IF;

  IF v_payment.status <> 'pending' THEN
    RETURN jsonb_build_object(
      'action', 'refund_required', 'reason', COALESCE(v_payment.failure_reason, 'payment_not_pending'),
      'payment_id', p_payment_id, 'payment_order_id', v_order.id
    );
  END IF;

  v_expected_amount := CASE WHEN v_has_order THEN v_order.amount ELSE v_payment.amount END;
  v_expected_currency := CASE WHEN v_has_order THEN v_order.currency ELSE COALESCE(v_payment.currency, 'INR') END;
  IF p_expected_amount IS NOT NULL AND p_expected_amount <> v_expected_amount THEN
    RETURN jsonb_build_object('error', 'Captured payment amount does not match the checkout amount', 'code', 'amount_mismatch');
  END IF;
  IF p_expected_currency IS NOT NULL AND p_expected_currency <> v_expected_currency THEN
    RETURN jsonb_build_object('error', 'Captured payment currency does not match the checkout currency', 'code', 'currency_mismatch');
  END IF;

  IF v_has_order THEN
    UPDATE public.payment_orders
    SET razorpay_payment_id = v_capture_id,
        captured_amount = COALESCE(p_expected_amount, v_order.amount),
        captured_currency = COALESCE(p_expected_currency, v_order.currency),
        provider_status = 'captured',
        updated_at = now()
    WHERE id = v_order.id;
  END IF;

  -- Snapshot values are authoritative once an order exists.
  IF v_has_order THEN
    v_base := v_order.base_ticket_amount;
    v_discount := v_order.discount_amount;
    v_customer := v_order.customer_ticket_amount;
    v_fee_net := v_order.platform_fee_net;
    v_gst := v_order.platform_fee_gst;
    v_fee_total := v_order.platform_fee;
    v_organizer := v_order.organizer_share;
    v_promo := v_order.platform_coupon_cost;
    v_coupon_code := v_order.coupon_code_snapshot;
    v_funding := v_order.coupon_funding_source;
    v_order_id := v_order.id;
  ELSE
    v_fee_total := GREATEST(COALESCE(v_payment.platform_fee, 0), 0);
    v_gst := GREATEST(COALESCE(v_payment.platform_fee_gst, 0), 0);
    v_fee_net := GREATEST(v_fee_total - v_gst, 0);
    v_base := COALESCE(v_payment.base_ticket_amount, GREATEST(v_payment.amount - v_fee_total + COALESCE(v_payment.discount_amount, 0), 0));
    v_discount := COALESCE(v_payment.discount_amount, 0);
    v_customer := COALESCE(v_payment.customer_ticket_amount, GREATEST(v_payment.amount - v_fee_total, 0));
    v_organizer := COALESCE(v_payment.organizer_share, GREATEST(v_customer, 0));
    v_promo := COALESCE(v_payment.platform_coupon_cost, 0);
    v_coupon_code := v_payment.coupon_code_snapshot;
    v_funding := v_payment.coupon_funding_source;
  END IF;

  -- Booking/event eligibility.
  IF v_event.deleted_at IS NOT NULL OR v_event.status IN ('cancelled', 'cancelling', 'completed')
     OR (v_event.start_date IS NOT NULL AND v_event.start_date < now()) THEN
    v_should_refund := TRUE;
    v_refund_reason := 'late_capture_event_unavailable';
  ELSIF v_reg.status = 'cancelled' THEN
    v_should_refund := TRUE;
    v_refund_reason := 'late_capture_registration_cancelled';
  ELSIF v_reg.status = 'attended' THEN
    v_should_refund := TRUE;
    v_refund_reason := 'duplicate_or_invalid_capture';
  END IF;

  -- Capacity: the current registration's own hold is excluded; it needs a slot.
  IF NOT v_should_refund AND v_event.capacity IS NOT NULL THEN
    SELECT COUNT(*) INTO v_other_holds
    FROM public.registrations r
    WHERE r.event_id = v_event.id
      AND r.id <> v_reg.id
      AND r.status = 'pending'
      AND r.hold_expires_at > now();
    IF v_event.booked_count + v_other_holds >= v_event.capacity THEN
      v_should_refund := TRUE;
      v_refund_reason := 'late_capture_capacity_full';
    END IF;
  END IF;

  -- Coupon capacity/per-user revalidation. Archived/paused/expired coupons
  -- are still honoured for a valid locked order when fulfilment is possible.
  IF NOT v_should_refund AND v_has_order AND v_order.coupon_id IS NOT NULL THEN
    SELECT * INTO v_redemption FROM public.coupon_redemptions
    WHERE payment_order_id = v_order.id FOR UPDATE;
    v_has_redemption := FOUND;
    v_late := now() > v_order.expires_at;

    IF v_has_redemption AND v_redemption.status = 'reserved' AND NOT v_late THEN
      -- The reservation is still live and already holds its usage slot.
      NULL;
    ELSE
      SELECT * INTO v_coupon FROM public.coupons WHERE id = v_order.coupon_id FOR UPDATE;
      IF NOT FOUND THEN
        v_should_refund := TRUE;
        v_refund_reason := 'late_capture_coupon_missing';
      ELSE
        SELECT COUNT(*) INTO v_usage FROM public.coupon_redemptions
        WHERE coupon_id = v_coupon.id
          AND status IN ('reserved', 'redeemed', 'refunded')
          AND (NOT v_has_redemption OR id <> v_redemption.id);
        IF v_coupon.max_uses IS NOT NULL AND v_usage >= v_coupon.max_uses THEN
          v_should_refund := TRUE;
          v_refund_reason := 'late_capture_coupon_limit';
        ELSIF v_coupon.max_uses_per_user IS NOT NULL THEN
          SELECT COUNT(*) INTO v_user_usage FROM public.coupon_redemptions
          WHERE coupon_id = v_coupon.id
            AND user_id = v_order.user_id
            AND status IN ('reserved', 'redeemed', 'refunded')
            AND (NOT v_has_redemption OR id <> v_redemption.id);
          IF v_user_usage >= v_coupon.max_uses_per_user THEN
            v_should_refund := TRUE;
            v_refund_reason := 'late_capture_coupon_user_limit';
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  IF v_should_refund THEN
    IF v_has_order THEN
      UPDATE public.payment_orders
      SET local_status = 'refund_required', updated_at = now()
      WHERE id = v_order.id;
    END IF;
    UPDATE public.coupon_redemptions
    SET status = CASE WHEN status = 'reserved' THEN 'released' ELSE status END,
        released_at = CASE WHEN status = 'reserved' THEN now() ELSE released_at END,
        updated_at = now()
    WHERE (v_has_order AND payment_order_id = v_order.id)
       OR (v_has_order AND payment_id = p_payment_id AND status = 'reserved');
    UPDATE public.payments
    SET status = 'failed',
        failure_reason = v_refund_reason,
        refund_reason = COALESCE(refund_reason, v_refund_reason),
        refund_amount_due = COALESCE(refund_amount_due, v_expected_amount),
        razorpay_payment_id = COALESCE(razorpay_payment_id, v_capture_id),
        organizer_share = NULL,
        ticket_price = 0,
        updated_at = now()
    WHERE id = p_payment_id;
    UPDATE public.registrations
    SET status = CASE WHEN status IN ('pending', 'expired') THEN 'cancelled' ELSE status END,
        hold_expires_at = NULL,
        qr_code = CASE WHEN status IN ('pending', 'expired') THEN NULL ELSE qr_code END,
        updated_at = now()
    WHERE id = v_reg.id AND status NOT IN ('confirmed', 'attended');
    RETURN jsonb_build_object(
      'action', 'refund_required',
      'reason', v_refund_reason,
      'payment_id', p_payment_id,
      'payment_order_id', v_order_id
    );
  END IF;

  -- Consume a capacity slot atomically.
  UPDATE public.events
  SET booked_count = booked_count + 1, updated_at = now()
  WHERE id = v_event.id
    AND (capacity IS NULL OR booked_count < capacity);
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    IF v_has_order THEN
      UPDATE public.payment_orders SET local_status = 'refund_required', updated_at = now() WHERE id = v_order.id;
    END IF;
    UPDATE public.payments
    SET status = 'failed', failure_reason = 'late_capture_capacity_full',
        refund_reason = COALESCE(refund_reason, 'late_capture_capacity_full'),
        refund_amount_due = COALESCE(refund_amount_due, v_expected_amount),
        razorpay_payment_id = COALESCE(razorpay_payment_id, v_capture_id),
        organizer_share = NULL,
        ticket_price = 0,
        updated_at = now()
    WHERE id = p_payment_id;
    UPDATE public.registrations
    SET status = CASE WHEN status IN ('pending', 'expired') THEN 'cancelled' ELSE status END,
        hold_expires_at = NULL, qr_code = NULL, updated_at = now()
    WHERE id = v_reg.id AND status NOT IN ('confirmed', 'attended');
    RETURN jsonb_build_object('action', 'refund_required', 'reason', 'late_capture_capacity_full', 'payment_id', p_payment_id);
  END IF;

  -- Winning order: supersede any other in-flight quote for this booking and
  -- release their unused coupon reservations. Any later capture is a duplicate.
  IF v_has_order THEN
    UPDATE public.payment_orders
    SET local_status = 'superseded', updated_at = now()
    WHERE payment_id = p_payment_id
      AND id <> v_order.id
      AND local_status IN ('creating', 'active', 'provider_uncertain');
    UPDATE public.coupon_redemptions
    SET status = 'released', released_at = now(), updated_at = now()
    WHERE payment_id = p_payment_id
      AND status = 'reserved'
      AND payment_order_id IS DISTINCT FROM v_order.id;

    UPDATE public.payment_orders
    SET local_status = 'won', provider_status = 'captured', updated_at = now()
    WHERE id = v_order.id;

    INSERT INTO public.coupon_redemptions (
      coupon_id, payment_order_id, payment_id, registration_id, user_id,
      event_id, community_id, status, discount_amount, funding_source, expires_at
    )
    SELECT po.coupon_id, po.id, p_payment_id, v_reg.id, po.user_id,
           po.event_id, po.community_id, 'redeemed', po.discount_amount,
           po.coupon_funding_source, po.expires_at
    FROM public.payment_orders po
    WHERE po.id = v_order_id AND po.coupon_id IS NOT NULL
    ON CONFLICT (payment_order_id) WHERE payment_order_id IS NOT NULL DO UPDATE
      SET status = 'redeemed',
          redeemed_at = now(),
          released_at = NULL,
          updated_at = now();
  END IF;

  UPDATE public.payments
  SET status = 'success',
      razorpay_payment_id = v_capture_id,
      razorpay_order_id = COALESCE(v_order.razorpay_order_id, razorpay_order_id),
      platform_fee = v_fee_total,
      platform_fee_gst = v_gst,
      organizer_share = v_organizer,
      ticket_price = v_organizer,
      base_ticket_amount = v_base,
      discount_amount = v_discount,
      customer_ticket_amount = v_customer,
      platform_coupon_cost = v_promo,
      coupon_code_snapshot = v_coupon_code,
      coupon_funding_source = v_funding,
      active_payment_order_id = COALESCE(v_order_id, active_payment_order_id),
      failure_reason = NULL,
      updated_at = clock_timestamp()
  WHERE id = p_payment_id;

  UPDATE public.registrations
  SET status = 'confirmed',
      hold_expires_at = NULL,
      deleted_at = NULL,
      qr_code = 'cluvo_' || encode(
        sha256((gen_random_uuid()::text || gen_random_uuid()::text || clock_timestamp()::text)::bytea),
        'hex'
      ),
      updated_at = clock_timestamp()
  WHERE id = v_reg.id;

  SELECT * INTO v_community FROM public.communities WHERE id = v_event.community_id;

  INSERT INTO public.payment_sales (
    payment_id, registration_id, event_id, community_id, user_id,
    razorpay_order_id, razorpay_payment_id, attempt_count, currency,
    gross_amount, ticket_amount, platform_fee, platform_fee_gst,
    base_ticket_amount, discount_amount, customer_ticket_amount,
    coupon_id, coupon_code_snapshot, coupon_funding_source,
    platform_coupon_cost, payment_order_id, captured_at, source
  ) VALUES (
    p_payment_id, v_reg.id, v_event.id, v_event.community_id, v_reg.user_id,
    COALESCE(v_order.razorpay_order_id, v_payment.razorpay_order_id, 'order_' || p_payment_id::text),
    v_capture_id,
    GREATEST(COALESCE(v_payment.attempt_count, 0), 1),
    v_expected_currency,
    v_expected_amount,
    v_organizer,
    v_fee_total,
    v_gst,
    v_base,
    v_discount,
    v_customer,
    COALESCE(v_order.coupon_id, v_payment.coupon_id),
    v_coupon_code,
    v_funding,
    v_promo,
    v_order_id,
    clock_timestamp(),
    'live'
  )
  ON CONFLICT (razorpay_payment_id) DO NOTHING
  RETURNING id INTO v_sale_id;

  IF v_sale_id IS NOT NULL THEN
    PERFORM public.credit_wallet(v_community.id, v_organizer, v_event.id, p_payment_id);
  END IF;

  INSERT INTO public.payment_audit_log (action, payment_id, details)
  VALUES ('payment_confirmed', p_payment_id, jsonb_build_object(
    'event_id', v_event.id,
    'amount', v_expected_amount,
    'base_ticket_amount', v_base,
    'discount_amount', v_discount,
    'customer_ticket_amount', v_customer,
    'platform_fee', v_fee_total,
    'platform_fee_gst', v_gst,
    'organizer_share', v_organizer,
    'platform_coupon_cost', v_promo,
    'coupon_funding_source', v_funding,
    'payment_order_id', v_order_id,
    'sale_id', v_sale_id,
    'late_capture', v_late
  ));

  IF v_reg.user_id IS NOT NULL THEN
    INSERT INTO public.notifications (user_id, title, body, type)
    VALUES (v_reg.user_id, 'Booking Confirmed!',
      'Your ticket for "' || v_event.title || '" is confirmed.', 'booking');
  END IF;

  RETURN jsonb_build_object(
    'action', 'confirmed',
    'payment_id', p_payment_id,
    'sale_id', v_sale_id,
    'payment_order_id', v_order_id
  );
END;
$$;

-- Backward-compatible entry point for existing callers.
CREATE OR REPLACE FUNCTION public.confirm_payment(
  p_payment_id UUID,
  p_expected_amount INTEGER DEFAULT NULL,
  p_expected_currency TEXT DEFAULT 'INR',
  p_razorpay_payment_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.confirm_payment_order(
    p_payment_id, NULL, p_expected_amount, p_expected_currency, p_razorpay_payment_id
  );
$$;

-- Make the customer self-cancel refund obligation use the discounted ticket
-- amount stored at checkout, never the organizer share.
CREATE OR REPLACE FUNCTION public.customer_cancel_registration_and_claim_refund(
  p_payment_id UUID,
  p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_reg_id UUID;
  v_event_id UUID;
  v_event_start TIMESTAMPTZ;
  v_event_status TEXT;
  v_reg_user_id UUID;
  v_reg_status TEXT;
  v_community_id UUID;
  v_payment public.payments%ROWTYPE;
  v_decremented BOOLEAN := FALSE;
  v_refund_due INTEGER;
BEGIN
  SELECT p.registration_id, r.event_id, r.user_id, e.community_id
  INTO v_reg_id, v_event_id, v_reg_user_id, v_community_id
  FROM public.payments p
  JOIN public.registrations r ON r.id = p.registration_id
  LEFT JOIN public.events e ON e.id = r.event_id
  WHERE p.id = p_payment_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment or registration not found', 'message', 'We could not find that booking payment.');
  END IF;
  IF v_reg_user_id IS DISTINCT FROM p_user_id THEN
    RETURN jsonb_build_object('error', 'Unauthorized: Not the registration owner', 'message', 'You can only cancel your own booking.');
  END IF;

  IF v_event_id IS NOT NULL THEN
    SELECT e.status, e.start_date INTO v_event_status, v_event_start
    FROM public.events e WHERE e.id = v_event_id FOR UPDATE;
    IF v_event_status = 'cancelled' THEN
      RETURN jsonb_build_object('error', 'event_cancelled', 'message', 'This event has been cancelled. Any eligible refund is handled by the organizer cancellation process.');
    END IF;
  END IF;

  SELECT r.status INTO v_reg_status FROM public.registrations r WHERE r.id = v_reg_id FOR UPDATE;
  IF v_reg_status = 'attended' THEN
    RETURN jsonb_build_object('error', 'not_refundable_attended', 'message', 'You have already attended this event, so this ticket cannot be refunded.');
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;

  IF v_reg_status = 'cancelled' THEN
    RETURN jsonb_build_object(
      'ok', true, 'already_cancelled', true, 'payment_id', p_payment_id,
      'registration_id', v_reg_id,
      'amount', COALESCE(v_payment.refund_amount_due, v_payment.refunded_amount, 0),
      'refund_status', v_payment.refund_status,
      'refund_claim_state', v_payment.refund_claim_state,
      'razorpay_refund_id', v_payment.razorpay_refund_id,
      'decremented_capacity', FALSE
    );
  END IF;

  IF v_payment.status NOT IN ('success', 'failed') OR v_payment.razorpay_payment_id IS NULL THEN
    RETURN jsonb_build_object('error', 'payment_not_refundable', 'message', 'This payment cannot be refunded in its current state.');
  END IF;

  IF v_payment.refund_claim_state = 'issued'
     AND v_payment.refund_status IN ('requested', 'pending', 'queued', 'approved', 'processed') THEN
    RETURN jsonb_build_object(
      'ok', true, 'already_refunded', true, 'payment_id', p_payment_id,
      'registration_id', v_reg_id,
      'amount', COALESCE(v_payment.refund_amount_due, v_payment.refunded_amount, 0),
      'refund_status', v_payment.refund_status,
      'razorpay_refund_id', v_payment.razorpay_refund_id,
      'decremented_capacity', FALSE
    );
  END IF;

  v_refund_due := COALESCE(
    v_payment.refund_amount_due,
    CASE WHEN v_payment.status = 'success'
      THEN COALESCE(v_payment.customer_ticket_amount, GREATEST(v_payment.amount - v_payment.platform_fee, 0))
      ELSE v_payment.amount END
  );

  UPDATE public.registrations
  SET status = 'cancelled', qr_code = NULL, deleted_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE id = v_reg_id;

  IF v_reg_status = 'confirmed' AND v_event_id IS NOT NULL THEN
    UPDATE public.events SET booked_count = GREATEST(0, COALESCE(booked_count, 0) - 1), updated_at = clock_timestamp()
    WHERE id = v_event_id;
    v_decremented := TRUE;
  END IF;

  UPDATE public.payments
  SET refund_claim_state = 'claimed',
      refund_claim_at = clock_timestamp(),
      refund_attempt_count = COALESCE(refund_attempt_count, 0) + 1,
      refund_reason = 'registration_cancellation',
      refund_amount_due = v_refund_due,
      refund_status = CASE WHEN refund_status = 'failed' THEN NULL ELSE refund_status END,
      refund_clawback_state = CASE
        WHEN refund_status = 'failed' THEN refund_clawback_state
        WHEN v_payment.status = 'success' THEN 'pending'
        ELSE 'none' END,
      refund_wallet_debited_attempt = CASE WHEN refund_status = 'failed' THEN refund_wallet_debited_attempt ELSE 0 END,
      updated_at = clock_timestamp()
  WHERE id = p_payment_id;

  UPDATE public.coupon_redemptions
  SET status = 'refunded', refunded_at = now(), updated_at = now()
  WHERE payment_id = p_payment_id AND status = 'redeemed';

  RETURN jsonb_build_object(
    'ok', true, 'payment_id', p_payment_id, 'registration_id', v_reg_id,
    'event_id', v_event_id, 'community_id', v_community_id,
    'amount', v_refund_due, 'payment_amount', v_payment.amount,
    'platform_fee', v_payment.platform_fee,
    'razorpay_payment_id', v_payment.razorpay_payment_id,
    'claim_attempt', COALESCE(v_payment.refund_attempt_count, 0) + 1,
    'decremented_capacity', v_decremented
  );
END;
$$;

-- Refund settlement records the platform promo reversal and closes coupon
-- redemption state exactly once.
CREATE OR REPLACE FUNCTION public.settle_payment_refund(
  p_payment_id UUID,
  p_refund_id TEXT DEFAULT NULL,
  p_status TEXT DEFAULT 'processed',
  p_amount INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_payment RECORD;
  v_registration RECORD;
  v_sale RECORD;
  v_refund RECORD;
  v_clawback RECORD;
  v_community_id UUID;
  v_status TEXT;
  v_amount INTEGER;
  v_attempt INTEGER;
  v_organizer_share INTEGER;
  v_debit JSONB;
  v_refund_row_id UUID;
  v_confirmed BOOLEAN := FALSE;
  v_fee_kept INTEGER := 0;
  v_promo_reversal INTEGER := 0;
BEGIN
  SELECT p.* INTO v_payment
  FROM public.payments p
  WHERE p.id = p_payment_id
  FOR UPDATE OF p;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment not found');
  END IF;

  IF v_payment.refund_claim_state = 'none'
     AND COALESCE(v_payment.refund_status, '') = ''
     AND v_payment.razorpay_refund_id IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.payment_audit_log pal
       WHERE pal.payment_id = v_payment.id
         AND pal.action IN ('refund_issued', 'refund_status_synced')
     ) THEN
    RETURN jsonb_build_object('error', 'No refund to settle for this payment');
  END IF;

  v_status := COALESCE(NULLIF(p_status, ''), 'processed');
  v_amount := COALESCE(p_amount, v_payment.refunded_amount, v_payment.refund_amount_due, v_payment.amount);
  v_attempt := COALESCE(NULLIF(v_payment.refund_attempt_count, 0), 1);

  IF v_status <> 'processed' THEN
    UPDATE public.payments
    SET refund_status = v_status,
        razorpay_refund_id = COALESCE(p_refund_id, razorpay_refund_id),
        refunded_amount = COALESCE(refunded_amount, v_amount),
        updated_at = now()
    WHERE id = p_payment_id;

    UPDATE public.payment_refund_history
    SET refund_status = v_status,
        updated_at = now()
    WHERE id = (
      SELECT h.id
      FROM public.payment_refund_history h
      WHERE h.payment_id = p_payment_id
        AND (h.razorpay_refund_id = p_refund_id OR h.refund_status IN ('pending', 'queued', 'requested', 'failed'))
      ORDER BY h.created_at DESC
      LIMIT 1
    );

    RETURN jsonb_build_object('ok', true, 'settled', false, 'refund_status', v_status, 'wallet_debited', false);
  END IF;

  UPDATE public.payments
  SET status = 'refunded',
      refund_status = 'processed',
      razorpay_refund_id = COALESCE(p_refund_id, razorpay_refund_id),
      refunded_amount = v_amount,
      refund_amount_due = NULL,
      refund_claim_state = 'issued',
      refund_claim_at = COALESCE(refund_claim_at, now()),
      updated_at = now()
  WHERE id = p_payment_id;

  -- Find (or create) the refund ledger row for this settlement.
  SELECT h.* INTO v_refund
  FROM public.payment_refund_history h
  WHERE h.payment_id = p_payment_id
    AND (
      (p_refund_id IS NOT NULL AND h.razorpay_refund_id = p_refund_id)
      OR (p_refund_id IS NULL AND h.refund_status IN ('pending', 'queued', 'requested', 'failed'))
    )
  ORDER BY h.created_at DESC
  LIMIT 1;

  IF p_refund_id IS NOT NULL THEN
    UPDATE public.payment_refund_history
    SET razorpay_refund_id = p_refund_id,
        refund_status = 'processed',
        amount = v_amount,
        refund_amount = COALESCE(refund_amount, v_amount),
        processed_at = COALESCE(processed_at, now()),
        updated_at = now()
    WHERE id = v_refund.id
    RETURNING id INTO v_refund_row_id;

    IF v_refund_row_id IS NULL THEN
      SELECT r.id, r.event_id, e.community_id INTO v_registration
      FROM public.registrations r
      LEFT JOIN public.events e ON e.id = r.event_id
      WHERE r.id = v_payment.registration_id;

      IF FOUND THEN
        SELECT s.* INTO v_sale
        FROM public.payment_sales s
        WHERE s.id = public.current_sale_id(p_payment_id);

        INSERT INTO public.payment_refund_history
          (payment_id, registration_id, event_id, amount, payment_amount, platform_fee,
           refund_status, razorpay_refund_id, refund_reason,
           sale_id, community_id, refund_amount, fee_kept, organizer_clawed,
           requested_at, processed_at, currency, source)
        VALUES
          (p_payment_id, v_registration.id, v_registration.event_id, v_amount,
           COALESCE(v_sale.gross_amount, v_payment.amount),
           COALESCE(v_sale.platform_fee, v_payment.platform_fee),
           'processed', p_refund_id, v_payment.refund_reason,
           v_sale.id, v_registration.community_id, v_amount,
           CASE WHEN COALESCE(v_payment.refund_reason, '') = 'registration_cancellation'
                THEN GREATEST(COALESCE(v_sale.platform_fee, v_payment.platform_fee, 0), 0)
                ELSE 0 END,
           LEAST(v_amount, GREATEST(COALESCE(v_sale.ticket_amount, v_payment.organizer_share, 0), 0)),
           now(), now(), COALESCE(v_sale.currency, v_payment.currency, 'INR'), 'live')
        ON CONFLICT (payment_id, razorpay_refund_id) WHERE razorpay_refund_id IS NOT NULL
        DO UPDATE SET refund_status = 'processed', updated_at = now()
        RETURNING id INTO v_refund_row_id;
      END IF;
    END IF;
  END IF;

  IF v_refund_row_id IS NULL THEN
    v_refund_row_id := v_refund.id;
  END IF;

  IF v_refund_row_id IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'settled', true, 'wallet_debited', false,
                              'refund_status', 'processed', 'clawback_state', 'done');
  END IF;

  -- Snapshot the sale and the amount that must come back from the organizer.
  SELECT h.* INTO v_refund
  FROM public.payment_refund_history h
  WHERE h.id = v_refund_row_id;

  IF v_refund.sale_id IS NOT NULL THEN
    SELECT s.* INTO v_sale FROM public.payment_sales s WHERE s.id = v_refund.sale_id;
  ELSE
    SELECT s.* INTO v_sale
    FROM public.payment_sales s
    WHERE s.id = public.current_sale_id(p_payment_id);
  END IF;

  -- A pending refund changes payments.status to 'refunded' as soon as it is
  -- issued. Confirmation must therefore be inferred from the immutable sale
  -- ledger + credited organizer share, not the current mutable payment status.
  v_confirmed := v_sale.id IS NOT NULL AND v_payment.organizer_share IS NOT NULL;
  v_organizer_share := CASE
    WHEN v_confirmed THEN GREATEST(COALESCE(v_sale.ticket_amount, v_payment.organizer_share, 0), 0)
    ELSE 0
  END;
  v_fee_kept := CASE WHEN v_confirmed THEN GREATEST(COALESCE(v_sale.platform_fee, v_payment.platform_fee, 0), 0) ELSE 0 END;
  v_promo_reversal := CASE
    WHEN v_confirmed AND COALESCE(v_sale.coupon_funding_source, v_payment.coupon_funding_source) = 'platform'
      THEN GREATEST(COALESCE(v_sale.platform_coupon_cost, v_payment.platform_coupon_cost, 0), 0)
    ELSE 0
  END;

  UPDATE public.payment_refund_history
  SET refund_amount = v_amount,
      fee_kept = v_fee_kept,
      organizer_clawed = v_organizer_share,
      platform_coupon_cost_reversed = v_promo_reversal,
      updated_at = now()
  WHERE id = v_refund_row_id;

  UPDATE public.coupon_redemptions
  SET status = 'refunded', refunded_at = COALESCE(refunded_at, now()), updated_at = now()
  WHERE payment_id = p_payment_id AND status = 'redeemed';

  SELECT r.id, r.event_id, e.community_id INTO v_registration
  FROM public.registrations r
  LEFT JOIN public.events e ON e.id = r.event_id
  WHERE r.id = v_payment.registration_id;

  v_community_id := COALESCE(v_sale.community_id, v_registration.community_id);

  IF v_organizer_share <= 0 OR v_community_id IS NULL OR v_sale.id IS NULL THEN
    UPDATE public.payments
    SET refund_clawback_state = 'done',
        refund_wallet_debited_attempt = v_attempt
    WHERE id = p_payment_id;

    RETURN jsonb_build_object(
      'ok', true, 'settled', true, 'wallet_debited', false,
      'refund_status', 'processed', 'clawback_state', 'done'
    );
  END IF;

  -- The durable debt row. Created here even when the wallet is short, and
  -- never deleted or reset by a later requote.
  INSERT INTO public.refund_clawbacks (
    refund_id, payment_id, sale_id, community_id, event_id, amount, state, created_at
  )
  VALUES (
    v_refund_row_id, p_payment_id, v_sale.id, v_community_id,
    v_registration.event_id, v_organizer_share, 'pending', now()
  )
  ON CONFLICT (refund_id) DO NOTHING;

  SELECT * INTO v_clawback
  FROM public.refund_clawbacks
  WHERE refund_id = v_refund_row_id
  FOR UPDATE;

  IF v_clawback.state = 'done' THEN
    UPDATE public.payments
    SET refund_clawback_state = 'done',
        refund_wallet_debited_attempt = v_attempt
    WHERE id = p_payment_id;

    RETURN jsonb_build_object(
      'ok', true, 'settled', true, 'wallet_debited', false,
      'already_debited', true, 'refund_status', 'processed', 'clawback_state', 'done'
    );
  END IF;

  SELECT * INTO v_debit
  FROM public.debit_wallet(
    v_community_id,
    v_clawback.amount,
    COALESCE(NULLIF(v_payment.refund_reason, ''), p_refund_id, 'payment_refund'),
    v_registration.event_id,
    p_payment_id
  );

  IF COALESCE(v_debit->>'error', '') = '' THEN
    UPDATE public.refund_clawbacks
    SET state = 'done',
        attempts = attempts + 1,
        last_error = NULL,
        settled_at = clock_timestamp()
    WHERE id = v_clawback.id;

    UPDATE public.payments
    SET refund_clawback_state = 'done',
        refund_wallet_debited_attempt = v_attempt
    WHERE id = p_payment_id;

    INSERT INTO public.payment_audit_log (action, payment_id, details)
    VALUES ('refund_clawback_settled', p_payment_id,
      jsonb_build_object(
        'refund_id', p_refund_id,
        'amount', v_clawback.amount,
        'attempt', v_attempt,
        'sale_id', v_sale.id,
        'new_balance', v_debit->>'new_balance'
      ));

    RETURN jsonb_build_object(
      'ok', true, 'settled', true, 'wallet_debited', true,
      'amount', v_clawback.amount, 'refund_status', 'processed', 'clawback_state', 'done'
    );
  END IF;

  UPDATE public.refund_clawbacks
  SET attempts = attempts + 1,
      last_error = COALESCE(v_debit->>'error', 'Wallet debit failed')
  WHERE id = v_clawback.id;

  UPDATE public.payments
  SET refund_clawback_state = 'pending',
      refund_wallet_debited_attempt = 0
  WHERE id = p_payment_id;

  INSERT INTO public.payment_audit_log (action, payment_id, details)
  VALUES ('refund_wallet_debit_failed', p_payment_id,
    jsonb_build_object(
      'refund_id', p_refund_id,
      'amount', v_clawback.amount,
      'attempt', v_attempt,
      'sale_id', v_sale.id,
      'error', COALESCE(v_debit->>'error', 'Wallet debit failed'),
      'note', 'Customer refunded but organizer clawback is short — retry scheduled'
    ));

  IF NOT EXISTS (
    SELECT 1 FROM public.admin_alerts a
    WHERE a.status = 'open'
      AND a.title = 'Refund clawback pending: organizer wallet short'
      AND a.details->>'payment_id' = p_payment_id::TEXT
  ) THEN
    INSERT INTO public.admin_alerts (severity, category, title, details)
    VALUES (
      'critical',
      'payment',
      'Refund clawback pending: organizer wallet short',
      jsonb_build_object(
        'payment_id', p_payment_id,
        'community_id', v_community_id,
        'event_id', v_registration.event_id,
        'amount', v_clawback.amount,
        'refund_id', p_refund_id,
        'sale_id', v_sale.id,
        'note', 'Customer was refunded, but the organizer wallet did not have enough balance. It will be retried automatically.'
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true, 'settled', true, 'wallet_debited', false,
    'clawback_pending', true, 'refund_status', 'processed', 'clawback_state', 'pending'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_payment_order(UUID, TEXT, INTEGER, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.confirm_payment(UUID, INTEGER, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.customer_cancel_registration_and_claim_refund(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.settle_payment_refund(UUID, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.confirm_payment_order(UUID, TEXT, INTEGER, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.confirm_payment(UUID, INTEGER, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.customer_cancel_registration_and_claim_refund(UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.settle_payment_refund(UUID, TEXT, TEXT, INTEGER) TO service_role;
