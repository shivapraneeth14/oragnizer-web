-- =====================================================================
-- Checkout expiry lifecycle (PAY-6..15, 19..26; CPN-9..12). dev + TEST only.
--
-- Defects closed (all from code, not from TEST rows):
--  1. A checkout whose payment never got a Razorpay order id (coupon/order
--     rejected after the payment row was inserted, or the function stopped
--     before the provider call) stayed 'pending' forever.
--  2. A checkout was closed at 10 minutes even while Razorpay showed a payment
--     in progress, and its seat/coupon were handed out.
--  3. A capture arriving after a checkout closed was never recorded: no
--     booking and no refund, although the money had been taken.
--  4. Orders replaced or expired locally were never checked again at Razorpay.
--  5. A replacement order extended the original 10-minute window.
--  6. A second capture on one order overwrote the winning capture identity.
--  7. Lock order differed between prepare / fail / expire / confirm (deadlock).
-- Seat, coupon, order, registration and payment now move together, in one
-- fixed lock order: event -> registration -> payment -> order.
-- =====================================================================

ALTER TABLE public.payment_orders
  ADD COLUMN IF NOT EXISTS provider_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS provider_poll_at timestamptz,
  ADD COLUMN IF NOT EXISTS inflight_until timestamptz;
COMMENT ON COLUMN public.payment_orders.inflight_until IS
  'Razorpay reported a payment in progress: seat and coupon stay protected until this bounded time. Never extends expires_at (payment initiation).';

ALTER TABLE public.payment_refund_history ADD COLUMN IF NOT EXISTS razorpay_payment_id text;
UPDATE public.payment_refund_history h
SET razorpay_payment_id = o.razorpay_payment_id
FROM public.payment_orders o
WHERE h.payment_order_id = o.id AND h.source = 'extra_capture' AND h.razorpay_payment_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payment_refund_history_extra_capture_uniq
  ON public.payment_refund_history (razorpay_payment_id)
  WHERE source = 'extra_capture' AND razorpay_payment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_orders_provider_check
  ON public.payment_orders (local_status, expires_at) WHERE razorpay_order_id IS NOT NULL;

ALTER TABLE public.platform_pricing_config
  ADD COLUMN IF NOT EXISTS inflight_grace_seconds integer NOT NULL DEFAULT 900
  CHECK (inflight_grace_seconds BETWEEN 0 AND 3600);

-- ---------------------------------------------------------------------
-- New sales are blocked for closed / closing / hidden communities and for a
-- suspended owner. Existing tickets and recovery are unaffected.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.community_sales_block_reason(p_community_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT CASE
    WHEN c.id IS NULL OR c.deleted_at IS NOT NULL OR c.closed_at IS NOT NULL THEN 'community_unavailable'
    WHEN c.deletion_grace_started_at IS NOT NULL THEN 'community_closing'
    WHEN COALESCE(c.is_hidden, false) THEN 'community_hidden'
    WHEN public.is_user_suspended(c.owner_id) THEN 'community_suspended'
  END
  FROM (SELECT p_community_id AS want) w
  LEFT JOIN public.communities c ON c.id = w.want;
$$;

-- ---------------------------------------------------------------------
-- Closure scheduling blocks NEW activity. It must not freeze recovery of
-- existing money (PAY-20, REF-22): expiring, failing, refunding, cancelling.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_activity_on_closure_scheduled()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE
  v_community_id UUID;
BEGIN
  IF TG_TABLE_NAME = 'events' THEN
    v_community_id := NEW.community_id;
  ELSIF TG_TABLE_NAME = 'registrations' THEN
    IF TG_OP = 'UPDATE' AND (
         NEW.status = OLD.status
         OR NEW.status IN ('cancelled', 'expired', 'attended')) THEN
      RETURN NEW;
    END IF;
    SELECT e.community_id INTO v_community_id FROM public.events e WHERE e.id = NEW.event_id;
  ELSIF TG_TABLE_NAME = 'payments' THEN
    IF TG_OP = 'UPDATE' AND NOT (NEW.status = 'pending' AND OLD.status <> 'pending') THEN
      RETURN NEW;
    END IF;
    SELECT e.community_id INTO v_community_id
    FROM public.registrations r
    JOIN public.events e ON e.id = r.event_id
    WHERE r.id = NEW.registration_id;
  ELSIF TG_TABLE_NAME = 'community_subscriptions' THEN
    v_community_id := NEW.community_id;
  ELSIF TG_TABLE_NAME = 'payout_items' THEN
    v_community_id := NEW.community_id;
  ELSE
    RETURN NEW;
  END IF;

  IF v_community_id IS NOT NULL AND public.is_community_in_closure_grace(v_community_id) THEN
    RAISE EXCEPTION 'Cannot create/update activity while community closure is scheduled';
  END IF;
  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------
-- Internal: take the checkout locks in the one agreed order.
-- NO KEY UPDATE excludes every other checkout writer but not the foreign-key
-- checks (KEY SHARE) of refund and journal inserts, which would deadlock.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._lock_checkout(p_registration_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  PERFORM 1 FROM public.events
  WHERE id = (SELECT event_id FROM public.registrations WHERE id = p_registration_id) FOR NO KEY UPDATE;
  PERFORM 1 FROM public.registrations WHERE id = p_registration_id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.payments WHERE registration_id = p_registration_id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.payment_orders WHERE registration_id = p_registration_id ORDER BY id FOR NO KEY UPDATE;
END $$;

-- ---------------------------------------------------------------------
-- Internal: close whatever has lapsed on one checkout. Caller holds the locks.
-- p_unpaid_proven = false releases the seat and coupon but leaves the payment
-- 'pending' until Razorpay has actually answered.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._close_lapsed_checkout(
  p_registration_id uuid, p_reason text, p_unpaid_proven boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  v_payment uuid;
  v_changed boolean := false;
BEGIN
  UPDATE public.payment_orders
  SET local_status = 'expired', inflight_until = NULL, updated_at = now()
  WHERE registration_id = p_registration_id
    AND local_status IN ('creating', 'active', 'provider_uncertain')
    AND GREATEST(expires_at, inflight_until) <= now();
  v_changed := FOUND;

  UPDATE public.coupon_redemptions cr
  SET status = 'released', released_at = COALESCE(cr.released_at, now()), updated_at = now()
  FROM public.payment_orders o
  WHERE o.id = cr.payment_order_id AND o.registration_id = p_registration_id
    AND cr.status = 'reserved' AND o.local_status IN ('expired', 'superseded', 'failed');

  -- Another order, or a fresh hold, is still live: leave the booking alone.
  IF EXISTS (
    SELECT 1 FROM public.payment_orders
    WHERE registration_id = p_registration_id
      AND local_status IN ('creating', 'active', 'provider_uncertain')
  ) OR EXISTS (
    SELECT 1 FROM public.registrations
    WHERE id = p_registration_id AND status = 'pending' AND hold_expires_at > now()
  ) THEN
    RETURN v_changed;
  END IF;

  UPDATE public.registrations
  SET status = 'expired', hold_expires_at = NULL, updated_at = now()
  WHERE id = p_registration_id AND status = 'pending';
  v_changed := v_changed OR FOUND;

  IF p_unpaid_proven THEN
    UPDATE public.payments
    SET status = 'failed', failure_reason = p_reason, updated_at = now()
    WHERE registration_id = p_registration_id AND status = 'pending'
    RETURNING id INTO v_payment;
    IF v_payment IS NOT NULL THEN
      v_changed := true;
      INSERT INTO public.payment_audit_log (action, payment_id, details)
      VALUES ('checkout_expired', v_payment, jsonb_build_object(
        'registration_id', p_registration_id, 'reason', p_reason));
    END IF;
  END IF;
  RETURN v_changed;
END $$;

-- ---------------------------------------------------------------------
-- Apply what Razorpay said about one order: 'unpaid' | 'inflight' | 'unreachable'.
-- Captures never come here; they go through confirm_payment_order.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_checkout_provider_state(p_order_id uuid, p_state text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  v_order public.payment_orders%ROWTYPE;
  v_reg public.registrations%ROWTYPE;
  v_event public.events%ROWTYPE;
  v_grace integer;
  v_deadline timestamptz;
  v_used integer;
  v_live boolean;
  v_changed boolean;
BEGIN
  IF p_state IS NULL OR p_state NOT IN ('unpaid', 'inflight', 'unreachable') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_state');
  END IF;
  SET LOCAL lock_timeout = '5s';
  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'order_not_found'); END IF;

  PERFORM public._lock_checkout(v_order.registration_id);
  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id;
  IF v_order.local_status IN ('won', 'duplicate_capture', 'refund_required')
     OR v_order.provider_status IN ('captured', 'paid') THEN
    RETURN jsonb_build_object('ok', true, 'state', 'settled');
  END IF;

  SELECT * INTO v_reg FROM public.registrations WHERE id = v_order.registration_id;
  SELECT * INTO v_event FROM public.events WHERE id = v_reg.event_id;
  SELECT inflight_grace_seconds INTO v_grace FROM public.platform_pricing_config WHERE id;
  v_deadline := v_order.expires_at + make_interval(secs => COALESCE(v_grace, 900));
  v_live := v_order.local_status IN ('creating', 'active', 'provider_uncertain');

  -- provider_poll_at paces lookups; provider_checked_at is set only by a real answer.
  UPDATE public.payment_orders
  SET provider_poll_at = now(),
      provider_checked_at = CASE WHEN p_state = 'unreachable' THEN provider_checked_at ELSE now() END,
      provider_status = CASE
        WHEN p_state = 'inflight' THEN 'attempted'
        WHEN p_state = 'unpaid' THEN 'created'
        ELSE provider_status END,
      updated_at = now()
  WHERE id = p_order_id;

  IF p_state = 'inflight' THEN
    IF v_live AND v_reg.status = 'pending' AND v_deadline > now() THEN
      -- A hold that lapsed before this check may only be retaken if a seat is left.
      IF v_event.capacity IS NOT NULL AND COALESCE(v_reg.hold_expires_at, '-infinity') <= now() THEN
        SELECT v_event.booked_count + count(*) INTO v_used
        FROM public.registrations r
        WHERE r.event_id = v_event.id AND r.id <> v_reg.id
          AND r.status = 'pending' AND r.hold_expires_at > now();
      END IF;
      IF v_used IS NULL OR v_used < v_event.capacity THEN
        UPDATE public.payment_orders SET inflight_until = v_deadline WHERE id = p_order_id;
        UPDATE public.registrations
        SET hold_expires_at = GREATEST(hold_expires_at, v_deadline), updated_at = now()
        WHERE id = v_reg.id;
        RETURN jsonb_build_object('ok', true, 'state', 'protected', 'until', v_deadline);
      END IF;
    END IF;
    -- Protection is over (or no seat is left). An abandoned attempt can stay
    -- 'created' at Razorpay for ever, so the checkout closes here. The order is
    -- still polled, and a capture is then fulfilled if possible, else refunded.
    v_changed := public._close_lapsed_checkout(
      v_order.registration_id, 'payment_not_completed', v_deadline <= now());
    RETURN jsonb_build_object('ok', true, 'state', 'inflight_unprotected', 'released', v_changed);
  END IF;

  IF p_state = 'unreachable' THEN
    IF v_deadline <= now() THEN
      v_changed := public._close_lapsed_checkout(v_order.registration_id, 'checkout_expired', false);
    END IF;
    RETURN jsonb_build_object('ok', true, 'state', 'unknown', 'released', COALESCE(v_changed, false));
  END IF;

  -- unpaid: drop any in-flight protection back to the original expiry.
  IF v_live AND v_order.inflight_until IS NOT NULL THEN
    UPDATE public.payment_orders SET inflight_until = NULL WHERE id = p_order_id;
    UPDATE public.registrations SET hold_expires_at = v_order.expires_at, updated_at = now()
    WHERE id = v_reg.id AND status = 'pending' AND hold_expires_at > v_order.expires_at;
  END IF;

  -- The payment is unpaid only if no sibling order still awaits an answer.
  v_changed := public._close_lapsed_checkout(
    v_order.registration_id, 'checkout_expired',
    NOT EXISTS (
      SELECT 1 FROM public.payment_orders o
      WHERE o.registration_id = v_order.registration_id AND o.id <> p_order_id
        AND o.payment_id = v_order.payment_id
        AND o.razorpay_order_id IS NOT NULL
        AND o.provider_status NOT IN ('captured', 'paid')
        AND o.created_at > now() - interval '24 hours'
        AND (o.provider_checked_at IS NULL
          OR (o.provider_status = 'attempted' AND v_deadline > now())
          OR (o.local_status IN ('creating', 'active', 'provider_uncertain', 'expired')
              AND o.provider_checked_at < o.expires_at))
    ));
  RETURN jsonb_build_object('ok', true,
    'state', CASE WHEN v_order.expires_at <= now() THEN 'expired' ELSE 'open' END,
    'released', v_changed);
END $$;

-- ---------------------------------------------------------------------
-- Orders the worker must look up at Razorpay now. Live orders: every run once
-- 2 minutes old, and always just before expiry. Closed orders: while their
-- payment is unresolved every run, otherwise with growing gaps for 5 days.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.list_checkout_orders_to_verify(p_limit integer DEFAULT 100)
RETURNS TABLE(order_id uuid, payment_id uuid, razorpay_order_id text, local_status text, expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT o.id, o.payment_id, o.razorpay_order_id, o.local_status, o.expires_at
  FROM public.payment_orders o
  JOIN public.payments p ON p.id = o.payment_id
  WHERE o.razorpay_order_id IS NOT NULL
    AND o.provider_status NOT IN ('captured', 'paid')
    AND (
      (o.local_status IN ('creating', 'active', 'provider_uncertain')
        AND (o.created_at < now() - interval '2 minutes' OR o.expires_at < now() + interval '90 seconds')
        AND COALESCE(o.provider_poll_at, '-infinity') < now() - interval '45 seconds')
      OR (o.local_status IN ('expired', 'superseded', 'failed')
        AND (
          (p.status = 'pending' AND p.active_payment_order_id = o.id
            AND COALESCE(o.provider_poll_at, '-infinity') < now() - interval '45 seconds')
          OR (o.created_at > now() - interval '5 days'
            AND COALESCE(o.provider_poll_at, o.created_at) < now() - GREATEST(interval '1 minute', (now() - o.created_at) / 3))
        ))
    )
  ORDER BY (o.local_status IN ('creating', 'active', 'provider_uncertain')) DESC, o.provider_poll_at NULLS FIRST, o.expires_at
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 500));
$$;

-- ---------------------------------------------------------------------
-- Database-only sweep. It never decides about an order Razorpay may still be
-- processing; those wait for record_checkout_provider_state, up to the bound.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.expire_checkout_reservations(p_limit integer DEFAULT 100)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  v_row record;
  v_grace integer;
  v_hold integer;
  v_count integer := 0;
  v_skipped integer := 0;
  v_unproven boolean;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('expire_checkout_reservations')) THEN
    RETURN jsonb_build_object('ok', true, 'expired', 0, 'busy', true);
  END IF;
  SET LOCAL lock_timeout = '500ms';
  SELECT inflight_grace_seconds, checkout_hold_seconds INTO v_grace, v_hold
  FROM public.platform_pricing_config WHERE id;
  v_grace := COALESCE(v_grace, 900);
  v_hold := COALESCE(v_hold, 600);

  FOR v_row IN
    SELECT x.registration_id, min(x.due) AS due FROM (
      -- live orders past expiry: at once if the customer never received a
      -- Razorpay order, otherwise only after the in-flight bound.
      SELECT o.registration_id, o.expires_at AS due
      FROM public.payment_orders o
      WHERE o.local_status IN ('creating', 'active', 'provider_uncertain')
        AND GREATEST(o.expires_at, o.inflight_until) <= now()
        AND (o.razorpay_order_id IS NULL OR o.expires_at + make_interval(secs => v_grace) <= now())
      UNION ALL
      -- a payment row whose checkout never produced a provider order
      SELECT p.registration_id, p.created_at
      FROM public.payments p
      WHERE p.status = 'pending' AND p.razorpay_payment_id IS NULL AND p.razorpay_order_id IS NULL
        AND p.created_at <= now() - make_interval(secs => v_hold)
        AND NOT EXISTS (SELECT 1 FROM public.payment_orders o
          WHERE o.payment_id = p.id AND (o.razorpay_order_id IS NOT NULL
            OR o.local_status IN ('creating', 'active', 'provider_uncertain')))
      UNION ALL
      -- a lapsed hold with no order or payment left to close it
      SELECT r.id, r.hold_expires_at
      FROM public.registrations r
      WHERE r.status = 'pending' AND r.hold_expires_at <= now()
        AND NOT EXISTS (SELECT 1 FROM public.payment_orders o
          WHERE o.registration_id = r.id AND o.local_status IN ('creating', 'active', 'provider_uncertain'))
    ) x
    GROUP BY x.registration_id
    ORDER BY due
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 1000))
  LOOP
    BEGIN
      -- Never queue behind a booking in progress: skip it until the next run.
      PERFORM 1 FROM public.events
      WHERE id = (SELECT event_id FROM public.registrations WHERE id = v_row.registration_id)
      FOR NO KEY UPDATE SKIP LOCKED;
      IF NOT FOUND THEN v_skipped := v_skipped + 1; CONTINUE; END IF;
      PERFORM public._lock_checkout(v_row.registration_id);

      -- Unpaid is certain only when no provider order exists for this payment
      -- cycle that has not been answered.
      SELECT EXISTS (
        SELECT 1 FROM public.payment_orders o JOIN public.payments p ON p.id = o.payment_id
        WHERE o.registration_id = v_row.registration_id AND p.status = 'pending'
          AND o.razorpay_order_id IS NOT NULL AND o.provider_status NOT IN ('captured', 'paid')
          AND (p.active_payment_order_id = o.id OR o.provider_checked_at IS NULL)
      ) INTO v_unproven;
      IF public._close_lapsed_checkout(v_row.registration_id, 'checkout_expired', NOT v_unproven) THEN
        v_count := v_count + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- One bad row must not stop the others.
      v_skipped := v_skipped + 1;
      RAISE WARNING 'expire_checkout_reservations: registration % skipped: %', v_row.registration_id, SQLERRM;
    END;
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'expired', v_count, 'skipped', v_skipped);
END $$;

-- ---------------------------------------------------------------------
-- create-payment could not start: give the seat back and close the payment
-- row, unless another order of this checkout is live or in progress.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.abandon_unstarted_checkout(p_registration_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  v_unproven boolean;
BEGIN
  SET LOCAL lock_timeout = '5s';
  PERFORM public._lock_checkout(p_registration_id);
  IF EXISTS (
    SELECT 1 FROM public.payment_orders
    WHERE registration_id = p_registration_id
      AND local_status IN ('creating', 'active', 'provider_uncertain')
      AND GREATEST(expires_at, inflight_until) > now()
  ) THEN
    RETURN jsonb_build_object('ok', true, 'released', false);
  END IF;
  SELECT EXISTS (
    SELECT 1 FROM public.payment_orders o JOIN public.payments p ON p.id = o.payment_id
    WHERE o.registration_id = p_registration_id AND p.status = 'pending'
      AND o.razorpay_order_id IS NOT NULL AND o.provider_status NOT IN ('captured', 'paid')
      AND (o.provider_checked_at IS NULL OR o.provider_status = 'attempted')
  ) INTO v_unproven;
  UPDATE public.registrations SET hold_expires_at = now(), updated_at = now()
  WHERE id = p_registration_id AND status = 'pending';
  RETURN jsonb_build_object('ok', true, 'released',
    public._close_lapsed_checkout(p_registration_id, 'checkout_not_started', NOT v_unproven));
END $$;

-- ---------------------------------------------------------------------
-- fail_payment_order: same lock order; never touches a captured order, and
-- never releases a seat another live or in-progress order depends on.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fail_payment_order(p_order_id uuid, p_reason text DEFAULT 'provider_rejected'::text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE
  v_order public.payment_orders%ROWTYPE;
  v_was_live boolean;
BEGIN
  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment order not found');
  END IF;
  PERFORM public._lock_checkout(v_order.registration_id);
  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id;
  v_was_live := v_order.local_status IN ('creating', 'active', 'provider_uncertain');
  IF v_order.local_status IN ('won', 'duplicate_capture', 'refund_required') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Confirmed orders cannot be failed');
  END IF;

  UPDATE public.payment_orders
  SET local_status = 'failed',
      inflight_until = NULL,
      provider_status = CASE WHEN p_reason IN ('provider_rejected', 'recovery_not_found') THEN 'not_found' ELSE provider_status END,
      updated_at = now()
  WHERE id = p_order_id;

  UPDATE public.coupon_redemptions
  SET status = 'released', released_at = now(), updated_at = now()
  WHERE payment_order_id = p_order_id AND status = 'reserved';

  -- An order that was already closed, or one older than the current hold,
  -- has no claim on the seat: a newer checkout may be using it.
  IF v_was_live AND NOT EXISTS (
    SELECT 1 FROM public.registrations
    WHERE id = v_order.registration_id AND status = 'pending'
      AND hold_expires_at > GREATEST(v_order.expires_at, v_order.inflight_until)
  ) AND NOT EXISTS (
    SELECT 1 FROM public.payment_orders
    WHERE registration_id = v_order.registration_id
      AND id <> p_order_id
      AND local_status IN ('creating', 'active', 'provider_uncertain')
      AND GREATEST(expires_at, inflight_until) > now()
  ) THEN
    PERFORM public.release_ticket_capacity(v_order.registration_id);
    UPDATE public.payments
    SET status = 'failed', failure_reason = p_reason, updated_at = now()
    WHERE id = v_order.payment_id AND status = 'pending';
  END IF;

  INSERT INTO public.payment_audit_log (action, payment_id, details)
  VALUES ('payment_order_failed', v_order.payment_id,
    jsonb_build_object('order_id', p_order_id, 'reason', p_reason));
  RETURN jsonb_build_object('ok', true);
END;
$function$;

-- ---------------------------------------------------------------------
-- attach_payment_order_id: 'expired' = the caller must not hand this order to
-- a customer (expired, or replaced by another tab meanwhile). The first
-- provider id attached to an order is kept.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.attach_payment_order_id(p_order_id uuid, p_razorpay_order_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE
  v_order public.payment_orders%ROWTYPE;
  v_usable boolean;
BEGIN
  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment order not found');
  END IF;
  PERFORM public._lock_checkout(v_order.registration_id);
  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id;
  v_usable := v_order.expires_at > now()
    AND v_order.local_status IN ('creating', 'active', 'provider_uncertain');

  UPDATE public.payment_orders
  SET razorpay_order_id = COALESCE(razorpay_order_id, p_razorpay_order_id),
      provider_status = CASE WHEN provider_status IN ('paid', 'captured', 'attempted') THEN provider_status ELSE 'created' END,
      local_status = CASE WHEN v_usable THEN 'active' ELSE local_status END,
      updated_at = now()
  WHERE id = p_order_id
  RETURNING * INTO v_order;

  UPDATE public.payments
  SET razorpay_order_id = v_order.razorpay_order_id, updated_at = now()
  WHERE id = v_order.payment_id AND active_payment_order_id = v_order.id AND status = 'pending';

  IF NOT v_usable THEN
    -- The customer never received this order id, so it cannot have been paid.
    PERFORM public._close_lapsed_checkout(v_order.registration_id, 'checkout_expired', true);
    SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id;
  END IF;
  RETURN jsonb_build_object('ok', true, 'expired', NOT v_usable, 'order', to_jsonb(v_order));
END;
$function$;

-- ---------------------------------------------------------------------
-- cancel_stale_pending judged by registered_at, which a new hold does not
-- reset, so it could cancel a checkout seconds after it started.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cancel_stale_pending()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE
  v_count integer;
BEGIN
  UPDATE public.registrations r
  SET status = 'cancelled', hold_expires_at = NULL, updated_at = now()
  WHERE r.status = 'pending'
    AND r.registered_at < now() - interval '30 minutes'
    AND COALESCE(r.hold_expires_at, '-infinity') <= now()
    AND NOT EXISTS (SELECT 1 FROM public.payments p
      WHERE p.registration_id = r.id AND p.deleted_at IS NULL);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count > 0 THEN
    INSERT INTO public.payment_audit_log (action, details)
    VALUES ('pending_expired', jsonb_build_object('count', v_count));
  END IF;
  RETURN v_count;
END;
$function$;

-- Internal / backend only.
REVOKE ALL ON FUNCTION public.community_sales_block_reason(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._lock_checkout(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._close_lapsed_checkout(uuid, text, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_checkout_provider_state(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.list_checkout_orders_to_verify(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.abandon_unstarted_checkout(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.community_sales_block_reason(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_checkout_provider_state(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_checkout_orders_to_verify(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.abandon_unstarted_checkout(uuid) TO service_role;

-- ---- confirm_payment_order ----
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
$function$
;

-- ---- prepare_payment_order ----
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

-- ---- reserve_ticket_capacity ----
CREATE OR REPLACE FUNCTION public.reserve_ticket_capacity(p_event_id uuid, p_user_id uuid, p_hold_duration_seconds integer DEFAULT 600)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_event RECORD;
  v_active_holds INTEGER := 0;
  v_reg RECORD;
  v_payment RECORD;
  v_hold_expires TIMESTAMPTZ;
  v_reg_id UUID;
BEGIN
  -- AUTH-10: suspended accounts cannot start a new booking by any path.
  IF public.is_user_suspended(p_user_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'account_suspended',
      'message', 'Your account is suspended and cannot book tickets.');
  END IF;

  SELECT id, community_id, capacity, booked_count, status, deleted_at, start_date, end_date, price
  INTO v_event
  FROM public.events
  WHERE id = p_event_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_not_found', 'message', 'Event not found');
  END IF;

  IF v_event.deleted_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_deleted', 'message', 'Event has been deleted');
  END IF;

  IF v_event.status IN ('cancelled', 'cancelling') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_cancelled', 'message', 'Event has been cancelled');
  END IF;

  IF v_event.status != 'published' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_unavailable', 'message', 'Event is not available');
  END IF;

  -- PAY-19 / TIX-9: bookable during a live event, until its official end.
  IF COALESCE(v_event.end_date, v_event.start_date) < clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_ended', 'message', 'This event has ended');
  END IF;

  -- PAY-20 / TIX-17: no new sales for hidden, suspended, closing or closed.
  IF public.community_sales_block_reason(v_event.community_id) IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_unavailable', 'message', 'This event is not open for booking');
  END IF;

  SELECT id, status, hold_expires_at
  INTO v_reg
  FROM public.registrations
  WHERE event_id = p_event_id AND user_id = p_user_id
  FOR NO KEY UPDATE;

  IF FOUND THEN
    IF v_reg.status IN ('confirmed', 'attended') THEN
      RETURN jsonb_build_object('ok', false, 'error', 'already_registered', 'message', 'You are already registered for this event');
    END IF;

    SELECT id, status, refund_status, refund_claim_state
    INTO v_payment
    FROM public.payments
    WHERE registration_id = v_reg.id
    FOR NO KEY UPDATE;

    IF FOUND THEN
      IF v_payment.status = 'success' THEN
        RETURN jsonb_build_object('ok', false, 'error', 'already_paid', 'message', 'You have already paid for this event');
      END IF;

      IF v_payment.refund_claim_state = 'claimed'
         OR (v_payment.refund_status IS NOT NULL AND v_payment.refund_status NOT IN ('processed', 'failed')) THEN
        RETURN jsonb_build_object(
          'ok', false,
          'error', 'refund_in_progress',
          'message', 'A refund for your previous booking is being processed. You can rebook once it completes.'
        );
      END IF;
    END IF;

    IF v_reg.status = 'pending' AND v_reg.hold_expires_at > clock_timestamp() THEN
      RETURN jsonb_build_object(
        'ok', true,
        'registration_id', v_reg.id,
        'hold_expires_at', v_reg.hold_expires_at,
        'price', v_event.price,
        'reused_hold', true
      );
    END IF;
  END IF;

  IF v_event.capacity IS NOT NULL THEN
    SELECT COUNT(*) INTO v_active_holds
    FROM public.registrations
    WHERE event_id = p_event_id
      AND status = 'pending'
      AND hold_expires_at > clock_timestamp()
      AND (v_reg.id IS NULL OR id != v_reg.id);

    IF (v_event.booked_count + v_active_holds) >= v_event.capacity THEN
      RETURN jsonb_build_object(
        'ok', false,
        'error', 'capacity_held',
        'message', 'All available tickets are currently reserved in checkout. Please try again in a few minutes if a reservation expires.'
      );
    END IF;
  END IF;

  v_hold_expires := clock_timestamp() + (p_hold_duration_seconds || ' seconds')::interval;

  IF v_reg.id IS NOT NULL THEN
    UPDATE public.registrations
    SET status = 'pending',
        hold_expires_at = v_hold_expires,
        updated_at = clock_timestamp(),
        deleted_at = NULL
    WHERE id = v_reg.id
      AND status NOT IN ('confirmed', 'attended')
    RETURNING id INTO v_reg_id;
  ELSE
    INSERT INTO public.registrations (
      event_id, user_id, status, hold_expires_at, registered_at, updated_at
    ) VALUES (
      p_event_id, p_user_id, 'pending', v_hold_expires, clock_timestamp(), clock_timestamp()
    )
    ON CONFLICT (event_id, user_id) DO UPDATE
    SET status = 'pending',
        hold_expires_at = EXCLUDED.hold_expires_at,
        updated_at = clock_timestamp(),
        deleted_at = NULL
    WHERE public.registrations.status NOT IN ('confirmed', 'attended')
    RETURNING id INTO v_reg_id;
  END IF;

  IF v_reg_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'already_registered', 'message', 'You are already registered for this event');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'registration_id', v_reg_id,
    'hold_expires_at', v_hold_expires,
    'price', v_event.price,
    'reused_hold', false
  );
END;
$function$
;

-- ---- register_free_event ----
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
  SELECT id, community_id, capacity, booked_count, status, deleted_at, start_date, end_date, price
  INTO v_event
  FROM public.events
  WHERE id = p_event_id
  FOR NO KEY UPDATE;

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

  -- Enforce Free Event Scope: Must have zero price
  IF COALESCE(v_event.price, 0) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'payment_required', 'message', 'Please proceed to payment');
  END IF;

  -- Community Closure Grace Guard
  IF public.is_community_in_closure_grace(v_event.community_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'community_closing', 'message', 'Cannot register while community closure is scheduled');
  END IF;

  -- PAY-19 / TIX-9: bookable during a live event, until its official end.
  IF COALESCE(v_event.end_date, v_event.start_date) < clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_ended', 'message', 'This event has ended');
  END IF;

  -- PAY-20 / TIX-17: no new sales for hidden, suspended, closing or closed.
  IF public.community_sales_block_reason(v_event.community_id) IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_unavailable', 'message', 'This event is not open for booking');
  END IF;

  -- Global Lock Hierarchy Level 2: Lock User Registration Row SECOND (if exists)
  SELECT id, status, qr_code
  INTO v_reg
  FROM public.registrations
  WHERE event_id = p_event_id AND user_id = p_user_id
  FOR NO KEY UPDATE;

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

-- ---- claim_capture_refund ----
DROP FUNCTION public.claim_capture_refund(uuid, text, integer);
CREATE OR REPLACE FUNCTION public.claim_capture_refund(p_payment_order_id uuid, p_reason text, p_amount integer DEFAULT NULL::integer, p_razorpay_payment_id text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_order public.payment_orders%ROWTYPE;
  v_payment public.payments%ROWTYPE;
  v_hist public.payment_refund_history%ROWTYPE;
  v_amount INTEGER;
  v_attempt INTEGER;
  v_capture TEXT;
BEGIN
  IF p_reason IS NULL OR p_reason NOT IN ('duplicate_capture', 'capture_amount_mismatch') THEN
    RETURN jsonb_build_object('error', 'Invalid extra-capture refund reason');
  END IF;

  PERFORM public._lock_checkout((SELECT registration_id FROM public.payment_orders WHERE id = p_payment_order_id));
  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_payment_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment order not found');
  END IF;
  v_capture := COALESCE(p_razorpay_payment_id, v_order.razorpay_payment_id);
  IF v_capture IS NULL THEN
    RETURN jsonb_build_object('error', 'Extra capture has no provider payment id');
  END IF;
  -- Never refund, as "extra", money that is a recorded sale or is already
  -- tracked by the booking payment's own refund obligation.
  IF EXISTS (SELECT 1 FROM public.payment_sales WHERE razorpay_payment_id = v_capture)
     OR EXISTS (SELECT 1 FROM public.payments WHERE razorpay_payment_id = v_capture) THEN
    RETURN jsonb_build_object('error', 'This capture belongs to a booking payment, not an extra capture');
  END IF;

  IF v_order.razorpay_payment_id IS NULL THEN
    UPDATE public.payment_orders
    SET razorpay_payment_id = v_capture,
        captured_amount = COALESCE(p_amount, amount),
        captured_currency = COALESCE(captured_currency, currency),
        provider_status = 'captured',
        local_status = CASE WHEN local_status IN ('won', 'refund_required') THEN local_status ELSE 'duplicate_capture' END,
        updated_at = now()
    WHERE id = v_order.id
    RETURNING * INTO v_order;
  END IF;

  IF v_order.razorpay_payment_id = v_capture THEN
    v_amount := GREATEST(COALESCE(v_order.captured_amount, 0), 0);
    IF v_amount <= 0 THEN
      v_amount := GREATEST(COALESCE(v_order.amount, 0), 0);
    END IF;
  ELSE
    -- Another capture on an order that already has one. The order keeps its
    -- original capture identity; this obligation carries its own.
    v_amount := GREATEST(COALESCE(p_amount, 0), 0);
  END IF;
  IF v_amount <= 0 THEN
    RETURN jsonb_build_object('error', 'Extra capture refund amount is invalid');
  END IF;
  IF p_amount IS NOT NULL AND p_amount > 0 AND p_amount <> v_amount THEN
    RETURN jsonb_build_object('error', 'Extra capture refund must equal the actual captured amount');
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = v_order.payment_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment record not found');
  END IF;

  SELECT * INTO v_hist FROM public.payment_refund_history
  WHERE razorpay_payment_id = v_capture AND source = 'extra_capture'
  ORDER BY created_at DESC LIMIT 1 FOR UPDATE;

  IF FOUND THEN
    IF v_hist.refund_status = 'processed' THEN
      RETURN jsonb_build_object(
        'ok', true, 'already_refunded', true,
        'obligation_id', v_hist.id,
        'razorpay_refund_id', v_hist.razorpay_refund_id,
        'refund_status', v_hist.refund_status,
        'refund_amount', v_hist.refund_amount
      );
    END IF;
    IF v_hist.refund_status IN ('requested', 'pending', 'queued', 'approved')
       AND v_hist.refund_claim_at IS NOT NULL
       AND v_hist.refund_claim_at > now() - interval '15 minutes' THEN
      RETURN jsonb_build_object('conflict', true, 'obligation_id', v_hist.id);
    END IF;
    IF v_hist.refund_amount <> v_amount THEN
      RETURN jsonb_build_object('error', 'Refund obligation amount is locked');
    END IF;

    v_attempt := COALESCE(v_hist.refund_attempt_count, 0) + 1;
    UPDATE public.payment_refund_history
    SET refund_status = 'requested',
        refund_claim_at = now(),
        refund_attempt_count = v_attempt,
        updated_at = now()
    WHERE id = v_hist.id;

    INSERT INTO public.payment_audit_log (action, payment_id, details)
    VALUES ('capture_refund_reclaimed', v_order.payment_id, jsonb_build_object(
      'obligation_id', v_hist.id, 'payment_order_id', v_order.id,
      'razorpay_payment_id', v_capture, 'attempt', v_attempt, 'reason', p_reason
    ));

    RETURN jsonb_build_object(
      'ok', true, 'obligation_id', v_hist.id,
      'razorpay_payment_id', v_capture,
      'refund_amount', v_amount, 'attempt', v_attempt,
      'provider_order_id', v_order.razorpay_order_id
    );
  END IF;

  INSERT INTO public.payment_refund_history (
    payment_id, registration_id, event_id, payment_order_id, community_id,
    amount, payment_amount, platform_fee, refund_amount, fee_kept,
    organizer_clawed, platform_coupon_cost_reversed,
    refund_status, refund_reason, currency, source,
    refund_claim_at, refund_attempt_count, requested_at, created_at, updated_at, razorpay_payment_id
  ) VALUES (
    v_order.payment_id, v_order.registration_id, v_order.event_id, v_order.id, v_order.community_id,
    v_amount, COALESCE(v_payment.amount, v_order.amount), 0, v_amount, 0,
    0, 0,
    'requested', p_reason, v_order.currency, 'extra_capture',
    now(), 1, now(), now(), now(), v_capture
  ) RETURNING * INTO v_hist;

  INSERT INTO public.payment_audit_log (action, payment_id, details)
  VALUES ('capture_refund_obligation_created', v_order.payment_id, jsonb_build_object(
    'obligation_id', v_hist.id, 'payment_order_id', v_order.id,
    'razorpay_payment_id', v_capture,
    'refund_amount', v_amount, 'reason', p_reason
  ));

  RETURN jsonb_build_object(
    'ok', true, 'obligation_id', v_hist.id,
    'razorpay_payment_id', v_capture,
    'refund_amount', v_amount, 'attempt', 1,
    'provider_order_id', v_order.razorpay_order_id
  );
END;
$function$
;
REVOKE ALL ON FUNCTION public.claim_capture_refund(uuid, text, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_capture_refund(uuid, text, integer, text) TO service_role;
