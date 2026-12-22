-- ============================================================================
-- Refund obligations: one effective organizer clawback per immutable sale.
--
-- Fixes:
--   * Failed refund attempt + successful retry no longer creates a second
--     refund_clawbacks debt or a second wallet debit.
--   * Refund claims immediately create an immutable pending refund obligation
--     (payment_refund_history + refund_clawbacks) so in-flight refunds are
--     reserved before the provider call completes.
--   * retry_refund_clawbacks refuses to debit a sale that is already settled
--     and marks duplicate pending rows superseded.
--   * Existing duplicate active clawbacks are repaired by marking redundant
--     pending rows superseded (rows are never deleted).
-- ============================================================================

ALTER TABLE public.refund_clawbacks
  DROP CONSTRAINT IF EXISTS refund_clawbacks_state_check;

ALTER TABLE public.refund_clawbacks
  ADD CONSTRAINT refund_clawbacks_state_check
  CHECK (state IN ('pending', 'done', 'superseded'));

CREATE OR REPLACE FUNCTION public.guard_refund_clawback_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'refund_clawbacks rows cannot be deleted';
  END IF;

  IF NEW.refund_id IS DISTINCT FROM OLD.refund_id
     OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
     OR NEW.sale_id IS DISTINCT FROM OLD.sale_id
     OR NEW.community_id IS DISTINCT FROM OLD.community_id
     OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.amount IS DISTINCT FROM OLD.amount
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'refund_clawbacks financial identity is immutable';
  END IF;

  IF OLD.state = 'done' AND NEW.state IS DISTINCT FROM 'done' THEN
    RAISE EXCEPTION 'Completed refund clawbacks cannot be reopened or superseded';
  END IF;
  IF OLD.state = 'superseded' AND NEW.state IS DISTINCT FROM 'superseded' THEN
    RAISE EXCEPTION 'Superseded refund clawbacks are terminal';
  END IF;
  IF NEW.state = 'done' AND OLD.state <> 'pending' THEN
    RAISE EXCEPTION 'Only pending refund clawbacks can be completed';
  END IF;

  IF NEW.state = 'done' AND OLD.state = 'pending' AND NEW.settled_at IS NULL THEN
    NEW.settled_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$$;

-- Repair pre-existing duplicates: keep one active obligation per sale.
UPDATE public.refund_clawbacks cb
SET state = 'superseded',
    last_error = 'Superseded duplicate clawback obligation'
WHERE cb.state = 'pending'
  AND (
    EXISTS (
      SELECT 1 FROM public.refund_clawbacks done
      WHERE done.sale_id = cb.sale_id
        AND done.id <> cb.id
        AND done.state = 'done'
    )
    OR cb.id NOT IN (
      SELECT (array_agg(id ORDER BY created_at, id))[1]
      FROM public.refund_clawbacks
      WHERE state = 'pending'
      GROUP BY sale_id
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS refund_clawbacks_active_sale_unique
  ON public.refund_clawbacks (sale_id)
  WHERE state IN ('pending', 'done');


CREATE OR REPLACE FUNCTION public.record_refund_claim_obligation(
  p_payment_id uuid,
  p_registration_id uuid,
  p_event_id uuid,
  p_community_id uuid,
  p_reason text,
  p_due integer,
  p_attempt integer
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_payment RECORD;
  v_sale RECORD;
  v_row_id uuid;
  v_organizer_clawed integer := 0;
  v_fee_kept integer := 0;
  v_promo_reversal integer := 0;
  v_community_id uuid;
BEGIN
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT s.* INTO v_sale
  FROM public.payment_sales s
  WHERE s.id = public.current_sale_id(p_payment_id);

  IF v_sale.id IS NOT NULL THEN
    v_organizer_clawed := GREATEST(COALESCE(v_sale.ticket_amount, 0), 0);
    v_fee_kept := GREATEST(COALESCE(v_sale.platform_fee, 0), 0);
    v_promo_reversal := CASE
      WHEN COALESCE(v_sale.coupon_funding_source, '') = 'platform'
        THEN GREATEST(COALESCE(v_sale.platform_coupon_cost, 0), 0)
      ELSE 0
    END;
  END IF;

  v_community_id := COALESCE(p_community_id, v_sale.community_id);

  -- Reuse a pending/failed obligation row for this sale (claim retries must
  -- not create duplicate financial obligations).
  SELECT h.id INTO v_row_id
  FROM public.payment_refund_history h
  WHERE h.payment_id = p_payment_id
    AND COALESCE(h.sale_id, '00000000-0000-0000-0000-000000000000'::uuid)
      = COALESCE(v_sale.id, '00000000-0000-0000-0000-000000000000'::uuid)
    AND COALESCE(h.refund_status, '') IN ('requested', 'pending', 'queued', 'failed')
  ORDER BY h.created_at DESC
  LIMIT 1;

  IF v_row_id IS NOT NULL THEN
    UPDATE public.payment_refund_history
    SET refund_status = 'requested',
        updated_at = now()
    WHERE id = v_row_id;
  ELSE
    INSERT INTO public.payment_refund_history (
      payment_id, registration_id, event_id, amount, payment_amount, platform_fee,
      refund_status, refund_reason, sale_id, community_id, refund_amount,
      fee_kept, organizer_clawed, platform_coupon_cost_reversed,
      requested_at, refund_attempt_count, currency, source
    ) VALUES (
      p_payment_id, p_registration_id, p_event_id, p_due,
      COALESCE(v_sale.gross_amount, v_payment.amount),
      COALESCE(v_sale.platform_fee, v_payment.platform_fee),
      'requested', p_reason, v_sale.id, v_community_id, p_due,
      v_fee_kept, v_organizer_clawed, v_promo_reversal,
      now(), GREATEST(COALESCE(p_attempt, 1), 1),
      COALESCE(v_sale.currency, v_payment.currency, 'INR'), 'live'
    )
    RETURNING id INTO v_row_id;
  END IF;

  IF v_row_id IS NOT NULL AND v_organizer_clawed > 0 AND v_sale.id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.refund_clawbacks cb
      WHERE cb.sale_id = v_sale.id AND cb.state IN ('pending', 'done')
    ) THEN
      INSERT INTO public.refund_clawbacks (
        refund_id, payment_id, sale_id, community_id, event_id, amount, state, created_at
      ) VALUES (
        v_row_id, p_payment_id, v_sale.id,
        COALESCE(v_community_id, (SELECT e.community_id FROM public.events e WHERE e.id = p_event_id), v_sale.community_id),
        p_event_id, v_organizer_clawed, 'pending', now()
      )
      ON CONFLICT DO NOTHING;
    END IF;
  END IF;

  RETURN v_row_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.record_refund_claim_obligation(uuid, uuid, uuid, uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_refund_claim_obligation(uuid, uuid, uuid, uuid, text, integer, integer) TO service_role;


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
$function$;

CREATE OR REPLACE FUNCTION public.cancel_registration_and_claim_refund(p_payment_id uuid, p_caller_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_reg_id UUID;
  v_event_id UUID;
  v_community_id UUID;
  v_reg_status TEXT;
  v_decremented BOOLEAN := FALSE;
  v_payment RECORD;
  v_due INTEGER;
BEGIN
  SELECT p.registration_id, r.event_id, e.community_id
  INTO v_reg_id, v_event_id, v_community_id
  FROM public.payments p
  JOIN public.registrations r ON r.id = p.registration_id
  JOIN public.events e ON e.id = r.event_id
  WHERE p.id = p_payment_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment or registration not found');
  END IF;

  IF NOT public.user_has_community_permission(p_caller_id, v_community_id, 'refunds.manage') THEN
    RETURN jsonb_build_object('error', 'Unauthorized: Insufficient permissions to refund this payment');
  END IF;

  PERFORM 1 FROM public.events WHERE id = v_event_id FOR UPDATE;
  SELECT r.status INTO v_reg_status FROM public.registrations r WHERE r.id = v_reg_id FOR UPDATE;
  IF v_reg_status = 'attended' THEN
    RETURN jsonb_build_object('error', 'not_refundable_attended', 'message', 'This attendee already attended the event, so this ticket cannot be refunded.');
  END IF;
  IF v_reg_status = 'cancelled' THEN
    RETURN jsonb_build_object('error', 'already_cancelled', 'message', 'This registration is already cancelled.');
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF v_payment.status NOT IN ('success', 'failed') OR v_payment.razorpay_payment_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Payment is not refundable in its current state');
  END IF;

  UPDATE public.registrations
  SET status = 'cancelled', qr_code = NULL, deleted_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE id = v_reg_id;

  IF v_reg_status = 'confirmed' AND v_event_id IS NOT NULL THEN
    UPDATE public.events
    SET booked_count = GREATEST(0, booked_count - 1), updated_at = clock_timestamp()
    WHERE id = v_event_id;
    v_decremented := TRUE;
  END IF;

  IF v_payment.status = 'success' THEN
    v_due := COALESCE(v_payment.customer_ticket_amount,
      GREATEST(COALESCE(v_payment.amount, 0) - COALESCE(v_payment.platform_fee, 0), 0));
  ELSE
    v_due := COALESCE(v_payment.amount, 0);
  END IF;

  PERFORM public.record_refund_claim_obligation(
    p_payment_id, v_reg_id, v_event_id, v_community_id,
    'organizer_issue_refund', v_due,
    COALESCE(v_payment.refund_attempt_count, 0) + 1
  );

  UPDATE public.payments
  SET refund_claim_state = 'claimed',
      refund_claim_at = clock_timestamp(),
      refund_attempt_count = COALESCE(refund_attempt_count, 0) + 1,
      refund_reason = 'organizer_issue_refund',
      refund_amount_due = v_due,
      refund_status = NULL,
      refund_clawback_state = CASE WHEN v_payment.status = 'success' THEN 'pending' ELSE 'none' END,
      updated_at = clock_timestamp()
  WHERE id = p_payment_id;

  UPDATE public.coupon_redemptions
  SET status = 'refunded', refunded_at = now(), updated_at = now()
  WHERE payment_id = p_payment_id AND status = 'redeemed';

  RETURN jsonb_build_object(
    'ok', true, 'payment_id', p_payment_id, 'registration_id', v_reg_id,
    'amount', v_due, 'razorpay_payment_id', v_payment.razorpay_payment_id,
    'claim_attempt', COALESCE(v_payment.refund_attempt_count, 0) + 1,
    'decremented_capacity', v_decremented
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.complete_payment_refund(p_payment_id uuid, p_success boolean, p_refund_id text DEFAULT NULL::text, p_status text DEFAULT NULL::text, p_amount integer DEFAULT NULL::integer, p_wallet_reason text DEFAULT 'payment_refund'::text, p_debit_wallet boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_payment RECORD;
  v_registration RECORD;
  v_sale RECORD;
  v_status TEXT;
  v_amount INTEGER;
  v_attempt INTEGER;
  v_refund_row_id UUID;
  v_organizer_clawed INTEGER;
  v_fee_kept INTEGER;
  v_promo_reversal INTEGER;
BEGIN
  SELECT p.* INTO v_payment
  FROM public.payments p
  WHERE p.id = p_payment_id
  FOR UPDATE OF p;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment not found');
  END IF;

  v_status := COALESCE(NULLIF(p_status, ''), 'pending');

  IF NOT (
    v_payment.refund_claim_state IN ('claimed', 'failed')
    OR (NOT p_success AND v_payment.refund_claim_state = 'issued'
        AND COALESCE(v_payment.refund_status, '') IN ('pending', 'queued', 'requested', 'approved'))
    OR (v_status = 'processed' AND v_payment.refund_claim_state = 'issued')
    OR v_payment.refund_status = 'failed'
  ) THEN
    RETURN jsonb_build_object('error', 'No live refund claim for this payment');
  END IF;

  v_amount := COALESCE(p_amount, v_payment.refund_amount_due, v_payment.refunded_amount, v_payment.amount);
  v_attempt := COALESCE(NULLIF(v_payment.refund_attempt_count, 0), 1);

  IF NOT p_success THEN
    UPDATE public.payments
    SET refund_claim_state = 'failed',
        refund_status = 'failed',
        updated_at = now()
    WHERE id = p_payment_id;

    UPDATE public.payment_refund_history
    SET refund_status = 'failed',
        updated_at = now()
    WHERE id = (
      SELECT h.id
      FROM public.payment_refund_history h
      WHERE h.payment_id = p_payment_id
        AND h.refund_status IN ('pending', 'queued', 'requested')
      ORDER BY h.created_at DESC
      LIMIT 1
    );

    INSERT INTO public.payment_audit_log (action, payment_id, details)
    VALUES ('refund_failed', p_payment_id,
      jsonb_build_object(
        'refund_id', p_refund_id,
        'amount', v_amount,
        'attempt', v_attempt,
        'note', 'Attempt failed; refund remains owed and will be retried'
      ));

    RETURN jsonb_build_object('ok', true, 'issued', false, 'owed', true);
  END IF;

  -- Snapshot the sale this refund reverses (may be NULL for a legacy row).
  SELECT s.* INTO v_sale
  FROM public.payment_sales s
  WHERE s.id = public.current_sale_id(p_payment_id);

  SELECT r.id, r.event_id INTO v_registration
  FROM public.registrations r
  WHERE r.id = v_payment.registration_id;

  -- Lock the final financial split in the obligation row at creation.
  -- Confirmed = immutable sale exists and organizer share was credited.
  IF v_sale.id IS NOT NULL AND v_payment.organizer_share IS NOT NULL THEN
    v_organizer_clawed := GREATEST(COALESCE(v_sale.ticket_amount, v_payment.organizer_share, 0), 0);
    v_fee_kept := GREATEST(COALESCE(v_sale.platform_fee, v_payment.platform_fee, 0), 0);
    v_promo_reversal := CASE
      WHEN COALESCE(v_sale.coupon_funding_source, v_payment.coupon_funding_source) = 'platform'
        THEN GREATEST(COALESCE(v_sale.platform_coupon_cost, v_payment.platform_coupon_cost, 0), 0)
      ELSE 0
    END;
  ELSE
    v_organizer_clawed := 0;
    v_fee_kept := 0;
    v_promo_reversal := 0;
  END IF;

  INSERT INTO public.payment_audit_log (action, payment_id, details)
  VALUES ('refund_issued', p_payment_id,
    jsonb_build_object(
      'refund_id', p_refund_id,
      'amount', v_amount,
      'refund_status', v_status,
      'refund_reason', v_payment.refund_reason,
      'claim_attempt', v_attempt,
      'sale_id', v_sale.id,
      'organizer_clawed', v_organizer_clawed,
      'wallet_debit', CASE WHEN v_status = 'processed' THEN 'on_settlement' ELSE 'deferred' END
    ));

  IF v_status = 'processed' THEN
    RETURN public.settle_payment_refund(p_payment_id, p_refund_id, 'processed', v_amount);
  END IF;

  UPDATE public.payments
  SET status = 'refunded',
      refund_status = v_status,
      razorpay_refund_id = p_refund_id,
      refunded_amount = v_amount,
      refund_claim_state = 'issued',
      refund_claim_at = now(),
      refund_amount_due = COALESCE(v_payment.refund_amount_due, v_amount),
      updated_at = now()
  WHERE id = p_payment_id;

  IF p_refund_id IS NOT NULL THEN
    UPDATE public.payment_refund_history
    SET razorpay_refund_id = p_refund_id,
        refund_status = v_status,
        updated_at = now()
    WHERE id = (
      SELECT h.id
      FROM public.payment_refund_history h
      WHERE h.payment_id = p_payment_id
        AND h.refund_status IN ('failed', 'pending', 'queued', 'requested')
        AND h.razorpay_refund_id IS DISTINCT FROM p_refund_id
      ORDER BY h.created_at DESC
      LIMIT 1
    )
    RETURNING id INTO v_refund_row_id;

    IF v_refund_row_id IS NULL AND v_registration.id IS NOT NULL THEN
      INSERT INTO public.payment_refund_history
        (payment_id, registration_id, event_id, amount, payment_amount, platform_fee,
         refund_status, razorpay_refund_id, refund_reason,
         sale_id, community_id, refund_amount, fee_kept, organizer_clawed,
         platform_coupon_cost_reversed, requested_at, refund_attempt_count, currency, source)
      VALUES
        (p_payment_id, v_registration.id, v_registration.event_id, v_amount,
         COALESCE(v_sale.gross_amount, v_payment.amount),
         COALESCE(v_sale.platform_fee, v_payment.platform_fee),
         v_status, p_refund_id, v_payment.refund_reason,
         v_sale.id, COALESCE(v_sale.community_id, (SELECT e.community_id FROM public.events e WHERE e.id = v_registration.event_id)),
         v_amount, v_fee_kept, v_organizer_clawed,
         v_promo_reversal, now(), GREATEST(COALESCE(v_attempt, 0), 1),
         COALESCE(v_sale.currency, v_payment.currency, 'INR'), 'live')
      ON CONFLICT (payment_id, razorpay_refund_id) WHERE razorpay_refund_id IS NOT NULL
      DO UPDATE SET refund_status = EXCLUDED.refund_status, updated_at = now()
      RETURNING id INTO v_refund_row_id;
    END IF;

    IF v_refund_row_id IS NOT NULL AND v_organizer_clawed > 0 AND v_sale.id IS NOT NULL THEN
      -- One effective clawback obligation per immutable sale. A failed retry
      -- may already have created a pending obligation for this sale; reuse it.
      IF NOT EXISTS (
        SELECT 1 FROM public.refund_clawbacks cb
        WHERE cb.sale_id = v_sale.id AND cb.state IN ('pending', 'done')
      ) THEN
        INSERT INTO public.refund_clawbacks (
          refund_id, payment_id, sale_id, community_id, event_id, amount, state, created_at
        )
        VALUES (
          v_refund_row_id, p_payment_id, v_sale.id,
          COALESCE(v_sale.community_id, (SELECT e.community_id FROM public.events e WHERE e.id = v_registration.event_id)),
          v_registration.event_id, v_organizer_clawed, 'pending', now()
        )
        ON CONFLICT DO NOTHING;
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'issued', true,
    'payment_id', p_payment_id,
    'sale_id', v_sale.id,
    'wallet_debited', false,
    'owed', true
  );
END;
$function$;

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

CREATE OR REPLACE FUNCTION public.retry_refund_clawbacks(p_limit integer DEFAULT 50)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_cb RECORD;
  v_registration RECORD;
  v_debit JSONB;
  v_attempted INTEGER := 0;
  v_debited INTEGER := 0;
  v_pending INTEGER := 0;
BEGIN
  -- Safety net for debt written by a release that only knew the mirror column.
  -- The durable row is the authoritative copy from now on.
  INSERT INTO public.refund_clawbacks (
    refund_id, payment_id, sale_id, community_id, event_id, amount, state, created_at
  )
  SELECT
    h.id, p.id, COALESCE(h.sale_id, public.current_sale_id(p.id)),
    e.community_id, r.event_id,
    GREATEST(COALESCE(h.organizer_clawed, 0), 0),
    'pending', COALESCE(p.updated_at, now())
  FROM public.payments p
  JOIN public.registrations r ON r.id = p.registration_id
  JOIN public.events e ON e.id = r.event_id
  JOIN LATERAL (
    SELECT h2.*
    FROM public.payment_refund_history h2
    WHERE h2.payment_id = p.id
      AND h2.refund_status = 'processed'
      AND COALESCE(h2.sale_id, public.current_sale_id(p.id)) IS NOT NULL
    ORDER BY h2.created_at DESC
    LIMIT 1
  ) h ON TRUE
  WHERE p.refund_clawback_state = 'pending'
    AND p.refund_status = 'processed'
    AND GREATEST(COALESCE(h.organizer_clawed, 0), 0) > 0
  ON CONFLICT (refund_id) DO NOTHING;

  FOR v_cb IN
    SELECT *
    FROM public.refund_clawbacks
    WHERE state = 'pending'
    ORDER BY created_at
    LIMIT GREATEST(COALESCE(p_limit, 50), 1)
    FOR UPDATE SKIP LOCKED
  LOOP
    v_attempted := v_attempted + 1;

    -- Never debit a duplicate pending obligation if this sale already has a
    -- completed refund/clawback from a successful retry.
    IF EXISTS (
         SELECT 1 FROM public.refund_clawbacks other
         WHERE other.sale_id = v_cb.sale_id
           AND other.id <> v_cb.id
           AND other.state = 'done'
       )
       OR EXISTS (
         SELECT 1 FROM public.payment_refund_history h
         WHERE h.sale_id = v_cb.sale_id
           AND h.refund_status = 'processed'
       ) THEN
      UPDATE public.refund_clawbacks
      SET state = 'superseded',
          attempts = attempts + 1,
          last_error = 'Superseded duplicate clawback: sale already refunded/settled'
      WHERE id = v_cb.id;
      UPDATE public.payments
      SET refund_clawback_state = 'done',
          refund_wallet_debited_attempt = GREATEST(COALESCE(refund_attempt_count, 0), 1)
      WHERE id = v_cb.payment_id;
      v_pending := v_pending + 1;
      CONTINUE;
    END IF;

    SELECT r.id, r.event_id INTO v_registration
    FROM public.registrations r
    WHERE r.id = (SELECT registration_id FROM public.payments WHERE id = v_cb.payment_id);

    SELECT * INTO v_debit
    FROM public.debit_wallet(
      v_cb.community_id,
      v_cb.amount,
      'payment_refund',
      v_cb.event_id,
      v_cb.payment_id
    );

    IF COALESCE(v_debit->>'error', '') = '' THEN
      UPDATE public.refund_clawbacks
      SET state = 'done',
          attempts = attempts + 1,
          last_error = NULL,
          settled_at = clock_timestamp()
      WHERE id = v_cb.id;

      UPDATE public.payments
      SET refund_clawback_state = 'done',
          refund_wallet_debited_attempt = GREATEST(COALESCE(refund_attempt_count, 0), 1)
      WHERE id = v_cb.payment_id;

      INSERT INTO public.payment_audit_log (action, payment_id, details)
      VALUES ('refund_clawback_settled', v_cb.payment_id,
        jsonb_build_object(
          'amount', v_cb.amount,
          'sale_id', v_cb.sale_id,
          'clawback_id', v_cb.id,
          'new_balance', v_debit->>'new_balance',
          'source', 'retry_refund_clawbacks'
        ));

      v_debited := v_debited + 1;
    ELSE
      UPDATE public.refund_clawbacks
      SET attempts = attempts + 1,
          last_error = COALESCE(v_debit->>'error', 'Wallet debit failed')
      WHERE id = v_cb.id;
      v_pending := v_pending + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'attempted', v_attempted,
    'debited', v_debited,
    'pending', v_pending
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.complete_payment_refund(uuid, boolean, text, text, integer, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_payment_refund(uuid, boolean, text, text, integer, text, boolean) TO service_role;

REVOKE ALL ON FUNCTION public.settle_payment_refund(uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_payment_refund(uuid, text, text, integer) TO service_role;

REVOKE ALL ON FUNCTION public.retry_refund_clawbacks(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retry_refund_clawbacks(integer) TO service_role;
