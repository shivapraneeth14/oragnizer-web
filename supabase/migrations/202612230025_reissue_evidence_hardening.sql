-- =====================================================================
-- Reissue evidence hardening: evidence must be a GENUINE, attested, structured
-- review — not a 10-character text field. The admin must name the kind of
-- external proof, give its external reference, write a substantive description,
-- and explicitly attest they reviewed it. Placeholder/padding is rejected and
-- the attestation is recorded against the admin + timestamp.
-- =====================================================================

ALTER TABLE public.payout_transfers ADD COLUMN IF NOT EXISTS reissue_evidence_meta jsonb;

-- Replace the free-text evidence arg with a structured jsonb payload.
DROP FUNCTION IF EXISTS public.admin_reissue_disputed_payout(uuid, text, text, text, text);
DROP FUNCTION IF EXISTS public.admin_reissue_disputed_payout__legacy(uuid, text, text, text, text);

CREATE OR REPLACE FUNCTION public.admin_reissue_disputed_payout__legacy(
  p_payout_id uuid, p_utr text, p_payment_method text DEFAULT NULL,
  p_admin_notes text DEFAULT NULL, p_evidence jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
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
  v_normalized_utr := UPPER(TRIM(COALESCE(p_utr, '')));
  IF v_normalized_utr = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'UTR / Bank transaction reference is required.'); END IF;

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
  IF UPPER(TRIM(COALESCE(v_t.utr, ''))) = v_normalized_utr THEN
    RETURN jsonb_build_object('ok', false, 'error', 'duplicate_payout_utr',
      'message', 'The new UTR must be different from the original transfer''s UTR.'); END IF;
  IF EXISTS (SELECT 1 FROM public.payout_transfers
             WHERE UPPER(BTRIM(COALESCE(utr, ''))) = v_normalized_utr AND id <> v_tid) THEN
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
END $fn$;

CREATE OR REPLACE FUNCTION public.admin_reissue_disputed_payout(
  p_payout_id uuid, p_utr text, p_payment_method text DEFAULT NULL,
  p_admin_notes text DEFAULT NULL, p_evidence jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE v_result jsonb;
BEGIN
  BEGIN
    v_result := public.admin_reissue_disputed_payout__legacy(p_payout_id, p_utr, p_payment_method, p_admin_notes, p_evidence);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING ERRCODE='23505',
      MESSAGE='A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.',
      DETAIL=jsonb_build_object('ok',false,'error','duplicate_payout_utr','message','A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.')::text;
  END;
  IF v_result IS NOT NULL AND (v_result->>'ok'='false' OR (v_result ? 'error' AND NOT (v_result ? 'ok'))) THEN
    PERFORM public._raise_payout_business_error(v_result);
  END IF;
  RETURN v_result;
END $fn$;

GRANT EXECUTE ON FUNCTION public.admin_reissue_disputed_payout(uuid, text, text, text, jsonb) TO authenticated, service_role;
