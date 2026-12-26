-- =====================================================================
-- Phase 3 · WAL-7 — payout eligibility gate
-- "Payout only after relevant event completion and applicable financial
--  clearance ... no extra mandatory waiting period." (final_ruels PAY/WAL-7, PAY-9/10)
--
-- Payable basis is retained organizer earnings from CONFIRMED tickets
-- (all payment_sales rows), regardless of customer attendance — a sale exists
-- only once a capture is confirmed; never-confirmed captures create no sale.
-- From that we subtract refunds/clawbacks, previously settled payouts and
-- in-flight (locked) payout reservations. A payout becomes ELIGIBLE only when:
--   (a) the event has OFFICIALLY ENDED  (end_date < now(); not draft/cancelling/deleted), and
--   (b) ALL event financial obligations are CLEARED
--       (no in-flight/failed refunds, no pending clawbacks, no unresolved chargebacks).
-- No arbitrary buffer beyond the event end is added.
--
-- `available_payable` is 0 until eligible, so all three payout entry points
-- (manual / combined / reissue), which read it, refuse pre-completion payouts.
-- `retained_payable` always carries the underlying amount for statements/UI.
-- =====================================================================

CREATE OR REPLACE FUNCTION public.compute_event_payout_availability(p_event_id uuid, p_exclude_payout_id uuid DEFAULT NULL::uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE
  v_event RECORD;
  v_gross BIGINT := 0;
  v_refunds BIGINT := 0;
  v_settled BIGINT := 0;
  v_locked BIGINT := 0;
  v_attended BIGINT := 0;
  v_retained BIGINT := 0;
  v_available BIGINT := 0;
  v_ended BOOLEAN := false;
  v_open_refunds BOOLEAN := false;
  v_pending_clawbacks BOOLEAN := false;
  v_open_chargebacks BOOLEAN := false;
  v_obligations_cleared BOOLEAN := false;
  v_eligible BOOLEAN := false;
  v_reason TEXT;
BEGIN
  SELECT e.id, e.status, e.deleted_at, e.end_date INTO v_event
  FROM public.events e WHERE e.id = p_event_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('event_found', false, 'available_payable', 0,
      'payout_eligible', false, 'eligibility_reason', 'Event not found.');
  END IF;

  -- Retained organizer earnings from CONFIRMED tickets (all sales, not attendance-based).
  SELECT COALESCE(SUM(s.ticket_amount), 0)::BIGINT INTO v_gross
  FROM public.payment_sales s WHERE s.event_id = p_event_id;

  WITH deduped_prh AS (
    SELECT DISTINCT ON (COALESCE(prh.razorpay_refund_id, prh.id::TEXT))
      prh.id, prh.sale_id, prh.organizer_clawed, prh.refund_amount, prh.amount, prh.created_at
    FROM public.payment_refund_history prh
    WHERE prh.event_id = p_event_id
    ORDER BY COALESCE(prh.razorpay_refund_id, prh.id::TEXT), prh.created_at DESC
  ),
  refund_rows AS (
    SELECT
      d.sale_id,
      GREATEST(
        COALESCE(d.organizer_clawed, 0),
        COALESCE(CASE WHEN cb.state IN ('pending', 'done') THEN cb.amount ELSE 0 END, 0),
        CASE
          WHEN COALESCE(d.organizer_clawed, 0) = 0
            AND cb.id IS NULL
            AND s.id IS NOT NULL
            THEN LEAST(COALESCE(d.refund_amount, d.amount, 0), COALESCE(s.ticket_amount, 0))
          ELSE 0
        END
      )::BIGINT AS clawback
    FROM deduped_prh d
    LEFT JOIN public.payment_sales s ON s.id = d.sale_id
    LEFT JOIN public.refund_clawbacks cb ON cb.refund_id = d.id AND cb.state IN ('pending', 'done')
  ),
  per_sale AS (
    SELECT COALESCE(SUM(LEAST(s.ticket_amount::BIGINT, rr.total_clawback)), 0)::BIGINT AS clawed
    FROM (
      SELECT sale_id, SUM(clawback) AS total_clawback
      FROM refund_rows
      WHERE sale_id IS NOT NULL
      GROUP BY sale_id
    ) rr
    JOIN public.payment_sales s ON s.id = rr.sale_id
  ),
  orphan AS (
    SELECT COALESCE(SUM(clawback), 0)::BIGINT AS clawed
    FROM refund_rows WHERE sale_id IS NULL
  )
  SELECT (SELECT clawed FROM per_sale) + (SELECT clawed FROM orphan)
  INTO v_refunds;

  SELECT COALESCE(SUM(amount), 0)::BIGINT INTO v_settled
  FROM public.payout_items
  WHERE event_id = p_event_id
    AND status = 'success'
    AND (p_exclude_payout_id IS NULL OR id <> p_exclude_payout_id);

  SELECT COALESCE(SUM(amount), 0)::BIGINT INTO v_locked
  FROM public.payout_items
  WHERE event_id = p_event_id
    AND status IN ('pending_confirmation', 'disputed')
    AND (p_exclude_payout_id IS NULL OR id <> p_exclude_payout_id);

  SELECT COALESCE(SUM(s.ticket_amount), 0)::BIGINT INTO v_attended
  FROM public.payment_sales s
  JOIN public.registrations r ON r.id = s.registration_id
  WHERE s.event_id = p_event_id AND r.status = 'attended';

  v_retained := GREATEST(0, v_gross - v_refunds - v_settled - v_locked);

  -- (a) Event officially ended.
  v_ended := v_event.deleted_at IS NULL
         AND v_event.status NOT IN ('draft', 'cancelling')
         AND v_event.end_date IS NOT NULL
         AND v_event.end_date < now();

  -- (b) Financial obligations cleared.
  SELECT EXISTS (
    SELECT 1 FROM public.payments p
    JOIN public.payment_sales s ON s.payment_id = p.id
    WHERE s.event_id = p_event_id
      AND p.refund_status IN ('requested','approved','pending','queued','failed')
  ) INTO v_open_refunds;

  SELECT EXISTS (
    SELECT 1 FROM public.refund_clawbacks cb
    JOIN public.payment_refund_history prh ON prh.id = cb.refund_id
    WHERE prh.event_id = p_event_id AND cb.state = 'pending'
  ) INTO v_pending_clawbacks;

  SELECT EXISTS (
    SELECT 1 FROM public.payment_chargebacks pc
    JOIN public.payment_sales s ON s.razorpay_payment_id = pc.razorpay_payment_id
    WHERE s.event_id = p_event_id
      AND COALESCE(pc.status,'') NOT IN ('won','closed','reversed')
  ) INTO v_open_chargebacks;

  v_obligations_cleared := NOT (v_open_refunds OR v_pending_clawbacks OR v_open_chargebacks);
  v_eligible := v_ended AND v_obligations_cleared;

  v_available := CASE WHEN v_eligible THEN v_retained ELSE 0 END;

  v_reason := CASE
    WHEN NOT v_ended THEN 'Event has not officially ended yet; payouts unlock after the event end time (no extra waiting period).'
    WHEN v_open_refunds THEN 'Pending or failed customer refunds on this event must be resolved before payout.'
    WHEN v_pending_clawbacks THEN 'Pending organizer clawbacks on this event must settle before payout.'
    WHEN v_open_chargebacks THEN 'Unresolved chargebacks on this event must be resolved before payout.'
    ELSE 'Eligible for payout.'
  END;

  RETURN jsonb_build_object(
    'event_found', true,
    'event_status', v_event.status,
    'event_deleted', v_event.deleted_at IS NOT NULL,
    'event_end_date', v_event.end_date,
    'event_ended', v_ended,
    'obligations_cleared', v_obligations_cleared,
    'open_refunds', v_open_refunds,
    'pending_clawbacks', v_pending_clawbacks,
    'open_chargebacks', v_open_chargebacks,
    'payout_eligible', v_eligible,
    'eligibility_reason', v_reason,
    'gross_organizer_share', v_gross,
    'refund_debits', v_refunds,
    'settled_payouts', v_settled,
    'locked_payouts', v_locked,
    'retained_payable', v_retained,
    'available_payable', v_available,
    'attended_retained_share', v_attended
  );
END;
$function$;

-- --- Clear eligibility errors at the single-event creation path -------------
CREATE OR REPLACE FUNCTION public.admin_record_manual_payout__legacy(p_community_id uuid, p_amount integer, p_utr text, p_payment_method text DEFAULT 'IMPS'::text, p_event_id uuid DEFAULT NULL::uuid, p_admin_notes text DEFAULT NULL::text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE
  v_community RECORD; v_event RECORD; v_beneficiary RECORD;
  v_transfer_id uuid; v_normalized_utr text;
  v_event_avail jsonb; v_comm_avail jsonb;
  v_available bigint := 0; v_uncommitted bigint := 0; v_comm_locked bigint := 0;
  v_clawback_remaining bigint := 0; v_wallet bigint := 0;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can record manual payouts.';
  END IF;
  IF p_amount <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Payout amount must be greater than zero.');
  END IF;
  v_normalized_utr := UPPER(TRIM(COALESCE(p_utr, '')));
  IF v_normalized_utr = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'UTR / Bank transaction reference is required.');
  END IF;
  IF EXISTS (SELECT 1 FROM public.payout_transfers
             WHERE UPPER(BTRIM(COALESCE(utr, ''))) = v_normalized_utr) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'duplicate_payout_utr',
      'message', 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.');
  END IF;

  SELECT c.* INTO v_community FROM public.communities c WHERE c.id = p_community_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Community not found.'); END IF;

  IF p_event_id IS NOT NULL THEN
    SELECT e.* INTO v_event FROM public.events e WHERE e.id = p_event_id FOR UPDATE;
    IF NOT FOUND OR v_event.deleted_at IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Event not found.'); END IF;
    IF v_event.community_id != p_community_id THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Event does not belong to the selected community.'); END IF;
    IF v_event.status = 'cancelling' THEN
      RETURN jsonb_build_object('ok', false, 'error', 'event_cancellation_in_progress',
        'message', 'This event is still being cancelled and refunds are in progress. Event payouts unlock after cancellation finishes.',
        'event_available_payable', 0); END IF;
    v_event_avail := public.compute_event_payout_availability(p_event_id, NULL);
    v_available := (v_event_avail->>'available_payable')::bigint;
    -- WAL-7: event must be officially ended with obligations cleared.
    IF (v_event_avail->>'payout_eligible')::boolean IS NOT TRUE THEN
      RETURN jsonb_build_object('ok', false,
        'error', CASE WHEN (v_event_avail->>'event_ended')::boolean IS NOT TRUE
                      THEN 'event_not_ended' ELSE 'event_obligations_pending' END,
        'message', v_event_avail->>'eligibility_reason',
        'event_available_payable', 0,
        'event_retained_payable', (v_event_avail->>'retained_payable')::bigint); END IF;
    IF p_amount > v_available THEN
      RETURN jsonb_build_object('ok', false, 'error', 'insufficient_event_payable_balance',
        'message', format('Requested payout amount (₹%s) exceeds available uncommitted event balance (₹%s). In-flight payouts and refunds still owed to customers are reserved.',
          to_char(p_amount/100.0,'FM999999990.00'), to_char(v_available/100.0,'FM999999990.00')),
        'event_available_payable', v_available); END IF;
  END IF;

  v_comm_avail := public.compute_community_payout_availability(p_community_id, NULL);
  v_uncommitted := (v_comm_avail->>'uncommitted_balance')::bigint;
  v_comm_locked := (v_comm_avail->>'locked_payouts')::bigint;
  v_clawback_remaining := (v_comm_avail->>'pending_clawback_liability')::bigint;
  v_wallet := (v_comm_avail->>'stored_wallet_balance')::bigint;
  IF p_amount > v_uncommitted THEN
    RETURN jsonb_build_object('ok', false, 'error', 'insufficient_uncommitted_balance',
      'message', format('Requested payout amount (₹%s) exceeds available uncommitted wallet balance (₹%s). In-flight payouts and refunds still owed to customers are reserved.',
        to_char(p_amount/100.0,'FM999999990.00'), to_char(v_uncommitted/100.0,'FM999999990.00')),
      'uncommitted_balance', v_uncommitted, 'locked_payouts', v_comm_locked,
      'clawback_pending', v_clawback_remaining, 'stored_wallet_balance', v_wallet); END IF;

  SELECT cb.* INTO v_beneficiary FROM public.community_beneficiaries cb
  WHERE cb.community_id = p_community_id AND cb.is_active = true LIMIT 1;

  INSERT INTO public.payout_transfers (community_id, beneficiary_id, utr, payment_method,
    total_amount, status, admin_notes, recorded_by_admin)
  VALUES (p_community_id, v_beneficiary.id, v_normalized_utr, p_payment_method,
    p_amount, 'pending_confirmation', p_admin_notes, auth.uid())
  RETURNING id INTO v_transfer_id;

  INSERT INTO public.payout_items (transfer_id, community_id, event_id, amount, currency, status,
    utr, beneficiary_id, payment_method, admin_notes, recorded_by_admin)
  VALUES (v_transfer_id, p_community_id, p_event_id, p_amount, 'INR', 'pending_confirmation',
    v_normalized_utr, v_beneficiary.id, p_payment_method, p_admin_notes, auth.uid());

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('manual_payout_recorded', jsonb_build_object('transfer_id', v_transfer_id,
    'community_id', p_community_id, 'event_id', p_event_id, 'amount', p_amount,
    'utr', v_normalized_utr, 'admin_id', auth.uid(), 'allocations', 1,
    'remaining_uncommitted', v_uncommitted - p_amount));

  RETURN jsonb_build_object('ok', true, 'transfer_id', v_transfer_id, 'amount', p_amount,
    'status', 'pending_confirmation', 'uncommitted_balance', v_uncommitted - p_amount);
END $function$;

-- --- Clear eligibility errors at the combined creation path -----------------
CREATE OR REPLACE FUNCTION public.admin_record_combined_payout__legacy(p_community_id uuid, p_allocations jsonb, p_utr text, p_payment_method text DEFAULT 'IMPS'::text, p_admin_notes text DEFAULT NULL::text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE
  v_community RECORD; v_event RECORD; v_beneficiary RECORD;
  v_transfer_id uuid; v_normalized_utr text;
  v_alloc jsonb; v_event_id uuid; v_amt bigint;
  v_total bigint := 0; v_count int := 0;
  v_seen uuid[] := ARRAY[]::uuid[]; v_key uuid;
  v_event_avail jsonb; v_available bigint;
  v_comm_avail jsonb; v_uncommitted bigint;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can record manual payouts.';
  END IF;
  v_normalized_utr := UPPER(TRIM(COALESCE(p_utr, '')));
  IF v_normalized_utr = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'UTR / Bank transaction reference is required.'); END IF;
  IF p_allocations IS NULL OR jsonb_typeof(p_allocations) <> 'array' OR jsonb_array_length(p_allocations) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'At least one event allocation is required.'); END IF;
  IF EXISTS (SELECT 1 FROM public.payout_transfers
             WHERE UPPER(BTRIM(COALESCE(utr, ''))) = v_normalized_utr) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'duplicate_payout_utr',
      'message', 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.'); END IF;

  SELECT c.* INTO v_community FROM public.communities c WHERE c.id = p_community_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Community not found.'); END IF;

  FOR v_alloc IN SELECT * FROM jsonb_array_elements(p_allocations) LOOP
    v_event_id := NULLIF(v_alloc->>'event_id','')::uuid;
    v_amt := (v_alloc->>'amount')::bigint;
    IF v_amt IS NULL OR v_amt <= 0 THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Each allocation amount must be greater than zero.'); END IF;
    v_key := COALESCE(v_event_id, '00000000-0000-0000-0000-000000000000'::uuid);
    IF v_key = ANY(v_seen) THEN
      RETURN jsonb_build_object('ok', false, 'error', 'duplicate_event_allocation',
        'message', 'Each event may appear only once in a combined payout.'); END IF;
    v_seen := array_append(v_seen, v_key);

    IF v_event_id IS NOT NULL THEN
      SELECT e.* INTO v_event FROM public.events e WHERE e.id = v_event_id FOR UPDATE;
      IF NOT FOUND OR v_event.deleted_at IS NOT NULL THEN
        RETURN jsonb_build_object('ok', false, 'error', 'Event not found.'); END IF;
      IF v_event.community_id != p_community_id THEN
        RETURN jsonb_build_object('ok', false, 'error', 'Event does not belong to the selected community.'); END IF;
      IF v_event.status = 'cancelling' THEN
        RETURN jsonb_build_object('ok', false, 'error', 'event_cancellation_in_progress',
          'message', 'An event in this payout is still being cancelled. Event payouts unlock after cancellation finishes.',
          'event_id', v_event_id); END IF;
      v_event_avail := public.compute_event_payout_availability(v_event_id, NULL);
      v_available := (v_event_avail->>'available_payable')::bigint;
      -- WAL-7: each allocated event must be officially ended with obligations cleared.
      IF (v_event_avail->>'payout_eligible')::boolean IS NOT TRUE THEN
        RETURN jsonb_build_object('ok', false,
          'error', CASE WHEN (v_event_avail->>'event_ended')::boolean IS NOT TRUE
                        THEN 'event_not_ended' ELSE 'event_obligations_pending' END,
          'message', v_event_avail->>'eligibility_reason', 'event_id', v_event_id,
          'event_retained_payable', (v_event_avail->>'retained_payable')::bigint); END IF;
      IF v_amt > v_available THEN
        RETURN jsonb_build_object('ok', false, 'error', 'insufficient_event_payable_balance',
          'message', format('Allocation (₹%s) exceeds available uncommitted event balance (₹%s).',
            to_char(v_amt/100.0,'FM999999990.00'), to_char(v_available/100.0,'FM999999990.00')),
          'event_id', v_event_id, 'event_available_payable', v_available); END IF;
    END IF;
    v_total := v_total + v_amt;
    v_count := v_count + 1;
  END LOOP;

  v_comm_avail := public.compute_community_payout_availability(p_community_id, NULL);
  v_uncommitted := (v_comm_avail->>'uncommitted_balance')::bigint;
  IF v_total > v_uncommitted THEN
    RETURN jsonb_build_object('ok', false, 'error', 'insufficient_uncommitted_balance',
      'message', format('Combined payout total (₹%s) exceeds available uncommitted wallet balance (₹%s).',
        to_char(v_total/100.0,'FM999999990.00'), to_char(v_uncommitted/100.0,'FM999999990.00')),
      'uncommitted_balance', v_uncommitted, 'combined_total', v_total); END IF;

  SELECT cb.* INTO v_beneficiary FROM public.community_beneficiaries cb
  WHERE cb.community_id = p_community_id AND cb.is_active = true LIMIT 1;

  INSERT INTO public.payout_transfers (community_id, beneficiary_id, utr, payment_method,
    total_amount, status, admin_notes, recorded_by_admin)
  VALUES (p_community_id, v_beneficiary.id, v_normalized_utr, p_payment_method,
    v_total, 'pending_confirmation', p_admin_notes, auth.uid())
  RETURNING id INTO v_transfer_id;

  INSERT INTO public.payout_items (transfer_id, community_id, event_id, amount, currency, status,
    utr, beneficiary_id, payment_method, admin_notes, recorded_by_admin)
  SELECT v_transfer_id, p_community_id, NULLIF(a->>'event_id','')::uuid, (a->>'amount')::bigint,
    'INR', 'pending_confirmation', v_normalized_utr, v_beneficiary.id, p_payment_method, p_admin_notes, auth.uid()
  FROM jsonb_array_elements(p_allocations) a;

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('manual_payout_recorded', jsonb_build_object('transfer_id', v_transfer_id,
    'community_id', p_community_id, 'amount', v_total, 'utr', v_normalized_utr,
    'admin_id', auth.uid(), 'allocations', v_count, 'combined', true,
    'remaining_uncommitted', v_uncommitted - v_total));

  RETURN jsonb_build_object('ok', true, 'transfer_id', v_transfer_id, 'amount', v_total,
    'allocations', v_count, 'status', 'pending_confirmation', 'uncommitted_balance', v_uncommitted - v_total);
END $function$;
