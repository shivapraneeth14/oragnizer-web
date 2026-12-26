-- LED-11: the money log names the person who cancelled a paid booking.
-- LED-13: a payout settled after a dispute is dated when it was settled, not
-- when it was disputed, so statements list it in the right place.
SET lock_timeout = '10s';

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
  v_refund_due bigint;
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

  INSERT INTO public.payment_audit_log (action, payment_id, details) VALUES ('booking_cancelled', p_payment_id,
    jsonb_build_object('cancelled_by', p_user_id, 'role', 'customer', 'registration_id', v_reg_id, 'refund_due', v_refund_due));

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
  v_due bigint;
BEGIN
  -- Authorize: platform admin only. Community owners, legacy team roles, and
  -- delegated access grants must not issue manual refunds.
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_caller_id AND p.is_admin = TRUE
  ) THEN
    RETURN jsonb_build_object('error', 'Unauthorized: Insufficient permissions to refund this payment');
  END IF;

  SELECT p.registration_id, r.event_id, e.community_id
  INTO v_reg_id, v_event_id, v_community_id
  FROM public.payments p
  JOIN public.registrations r ON r.id = p.registration_id
  JOIN public.events e ON e.id = r.event_id
  WHERE p.id = p_payment_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment or registration not found');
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

  INSERT INTO public.payment_audit_log (action, payment_id, details) VALUES ('booking_cancelled', p_payment_id,
    jsonb_build_object('cancelled_by', p_caller_id, 'role', 'admin', 'registration_id', v_reg_id, 'refund_due', v_due));

  RETURN jsonb_build_object(
    'ok', true, 'payment_id', p_payment_id, 'registration_id', v_reg_id,
    'amount', v_due, 'razorpay_payment_id', v_payment.razorpay_payment_id,
    'claim_attempt', COALESCE(v_payment.refund_attempt_count, 0) + 1,
    'decremented_capacity', v_decremented
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_resolve_payout_dispute__legacy(p_payout_id uuid, p_resolution text, p_resolution_notes text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_tid uuid; v_comm uuid; v_t RECORD; v_item RECORD; v_new_balance bigint; v_clean text;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can resolve payout disputes.'; END IF;
  v_clean := TRIM(COALESCE(p_resolution_notes, ''));
  IF LENGTH(v_clean) < 10 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Resolution audit notes are required (minimum 10 characters).'); END IF;
  IF p_resolution NOT IN ('cancel_disputed_payout', 'confirm_received_payout') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Invalid resolution action. Must be cancel_disputed_payout or confirm_received_payout.'); END IF;
  SELECT pi.transfer_id, pi.community_id INTO v_tid, v_comm FROM public.payout_items pi WHERE pi.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.'); END IF;

  PERFORM 1 FROM public.communities WHERE id = v_comm FOR UPDATE;
  SELECT * INTO v_t FROM public.payout_transfers WHERE id = v_tid FOR UPDATE;
  IF v_t.status <> 'disputed' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payout_status',
      'message', format('Only disputed payouts can be resolved through this procedure (current status: %s).', v_t.status)); END IF;

  IF p_resolution = 'cancel_disputed_payout' THEN
    UPDATE public.payout_transfers SET status='cancelled', resolved_by_admin=auth.uid(),
      resolved_at=clock_timestamp(), resolution_notes=v_clean WHERE id = v_tid;
    UPDATE public.payout_items SET status='cancelled', resolved_by_admin=auth.uid(),
      resolved_at=clock_timestamp(), resolution_notes=v_clean WHERE transfer_id = v_tid;
    INSERT INTO public.payment_audit_log (action, details)
    VALUES ('payout_dispute_cancelled', jsonb_build_object('transfer_id', v_tid, 'community_id', v_comm,
      'amount', v_t.total_amount, 'utr', v_t.utr, 'admin_id', auth.uid(),
      'original_dispute_reason', v_t.dispute_reason, 'resolution_notes', v_clean));
    RETURN jsonb_build_object('ok', true, 'payout_id', p_payout_id, 'transfer_id', v_tid, 'status', 'cancelled',
      'unreserved_amount', v_t.total_amount, 'message', 'Disputed settlement cancelled. Reserved balance successfully released.');
  ELSE
    UPDATE public.payout_transfers SET status='success', resolved_by_admin=auth.uid(),
      resolved_at=clock_timestamp(), resolution_notes=v_clean, confirmed_at=clock_timestamp()
    WHERE id = v_tid;
    UPDATE public.payout_items SET status='success', resolved_by_admin=auth.uid(),
      resolved_at=clock_timestamp(), resolution_notes=v_clean, confirmed_at=clock_timestamp()
    WHERE transfer_id = v_tid;
    FOR v_item IN SELECT id FROM public.payout_items WHERE transfer_id = v_tid LOOP
      PERFORM public.journal_post_payout(v_item.id);
    END LOOP;
    SELECT wallet_balance INTO v_new_balance FROM public.communities WHERE id = v_comm;
    INSERT INTO public.payment_audit_log (action, details)
    VALUES ('wallet_debited', jsonb_build_object('community_id', v_comm, 'amount', v_t.total_amount,
      'new_balance', v_new_balance, 'reason', 'Dispute resolved as received: ' || v_clean,
      'transfer_id', v_tid, 'admin_id', auth.uid(), 'resolution_type', 'dispute_resolved'));
    RETURN jsonb_build_object('ok', true, 'payout_id', p_payout_id, 'transfer_id', v_tid, 'status', 'success',
      'new_balance', v_new_balance, 'message', 'Settlement confirmed as received. Community wallet debited.');
  END IF;
END $function$;
