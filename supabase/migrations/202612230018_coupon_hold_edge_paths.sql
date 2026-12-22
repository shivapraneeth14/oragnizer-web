-- ============================================================================
-- Defect CHIGZO-L-05: coupon reservation cleanup on non-winning checkout paths
-- and database-side ownership validation for prepare_payment_order.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.attach_payment_order_id(p_order_id uuid, p_razorpay_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_order public.payment_orders%ROWTYPE;
BEGIN
  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment order not found');
  END IF;
  IF v_order.expires_at <= now() THEN
    UPDATE public.payment_orders
    SET razorpay_order_id = p_razorpay_order_id,
        provider_status = 'created',
        local_status = 'expired',
        updated_at = now()
    WHERE id = p_order_id;
    UPDATE public.payments p
    SET razorpay_order_id = p_razorpay_order_id, updated_at = now()
    FROM public.payment_orders po
    WHERE po.id = p_order_id AND p.id = po.payment_id AND p.status = 'pending';
    UPDATE public.coupon_redemptions
    SET status = 'released',
        released_at = COALESCE(released_at, now()),
        updated_at = now()
    WHERE payment_order_id = p_order_id
      AND status = 'reserved';
    SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id;
    RETURN jsonb_build_object('ok', true, 'expired', true, 'order', to_jsonb(v_order));
  END IF;

  UPDATE public.payment_orders
  SET razorpay_order_id = p_razorpay_order_id,
      provider_status = CASE WHEN provider_status = 'paid' THEN 'paid' ELSE 'created' END,
      local_status = CASE WHEN local_status = 'creating' THEN 'active' ELSE local_status END,
      updated_at = now()
  WHERE id = p_order_id;
  UPDATE public.payments p
  SET razorpay_order_id = p_razorpay_order_id, updated_at = now()
  FROM public.payment_orders po
  WHERE po.id = p_order_id AND p.id = po.payment_id
    AND p.status = 'pending';
  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id;
  RETURN jsonb_build_object('ok', true, 'expired', false, 'order', to_jsonb(v_order));
END;
$function$;

CREATE OR REPLACE FUNCTION public.confirm_payment_order(p_payment_id uuid, p_razorpay_order_id text DEFAULT NULL::text, p_expected_amount integer DEFAULT NULL::integer, p_expected_currency text DEFAULT 'INR'::text, p_razorpay_payment_id text DEFAULT NULL::text)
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
$function$;

CREATE OR REPLACE FUNCTION public.prepare_payment_order(p_payment_id uuid, p_registration_id uuid, p_user_id uuid, p_event_id uuid, p_community_id uuid, p_coupon_id uuid, p_code text, p_discount_amount integer, p_receipt text, p_expires_at timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_reg public.registrations%ROWTYPE;
  v_reg_event public.events%ROWTYPE;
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

  -- Defense in depth: prove the payment/registration/user/event/community
  -- mapping from the database instead of trusting caller-supplied ids.
  SELECT * INTO v_reg FROM public.registrations WHERE id = p_registration_id;
  SELECT * INTO v_reg_event FROM public.events WHERE id = v_reg.event_id;
  IF v_reg.id IS NULL
     OR v_reg_event.id IS NULL
     OR v_reg.user_id IS DISTINCT FROM p_user_id
     OR v_reg.event_id IS DISTINCT FROM p_event_id
     OR v_reg_event.community_id IS DISTINCT FROM p_community_id THEN
    RETURN jsonb_build_object('error', 'Payment, registration, user, event and community mapping is invalid', 'code', 'ownership_mismatch');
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
$function$;

REVOKE ALL ON FUNCTION public.attach_payment_order_id(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_payment_order_id(uuid, text) TO service_role;
REVOKE ALL ON FUNCTION public.confirm_payment_order(uuid, text, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_payment_order(uuid, text, integer, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.prepare_payment_order(uuid, uuid, uuid, uuid, uuid, uuid, text, integer, text, timestamp with time zone) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prepare_payment_order(uuid, uuid, uuid, uuid, uuid, uuid, text, integer, text, timestamp with time zone) TO service_role;
