-- Two chargeback repairs.
-- 1. The payment was looked up on the payments row, which is reused when a
--    customer books again: a dispute about the earlier capture was recorded
--    without its payment. The sale keeps the capture for good, so it is asked
--    first, then the order, then the payment row.
-- 2. A late "open" notice overwrote the status of a dispute already won.
CREATE OR REPLACE FUNCTION public.record_chargeback(p_dispute_id text, p_razorpay_payment_id text, p_amount bigint, p_status text DEFAULT NULL::text, p_reason text DEFAULT NULL::text, p_raw jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_dispute text := btrim(COALESCE(p_dispute_id,''));
  v_payment_id uuid; v_community uuid; v_group uuid; v_inserted boolean := false;
  v_row public.payment_chargebacks%ROWTYPE; v_rev uuid;
  v_won boolean;
BEGIN
  IF NOT (public.is_admin_user() IS TRUE OR COALESCE(auth.role(),'') = 'service_role') THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can record a chargeback.';
  END IF;
  IF v_dispute = '' THEN RETURN jsonb_build_object('ok', false, 'error', 'dispute_id_required'); END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_amount'); END IF;

  SELECT s.payment_id, s.community_id INTO v_payment_id, v_community FROM public.payment_sales s
    WHERE s.razorpay_payment_id = p_razorpay_payment_id LIMIT 1;
  IF v_payment_id IS NULL THEN
    SELECT o.payment_id, o.community_id INTO v_payment_id, v_community FROM public.payment_orders o
      WHERE o.razorpay_payment_id = p_razorpay_payment_id LIMIT 1;
  END IF;
  IF v_payment_id IS NULL THEN
    SELECT p.id INTO v_payment_id FROM public.payments p
      WHERE p.razorpay_payment_id = p_razorpay_payment_id LIMIT 1;
  END IF;

  v_group := gen_random_uuid();
  INSERT INTO public.payment_chargebacks (dispute_id, payment_id, razorpay_payment_id, community_id,
      amount, status, reason, journal_group_id, raw)
  VALUES (v_dispute, v_payment_id, p_razorpay_payment_id, v_community,
      p_amount, p_status, p_reason, v_group, p_raw)
  ON CONFLICT (dispute_id) DO UPDATE
     SET status = CASE WHEN public.payment_chargebacks.reversal_group_id IS NOT NULL
                       THEN public.payment_chargebacks.status ELSE EXCLUDED.status END, raw = COALESCE(EXCLUDED.raw, public.payment_chargebacks.raw),
         updated_at = clock_timestamp()
  RETURNING (xmax = 0) INTO v_inserted;

  IF v_inserted THEN
    -- First sighting: record the actual money movement (debit).
    PERFORM public.journal_post_chargeback(v_group, v_payment_id, p_amount,
      COALESCE(p_reason, 'chargeback dispute ' || v_dispute));
    IF NOT EXISTS (SELECT 1 FROM public.admin_alerts
                   WHERE status IN ('open','acknowledged')
                     AND details->>'dedupe_key' = 'chargeback:' || v_dispute) THEN
      INSERT INTO public.admin_alerts (severity, category, title, details, status)
      VALUES ('critical','payment','Chargeback recorded',
        jsonb_build_object('dedupe_key','chargeback:'||v_dispute, 'dispute_id', v_dispute,
          'razorpay_payment_id', p_razorpay_payment_id, 'community_id', v_community,
          'amount', p_amount, 'status', p_status,
          'message','Provider chargeback recorded to the clearing account (not the organizer). Assign responsibility only via an MFA + evidence correction.'),
        'open');
    END IF;
    RETURN jsonb_build_object('ok', true, 'recorded', true, 'dispute_id', v_dispute,
      'journal_group_id', v_group, 'amount', p_amount, 'community_id', v_community);
  END IF;

  -- Existing dispute: check for a WON / funds-returned transition to reverse once.
  SELECT * INTO v_row FROM public.payment_chargebacks WHERE dispute_id = v_dispute;
  v_won := COALESCE(p_status,'') IN ('won','reversed','refunded','closed_won');

  IF v_won AND v_row.journal_group_id IS NOT NULL AND v_row.reversal_group_id IS NULL THEN
    v_rev := gen_random_uuid();
    PERFORM public.journal_post_chargeback_reversal(v_rev, v_row.payment_id, v_row.amount,
      'chargeback dispute ' || v_dispute || ' reversed (' || COALESCE(p_status,'won') || ')');
    UPDATE public.payment_chargebacks
      SET reversal_group_id = v_rev, reversed_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE dispute_id = v_dispute;
    -- Resolve the original chargeback alert; add an informational reversal note.
    UPDATE public.admin_alerts SET status='resolved', resolved_at=clock_timestamp()
      WHERE status IN ('open','acknowledged') AND details->>'dedupe_key' = 'chargeback:' || v_dispute;
    INSERT INTO public.admin_alerts (severity, category, title, details, status)
    VALUES ('info','payment','Chargeback reversed (funds returned)',
      jsonb_build_object('dedupe_key','chargeback_reversed:'||v_dispute, 'dispute_id', v_dispute,
        'amount', v_row.amount, 'status', p_status, 'reversal_group_id', v_rev,
        'message','Provider returned the disputed funds; the clearing hold was released.'),
      'open');
    RETURN jsonb_build_object('ok', true, 'recorded', false, 'reversed', true,
      'dispute_id', v_dispute, 'reversal_group_id', v_rev, 'amount', v_row.amount);
  END IF;

  RETURN jsonb_build_object('ok', true, 'recorded', false, 'reversed', false,
    'reason', CASE WHEN v_row.reversal_group_id IS NOT NULL THEN 'already_reversed' ELSE 'already_recorded' END,
    'dispute_id', v_dispute);
END $function$;
