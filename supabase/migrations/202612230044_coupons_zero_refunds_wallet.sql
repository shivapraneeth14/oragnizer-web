-- Phase 5 (CPN-02..22, REF-8, DB-07, CPN-11): discounts up to 100%, refunds of
-- zero, coupon authority and limits, wallet overflow, GST in the journal.

-- ── 1. Constraints ──────────────────────────────────────────────────────────
ALTER TABLE public.coupons DROP CONSTRAINT coupons_percentage_range;
ALTER TABLE public.coupons ADD CONSTRAINT coupons_percentage_range
  CHECK (discount_type <> 'percentage' OR discount_value BETWEEN 1 AND 100);
-- Ticket amounts are int4 paise. This keeps ticket + fee + GST inside int4.
ALTER TABLE public.events ADD CONSTRAINT events_price_technical_max CHECK (price <= 1000000000) NOT VALID;
-- The rates a customer was quoted stay with the order.
ALTER TABLE public.payment_orders ADD COLUMN IF NOT EXISTS commission_percent numeric, ADD COLUMN IF NOT EXISTS gst_percent numeric;

ALTER TABLE public.payment_sales ADD CONSTRAINT payment_sales_equation CHECK (
  source <> 'live' OR base_ticket_amount IS NULL OR (
    customer_ticket_amount = base_ticket_amount - discount_amount
    AND gross_amount = customer_ticket_amount + platform_fee
    AND ticket_amount = customer_ticket_amount + platform_coupon_cost
    AND platform_coupon_cost = CASE WHEN coupon_funding_source = 'platform' THEN discount_amount ELSE 0 END)) NOT VALID;

-- Money states that are final stay final, whoever writes.
CREATE OR REPLACE FUNCTION public.guard_money_status() RETURNS trigger
LANGUAGE plpgsql SET search_path TO '' AS $$
DECLARE o text := to_jsonb(OLD)->>TG_ARGV[0]; n text := to_jsonb(NEW)->>TG_ARGV[0];
BEGIN
  IF (TG_TABLE_NAME = 'payment_orders' AND o = 'won')
     OR (TG_TABLE_NAME = 'payments' AND o = 'success' AND n <> 'refunded')
     OR (TG_TABLE_NAME = 'payout_items' AND o = 'cancelled')
     OR (TG_TABLE_NAME = 'coupon_redemptions' AND (o = 'refunded' OR (o = 'redeemed' AND n <> 'refunded'))) THEN
    RAISE EXCEPTION '% cannot change from % to %', TG_TABLE_NAME, o, n USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_money_status() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER trg_guard_money_status BEFORE UPDATE OF local_status ON public.payment_orders FOR EACH ROW
  WHEN (OLD.local_status IS DISTINCT FROM NEW.local_status) EXECUTE FUNCTION public.guard_money_status('local_status');
CREATE TRIGGER trg_guard_money_status BEFORE UPDATE OF status ON public.payments FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION public.guard_money_status('status');
CREATE TRIGGER trg_guard_money_status BEFORE UPDATE OF status ON public.payout_items FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION public.guard_money_status('status');
CREATE TRIGGER trg_guard_money_status BEFORE UPDATE OF status ON public.coupon_redemptions FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION public.guard_money_status('status');

-- ── 2. Checkout ─────────────────────────────────────────────────────────────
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

  -- Fixed lock order shared with confirm/expire: event → registration → payment.
  PERFORM 1 FROM public.events WHERE id = p_event_id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.registrations WHERE id = p_registration_id FOR NO KEY UPDATE;
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR NO KEY UPDATE;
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

  -- PAY-8/13: a payment is in progress on an earlier, already expired order.
  SELECT * INTO v_unresolved FROM public.payment_orders
  WHERE payment_id = p_payment_id
    AND local_status IN ('creating', 'active', 'provider_uncertain')
    AND expires_at <= now() AND inflight_until > now()
  ORDER BY created_at DESC LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'error', 'Your previous payment is still being processed. Please wait a few minutes before trying again.',
      'code', 'previous_order_unresolved', 'order_id', v_unresolved.id
    );
  END IF;

  -- PAY-7/11: no payable order without a live hold; never outlive that hold.
  IF v_reg.status <> 'pending' OR v_reg.hold_expires_at IS NULL OR v_reg.hold_expires_at <= now() THEN
    RETURN jsonb_build_object('error', 'This checkout session has expired. Please start checkout again.', 'code', 'checkout_expired');
  END IF;
  p_expires_at := v_reg.hold_expires_at;

  SELECT * INTO v_event FROM public.events WHERE id = p_event_id;
  SELECT * INTO v_community FROM public.communities WHERE id = p_community_id;
  IF v_event.id IS NULL OR v_event.community_id <> p_community_id OR v_event.price <= 0
     OR v_event.deleted_at IS NOT NULL
     OR v_event.status <> 'published'
     OR v_event.cancellation_requested_at IS NOT NULL   -- REF-2
     OR COALESCE(v_event.end_date, v_event.start_date) < now()
     OR public.community_sales_block_reason(p_community_id) IS NOT NULL THEN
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
      v_raw := floor(v_base::bigint * v_coupon.discount_value / 100.0)::INTEGER;
    ELSE
      v_raw := v_coupon.discount_value;
    END IF;
    IF v_coupon.max_discount_amount IS NOT NULL THEN
      v_raw := LEAST(v_raw, v_coupon.max_discount_amount);
    END IF;
    -- CPN-2: up to 100% of the ticket. The only limit left is the provider's
    -- ₹1 minimum charge; the quote shows the discount that was really applied.
    v_max_safe := LEAST(v_base, v_base + v_fee_total - 100);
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
    WHERE coupon_id = v_coupon.id AND status IN ('reserved', 'redeemed', 'refunded')
      AND NOT (status = 'reserved' AND payment_id = p_payment_id);   -- CPN-6: this booking's own hold
    IF v_coupon.max_uses IS NOT NULL AND v_usage >= v_coupon.max_uses THEN
      RETURN jsonb_build_object('error', 'This coupon has reached its usage limit', 'code', 'coupon_exhausted');
    END IF;
    IF v_coupon.max_uses_per_user IS NOT NULL THEN
      SELECT COUNT(*) INTO v_user_usage FROM public.coupon_redemptions
      WHERE coupon_id = v_coupon.id AND user_id = p_user_id
        AND status IN ('reserved', 'redeemed', 'refunded')
        AND NOT (status = 'reserved' AND payment_id = p_payment_id);
      IF v_user_usage >= v_coupon.max_uses_per_user THEN
        RETURN jsonb_build_object('error', 'You have already used this coupon the maximum number of times', 'code', 'coupon_user_limit');
      END IF;
    END IF;
  END IF;

  -- PAY-13: an earlier Razorpay order stays payable at the provider, so its
  -- state must have been checked just now before another one may replace it.
  IF EXISTS (
    SELECT 1 FROM public.payment_orders
    WHERE payment_id = p_payment_id
      AND razorpay_order_id IS NOT NULL
      AND provider_status NOT IN ('captured', 'paid')
      AND local_status IN ('creating', 'active', 'provider_uncertain', 'expired', 'superseded', 'failed')
      AND created_at > now() - interval '24 hours'
      AND (provider_checked_at IS NULL OR provider_checked_at < now() - interval '60 seconds')
  ) THEN
    RETURN jsonb_build_object(
      'error', 'We are checking your previous payment attempt. Please try again in a moment.',
      'code', 'previous_order_check_required');
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.payment_orders
    WHERE payment_id = p_payment_id
      AND local_status IN ('creating', 'active', 'provider_uncertain')
      AND inflight_until > now()
  ) THEN
    RETURN jsonb_build_object(
      'error', 'Your previous payment is still being processed. Please wait a few minutes before trying again.',
      'code', 'previous_order_unresolved');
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
    local_status, provider_status, expires_at, created_at, updated_at, commission_percent, gst_percent
  ) VALUES (
    p_payment_id, p_registration_id, p_user_id, p_event_id, p_community_id, p_coupon_id,
    CASE WHEN p_coupon_id IS NOT NULL THEN p_code END, v_funding,
    v_base, v_discount, v_customer, v_fee_net, v_gst, v_fee_total,
    v_organizer, v_promo, v_amount, 'INR', p_receipt,
    COALESCE((SELECT MAX(attempt_no) FROM public.payment_orders WHERE payment_id = p_payment_id), 0) + 1,
    'creating', 'unknown', p_expires_at, now(), now(), COALESCE(v_community.commission_percent, 6), v_cfg.gst_percent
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

-- platform_fee already includes GST, so it must not be added a second time.
CREATE OR REPLACE FUNCTION public.journal_post_sale(p_sale_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE s public.payment_sales%ROWTYPE;
BEGIN
  SELECT * INTO s FROM public.payment_sales WHERE id = p_sale_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','sale_not_found'); END IF;

  RETURN public.post_journal(s.id, jsonb_build_array(
    jsonb_build_object(
      'entry_type','ticket_sale_organizer','account_kind','organizer_wallet',
      'community_id',s.community_id,'amount', s.ticket_amount,
      'sale_id',s.id,'payment_id',s.payment_id,'event_id',s.event_id,'coupon_id',s.coupon_id,
      'reason','ticket sale organizer earnings','source','live',
      'idempotency_key','sale:'||s.id||':org'),
    jsonb_build_object(
      'entry_type','platform_fee','account_kind','platform',
      'amount', (s.platform_fee - s.platform_coupon_cost),
      'sale_id',s.id,'payment_id',s.payment_id,'event_id',s.event_id,
      'reason','platform fee net of platform-funded promo','source','live',
      'idempotency_key','sale:'||s.id||':plat'),
    jsonb_build_object(
      'entry_type','customer_in','account_kind','external',
      'amount', -(s.customer_ticket_amount + s.platform_fee),
      'sale_id',s.id,'payment_id',s.payment_id,'event_id',s.event_id,
      'reason','customer payment in','source','live',
      'idempotency_key','sale:'||s.id||':ext')
  ));
END $function$;

-- ── 3. Refunds of zero (REF-8) and the 24-hour rule in the database (REF-1) ─
CREATE OR REPLACE FUNCTION public.settle_payment_refund(p_payment_id uuid, p_refund_id text DEFAULT NULL::text, p_status text DEFAULT 'processed'::text, p_amount integer DEFAULT NULL::integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  IF p_amount = 0 AND (v_status <> 'processed' OR p_refund_id IS NOT NULL OR COALESCE(v_payment.refund_amount_due, v_payment.refunded_amount, -1) <> 0) THEN
    RETURN jsonb_build_object('error', 'This refund is not zero');
  END IF;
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
      OR h.refund_status IN ('pending', 'queued', 'requested', 'failed')
    )
  ORDER BY
    CASE WHEN p_refund_id IS NOT NULL AND h.razorpay_refund_id = p_refund_id THEN 0 ELSE 1 END,
    h.created_at DESC
  LIMIT 1;

  IF p_refund_id IS NOT NULL THEN
    UPDATE public.payment_refund_history
    SET razorpay_refund_id = p_refund_id,
        refund_status = 'processed',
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
           platform_coupon_cost_reversed, requested_at, processed_at, refund_attempt_count, currency, source)
        VALUES
          (p_payment_id, v_registration.id, v_registration.event_id, v_amount,
           COALESCE(v_sale.gross_amount, v_payment.amount),
           COALESCE(v_sale.platform_fee, v_payment.platform_fee),
           'processed', p_refund_id, v_payment.refund_reason,
           v_sale.id, COALESCE(v_sale.community_id, v_registration.community_id), v_amount,
           CASE WHEN v_sale.id IS NOT NULL THEN GREATEST(COALESCE(v_sale.platform_fee, 0), 0) ELSE 0 END,
           CASE WHEN v_sale.id IS NOT NULL THEN GREATEST(COALESCE(v_sale.ticket_amount, 0), 0) ELSE 0 END,
           CASE WHEN v_sale.id IS NOT NULL AND COALESCE(v_sale.coupon_funding_source, '') = 'platform'
                THEN GREATEST(COALESCE(v_sale.platform_coupon_cost, 0), 0) ELSE 0 END,
           now(), now(), GREATEST(COALESCE(v_attempt, 0), 1),
           COALESCE(v_sale.currency, v_payment.currency, 'INR'), 'live')
        ON CONFLICT (payment_id, razorpay_refund_id) WHERE razorpay_refund_id IS NOT NULL
        DO UPDATE SET refund_status = 'processed', updated_at = now()
        RETURNING id INTO v_refund_row_id;
      END IF;
    END IF;
  END IF;

  IF v_refund_row_id IS NULL THEN
    v_refund_row_id := v_refund.id;
    -- Nothing to send back (100% coupon): no provider refund exists, so the
    -- obligation is complete now and the sale is reversed below.
    IF v_amount = 0 AND p_refund_id IS NULL THEN
      UPDATE public.payment_refund_history
      SET refund_status = 'processed', processed_at = COALESCE(processed_at, now()), updated_at = now()
      WHERE id = v_refund_row_id AND refund_amount = 0;
    END IF;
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

  -- Confirmation is defined by the immutable sale ledger, never by the
  -- mutable booking row (which may already point at a newer rebook).
  v_confirmed := v_sale.id IS NOT NULL;
  v_organizer_share := CASE
    WHEN v_confirmed THEN GREATEST(COALESCE(v_sale.ticket_amount, 0), 0)
    ELSE 0
  END;
  v_fee_kept := CASE WHEN v_confirmed THEN GREATEST(COALESCE(v_sale.platform_fee, 0), 0) ELSE 0 END;
  v_promo_reversal := CASE
    WHEN v_confirmed AND COALESCE(v_sale.coupon_funding_source, '') = 'platform'
      THEN GREATEST(COALESCE(v_sale.platform_coupon_cost, 0), 0)
    ELSE 0
  END;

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

  -- Reuse the single active durable debt for this sale (it may have been
  -- created at refund-claim time or by a failed retry). Never create a second
  -- organizer debit for the same sale.
  SELECT * INTO v_clawback
  FROM public.refund_clawbacks
  WHERE sale_id = v_sale.id
    AND state IN ('pending', 'done')
  ORDER BY CASE WHEN state = 'done' THEN 0 ELSE 1 END, created_at ASC
  LIMIT 1
  FOR UPDATE;

  IF v_clawback.id IS NULL THEN
    INSERT INTO public.refund_clawbacks (
      refund_id, payment_id, sale_id, community_id, event_id, amount, state, created_at
    )
    VALUES (
      v_refund_row_id, p_payment_id, v_sale.id, v_community_id,
      v_registration.event_id, v_organizer_share, 'pending', now()
    )
    ON CONFLICT DO NOTHING;

    SELECT * INTO v_clawback
    FROM public.refund_clawbacks
    WHERE sale_id = v_sale.id
      AND state IN ('pending', 'done')
    ORDER BY CASE WHEN state = 'done' THEN 0 ELSE 1 END, created_at ASC
    LIMIT 1
    FOR UPDATE;
  END IF;

  IF v_clawback.id IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'settled', true, 'wallet_debited', false,
                              'refund_status', 'processed', 'clawback_state', 'done');
  END IF;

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
$function$;

CREATE OR REPLACE FUNCTION public.customer_cancel_registration_and_claim_refund(p_payment_id uuid, p_user_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  v_zero JSONB;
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
    IF v_event_status IN ('cancelled', 'cancelling') THEN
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

  -- TIX-08: the old payment is already refunded, so this ticket is a newer
  -- (free) booking: release it. Nothing further is owed for it.
  IF v_payment.refund_claim_state = 'issued'
     AND v_payment.refund_status IN ('requested', 'pending', 'queued', 'approved', 'processed') THEN
    v_decremented := public.cancel_registration_and_decrement(v_reg_id, clock_timestamp());
    IF v_decremented IS NOT TRUE THEN
      RETURN jsonb_build_object('error', 'cancel_failed', 'message', 'This ticket could not be cancelled. Refresh and try again.');
    END IF;
    RETURN jsonb_build_object(
      'ok', true, 'already_refunded', true, 'payment_id', p_payment_id,
      'registration_id', v_reg_id,
      'amount', COALESCE(v_payment.refund_amount_due, v_payment.refunded_amount, 0),
      'refund_status', v_payment.refund_status,
      'razorpay_refund_id', v_payment.razorpay_refund_id,
      'decremented_capacity', v_reg_status = 'confirmed'
    );
  END IF;

  -- REF-1: strictly more than 24 hours before the start.
  IF v_event_start IS NOT NULL AND clock_timestamp() >= v_event_start - interval '24 hours' THEN
    RETURN jsonb_build_object('error', 'cancellation_closed', 'message', 'Cancellations close 24 hours before the event starts. Your ticket stays valid.');
  END IF;

  IF v_payment.status NOT IN ('success', 'failed') OR v_payment.razorpay_payment_id IS NULL THEN
    RETURN jsonb_build_object('error', 'payment_not_refundable', 'message', 'This payment cannot be refunded in its current state.');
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

  PERFORM public.record_refund_claim_obligation(
    p_payment_id, v_reg_id, v_event_id, v_community_id,
    'registration_cancellation', v_refund_due,
    COALESCE(v_payment.refund_attempt_count, 0) + 1
  );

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

  IF v_refund_due = 0 THEN
    v_zero := public.settle_payment_refund(p_payment_id, NULL, 'processed', 0);
    IF v_zero ? 'error' THEN RAISE EXCEPTION 'zero refund could not be settled: %', v_zero->>'error'; END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true, 'settled_zero', v_refund_due = 0, 'payment_id', p_payment_id, 'registration_id', v_reg_id,
    'event_id', v_event_id, 'community_id', v_community_id,
    'amount', v_refund_due, 'payment_amount', v_payment.amount,
    'platform_fee', v_payment.platform_fee,
    'razorpay_payment_id', v_payment.razorpay_payment_id,
    'claim_attempt', COALESCE(v_payment.refund_attempt_count, 0) + 1,
    'decremented_capacity', v_decremented
  );
END;
$function$;

-- TIX-04: a capture for a booking that already holds a ticket is extra money.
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

-- ── 4. Coupon management ────────────────────────────────────────────────────
-- CPN-6: an administrator may switch an organizer coupon off, never set its terms.
CREATE OR REPLACE FUNCTION public._log_coupon_activity(p_actor uuid, p_coupon_id uuid, p_action text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $$
  INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
  SELECT DISTINCT ON (s.community_id) s.community_id, p_actor, p_action, 'coupon', c.id,
    CASE p_action WHEN 'coupon.created' THEN 'Created' WHEN 'coupon.updated' THEN 'Edited' WHEN 'coupon.paused' THEN 'Paused'
      WHEN 'coupon.archived' THEN 'Archived' ELSE 'Resumed' END || ' coupon ' || c.code,
    jsonb_strip_nulls(jsonb_build_object('code', c.code, 'event_id', s.event_id))
  FROM public.coupons c JOIN public.coupon_scopes s ON s.coupon_id = c.id
  WHERE c.id = p_coupon_id AND c.creator_type = 'organizer' AND s.community_id IS NOT NULL $$;

CREATE OR REPLACE FUNCTION public.save_coupon(p_actor uuid, p_coupon_id uuid, p_creator_type text, p_payload jsonb, p_scopes jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_is_admin BOOLEAN;
  v_coupon public.coupons%ROWTYPE;
  v_scope JSONB;
  v_scope_type TEXT;
  v_community_id UUID;
  v_event_id UUID;
  v_event_community UUID;
  v_code TEXT;
  v_discount_type TEXT;
  v_discount_value INTEGER;
  v_valid_from TIMESTAMPTZ;
  v_valid_until TIMESTAMPTZ;
  v_max_uses INTEGER;
  v_max_per_user INTEGER;
  v_max_discount INTEGER;
  v_min_ticket INTEGER;
  v_description TEXT;
  v_status TEXT;
  v_active_usage INTEGER;
  v_scope_changed BOOLEAN := FALSE;
  v_old_scopes JSONB;
  v_new_scopes JSONB;
  v_saved public.coupons%ROWTYPE;
  v_effective_creator TEXT := p_creator_type;
  v_key TEXT;
  v_max_seen INTEGER;
BEGIN
  IF p_actor IS NULL THEN
    RETURN jsonb_build_object('error', 'Authentication required', 'code', 'unauthorized');
  END IF;

  SELECT COALESCE(is_admin, FALSE) INTO v_is_admin
  FROM public.profiles WHERE id = p_actor;
  v_is_admin := COALESCE(v_is_admin, FALSE);

  IF p_creator_type NOT IN ('admin', 'organizer') THEN
    RETURN jsonb_build_object('error', 'Invalid coupon creator type', 'code', 'invalid_creator_type');
  END IF;
  IF p_creator_type = 'admin' AND NOT v_is_admin THEN
    RETURN jsonb_build_object('error', 'Only platform administrators can manage platform coupons', 'code', 'forbidden');
  END IF;

  IF p_coupon_id IS NOT NULL THEN
    SELECT creator_type INTO v_effective_creator FROM public.coupons WHERE id = p_coupon_id;
    v_effective_creator := COALESCE(v_effective_creator, p_creator_type);
  END IF;

  -- CPN-16: say which field is wrong instead of failing on a cast.
  FOREACH v_key IN ARRAY ARRAY['discount_value','max_uses','max_uses_per_user','max_discount_amount','min_ticket_amount'] LOOP
    IF COALESCE(p_payload->>v_key, '') <> '' AND (p_payload->>v_key) !~ '^[0-9]{1,9}$' THEN
      RETURN jsonb_build_object('error', initcap(replace(v_key, '_', ' ')) || ' must be a whole number', 'code', 'invalid_' || v_key, 'field', v_key);
    END IF;
  END LOOP;
  BEGIN
    PERFORM NULLIF(p_payload->>'valid_from', '')::timestamptz, NULLIF(p_payload->>'valid_until', '')::timestamptz;
  EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object('error', 'Enter valid dates', 'code', 'invalid_validity', 'field', 'valid_from');
  END;

  v_code := upper(btrim(COALESCE(p_payload->>'code', '')));
  v_discount_type := COALESCE(p_payload->>'discount_type', '');
  v_discount_value := COALESCE(NULLIF(p_payload->>'discount_value', '')::INTEGER, 0);
  v_valid_from := COALESCE(NULLIF(p_payload->>'valid_from', '')::TIMESTAMPTZ, now());
  v_valid_until := NULLIF(p_payload->>'valid_until', '')::TIMESTAMPTZ;
  v_max_uses := NULLIF(p_payload->>'max_uses', '')::INTEGER;
  v_max_per_user := NULLIF(p_payload->>'max_uses_per_user', '')::INTEGER;
  v_max_discount := NULLIF(p_payload->>'max_discount_amount', '')::INTEGER;
  v_min_ticket := COALESCE(NULLIF(p_payload->>'min_ticket_amount', '')::INTEGER, 0);
  v_description := NULLIF(btrim(COALESCE(p_payload->>'description', '')), '');
  v_status := COALESCE(NULLIF(p_payload->>'status', ''), 'active');

  IF v_code = '' OR v_code !~ '^[A-Z0-9_-]{3,32}$' THEN
    RETURN jsonb_build_object('error', 'Coupon code must be 3–32 characters using letters, numbers, hyphen or underscore', 'code', 'invalid_code');
  END IF;
  IF v_discount_type NOT IN ('percentage', 'flat') THEN
    RETURN jsonb_build_object('error', 'Discount type must be percentage or flat', 'code', 'invalid_discount_type');
  END IF;
  IF v_discount_value <= 0 THEN
    RETURN jsonb_build_object('error', 'Discount value must be greater than zero', 'code', 'invalid_discount_value');
  END IF;
  IF v_discount_type = 'percentage' AND v_discount_value NOT BETWEEN 1 AND 100 THEN
    RETURN jsonb_build_object('error', 'Percentage discount must be between 1% and 100%', 'code', 'invalid_percentage');
  END IF;
  IF v_valid_until IS NOT NULL AND v_valid_until <= v_valid_from THEN
    RETURN jsonb_build_object('error', 'Expiry must be later than the starting time', 'code', 'invalid_validity');
  END IF;
  IF v_max_uses IS NOT NULL AND v_max_uses <= 0 THEN
    RETURN jsonb_build_object('error', 'Total usage limit must be greater than zero', 'code', 'invalid_max_uses');
  END IF;
  IF v_max_per_user IS NOT NULL AND v_max_per_user <= 0 THEN
    RETURN jsonb_build_object('error', 'Per-user limit must be greater than zero', 'code', 'invalid_max_per_user');
  END IF;
  IF v_max_discount IS NOT NULL AND v_max_discount <= 0 THEN
    RETURN jsonb_build_object('error', 'Maximum discount must be greater than zero', 'code', 'invalid_max_discount');
  END IF;
  IF v_min_ticket < 0 THEN
    RETURN jsonb_build_object('error', 'Minimum ticket amount cannot be negative', 'code', 'invalid_min_ticket');
  END IF;
  IF v_status NOT IN ('active', 'paused', 'archived') THEN
    RETURN jsonb_build_object('error', 'Invalid coupon status', 'code', 'invalid_status');
  END IF;

  IF p_scopes IS NULL OR jsonb_typeof(p_scopes) <> 'array' OR jsonb_array_length(p_scopes) = 0 THEN
    RETURN jsonb_build_object('error', 'Select at least one community or event for this coupon', 'code', 'scope_required');
  END IF;

  -- Validate every requested scope and organizer authorization.
  FOR v_scope IN SELECT value FROM jsonb_array_elements(p_scopes) LOOP
    v_scope_type := v_scope->>'scope_type';
    v_community_id := NULLIF(v_scope->>'community_id', '')::UUID;
    v_event_id := NULLIF(v_scope->>'event_id', '')::UUID;

    IF v_scope_type = 'global' THEN
      IF v_effective_creator <> 'admin' THEN
        RETURN jsonb_build_object('error', 'Only platform-funded admin coupons can be global. Choose communities or events.', 'code', 'forbidden_scope');
      END IF;
    ELSIF v_scope_type = 'community' THEN
      IF v_community_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Community scope requires a community', 'code', 'invalid_scope');
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.communities c WHERE c.id = v_community_id) THEN
        RETURN jsonb_build_object('error', 'Selected community was not found', 'code', 'community_not_found');
      END IF;
    ELSIF v_scope_type = 'event' THEN
      IF v_event_id IS NULL OR v_community_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Event scope requires an event and its community', 'code', 'invalid_scope');
      END IF;
      SELECT e.community_id INTO v_event_community FROM public.events e WHERE e.id = v_event_id;
      IF v_event_community IS NULL OR v_event_community <> v_community_id THEN
        RETURN jsonb_build_object('error', 'Selected event does not belong to the selected community', 'code', 'invalid_scope');
      END IF;
    ELSE
      RETURN jsonb_build_object('error', 'Unknown coupon scope type', 'code', 'invalid_scope');
    END IF;

    IF v_effective_creator = 'organizer' AND v_community_id IS NOT NULL THEN
      IF NOT public.user_can_manage_coupon_scope(p_actor, v_community_id, v_event_id) THEN
        RETURN jsonb_build_object('error', 'You do not have permission to manage coupons for this community or event', 'code', 'forbidden_scope');
      END IF;
    END IF;
  END LOOP;

  SELECT jsonb_agg(jsonb_build_object(
      'scope_type', scope_type,
      'community_id', community_id,
      'event_id', event_id
    ) ORDER BY scope_type, COALESCE(community_id::text, ''), COALESCE(event_id::text, ''))
    INTO v_new_scopes
  FROM jsonb_to_recordset(p_scopes) AS x(scope_type TEXT, community_id TEXT, event_id TEXT)
  WHERE true;

  IF p_coupon_id IS NULL THEN
    INSERT INTO public.coupons (
      code, description, discount_type, discount_value, valid_from, valid_until,
      max_uses, max_uses_per_user, max_discount_amount, min_ticket_amount,
      creator_type, funding_source, status, created_by, updated_at
    ) VALUES (
      v_code, v_description, v_discount_type, v_discount_value, v_valid_from, v_valid_until,
      v_max_uses, v_max_per_user, v_max_discount, v_min_ticket,
      p_creator_type,
      CASE WHEN p_creator_type = 'admin' THEN 'platform' ELSE 'organizer' END,
      v_status, p_actor, now()
    ) RETURNING * INTO v_saved;

    FOR v_scope IN SELECT value FROM jsonb_array_elements(p_scopes) LOOP
      INSERT INTO public.coupon_scopes (coupon_id, scope_type, community_id, event_id)
      VALUES (
        v_saved.id,
        v_scope->>'scope_type',
        NULLIF(v_scope->>'community_id', '')::UUID,
        NULLIF(v_scope->>'event_id', '')::UUID
      );
    END LOOP;
  ELSE
    SELECT * INTO v_coupon FROM public.coupons WHERE id = p_coupon_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('error', 'Coupon not found', 'code', 'not_found');
    END IF;

    IF v_coupon.creator_type = 'admin' AND NOT v_is_admin THEN
      RETURN jsonb_build_object('error', 'Only platform administrators can manage platform coupons', 'code', 'forbidden');
    END IF;
    IF v_coupon.creator_type = 'organizer' THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.coupon_scopes s
        WHERE s.coupon_id = v_coupon.id AND s.community_id IS NOT NULL
          AND public.user_can_manage_coupon_scope(p_actor, s.community_id, s.event_id)
      ) THEN
        RETURN jsonb_build_object('error', 'You do not have permission to manage this coupon', 'code', 'forbidden');
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.coupon_scopes s
        WHERE s.coupon_id = v_coupon.id AND s.community_id IS NOT NULL
          AND NOT public.user_can_manage_coupon_scope(p_actor, s.community_id, s.event_id)
      ) THEN
        RETURN jsonb_build_object('error', 'You must have coupon permission for every community this coupon covers', 'code', 'forbidden');
      END IF;
    END IF;

    IF v_coupon.status = 'archived' AND v_status <> 'archived' THEN
      RETURN jsonb_build_object('error', 'Archived coupons cannot be reopened. Create a new coupon instead.', 'code', 'archived_terminal');
    END IF;

    SELECT jsonb_agg(jsonb_build_object(
        'scope_type', scope_type,
        'community_id', community_id,
        'event_id', event_id
      ) ORDER BY scope_type, COALESCE(community_id::text, ''), COALESCE(event_id::text, ''))
      INTO v_old_scopes
    FROM public.coupon_scopes
    WHERE coupon_id = v_coupon.id;

    v_scope_changed := COALESCE(v_old_scopes, '[]'::jsonb) IS DISTINCT FROM COALESCE(v_new_scopes, '[]'::jsonb);

    IF v_coupon.first_reserved_at IS NOT NULL AND v_coupon.code <> v_code THEN
      RETURN jsonb_build_object('error', 'Coupon code cannot be changed after its first reservation', 'code', 'code_locked');
    END IF;
    IF v_coupon.first_reserved_at IS NOT NULL AND v_scope_changed THEN
      RETURN jsonb_build_object('error', 'Coupon scope cannot be changed after its first reservation', 'code', 'scope_locked');
    END IF;

    SELECT COUNT(*) INTO v_active_usage
    FROM public.coupon_redemptions
    WHERE coupon_id = v_coupon.id AND status IN ('reserved', 'redeemed', 'refunded');
    -- Deleted accounts share a null user id and must not look like one person.
    SELECT COALESCE(MAX(cnt), 0) INTO v_max_seen FROM (
      SELECT COUNT(*) AS cnt FROM public.coupon_redemptions
      WHERE coupon_id = v_coupon.id AND user_id IS NOT NULL AND status IN ('reserved', 'redeemed', 'refunded')
      GROUP BY user_id) x;
    -- Only a limit that is being lowered can be refused.
    IF (v_max_uses IS NOT NULL AND v_max_uses < v_active_usage AND v_max_uses < COALESCE(v_coupon.max_uses, 2147483647))
       OR (v_max_per_user IS NOT NULL AND v_max_per_user < v_max_seen AND v_max_per_user < COALESCE(v_coupon.max_uses_per_user, 2147483647)) THEN
      RETURN jsonb_build_object('error', 'Usage limits cannot be reduced below existing reserved and consumed usage', 'code', 'limit_below_usage');
    END IF;

    UPDATE public.coupons
    SET code = v_code,
        description = v_description,
        discount_type = v_discount_type,
        discount_value = v_discount_value,
        valid_from = v_valid_from,
        valid_until = v_valid_until,
        max_uses = v_max_uses,
        max_uses_per_user = v_max_per_user,
        max_discount_amount = v_max_discount,
        min_ticket_amount = v_min_ticket,
        status = v_status,
        updated_at = now()
    WHERE id = v_coupon.id
    RETURNING * INTO v_saved;

    IF v_scope_changed THEN
      DELETE FROM public.coupon_scopes WHERE coupon_id = v_coupon.id;
      FOR v_scope IN SELECT value FROM jsonb_array_elements(p_scopes) LOOP
        INSERT INTO public.coupon_scopes (coupon_id, scope_type, community_id, event_id)
        VALUES (
          v_saved.id,
          v_scope->>'scope_type',
          NULLIF(v_scope->>'community_id', '')::UUID,
          NULLIF(v_scope->>'event_id', '')::UUID
        );
      END LOOP;
    END IF;
  END IF;

  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (
    p_actor,
    CASE WHEN p_coupon_id IS NULL THEN 'coupon_created' ELSE 'coupon_updated' END,
    'coupon', v_saved.id,
    jsonb_build_object(
      'creator_type', v_saved.creator_type,
      'funding_source', v_saved.funding_source,
      'code', v_saved.code,
      'status', v_saved.status,
      'scopes', p_scopes,
      -- CPN-12: every changed term, before and after.
      'changes', CASE WHEN p_coupon_id IS NULL THEN NULL ELSE (
        SELECT COALESCE(jsonb_object_agg(n.key, jsonb_build_object('from', o.value, 'to', n.value)), '{}'::jsonb)
        FROM jsonb_each(to_jsonb(v_saved)) n JOIN jsonb_each(to_jsonb(v_coupon)) o ON o.key = n.key
        WHERE n.value IS DISTINCT FROM o.value AND n.key <> 'updated_at')
        || CASE WHEN v_scope_changed THEN jsonb_build_object('scopes', jsonb_build_object('from', v_old_scopes, 'to', v_new_scopes)) ELSE '{}'::jsonb END END
    )
  );

  PERFORM public._log_coupon_activity(p_actor, v_saved.id, CASE WHEN p_coupon_id IS NULL THEN 'coupon.created' ELSE 'coupon.updated' END);
  RETURN jsonb_build_object('ok', true, 'coupon', to_jsonb(v_saved));
END;
$function$;

-- CPN-6 (rule): organizer coupons belong to the organizer. An administrator is
-- only let through for a community they own themselves.
CREATE OR REPLACE FUNCTION public.user_can_manage_coupon_scope(p_user_id uuid, p_community_id uuid, p_event_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT (NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_user_id AND is_admin)
          OR EXISTS (SELECT 1 FROM public.communities WHERE id = p_community_id AND owner_id = p_user_id))
     AND (public.user_has_community_permission(p_user_id, p_community_id, 'coupons.manage')
          OR (p_event_id IS NOT NULL AND public.user_has_event_permission(p_user_id, p_event_id, 'coupons.manage'))) $$;

-- Pause / resume / archive under a row lock, with its audit row in the same
-- transaction; archived is final (CPN-13, CPN-14).
CREATE OR REPLACE FUNCTION public.set_coupon_status(p_actor uuid, p_coupon_id uuid, p_creator_type text, p_status text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE c public.coupons%ROWTYPE; v_admin boolean; v_manages boolean; v_action text;
BEGIN
  IF p_status NOT IN ('active','paused','archived') THEN RETURN jsonb_build_object('error', 'Invalid coupon status', 'code', 'invalid_status'); END IF;
  SELECT * INTO c FROM public.coupons WHERE id = p_coupon_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'Coupon not found', 'code', 'not_found'); END IF;
  v_admin := p_creator_type = 'admin' AND EXISTS (SELECT 1 FROM public.profiles WHERE id = p_actor AND is_admin);
  v_manages := c.creator_type = 'organizer'
    AND EXISTS (SELECT 1 FROM public.coupon_scopes WHERE coupon_id = c.id)
    AND NOT EXISTS (SELECT 1 FROM public.coupon_scopes s WHERE s.coupon_id = c.id
      AND (s.community_id IS NULL OR NOT public.user_can_manage_coupon_scope(p_actor, s.community_id, s.event_id)));
  IF NOT v_admin AND NOT v_manages THEN
    RETURN jsonb_build_object('error', 'You do not have permission to manage this coupon', 'code', 'forbidden'); END IF;
  IF c.status = 'archived' AND p_status <> 'archived' THEN
    RETURN jsonb_build_object('error', 'Archived coupons cannot be reopened. Create a new coupon instead.', 'code', 'archived_terminal'); END IF;
  IF c.creator_type = 'organizer' AND NOT v_manages AND p_status = 'active' THEN
    RETURN jsonb_build_object('error', 'Only the organizer can switch their coupon back on', 'code', 'forbidden'); END IF;
  IF c.status = p_status THEN RETURN jsonb_build_object('ok', true, 'status', p_status); END IF;

  UPDATE public.coupons SET status = p_status, updated_at = now() WHERE id = c.id;
  v_action := CASE p_status WHEN 'archived' THEN 'archived' WHEN 'paused' THEN 'paused' ELSE 'resumed' END;
  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (p_actor, 'coupon_' || v_action, 'coupon', c.id, jsonb_build_object('code', c.code, 'previous_status', c.status, 'status', p_status));
  PERFORM public._log_coupon_activity(p_actor, c.id, 'coupon.' || v_action);
  IF c.creator_type = 'organizer' AND NOT v_manages THEN
    INSERT INTO public.notifications (user_id, type, title, body, payload)
    SELECT DISTINCT m.owner_id, 'coupon_disabled', 'Coupon switched off by Chigzo',
      'Coupon ' || c.code || ' was ' || v_action || ' by Chigzo. Bookings already made with it are not affected.', jsonb_build_object('type', 'coupon', 'id', c.id)
    FROM public.coupon_scopes s JOIN public.communities m ON m.id = s.community_id WHERE s.coupon_id = c.id;
  END IF;
  RETURN jsonb_build_object('ok', true, 'status', p_status);
END $$;

-- CPN-04/07: only coupons the caller may manage, with totals counted by the
-- database (the API layer stops at 1000 rows).
CREATE OR REPLACE FUNCTION public.list_managed_coupons(p_actor uuid, p_creator_type text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  WITH who AS (SELECT p_creator_type = 'admin' AND EXISTS (SELECT 1 FROM public.profiles WHERE id = p_actor AND is_admin) AS admin),
  mine AS (
    SELECT c.* FROM public.coupons c, who WHERE who.admin OR (c.creator_type = 'organizer'
      AND EXISTS (SELECT 1 FROM public.coupon_scopes s WHERE s.coupon_id = c.id)
      AND NOT EXISTS (SELECT 1 FROM public.coupon_scopes s WHERE s.coupon_id = c.id
        AND (s.community_id IS NULL OR NOT public.user_can_manage_coupon_scope(p_actor, s.community_id, s.event_id)))))
  SELECT COALESCE(jsonb_agg(to_jsonb(m) || jsonb_build_object(
    'scopes', (SELECT COALESCE(jsonb_agg(to_jsonb(s) || jsonb_build_object('community_name', k.name, 'event_title', e.title, 'event_deleted', e.deleted_at IS NOT NULL)), '[]'::jsonb)
      FROM public.coupon_scopes s LEFT JOIN public.communities k ON k.id = s.community_id LEFT JOIN public.events e ON e.id = s.event_id WHERE s.coupon_id = m.id),
    'usage', (SELECT jsonb_build_object('reserved', count(*) FILTER (WHERE status = 'reserved'), 'redeemed', count(*) FILTER (WHERE status = 'redeemed'),
      'refunded', count(*) FILTER (WHERE status = 'refunded'), 'released', count(*) FILTER (WHERE status = 'released'))
      FROM public.coupon_redemptions r WHERE r.coupon_id = m.id),
    'promo', (SELECT jsonb_build_object('promo_cost', COALESCE(sum(s.platform_coupon_cost), 0),
      -- One reversal per sale, however many refund attempts it took.
      'promo_reversed', COALESCE(sum(s.platform_coupon_cost) FILTER (WHERE EXISTS (
        SELECT 1 FROM public.payment_refund_history h WHERE h.sale_id = s.id AND h.refund_status = 'processed')), 0))
      FROM public.payment_sales s WHERE s.coupon_id = m.id)
  ) ORDER BY m.created_at DESC), '[]'::jsonb) FROM mine m $$;

-- What this person may attach a coupon to.
CREATE OR REPLACE FUNCTION public.coupon_scope_options(p_actor uuid, p_creator_type text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  WITH who AS (SELECT p_creator_type = 'admin' AND EXISTS (SELECT 1 FROM public.profiles WHERE id = p_actor AND is_admin) AS admin),
  near AS (  -- cheap filter first, the real check second
    SELECT id FROM public.communities WHERE owner_id = p_actor
    UNION SELECT community_id FROM public.organizer_access_grants WHERE user_id = p_actor AND revoked_at IS NULL
    UNION SELECT id FROM public.communities, who WHERE who.admin),
  ev AS (SELECT e.id, e.title, e.community_id, e.status, e.price, e.start_date FROM public.events e JOIN near n ON n.id = e.community_id, who
    WHERE e.deleted_at IS NULL AND e.price > 0 AND e.status IN ('draft','published') AND COALESCE(e.end_date, e.start_date) > now()
      AND (who.admin OR public.user_can_manage_coupon_scope(p_actor, e.community_id, e.id))),
  co AS (SELECT c.id, c.name, (who.admin OR public.user_can_manage_coupon_scope(p_actor, c.id, NULL)) AS whole
    FROM public.communities c JOIN near n ON n.id = c.id, who WHERE c.deleted_at IS NULL AND c.closed_at IS NULL)
  SELECT jsonb_build_object(
    'communities', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'whole_community', whole) ORDER BY name), '[]'::jsonb)
      FROM co WHERE whole OR EXISTS (SELECT 1 FROM ev WHERE ev.community_id = co.id)),
    'events', (SELECT COALESCE(jsonb_agg(to_jsonb(ev) ORDER BY start_date DESC), '[]'::jsonb) FROM ev)) $$;

DO $$ DECLARE f text; BEGIN
  FOREACH f IN ARRAY ARRAY['_log_coupon_activity(uuid,uuid,text)','set_coupon_status(uuid,uuid,text,text)','list_managed_coupons(uuid,text)','coupon_scope_options(uuid,text)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', f);
  END LOOP;
END $$;

-- ── 5. Every money amount in bigint paise (DB-02) ───────────────────────────
-- An int4 balance stops at ₹2.14 crore, and then a captured payment could not
-- be booked. Functions that read or move money change type with the columns.
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT c.table_name, string_agg(format('ALTER COLUMN %I TYPE bigint', c.column_name), ', ') AS cols
    FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
    WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.data_type = 'integer'
      AND (c.column_name ~ '(^|_)(amount|price|share|cost|balance|kept|clawed|reversed|due)$|^platform_fee(_|$)|amount_due$'
        OR (c.table_name = 'coupons' AND c.column_name IN ('discount_value')))
    GROUP BY c.table_name
  LOOP EXECUTE format('ALTER TABLE public.%I %s', r.table_name, r.cols); END LOOP;
END $$;
DO $$
DECLARE f record; v_new text; v_sig text; v_acl record;
BEGIN
  -- Functions call each other; bodies are only complete once all have changed.
  PERFORM set_config('check_function_bodies', 'off', true);
  FOR f IN SELECT p.oid, p.proname, p.oid::regprocedure::text AS sig, pg_get_functiondef(p.oid) AS def, p.proacl,
      pg_get_function_identity_arguments(p.oid) || '->' || pg_get_function_result(p.oid) AS shape
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
      AND p.prosrc ~* 'amount|price|platform_fee|wallet|organizer_share|promo|discount'
      AND p.proname NOT IN ('get_public_communities','get_public_community_by_id') AND pg_get_functiondef(p.oid) ~* '\minteger\M'
  LOOP
    v_new := regexp_replace(f.def, '\minteger\M', 'bigint', 'gi');
    CONTINUE WHEN v_new = f.def;
    IF f.shape ~* '\minteger\M' THEN EXECUTE 'DROP FUNCTION ' || f.sig; END IF;
    EXECUTE v_new;
    IF f.shape ~* '\minteger\M' THEN
      v_sig := regexp_replace(f.sig, '\minteger\M', 'bigint', 'gi');
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
      FOR v_acl IN SELECT a.grantee FROM aclexplode(COALESCE(f.proacl, acldefault('f', (SELECT relowner FROM pg_class WHERE oid = 'public.communities'::regclass)))) a
        WHERE a.privilege_type = 'EXECUTE' LOOP
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s', v_sig, CASE WHEN v_acl.grantee = 0 THEN 'PUBLIC' ELSE v_acl.grantee::regrole::text END);
      END LOOP;
    END IF;
  END LOOP;
END $$;

DO $$ BEGIN   -- old rows are reported, never changed here
  ALTER TABLE public.payment_sales VALIDATE CONSTRAINT payment_sales_equation;
EXCEPTION WHEN check_violation THEN RAISE WARNING 'payment_sales has older rows that break the sale equation; review them'; END $$;
DO $$ BEGIN
  ALTER TABLE public.events VALIDATE CONSTRAINT events_price_technical_max;
EXCEPTION WHEN check_violation THEN RAISE WARNING 'an event price is above the technical maximum'; END $$;
