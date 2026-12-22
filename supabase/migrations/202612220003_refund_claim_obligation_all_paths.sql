-- ============================================================================
-- Ensure every refund claim path records a durable immutable pending
-- obligation immediately (customer/admin cancellation + generic worker/reconcile
-- claim_payment_refund). Prevents the in-flight refund reservation gap.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.claim_payment_refund(
  p_payment_id uuid,
  p_reason text DEFAULT NULL::text,
  p_amount integer DEFAULT NULL::integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_payment RECORD;
  v_reg_status TEXT;
  v_new_attempt INTEGER;
  v_is_retry BOOLEAN;
  v_event_id UUID;
  v_community_id UUID;
  v_reason TEXT;
  v_due INTEGER;
BEGIN
  SELECT p.* INTO v_payment
  FROM public.payments p
  WHERE p.id = p_payment_id
  FOR UPDATE OF p;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment not found');
  END IF;

  IF v_payment.status NOT IN ('success', 'failed', 'refunded')
     OR v_payment.razorpay_payment_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Payment is not refundable in its current state');
  END IF;

  SELECT r.status, r.event_id, e.community_id
  INTO v_reg_status, v_event_id, v_community_id
  FROM public.registrations r
  LEFT JOIN public.events e ON e.id = r.event_id
  WHERE r.id = v_payment.registration_id;

  IF v_reg_status = 'attended' THEN
    RETURN jsonb_build_object(
      'error', 'not_refundable_attended',
      'message', 'Attendee already attended the event - no refund'
    );
  END IF;

  IF v_payment.refund_claim_state = 'issued'
     AND COALESCE(v_payment.refund_status, '') <> 'failed' THEN
    RETURN jsonb_build_object(
      'already_refunded', true,
      'refund_status', v_payment.refund_status,
      'razorpay_refund_id', v_payment.razorpay_refund_id
    );
  END IF;

  IF v_payment.refund_status = 'processed' THEN
    RETURN jsonb_build_object(
      'already_refunded', true,
      'refund_status', v_payment.refund_status,
      'razorpay_refund_id', v_payment.razorpay_refund_id
    );
  END IF;

  IF v_payment.refund_claim_state = 'claimed'
     AND v_payment.refund_claim_at IS NOT NULL
     AND v_payment.refund_claim_at > now() - interval '15 minutes' THEN
    RETURN jsonb_build_object('conflict', true, 'refund_claim_at', v_payment.refund_claim_at);
  END IF;

  v_is_retry := v_payment.refund_status = 'failed';
  v_new_attempt := COALESCE(v_payment.refund_attempt_count, 0) + 1;
  v_reason := COALESCE(NULLIF(p_reason, ''), v_payment.refund_reason, 'payment_refund');
  v_due := COALESCE(
    v_payment.refund_amount_due,
    p_amount,
    CASE WHEN v_payment.status = 'success'
      THEN COALESCE(v_payment.customer_ticket_amount, GREATEST(v_payment.amount - COALESCE(v_payment.platform_fee, 0), 0))
      ELSE v_payment.amount END
  );

  PERFORM public.record_refund_claim_obligation(
    p_payment_id, v_payment.registration_id, v_event_id, v_community_id,
    v_reason, v_due, v_new_attempt
  );

  UPDATE public.payments
  SET refund_claim_state = 'claimed',
      refund_claim_at = now(),
      refund_attempt_count = v_new_attempt,
      refund_reason = v_reason,
      refund_amount_due = COALESCE(v_payment.refund_amount_due, p_amount, v_due),
      refund_status = CASE WHEN v_is_retry THEN NULL ELSE v_payment.refund_status END,
      refund_clawback_state = CASE
        WHEN v_is_retry THEN v_payment.refund_clawback_state
        ELSE 'pending'
      END,
      refund_wallet_debited_attempt = CASE
        WHEN v_is_retry THEN v_payment.refund_wallet_debited_attempt
        ELSE 0
      END,
      updated_at = now()
  WHERE id = p_payment_id;

  RETURN jsonb_build_object(
    'ok', true,
    'attempt', v_new_attempt,
    'stale_reclaimed', (v_payment.refund_claim_state = 'claimed'),
    'retry_of_failed', v_is_retry
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_payment_refund(uuid, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_payment_refund(uuid, text, integer) TO service_role;
