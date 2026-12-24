-- WAL-15: "UTR 123", "UTR-123" and "utr123" are the same transfer. References are
-- compared by their letters and digits only, in the functions and in the index.
-- REC-06: HEALTHY is no longer shown while a critical alert or failed refund is
-- open, and each community must cover its own obligations.
-- WAL-19: the unused wallet statement with the wrong balance is removed.
SET lock_timeout = '10s';

CREATE FUNCTION public.normalize_bank_reference(p_ref text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path TO '' AS $$
  SELECT upper(regexp_replace(COALESCE(p_ref, ''), '[^A-Za-z0-9]', '', 'g')) $$;
REVOKE ALL ON FUNCTION public.normalize_bank_reference(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.normalize_bank_reference(text) TO service_role;

DROP INDEX public.payout_transfers_utr_global_unique;
CREATE UNIQUE INDEX payout_transfers_utr_global_unique ON public.payout_transfers
  (public.normalize_bank_reference(utr)) WHERE public.normalize_bank_reference(utr) <> '';

CREATE OR REPLACE FUNCTION public.admin_record_manual_payout__legacy(p_community_id uuid, p_amount bigint, p_utr text, p_payment_method text DEFAULT 'IMPS'::text, p_event_id uuid DEFAULT NULL::uuid, p_admin_notes text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  v_normalized_utr := public.normalize_bank_reference(p_utr);
  IF v_normalized_utr = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'UTR / Bank transaction reference is required.');
  END IF;
  IF length(v_normalized_utr) < 6 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payout_reference',
      'message', 'Enter the full bank reference: at least 6 letters or digits.');
  END IF;
  IF EXISTS (SELECT 1 FROM public.payout_transfers
             WHERE public.normalize_bank_reference(utr) = v_normalized_utr) THEN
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

CREATE OR REPLACE FUNCTION public.admin_record_combined_payout__legacy(p_community_id uuid, p_allocations jsonb, p_utr text, p_payment_method text DEFAULT 'IMPS'::text, p_admin_notes text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  v_normalized_utr := public.normalize_bank_reference(p_utr);
  IF v_normalized_utr = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'UTR / Bank transaction reference is required.'); END IF;
  IF length(v_normalized_utr) < 6 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payout_reference',
      'message', 'Enter the full bank reference: at least 6 letters or digits.');
  END IF;
  IF p_allocations IS NULL OR jsonb_typeof(p_allocations) <> 'array' OR jsonb_array_length(p_allocations) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'At least one event allocation is required.'); END IF;
  IF EXISTS (SELECT 1 FROM public.payout_transfers
             WHERE public.normalize_bank_reference(utr) = v_normalized_utr) THEN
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

CREATE OR REPLACE FUNCTION public.admin_reissue_disputed_payout__legacy(p_payout_id uuid, p_utr text, p_payment_method text DEFAULT NULL::text, p_admin_notes text DEFAULT NULL::text, p_evidence jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_tid uuid; v_comm uuid; v_t RECORD; v_item RECORD;
  v_normalized_utr text; v_new_tid uuid;
  v_type text; v_ref text; v_desc text; v_attested boolean; v_distinct_words int;
  v_allowed text[] := ARRAY['bank_return_memo','utr_trace','bank_statement',
                            'payment_gateway_report','organizer_written_confirmation'];
  v_meta jsonb;
  v_wallet_before bigint; v_wallet_after bigint; v_returned bigint := 0;
  v_event_avail jsonb; v_available bigint; v_comm_avail jsonb; v_uncommitted bigint;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can reissue a payout.'; END IF;
  v_normalized_utr := public.normalize_bank_reference(p_utr);
  IF v_normalized_utr = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'UTR / Bank transaction reference is required.'); END IF;
  IF length(v_normalized_utr) < 6 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payout_reference',
      'message', 'Enter the full bank reference: at least 6 letters or digits.');
  END IF;

  -- ---- Genuine evidence review (not a length check) ----
  IF p_evidence IS NULL OR jsonb_typeof(p_evidence) <> 'object' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reissue_evidence_required',
      'message', 'Structured failure evidence is required: the kind of proof, its external reference, a description, and your attestation that you reviewed it.'); END IF;

  v_attested := COALESCE((p_evidence->>'attested')::boolean, false);
  v_type := TRIM(COALESCE(p_evidence->>'type',''));
  v_ref  := TRIM(COALESCE(p_evidence->>'reference',''));
  v_desc := TRIM(COALESCE(p_evidence->>'description',''));

  IF NOT v_attested THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reissue_attestation_required',
      'message', 'You must attest that you have personally reviewed external proof that the original transfer failed or the funds were returned. A database status is not proof.'); END IF;
  IF NOT (v_type = ANY(v_allowed)) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reissue_evidence_type_invalid',
      'message', 'Select the kind of external proof you reviewed (bank return memo, UTR trace, bank statement, payment gateway report, or organizer written confirmation).'); END IF;
  -- External reference must be a real-looking reference, not padding.
  IF LENGTH(v_ref) < 4 OR v_ref !~ '[A-Za-z0-9]' OR regexp_replace(v_ref,'\s','','g') ~ '^(.)\1*$' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reissue_evidence_reference_invalid',
      'message', 'Enter the external reference of the proof (e.g. the bank return memo number or the UTR trace id).'); END IF;
  -- Description must be substantive: not padding, not one repeated word/char.
  SELECT COUNT(DISTINCT lower(w)) INTO v_distinct_words
  FROM regexp_split_to_table(v_desc, '\s+') AS w WHERE w <> '';
  IF LENGTH(v_desc) < 20
     OR v_distinct_words < 4
     OR regexp_replace(v_desc,'\s','','g') ~ '^(.)\1*$' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reissue_evidence_description_invalid',
      'message', 'Describe the evidence in your own words (at least 20 characters and a few distinct words) — e.g. what the memo/statement shows and when the funds were returned. Placeholder text is not accepted.'); END IF;

  SELECT pi.transfer_id, pi.community_id INTO v_tid, v_comm FROM public.payout_items pi WHERE pi.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.'); END IF;

  SELECT c.wallet_balance INTO v_wallet_before FROM public.communities c WHERE c.id = v_comm FOR UPDATE;
  SELECT * INTO v_t FROM public.payout_transfers WHERE id = v_tid FOR UPDATE;
  IF v_t.status NOT IN ('disputed','failed') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payout_status',
      'message', format('Only disputed or failed transfers can be reissued (current status: %s).', v_t.status)); END IF;
  IF public.normalize_bank_reference(v_t.utr) = v_normalized_utr THEN
    RETURN jsonb_build_object('ok', false, 'error', 'duplicate_payout_utr',
      'message', 'The new UTR must be different from the original transfer''s UTR.'); END IF;
  IF EXISTS (SELECT 1 FROM public.payout_transfers
             WHERE public.normalize_bank_reference(utr) = v_normalized_utr AND id <> v_tid) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'duplicate_payout_utr',
      'message', 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.'); END IF;

  v_meta := jsonb_build_object('type', v_type, 'reference', v_ref, 'description', v_desc,
    'attested', true, 'attested_by', auth.uid(), 'attested_at', clock_timestamp());

  -- Record any verified returned funds: reverse ONLY legs actually settled.
  FOR v_item IN SELECT id FROM public.payout_items WHERE transfer_id = v_tid LOOP
    IF EXISTS (SELECT 1 FROM public.financial_journal j
               WHERE j.payout_id = v_item.id AND j.entry_type = 'payout_settle')
       AND NOT EXISTS (SELECT 1 FROM public.financial_journal j
               WHERE j.payout_id = v_item.id AND j.entry_type = 'payout_release') THEN
      PERFORM public.journal_post_payout_reversal(v_item.id);
    END IF;
  END LOOP;
  SELECT c.wallet_balance INTO v_wallet_after FROM public.communities c WHERE c.id = v_comm;
  v_returned := v_wallet_after - v_wallet_before;

  UPDATE public.payout_transfers SET status='cancelled', resolved_by_admin=auth.uid(),
    resolved_at=clock_timestamp(), returned_amount=v_returned, reissue_evidence=v_desc,
    reissue_evidence_meta=v_meta,
    resolution_notes='Reissued with new UTR. Returned funds: ' || v_returned || ' paise. ' || COALESCE(p_admin_notes,'')
  WHERE id = v_tid;
  UPDATE public.payout_items SET status='cancelled', resolved_by_admin=auth.uid(),
    resolved_at=clock_timestamp(),
    resolution_notes='Reissued with new UTR. ' || COALESCE(p_admin_notes,'') WHERE transfer_id = v_tid;

  FOR v_item IN
    SELECT event_id, amount FROM public.payout_items WHERE transfer_id = v_tid AND event_id IS NOT NULL
  LOOP
    v_event_avail := public.compute_event_payout_availability(v_item.event_id, NULL);
    v_available := (v_event_avail->>'available_payable')::bigint;
    IF v_item.amount > v_available THEN
      RAISE EXCEPTION USING ERRCODE='P0001',
        MESSAGE=format('Reissue blocked: event allocation (₹%s) now exceeds available balance (₹%s).',
          to_char(v_item.amount/100.0,'FM999999990.00'), to_char(v_available/100.0,'FM999999990.00'));
    END IF;
  END LOOP;
  v_comm_avail := public.compute_community_payout_availability(v_comm, NULL);
  v_uncommitted := (v_comm_avail->>'uncommitted_balance')::bigint;
  IF v_t.total_amount > v_uncommitted THEN
    RAISE EXCEPTION USING ERRCODE='P0001',
      MESSAGE=format('Reissue blocked: total (₹%s) now exceeds available uncommitted wallet balance (₹%s).',
        to_char(v_t.total_amount/100.0,'FM999999990.00'), to_char(v_uncommitted/100.0,'FM999999990.00'));
  END IF;

  INSERT INTO public.payout_transfers (community_id, beneficiary_id, utr, payment_method,
    total_amount, status, replaces_transfer_id, reissue_evidence, reissue_evidence_meta, admin_notes, recorded_by_admin)
  VALUES (v_comm, v_t.beneficiary_id, v_normalized_utr, COALESCE(p_payment_method, v_t.payment_method, 'IMPS'),
    v_t.total_amount, 'pending_confirmation', v_tid, v_desc, v_meta, p_admin_notes, auth.uid())
  RETURNING id INTO v_new_tid;

  INSERT INTO public.payout_items (transfer_id, community_id, event_id, amount, currency, status,
    utr, beneficiary_id, payment_method, admin_notes, recorded_by_admin, replaces_payout_id)
  SELECT v_new_tid, community_id, event_id, amount, 'INR', 'pending_confirmation',
    v_normalized_utr, beneficiary_id, COALESCE(p_payment_method, payment_method, 'IMPS'), p_admin_notes, auth.uid(), id
  FROM public.payout_items WHERE transfer_id = v_tid;

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('payout_dispute_reissued', jsonb_build_object('old_transfer_id', v_tid, 'new_transfer_id', v_new_tid,
    'community_id', v_comm, 'amount', v_t.total_amount, 'old_utr', v_t.utr, 'new_utr', v_normalized_utr,
    'returned_amount', v_returned, 'evidence', v_meta, 'admin_id', auth.uid()));

  RETURN jsonb_build_object('ok', true, 'old_transfer_id', v_tid, 'new_transfer_id', v_new_tid,
    'amount', v_t.total_amount, 'returned_amount', v_returned, 'old_status', v_t.status,
    'new_status', 'pending_confirmation',
    'message', 'Original transfer closed; new pending transfer created with a new UTR. Organizer must confirm receipt.');
END $function$;

CREATE OR REPLACE FUNCTION public.get_financial_observability_kpis()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_is_authorized BOOLEAN;
  v_stored_wallet BIGINT := 0;
  v_pending_payouts BIGINT := 0;
  v_disputed_payouts BIGINT := 0;
  v_disputed_count bigint := 0;
  v_total_communities bigint := 0;
  v_pending_queue_count bigint := 0;
  v_total_pending_clawbacks BIGINT := 0;
  v_total_uncommitted BIGINT := 0;
  v_system_health TEXT := 'HEALTHY';
  v_failed_refunds bigint := 0;
  v_critical_alerts bigint := 0;
  v_short_communities bigint := 0;
BEGIN
  -- Strict privilege check: Platform admin or service_role
  v_is_authorized := (
    public.is_admin_user() IS TRUE
    OR COALESCE(auth.role(), '') = 'service_role'
  );

  IF v_is_authorized IS NOT TRUE THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can view financial observability KPIs.';
  END IF;

  -- 1. Communities wallet balance + canonical availability reserves
  SELECT
    COALESCE(SUM(COALESCE(c.wallet_balance, 0)), 0)::BIGINT,
    COUNT(*)::bigint,
    COALESCE(SUM(COALESCE((av.avail->>'pending_clawback_liability')::BIGINT, 0)), 0)::BIGINT,
    COALESCE(SUM(COALESCE((av.avail->>'uncommitted_balance')::BIGINT, 0)), 0)::BIGINT
  INTO v_stored_wallet, v_total_communities, v_total_pending_clawbacks, v_total_uncommitted
  FROM public.communities c
  CROSS JOIN LATERAL (
    SELECT public.compute_community_payout_availability(c.id, NULL) AS avail
  ) av;

  -- 2. Payout states
  SELECT
    COALESCE(SUM(CASE WHEN status = 'pending_confirmation' THEN amount ELSE 0 END), 0),
    COALESCE(SUM(CASE WHEN status = 'disputed' THEN amount ELSE 0 END), 0),
    COUNT(*) FILTER (WHERE status = 'disputed')
  INTO v_pending_payouts, v_disputed_payouts, v_disputed_count
  FROM public.payout_items;

  -- 3. Incomplete cancellation / refund tasks
  SELECT COUNT(*)
  INTO v_pending_queue_count
  FROM public.refund_task_queue
  WHERE status IN ('failed', 'uncertain', 'manual_review');

  -- Health classification
  SELECT COUNT(*) INTO v_failed_refunds FROM public.payments WHERE refund_status = 'failed';
  SELECT COUNT(*) INTO v_critical_alerts FROM public.admin_alerts WHERE severity = 'critical' AND resolved_at IS NULL;
  SELECT COUNT(*) INTO v_short_communities FROM public.communities c
  WHERE COALESCE(c.wallet_balance, 0) <
    COALESCE((SELECT SUM(pi.amount) FROM public.payout_items pi
              WHERE pi.community_id = c.id AND pi.status IN ('pending_confirmation', 'disputed')), 0)
    + COALESCE((public.compute_community_payout_availability(c.id, NULL)->>'pending_clawback_liability')::bigint, 0);

  IF v_disputed_count > 0 OR v_pending_queue_count > 0 OR v_failed_refunds > 0 OR v_critical_alerts > 0 THEN
    v_system_health := 'WARNING';
  END IF;

  -- One short community is critical even when the others could cover it.
  IF v_short_communities > 0 THEN
    v_system_health := 'CRITICAL';
  END IF;

  RETURN jsonb_build_object(
    'system_health', v_system_health,
    'total_stored_wallet_paise', v_stored_wallet,
    'total_pending_payouts_paise', v_pending_payouts,
    'total_disputed_payouts_paise', v_disputed_payouts,
    'total_pending_clawbacks_paise', v_total_pending_clawbacks,
    'total_uncommitted_payable_paise', v_total_uncommitted,
    'disputed_payouts_count', v_disputed_count,
    'alert_queue_tasks_count', v_pending_queue_count,
    'total_communities_count', v_total_communities,
    'failed_refunds_count', v_failed_refunds,
    'critical_alerts_count', v_critical_alerts,
    'short_communities_count', v_short_communities,
    'timestamp', clock_timestamp()
  );
END;
$function$;

DROP FUNCTION public.get_wallet_statement(uuid, uuid);
