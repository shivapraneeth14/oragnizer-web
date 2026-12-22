-- ============================================================================
-- Manual payout reissue safety:
-- 1. A reissued payout must use a new UTR (case-insensitive, trimmed); the
--    client normalizes too, and the RPC enforces the invariant authoritatively.
-- 2. Link the replacement row back to the disputed payout via
--    replaces_payout_id so statements can show the reissue chain.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.admin_reissue_disputed_payout(p_payout_id uuid, p_utr text, p_payment_method text DEFAULT NULL::text, p_admin_notes text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_payout_community_id UUID;
  v_community RECORD;
  v_event RECORD;
  v_payout RECORD;
  v_beneficiary RECORD;
  v_normalized_utr TEXT;
  v_new_payout_id UUID;
  v_event_avail JSONB;
  v_comm_avail JSONB;
  v_available BIGINT := 0;
  v_uncommitted BIGINT := 0;
  v_locked BIGINT := 0;
  v_clawback_remaining BIGINT := 0;
  v_wallet BIGINT := 0;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can reissue a disputed payout.';
  END IF;

  v_normalized_utr := UPPER(TRIM(COALESCE(p_utr, '')));
  IF v_normalized_utr = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'UTR / Bank transaction reference is required.');
  END IF;

  SELECT pi.community_id INTO v_payout_community_id
  FROM public.payout_items pi WHERE pi.id = p_payout_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.');
  END IF;

  -- Consistent lock order: community -> event -> payout.
  SELECT c.* INTO v_community FROM public.communities c WHERE c.id = v_payout_community_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Community not found.');
  END IF;

  SELECT pi.* INTO v_payout FROM public.payout_items pi WHERE pi.id = p_payout_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.');
  END IF;

  IF v_payout.event_id IS NOT NULL THEN
    SELECT e.* INTO v_event FROM public.events e WHERE e.id = v_payout.event_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Event not found.');
    END IF;
    IF v_event.community_id != v_payout_community_id THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Event does not belong to the selected community.');
    END IF;
    IF v_event.deleted_at IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Event not found.');
    END IF;
    IF v_event.status = 'cancelling' THEN
      RETURN jsonb_build_object(
        'ok', false,
        'error', 'event_cancellation_in_progress',
        'message', 'This event is still being cancelled and refunds are in progress. Payouts unlock after cancellation finishes.',
        'event_available_payable', 0
      );
    END IF;
  END IF;

  SELECT pi.* INTO v_payout FROM public.payout_items pi WHERE pi.id = p_payout_id FOR UPDATE;
  IF v_payout.status <> 'disputed' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'invalid_payout_status',
      'message', format('Only disputed payouts can be reissued (current status: %s).', v_payout.status)
    );
  END IF;

  -- A reissue must carry a genuinely new bank reference. Compare against the
  -- disputed payout's original UTR case-insensitively and whitespace-trimmed.
  IF UPPER(TRIM(COALESCE(v_payout.utr, ''))) = v_normalized_utr THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'duplicate_payout_utr',
      'message', 'The new UTR must be different from the disputed payout''s original UTR.'
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.payout_items
    WHERE community_id = v_payout_community_id
      AND COALESCE(event_id, '00000000-0000-0000-0000-000000000000'::UUID) = COALESCE(v_payout.event_id, '00000000-0000-0000-0000-000000000000'::UUID)
      AND UPPER(TRIM(utr)) = v_normalized_utr
      AND status IN ('pending_confirmation', 'success')
      AND id <> p_payout_id
  ) THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'duplicate_payout_utr',
      'message', 'A payout with this UTR / Bank Reference is already recorded for this event or wallet and is currently active.'
    );
  END IF;

  IF v_payout.event_id IS NOT NULL THEN
    v_event_avail := public.compute_event_payout_availability(v_payout.event_id, p_payout_id);
    v_available := (v_event_avail->>'available_payable')::BIGINT;
    IF v_payout.amount > v_available THEN
      RETURN jsonb_build_object(
        'ok', false,
        'error', 'insufficient_event_payable_balance',
        'message', format(
          'Requested payout amount (₹%s) exceeds available uncommitted event balance (₹%s). In-flight payouts and refunds still owed to customers are reserved.',
          to_char(v_payout.amount / 100.0, 'FM999999990.00'),
          to_char(v_available / 100.0, 'FM999999990.00')
        ),
        'event_available_payable', v_available,
        'event_gross_earned', (v_event_avail->>'gross_organizer_share')::BIGINT - (v_event_avail->>'refund_debits')::BIGINT,
        'event_refund_debits', (v_event_avail->>'refund_debits')::BIGINT,
        'event_open_refunds', 0,
        'event_settled_payouts', (v_event_avail->>'settled_payouts')::BIGINT,
        'event_locked_payouts', (v_event_avail->>'locked_payouts')::BIGINT,
        'attended_retained_share', (v_event_avail->>'attended_retained_share')::BIGINT
      );
    END IF;
  END IF;

  v_comm_avail := public.compute_community_payout_availability(v_payout_community_id, p_payout_id);
  v_uncommitted := (v_comm_avail->>'uncommitted_balance')::BIGINT;
  v_locked := (v_comm_avail->>'locked_payouts')::BIGINT;
  v_clawback_remaining := (v_comm_avail->>'pending_clawback_liability')::BIGINT;
  v_wallet := (v_comm_avail->>'stored_wallet_balance')::BIGINT;

  IF v_payout.amount > v_uncommitted THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'insufficient_uncommitted_balance',
      'message', format(
        'Requested payout amount (₹%s) exceeds available uncommitted wallet balance (₹%s). In-flight payouts and refunds still owed to customers are reserved.',
        to_char(v_payout.amount / 100.0, 'FM999999990.00'),
        to_char(v_uncommitted / 100.0, 'FM999999990.00')
      ),
      'uncommitted_balance', v_uncommitted,
      'locked_payouts', v_locked,
      'open_refund_liability', 0,
      'clawback_pending', v_clawback_remaining,
      'stored_wallet_balance', v_wallet
    );
  END IF;

  SELECT cb.* INTO v_beneficiary
  FROM public.community_beneficiaries cb
  WHERE cb.community_id = v_payout_community_id AND cb.is_active = true
  LIMIT 1;

  INSERT INTO public.payout_items (
    community_id, event_id, amount, currency, status, utr,
    beneficiary_id, payment_method, admin_notes, recorded_by_admin, replaces_payout_id
  ) VALUES (
    v_payout_community_id, v_payout.event_id, v_payout.amount, v_payout.currency,
    'pending_confirmation', v_normalized_utr, COALESCE(v_payout.beneficiary_id, v_beneficiary.id),
    COALESCE(p_payment_method, v_payout.payment_method, 'IMPS'), p_admin_notes, auth.uid(), p_payout_id
  ) RETURNING id INTO v_new_payout_id;

  UPDATE public.payout_items
  SET status = 'cancelled',
      resolved_by_admin = auth.uid(),
      resolved_at = clock_timestamp(),
      resolution_notes = 'Reissued as payout ' || v_new_payout_id || '. ' || COALESCE(p_admin_notes, ''),
      updated_at = now()
  WHERE id = p_payout_id;

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('payout_dispute_reissued', jsonb_build_object(
    'old_payout_id', p_payout_id,
    'new_payout_id', v_new_payout_id,
    'community_id', v_payout_community_id,
    'amount', v_payout.amount,
    'old_utr', v_payout.utr,
    'new_utr', v_normalized_utr,
    'clawback_pending', v_clawback_remaining,
    'admin_id', auth.uid()
  ));

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('manual_payout_recorded', jsonb_build_object(
    'payout_id', v_new_payout_id,
    'community_id', v_payout_community_id,
    'event_id', v_payout.event_id,
    'amount', v_payout.amount,
    'utr', v_normalized_utr,
    'admin_id', auth.uid(),
    'reissue_of', p_payout_id,
    'locked_payouts', v_locked + v_payout.amount,
    'clawback_pending', v_clawback_remaining,
    'remaining_uncommitted', v_uncommitted - v_payout.amount
  ));

  RETURN jsonb_build_object(
    'ok', true,
    'old_payout_id', p_payout_id,
    'new_payout_id', v_new_payout_id,
    'amount', v_payout.amount,
    'old_status', 'disputed',
    'new_status', 'pending_confirmation',
    'clawback_pending', v_clawback_remaining,
    'uncommitted_balance', v_uncommitted - v_payout.amount,
    'message', 'Old disputed payout cancelled; new pending payout created. Please confirm receipt in the organizer dashboard.'
  );
END;
$function$

