-- =====================================================================
-- Phase 4 — suspension booking enforcement (AUTH-10) + readable flag.
-- dev + TEST only. Production untouched.
--
-- Closes the two non-admin booking entry points that did NOT route
-- through user_has_community_permission or reserve_ticket_capacity:
--   * register_free_event   (free RSVP)
--   * prepare_payment_order  (paid purchase order)
-- Both now reject a suspended user before any state change.
--
-- Also grants authenticated SELECT on profiles.suspended_at so the
-- customer/organizer session watchdogs can detect suspension on their
-- own row (profiles uses column-level grants; suspended_at was ungranted).
-- =====================================================================

GRANT SELECT (suspended_at) ON public.profiles TO authenticated;

-- ---- register_free_event (+ AUTH-10 suspension gate) ----
CREATE OR REPLACE FUNCTION public.register_free_event(p_event_id uuid, p_user_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_event RECORD;
  v_reg RECORD;
  v_reg_exists BOOLEAN := FALSE;
  v_active_holds INTEGER := 0;
  v_reg_id UUID;
  v_qr_code TEXT;
BEGIN
  -- Strict lock timeout to prevent queueing under high contention
  SET LOCAL lock_timeout = '3s';

  -- Security Gate: Assert caller authorization if called within an authenticated JWT session
  IF auth.uid() IS NOT NULL AND auth.uid() != p_user_id AND NOT public.is_admin_user() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'unauthorized', 'message', 'Cannot register on behalf of another user');
  END IF;

  -- AUTH-10: a suspended account cannot register for events.
  IF public.is_user_suspended(p_user_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'account_suspended', 'message', 'This account is suspended and cannot register for events.');
  END IF;

  -- Global Lock Hierarchy Level 1: Lock Event Row FIRST
  SELECT id, community_id, capacity, booked_count, status, deleted_at, start_date, price
  INTO v_event
  FROM public.events
  WHERE id = p_event_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_not_found', 'message', 'Event not found');
  END IF;

  IF v_event.deleted_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_deleted', 'message', 'This event has been deleted');
  END IF;

  IF v_event.status IN ('cancelled', 'cancelling') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_cancelled', 'message', 'This event has been cancelled');
  END IF;

  IF v_event.status = 'completed' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_completed', 'message', 'This event has ended');
  END IF;

  IF v_event.status != 'published' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_unavailable', 'message', 'This event is not available');
  END IF;

  IF v_event.start_date IS NOT NULL AND v_event.start_date < clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_started', 'message', 'This event has already started');
  END IF;

  -- Enforce Free Event Scope: Must have zero price
  IF COALESCE(v_event.price, 0) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'payment_required', 'message', 'Please proceed to payment');
  END IF;

  -- Community Closure Grace Guard
  IF public.is_community_in_closure_grace(v_event.community_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'community_closing', 'message', 'Cannot register while community closure is scheduled');
  END IF;

  -- Global Lock Hierarchy Level 2: Lock User Registration Row SECOND (if exists)
  SELECT id, status, qr_code
  INTO v_reg
  FROM public.registrations
  WHERE event_id = p_event_id AND user_id = p_user_id
  FOR UPDATE;

  -- Explicitly capture existence before any subsequent SQL statement clobbers FOUND
  v_reg_exists := FOUND;

  -- Idempotency Guard: Sequential double-taps return existing ticket without incrementing count
  IF v_reg_exists AND v_reg.status IN ('confirmed', 'attended') THEN
    RETURN jsonb_build_object(
      'ok', true,
      'already_registered', true,
      'registration_id', v_reg.id,
      'booked_count', v_event.booked_count
    );
  END IF;

  -- Concurrency-Safe Capacity Check incorporating active checkout holds
  IF v_event.capacity IS NOT NULL THEN
    SELECT COALESCE(COUNT(*), 0)
    INTO v_active_holds
    FROM public.registrations
    WHERE event_id = p_event_id
      AND status = 'pending'
      AND hold_expires_at > clock_timestamp()
      AND (NOT v_reg_exists OR id != v_reg.id);

    IF (v_event.booked_count + v_active_holds + 1) > v_event.capacity THEN
      RETURN jsonb_build_object('ok', false, 'error', 'capacity_full', 'message', 'Event is full');
    END IF;
  END IF;

  -- Strong random QR code: identical strength to paid tickets (two UUIDs).
  v_qr_code := encode(sha256((gen_random_uuid()::text || gen_random_uuid()::text || clock_timestamp()::text)::bytea), 'hex');

  -- Atomically increment event booked_count
  UPDATE public.events
  SET booked_count = booked_count + 1,
      updated_at = clock_timestamp()
  WHERE id = p_event_id;

  -- Atomically create or restore confirmed registration
  IF v_reg_exists THEN
    UPDATE public.registrations
    SET status = 'confirmed',
        hold_expires_at = NULL,
        qr_code = v_qr_code,
        registered_at = clock_timestamp(),
        deleted_at = NULL,
        updated_at = clock_timestamp()
    WHERE id = v_reg.id;
    v_reg_id := v_reg.id;
  ELSE
    INSERT INTO public.registrations (
      event_id,
      user_id,
      status,
      qr_code,
      hold_expires_at,
      registered_at,
      updated_at
    ) VALUES (
      p_event_id,
      p_user_id,
      'confirmed',
      v_qr_code,
      NULL,
      clock_timestamp(),
      clock_timestamp()
    ) RETURNING id INTO v_reg_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'already_registered', false,
    'registration_id', v_reg_id,
    'booked_count', v_event.booked_count + 1
  );
END;
$function$

;

-- ---- prepare_payment_order (+ AUTH-10 suspension gate) ----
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
  -- AUTH-10: a suspended account cannot initiate a purchase.
  IF public.is_user_suspended(p_user_id) THEN
    RETURN jsonb_build_object('error', 'This account is suspended and cannot make purchases.', 'code', 'account_suspended');
  END IF;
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
$function$

;
