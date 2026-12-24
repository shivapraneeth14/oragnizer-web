-- WAL-21 / LED-12 / REC-10 (owner decision 24 Dec 2026): Chigzo bears every
-- chargeback loss. A lost dispute is booked straight to the platform account when
-- Razorpay has taken the money, and booked back once if it returns the money.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.payment_chargebacks WHERE journal_group_id IS NOT NULL AND reversal_group_id IS NULL) THEN
    RAISE EXCEPTION 'A lost dispute was booked under the old rule; assign it before this migration'; END IF;
END $$;

CREATE OR REPLACE FUNCTION public.journal_post_chargeback(p_group_id uuid, p_payment_id uuid, p_amount bigint, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RETURN jsonb_build_object('error','invalid_amount');
  END IF;
  RETURN public.post_journal(p_group_id, jsonb_build_array(
    jsonb_build_object(
      'entry_type','chargeback','account_kind','external',
      'amount', p_amount, 'payment_id',p_payment_id,
      'reason', COALESCE(p_reason,'chargeback — funds withdrawn by provider'),'source','live',
      'idempotency_key','chargeback:'||p_group_id||':ext'),
    jsonb_build_object(
      'entry_type','chargeback','account_kind','platform',
      'amount', -p_amount, 'payment_id',p_payment_id,
      'reason','chargeback — loss borne by Chigzo','source','live',
      'idempotency_key','chargeback:'||p_group_id||':platform')
  ));
END $function$;

CREATE OR REPLACE FUNCTION public.journal_post_chargeback_reversal(p_group_id uuid, p_payment_id uuid, p_amount bigint, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RETURN jsonb_build_object('error','invalid_amount');
  END IF;
  RETURN public.post_journal(p_group_id, jsonb_build_array(
    jsonb_build_object(
      'entry_type','chargeback','account_kind','external',
      'amount', -p_amount, 'payment_id', p_payment_id,
      'reason', COALESCE(p_reason,'chargeback reversed — funds returned by provider'),'source','live',
      'idempotency_key','chargeback_reversal:'||p_group_id||':ext'),
    jsonb_build_object(
      'entry_type','chargeback','account_kind','platform',
      'amount', p_amount, 'payment_id', p_payment_id,
      'reason','chargeback reversed — loss returned to Chigzo','source','live',
      'idempotency_key','chargeback_reversal:'||p_group_id||':platform')
  ));
END $function$;

CREATE OR REPLACE FUNCTION public.record_chargeback(p_dispute_id text, p_razorpay_payment_id text, p_amount bigint, p_status text DEFAULT NULL::text, p_reason text DEFAULT NULL::text, p_raw jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_dispute text := btrim(COALESCE(p_dispute_id, '')); v_payment uuid; v_community uuid; v_new boolean; r public.payment_chargebacks%ROWTYPE;
  v_taken bigint; v_group uuid; v_did text := 'none';
BEGIN
  IF NOT (public.is_admin_user() IS TRUE OR COALESCE(auth.role(), '') = 'service_role') THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can record a chargeback.';
  END IF;
  IF v_dispute = '' THEN RETURN jsonb_build_object('ok', false, 'error', 'dispute_id_required'); END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_amount'); END IF;

  SELECT k.payment_id, k.community_id INTO v_payment, v_community FROM (
    SELECT s.payment_id, s.community_id, 1 n FROM public.payment_sales s WHERE s.razorpay_payment_id = p_razorpay_payment_id
    UNION ALL SELECT o.payment_id, o.community_id, 2 FROM public.payment_orders o WHERE o.razorpay_payment_id = p_razorpay_payment_id
    UNION ALL SELECT p.id, NULL, 3 FROM public.payments p WHERE p.razorpay_payment_id = p_razorpay_payment_id) k ORDER BY k.n LIMIT 1;

  INSERT INTO public.payment_chargebacks (dispute_id, payment_id, razorpay_payment_id, community_id, amount, status, reason, raw)
  VALUES (v_dispute, v_payment, p_razorpay_payment_id, v_community, p_amount, p_status, p_reason, p_raw)
  ON CONFLICT (dispute_id) DO UPDATE SET raw = COALESCE(EXCLUDED.raw, public.payment_chargebacks.raw), updated_at = clock_timestamp(),
    status = CASE WHEN public.payment_chargebacks.reversal_group_id IS NOT NULL THEN public.payment_chargebacks.status ELSE EXCLUDED.status END
  RETURNING (xmax = 0) INTO v_new;
  SELECT * INTO r FROM public.payment_chargebacks WHERE dispute_id = v_dispute;  -- locked by the statement above

  IF p_status = 'lost' AND r.journal_group_id IS NULL THEN
    -- What Razorpay says it took; the disputed amount only when it says nothing.
    v_taken := COALESCE((p_raw->>'amount_deducted')::bigint, p_amount);
    IF v_taken > 0 THEN
      v_group := gen_random_uuid();
      PERFORM public.journal_post_chargeback(v_group, r.payment_id, v_taken, 'chargeback dispute ' || v_dispute || ' lost');
      UPDATE public.payment_chargebacks SET journal_group_id = v_group, deducted_amount = v_taken, allocated_at = clock_timestamp() WHERE id = r.id;
      v_did := 'deducted';
    END IF;
  ELSIF p_status IN ('won', 'reversed', 'refunded', 'closed_won') AND r.journal_group_id IS NOT NULL AND r.reversal_group_id IS NULL THEN
    v_group := gen_random_uuid();
    PERFORM public.journal_post_chargeback_reversal(v_group, r.payment_id, r.deducted_amount, 'chargeback dispute ' || v_dispute || ' reversed (' || p_status || ')');
    UPDATE public.payment_chargebacks SET reversal_group_id = v_group, reversed_at = clock_timestamp() WHERE id = r.id;
    v_did := 'reversed';
  END IF;

  IF p_status IN ('won', 'reversed', 'refunded', 'closed_won') OR (p_status = 'closed' AND r.journal_group_id IS NULL) THEN
    UPDATE public.admin_alerts SET status = 'resolved', resolved_at = clock_timestamp()
     WHERE status IN ('open', 'acknowledged') AND details->>'dedupe_key' = 'chargeback:' || v_dispute;
  ELSIF v_new OR v_did = 'deducted' THEN
    UPDATE public.admin_alerts SET status = 'resolved', resolved_at = clock_timestamp()
     WHERE status IN ('open', 'acknowledged') AND details->>'dedupe_key' = 'chargeback:' || v_dispute;
    INSERT INTO public.admin_alerts (severity, category, title, details, status)
    VALUES ('critical', 'payment', CASE WHEN v_did = 'deducted' THEN 'Chargeback lost: Chigzo bears it' ELSE 'Customer disputed a payment' END,
      jsonb_build_object('dedupe_key', 'chargeback:' || v_dispute, 'dispute_id', v_dispute, 'razorpay_payment_id', p_razorpay_payment_id,
        'community_id', v_community, 'amount', COALESCE(v_taken, p_amount), 'status', p_status,
        'message', CASE WHEN v_did = 'deducted' THEN 'Razorpay took this money. It is recorded as Chigzo''s loss. The organizer''s wallet and payouts are not affected.'
          ELSE 'Answer the dispute in the Razorpay Dashboard before its deadline. No money has moved yet.' END), 'open');
  END IF;
  RETURN jsonb_build_object('ok', true, 'recorded', v_new, 'deducted', v_did = 'deducted', 'reversed', v_did = 'reversed', 'dispute_id', v_dispute);
END $function$;

CREATE OR REPLACE FUNCTION public.admin_record_correction(p_request_id uuid, p_community_id uuid, p_amount bigint, p_reason text, p_evidence text, p_dispute_id text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE old public.wallet_corrections%ROWTYPE; v_owner uuid;
BEGIN
  PERFORM public.assert_admin_mfa();
  -- Signed in with MFA hours ago is not enough here: the code must be from the last 10 minutes.
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(auth.jwt()->'amr', '[]'::jsonb)) a
                 WHERE a->>'method' = 'totp' AND (a->>'timestamp')::bigint > extract(epoch FROM now()) - 600) THEN
    RAISE EXCEPTION 'mfa_fresh_required: enter a new authenticator code.' USING ERRCODE = '42501';
  END IF;
  IF p_request_id IS NULL OR p_amount IS NULL OR length(btrim(COALESCE(p_reason, ''))) < 10 OR length(btrim(COALESCE(p_evidence, ''))) < 6 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'A reason (10 letters or more) and an evidence reference (6 or more) are required.');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('correction:' || p_request_id));
  SELECT * INTO old FROM public.wallet_corrections WHERE id = p_request_id;
  IF FOUND THEN
    IF (old.community_id, old.amount, old.dispute_id) IS DISTINCT FROM (p_community_id, p_amount, p_dispute_id) THEN
      RETURN jsonb_build_object('ok', false, 'error', 'This request was already used for a different correction.'); END IF;
    RETURN jsonb_build_object('ok', true, 'already_recorded', true);
  END IF;

  IF p_dispute_id IS NOT NULL THEN   -- WAL-21
    RETURN jsonb_build_object('ok', false, 'error', 'Chigzo bears chargeback losses. They cannot be charged to an organizer.');
  ELSIF p_amount = 0 OR p_community_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Choose a community and an amount.');
  END IF;

  SELECT owner_id INTO v_owner FROM public.communities WHERE id = p_community_id FOR UPDATE;
  IF p_community_id IS NOT NULL AND NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Community not found.'); END IF;

  INSERT INTO public.wallet_corrections (id, community_id, amount, reason, evidence, dispute_id, actor_id)
  VALUES (p_request_id, p_community_id, p_amount, btrim(p_reason), btrim(p_evidence), p_dispute_id, auth.uid());
  PERFORM public.post_correction(p_request_id, p_community_id, p_amount, 0, NULL, btrim(p_reason), auth.uid());
  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (auth.uid(), 'wallet_correction', 'community', p_community_id,
    jsonb_build_object('correction_id', p_request_id, 'amount', p_amount, 'reason', btrim(p_reason), 'evidence', btrim(p_evidence), 'dispute_id', p_dispute_id));
  IF p_amount <> 0 AND v_owner IS NOT NULL THEN
    INSERT INTO public.notifications (user_id, type, title, body, payload)
    VALUES (v_owner, 'payout_update', 'Wallet corrected', 'Chigzo ' || CASE WHEN p_amount > 0 THEN 'added ₹' ELSE 'took ₹' END
      || to_char(abs(p_amount) / 100.0, 'FM999999990.00') || CASE WHEN p_amount > 0 THEN ' to' ELSE ' from' END || ' your community wallet. Reason: ' || btrim(p_reason),
      jsonb_build_object('type', 'community', 'id', p_community_id));
  END IF;
  RETURN jsonb_build_object('ok', true);
END $function$;

CREATE OR REPLACE FUNCTION public.compute_event_payout_availability(p_event_id uuid, p_exclude_payout_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  v_unsettled BOOLEAN := false;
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
      AND pc.journal_group_id IS NULL AND COALESCE(pc.status,'') NOT IN ('won','closed','reversed')  -- still being decided; a lost one is Chigzo's
  ) INTO v_open_chargebacks;

  -- (c) The money has reached the bank. A sale that was refunded in full is not waited for.
  v_unsettled := EXISTS (
    SELECT 1 FROM public.payment_sales s
    WHERE s.event_id = p_event_id AND public.sale_awaits_settlement(s));

  v_obligations_cleared := NOT (v_open_refunds OR v_pending_clawbacks OR v_open_chargebacks OR v_unsettled);
  v_eligible := v_ended AND v_obligations_cleared;

  v_available := CASE WHEN v_eligible THEN v_retained ELSE 0 END;

  v_reason := CASE
    WHEN NOT v_ended THEN 'Event has not officially ended yet; payouts unlock after the event end time (no extra waiting period).'
    WHEN v_open_refunds THEN 'Pending or failed customer refunds on this event must be resolved before payout.'
    WHEN v_pending_clawbacks THEN 'Pending organizer clawbacks on this event must settle before payout.'
    WHEN v_open_chargebacks THEN 'Unresolved chargebacks on this event must be resolved before payout.'
    WHEN v_unsettled THEN 'Razorpay has not sent all of this event''s payments to the bank yet. Payouts unlock once it has.'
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
    'awaiting_bank_settlement', v_unsettled,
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
