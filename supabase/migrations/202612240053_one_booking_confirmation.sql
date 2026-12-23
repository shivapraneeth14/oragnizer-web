-- A paid booking sent two confirmations: trg_notify_registration_confirmed on
-- registrations writes one, and confirm_payment_order wrote another. The one
-- written here had no link to the event, and a failure to write it would have
-- undone a paid booking. The trigger covers free and paid bookings alike and
-- never blocks one, so it is now the only source.
-- The function is otherwise unchanged. Notices already sent are left as they are.
CREATE OR REPLACE FUNCTION public.confirm_payment_order(p_payment_id uuid, p_razorpay_order_id text DEFAULT NULL::text, p_expected_amount bigint DEFAULT NULL::bigint, p_expected_currency text DEFAULT 'INR'::text, p_razorpay_payment_id text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  v_expected_amount bigint;
  v_expected_currency TEXT;
  v_updated bigint;
  v_sale_id UUID;
  v_usage bigint;
  v_user_usage bigint;
  v_other_holds bigint;
  v_late BOOLEAN := FALSE;
  v_refund_reason TEXT;
  v_should_refund BOOLEAN := FALSE;
  v_base bigint;
  v_discount bigint;
  v_customer bigint;
  v_fee_net bigint;
  v_gst bigint;
  v_fee_total bigint;
  v_organizer bigint;
  v_promo bigint;
  v_platform_fee bigint;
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
  SELECT * INTO v_event FROM public.events WHERE id = v_event.id FOR NO KEY UPDATE;
  SELECT * INTO v_reg FROM public.registrations WHERE id = v_reg.id FOR NO KEY UPDATE;
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR NO KEY UPDATE;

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
      RETURN jsonb_build_object('action', 'skipped', 'payment_id', p_payment_id, 'reason', CASE WHEN v_payment.status = 'refunded' THEN 'already_refunded' ELSE 'already_confirmed' END);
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
      RETURN jsonb_build_object('action', 'skipped', 'payment_id', p_payment_id, 'reason', CASE WHEN v_payment.status = 'refunded' THEN 'already_refunded' ELSE 'already_confirmed' END);
    END IF;
    RETURN jsonb_build_object(
      'action', 'refund_required', 'reason', 'duplicate_capture',
      'payment_id', p_payment_id, 'payment_order_id', v_order.id
    );
  END IF;

  -- PAY-9/21: a closed checkout is not proof that no money will arrive.
  IF v_payment.status <> 'pending' THEN
    IF v_payment.razorpay_payment_id = v_capture_id THEN
      -- Same capture again: its refund obligation is already recorded here.
      RETURN jsonb_build_object(
        'action', 'refund_required', 'reason', COALESCE(v_payment.failure_reason, 'payment_not_pending'),
        'payment_id', p_payment_id, 'payment_order_id', v_order.id
      );
    ELSIF v_payment.razorpay_payment_id IS NOT NULL
       OR v_payment.refund_status IS NOT NULL
       OR v_payment.refund_amount_due IS NOT NULL
       OR v_payment.refund_claim_state <> 'none' THEN
      -- The row already tracks another capture: this one is owed separately.
      RETURN jsonb_build_object(
        'action', 'refund_required', 'reason', 'duplicate_capture',
        'payment_id', p_payment_id, 'payment_order_id', v_order.id
      );
    END IF;
    -- Closed unpaid with no money recorded: fall through. The eligibility
    -- checks below either fulfil this late capture or record a full refund.
    v_late := TRUE;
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
     OR COALESCE(v_event.end_date, v_event.start_date) < now()
     OR public.community_sales_block_reason(v_event.community_id) IN ('community_unavailable', 'community_closing') THEN
    v_should_refund := TRUE;
    v_refund_reason := 'late_capture_event_unavailable';
  ELSIF v_reg.user_id IS NULL OR public.is_user_suspended(v_reg.user_id) THEN
    v_should_refund := TRUE;
    v_refund_reason := 'late_capture_customer_ineligible';
  ELSIF v_reg.status = 'cancelled' THEN
    v_should_refund := TRUE;
    v_refund_reason := 'late_capture_registration_cancelled';
  ELSIF v_reg.status IN ('confirmed', 'attended') THEN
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
    v_late := v_late OR now() > v_order.expires_at;

    IF v_has_redemption AND v_redemption.status = 'reserved' THEN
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
    UPDATE public.coupon_redemptions
    SET status = 'released',
        released_at = COALESCE(released_at, now()),
        updated_at = now()
    WHERE status = 'reserved'
      AND (
        (v_has_order AND payment_order_id = v_order.id)
        OR payment_id = p_payment_id
      );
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
      amount = v_expected_amount,
      coupon_id = CASE WHEN v_has_order THEN v_order.coupon_id ELSE coupon_id END,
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

  RETURN jsonb_build_object(
    'action', 'confirmed',
    'payment_id', p_payment_id,
    'sale_id', v_sale_id,
    'payment_order_id', v_order_id
  );
END;
$function$;
