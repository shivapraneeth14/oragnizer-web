-- REF-24: an admin session could mark a refund as paid with an invented refund
-- id by calling the database directly. Adoption now happens only through the
-- server function, which checks the refund at Razorpay first. The remaining
-- admin decisions here need the second factor, like every other money action.
-- REF rule 11: refunds are paid only through Razorpay, so recording a UPI, bank
-- or cash refund is no longer possible.
SET lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.admin_resolve_refund_task__legacy(p_task_id uuid, p_resolution_type text, p_admin_id uuid, p_razorpay_refund_id text, p_notes text, p_evidence jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  -- IDOR fix: verify the authenticated caller is the admin they claim to be.
  IF auth.uid() IS NULL OR auth.uid() <> p_admin_id THEN
    RETURN jsonb_build_object('error', 'Unauthorized: caller identity mismatch');
  END IF;
  IF NOT public.is_admin_user() THEN
    RETURN jsonb_build_object('error', 'Unauthorized: Admin privileges required');
  END IF;

  PERFORM public.assert_admin_mfa();

  IF p_resolution_type = 'adopt_provider_refund' THEN
    -- Only the server may adopt, after it has seen the refund at Razorpay.
    RETURN jsonb_build_object('error', 'A refund can only be adopted after it was checked at Razorpay. Use "Adopt provider refund".');

  ELSIF p_resolution_type = 'manual_settlement' THEN
    RETURN jsonb_build_object('error', 'Refunds are paid only through Razorpay. Refund in the Razorpay Dashboard, then use "Adopt provider refund".');

  ELSIF p_resolution_type = 'retry_task' THEN
    IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_admin_id AND is_admin = TRUE) THEN
      RETURN jsonb_build_object('error', 'Unauthorized: Admin privileges required');
    END IF;

    UPDATE public.refund_task_queue
    SET status = 'pending',
        attempt_count = 0,
        next_attempt_at = clock_timestamp(),
        leased_at = NULL,
        leased_by = NULL,
        lease_expires_at = NULL,
        error_message = 'Retried by admin: ' || COALESCE(p_notes, ''),
        updated_at = clock_timestamp()
    WHERE id = p_task_id;

    RETURN jsonb_build_object('ok', true, 'task_id', p_task_id, 'status', 'pending');

  ELSE
    RETURN jsonb_build_object('error', 'Invalid resolution_type: ' || p_resolution_type);
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_request_payout_reconfirmation__legacy(p_payout_id uuid, p_admin_notes text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_tid uuid; v_comm uuid; v_t RECORD; v_clean text;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can request payout reconfirmation.'; END IF;
  PERFORM public.assert_admin_mfa();
  v_clean := TRIM(COALESCE(p_admin_notes, ''));
  IF LENGTH(v_clean) < 10 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Resolution audit notes are required (minimum 10 characters).'); END IF;
  SELECT pi.transfer_id, pi.community_id INTO v_tid, v_comm FROM public.payout_items pi WHERE pi.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.'); END IF;

  PERFORM 1 FROM public.communities WHERE id = v_comm FOR UPDATE;
  SELECT * INTO v_t FROM public.payout_transfers WHERE id = v_tid FOR UPDATE;
  IF v_t.status != 'disputed' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payout_status',
      'message', format('Only disputed payouts can be reconfirmed (current status: %s).', v_t.status)); END IF;

  -- No re-reservation occurs: the transfer stays continuously reserved
  -- (disputed and pending_confirmation are both in the locked set), so it
  -- cannot reduce availability for anyone. We only flip status + re-notify.
  UPDATE public.payout_transfers SET status='pending_confirmation',
    resolution_notes='Re-confirmation requested: ' || v_clean, resolved_at=NULL WHERE id = v_tid;
  UPDATE public.payout_items SET status='pending_confirmation',
    resolution_notes='Re-confirmation requested: ' || v_clean, resolved_at=NULL WHERE transfer_id = v_tid;

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('payout_reconfirmation_requested', jsonb_build_object('transfer_id', v_tid, 'community_id', v_comm,
    'amount', v_t.total_amount, 'utr', v_t.utr, 'admin_id', auth.uid(), 'notes', v_clean));

  RETURN jsonb_build_object('ok', true, 'payout_id', p_payout_id, 'transfer_id', v_tid,
    'amount', v_t.total_amount, 'status', 'pending_confirmation',
    'message', 'Re-confirmation requested. The organizer will receive a confirmation request.');
END $function$;

DROP FUNCTION public.admin_manual_settlement(uuid, uuid, jsonb);
