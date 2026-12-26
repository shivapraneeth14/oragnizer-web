-- WAL rules 19 and 21, LED rules 12 and 13.
-- 1. A chargeback is booked when Razorpay takes the money (dispute lost), not when it
--    opens, and money leaving is positive on the external account as for refunds and payouts.
-- 2. The one way to correct a wallet: one admin, a fresh authenticator code, a reason and
--    evidence, written as a balanced journal entry. It also decides who bears a lost dispute.
SET lock_timeout = '10s';

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.payment_chargebacks WHERE journal_group_id IS NOT NULL AND reversal_group_id IS NULL) THEN
    RAISE EXCEPTION 'A chargeback booked under the old sign is still open; settle it before this migration.';
  END IF;
END $$;

ALTER TABLE public.payment_chargebacks ADD COLUMN deducted_amount bigint CHECK (deducted_amount > 0), ADD COLUMN allocated_at timestamptz;

CREATE TABLE public.wallet_corrections (
  id uuid PRIMARY KEY,
  community_id uuid REFERENCES public.communities(id) ON DELETE RESTRICT,
  amount bigint NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) >= 10),
  evidence text NOT NULL CHECK (length(btrim(evidence)) >= 6),
  dispute_id text REFERENCES public.payment_chargebacks(dispute_id) ON DELETE RESTRICT,
  actor_id uuid,  -- null only when Razorpay gave the money of an assigned dispute back
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (amount = 0 OR community_id IS NOT NULL),
  CHECK (amount <> 0 OR dispute_id IS NOT NULL)
);
CREATE INDEX idx_wallet_corrections_community ON public.wallet_corrections(community_id);
CREATE INDEX idx_wallet_corrections_dispute ON public.wallet_corrections(dispute_id);
ALTER TABLE public.wallet_corrections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.wallet_corrections FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.wallet_corrections TO authenticated, service_role;
CREATE POLICY wallet_corrections_admin_read ON public.wallet_corrections FOR SELECT TO authenticated USING (public.is_admin_user());
CREATE TRIGGER trg_wallet_corrections_immutable BEFORE DELETE OR UPDATE ON public.wallet_corrections
  FOR EACH ROW EXECUTE FUNCTION public.block_financial_mutation();
CREATE TRIGGER trg_wallet_corrections_no_truncate BEFORE TRUNCATE ON public.wallet_corrections
  FOR EACH STATEMENT EXECUTE FUNCTION public.block_ledger_truncate();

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
      'entry_type','chargeback','account_kind','clearing',
      'amount', -p_amount, 'payment_id',p_payment_id,
      'reason','chargeback — unresolved responsibility (not organizer)','source','live',
      'idempotency_key','chargeback:'||p_group_id||':clearing')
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
      'entry_type','chargeback','account_kind','clearing',
      'amount', p_amount, 'payment_id', p_payment_id,
      'reason','chargeback reversed — clearing released','source','live',
      'idempotency_key','chargeback_reversal:'||p_group_id||':clearing')
  ));
END $function$;

CREATE FUNCTION public.post_correction(p_id uuid, p_community uuid, p_amount bigint, p_from_clearing bigint, p_payment uuid, p_reason text, p_actor uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE legs jsonb := '[]'; base jsonb := jsonb_build_object('entry_type', 'correction', 'payment_id', p_payment, 'reason', p_reason, 'source', 'live', 'actor_id', p_actor);
BEGIN
  IF p_amount <> 0 THEN legs := legs || (base || jsonb_build_object('account_kind', 'organizer_wallet', 'community_id', p_community, 'amount', p_amount, 'idempotency_key', 'correction:' || p_id || ':org')); END IF;
  IF p_from_clearing <> 0 THEN legs := legs || (base || jsonb_build_object('account_kind', 'clearing', 'amount', p_from_clearing, 'idempotency_key', 'correction:' || p_id || ':clearing')); END IF;
  IF p_amount + p_from_clearing <> 0 THEN legs := legs || (base || jsonb_build_object('account_kind', 'platform', 'amount', -(p_amount + p_from_clearing), 'idempotency_key', 'correction:' || p_id || ':platform')); END IF;
  PERFORM public.post_journal(p_id, legs);
END $$;

CREATE FUNCTION public.admin_record_correction(p_request_id uuid, p_community_id uuid, p_amount bigint, p_reason text, p_evidence text, p_dispute_id text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE d public.payment_chargebacks%ROWTYPE; old public.wallet_corrections%ROWTYPE; v_owner uuid;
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

  IF p_dispute_id IS NOT NULL THEN
    SELECT * INTO d FROM public.payment_chargebacks WHERE dispute_id = p_dispute_id FOR UPDATE;
    IF NOT FOUND OR d.journal_group_id IS NULL OR d.reversal_group_id IS NOT NULL OR d.allocated_at IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'This dispute has no lost amount waiting to be assigned.'); END IF;
    IF p_amount > 0 OR p_amount < -d.deducted_amount OR p_community_id IS DISTINCT FROM d.community_id THEN
      RETURN jsonb_build_object('ok', false, 'error', 'The organizer can bear between nothing and the full lost amount, and only for their own payment.'); END IF;
  ELSIF p_amount = 0 OR p_community_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Choose a community and an amount.');
  END IF;

  SELECT owner_id INTO v_owner FROM public.communities WHERE id = p_community_id FOR UPDATE;
  IF p_community_id IS NOT NULL AND NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Community not found.'); END IF;

  INSERT INTO public.wallet_corrections (id, community_id, amount, reason, evidence, dispute_id, actor_id)
  VALUES (p_request_id, p_community_id, p_amount, btrim(p_reason), btrim(p_evidence), p_dispute_id, auth.uid());
  PERFORM public.post_correction(p_request_id, p_community_id, p_amount, COALESCE(d.deducted_amount, 0), d.payment_id, btrim(p_reason), auth.uid());
  IF p_dispute_id IS NOT NULL THEN
    UPDATE public.payment_chargebacks SET allocated_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = d.id;
    UPDATE public.admin_alerts SET status = 'resolved', resolved_at = clock_timestamp()
     WHERE status IN ('open', 'acknowledged') AND details->>'dedupe_key' = 'chargeback:' || p_dispute_id;
  END IF;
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
END $$;

CREATE OR REPLACE FUNCTION public.record_chargeback(p_dispute_id text, p_razorpay_payment_id text, p_amount bigint, p_status text DEFAULT NULL, p_reason text DEFAULT NULL, p_raw jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE
  v_dispute text := btrim(COALESCE(p_dispute_id, '')); v_payment uuid; v_community uuid; v_new boolean; r public.payment_chargebacks%ROWTYPE;
  v_taken bigint; v_group uuid; c public.wallet_corrections%ROWTYPE; v_did text := 'none';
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
      UPDATE public.payment_chargebacks SET journal_group_id = v_group, deducted_amount = v_taken WHERE id = r.id;
      v_did := 'deducted';
    END IF;
  ELSIF p_status IN ('won', 'reversed', 'refunded', 'closed_won') AND r.journal_group_id IS NOT NULL AND r.reversal_group_id IS NULL THEN
    v_group := gen_random_uuid();
    PERFORM public.journal_post_chargeback_reversal(v_group, r.payment_id, r.deducted_amount, 'chargeback dispute ' || v_dispute || ' reversed (' || p_status || ')');
    IF r.allocated_at IS NOT NULL THEN
      -- Whoever bore it gets exactly that back.
      SELECT * INTO c FROM public.wallet_corrections WHERE dispute_id = v_dispute AND actor_id IS NOT NULL LIMIT 1;
      INSERT INTO public.wallet_corrections (id, community_id, amount, reason, evidence, dispute_id)
      VALUES (v_group, c.community_id, -c.amount, 'Razorpay returned the money of dispute ' || v_dispute, 'dispute ' || v_dispute, v_dispute);
      PERFORM public.post_correction(v_group, c.community_id, -c.amount, -r.deducted_amount, r.payment_id, 'dispute ' || v_dispute || ' won: assignment undone', NULL);
    END IF;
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
    VALUES ('critical', 'payment', CASE WHEN v_did = 'deducted' THEN 'Chargeback lost: decide who bears it' ELSE 'Customer disputed a payment' END,
      jsonb_build_object('dedupe_key', 'chargeback:' || v_dispute, 'dispute_id', v_dispute, 'razorpay_payment_id', p_razorpay_payment_id,
        'community_id', v_community, 'amount', COALESCE(v_taken, p_amount), 'status', p_status,
        'message', CASE WHEN v_did = 'deducted' THEN 'Razorpay took this money. It is held in clearing, not charged to the organizer, until you assign it under Financials.'
          ELSE 'Answer the dispute in the Razorpay Dashboard before its deadline. No money has moved yet.' END), 'open');
  END IF;
  RETURN jsonb_build_object('ok', true, 'recorded', v_new, 'deducted', v_did = 'deducted', 'reversed', v_did = 'reversed', 'dispute_id', v_dispute);
END $$;

REVOKE ALL ON FUNCTION public.post_correction(uuid, uuid, bigint, bigint, uuid, text, uuid), public.admin_record_correction(uuid, uuid, bigint, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_record_correction(uuid, uuid, bigint, text, text, text) TO authenticated;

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
      AND CASE WHEN pc.journal_group_id IS NULL
               THEN COALESCE(pc.status,'') NOT IN ('won','closed','reversed')  -- still being decided
               ELSE pc.reversal_group_id IS NULL AND pc.allocated_at IS NULL END  -- lost, and nobody bears it yet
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

CREATE OR REPLACE FUNCTION public.run_financial_reconciliation_base(p_community_id uuid DEFAULT NULL::uuid, p_batch_limit bigint DEFAULT 1000)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_is_authorized BOOLEAN;
  v_timestamp TIMESTAMPTZ := clock_timestamp();
  v_total_communities bigint := 0;
  v_clean_communities bigint := 0;
  v_discrepant_communities bigint := 0;
  v_total_payments bigint := 0;
  v_total_refunds bigint := 0;
  v_total_payouts bigint := 0;

  -- Global aggregates
  v_gross_revenue_paise BIGINT := 0;
  v_platform_fee_paise BIGINT := 0;
  v_organizer_share_paise BIGINT := 0;
  v_customer_refunds_paise BIGINT := 0;
  v_organizer_refund_debits_paise BIGINT := 0;
  v_confirmed_payouts_paise BIGINT := 0;
  v_pending_payouts_paise BIGINT := 0;
  v_disputed_payouts_paise BIGINT := 0;
  v_total_stored_wallet_paise BIGINT := 0;
  v_total_uncommitted_payable_paise BIGINT := 0;

  v_community_recon JSONB := '[]'::JSONB;
  v_payment_discrepancies JSONB := '[]'::JSONB;
  v_refund_discrepancies JSONB := '[]'::JSONB;
  v_settlement_discrepancies JSONB := '[]'::JSONB;
BEGIN
  -- Strict privilege check: Platform admin or service_role
  v_is_authorized := (
    public.is_admin_user() IS TRUE
    OR COALESCE(auth.role(), '') = 'service_role'
  );

  IF v_is_authorized IS NOT TRUE THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can run financial reconciliation.';
  END IF;

  -- --------------------------------------------------------------------------
  -- 1. THREE-WAY WALLET RECONCILIATION PER COMMUNITY
  -- --------------------------------------------------------------------------
  WITH target_communities AS (
    SELECT c.id, c.name, COALESCE(c.wallet_balance, 0) AS stored_wallet
    FROM public.communities c
    WHERE (p_community_id IS NULL OR c.id = p_community_id)
    ORDER BY c.name ASC
    LIMIT p_batch_limit
  ),
  community_availability AS (
    SELECT tc.id AS comm_id,
           public.compute_community_payout_availability(tc.id, NULL) AS avail
    FROM target_communities tc
  ),
  community_journal AS (
    SELECT j.community_id AS comm_id, SUM(j.amount)::BIGINT AS journal_balance
    FROM public.financial_journal j
    WHERE j.account_kind = 'organizer_wallet'
      AND (p_community_id IS NULL OR j.community_id = p_community_id)
    GROUP BY j.community_id
  ),
  community_primary_sales AS (
    SELECT
      s.community_id AS comm_id,
      COALESCE(SUM(s.ticket_amount), 0)::BIGINT AS organizer_sales_earned,
      COALESCE(SUM(s.gross_amount), 0)::BIGINT AS gross_sales,
      COALESCE(SUM(s.platform_fee), 0)::BIGINT AS platform_fees_collected,
      COUNT(s.id) AS payment_count
    FROM public.payment_sales s
    WHERE (p_community_id IS NULL OR s.community_id = p_community_id)
    GROUP BY s.community_id
  ),
  deduped_prh AS (
    SELECT DISTINCT ON (COALESCE(prh.razorpay_refund_id, prh.id::TEXT))
      prh.*
    FROM public.payment_refund_history prh
    ORDER BY COALESCE(prh.razorpay_refund_id, prh.id::TEXT), prh.created_at DESC
  ),
  ranked_refunds AS (
    SELECT d.*,
      CASE
        WHEN d.sale_id IS NULL THEN 1
        ELSE ROW_NUMBER() OVER (
          PARTITION BY d.sale_id
          ORDER BY
            CASE COALESCE(d.refund_status, 'processed')
              WHEN 'processed' THEN 0
              WHEN 'pending' THEN 1
              WHEN 'queued' THEN 1
              WHEN 'requested' THEN 1
              WHEN 'failed' THEN 2
              ELSE 3
            END,
            d.created_at DESC,
            d.id DESC
        )
      END AS sale_rank
    FROM deduped_prh d
  ),
  effective_prh AS (
    SELECT * FROM ranked_refunds WHERE sale_id IS NULL OR sale_rank = 1
  ),
  calculated_refund_debits AS (
    SELECT
      d.id,
      d.payment_id,
      COALESCE(d.community_id, e.community_id) AS comm_id,
      COALESCE(d.refund_amount, d.amount) AS customer_refund_amount,
      -- What the wallet really paid back: the settled debit. Refunds from before
      -- debits had their own rows fall back to the amount on the refund.
      COALESCE(
        (SELECT SUM(cb.amount) FROM public.refund_clawbacks cb WHERE cb.refund_id = d.id AND cb.state = 'done'),
        CASE WHEN EXISTS (SELECT 1 FROM public.refund_clawbacks cb WHERE cb.refund_id = d.id) THEN 0
          ELSE GREATEST(0, LEAST(COALESCE(s.ticket_amount, 0),
            COALESCE(NULLIF(d.organizer_clawed, 0), LEAST(COALESCE(d.refund_amount, d.amount, 0), COALESCE(s.ticket_amount, 0))))) END
      )::BIGINT AS organizer_refund_debit
    FROM effective_prh d
    JOIN public.events e ON e.id = d.event_id
    LEFT JOIN public.payment_sales s ON s.id = d.sale_id
    WHERE COALESCE(d.refund_status, 'processed') = 'processed'
      AND (p_community_id IS NULL OR e.community_id = p_community_id)
  ),
  community_refund_totals AS (
    SELECT
      crd.comm_id,
      COALESCE(SUM(crd.customer_refund_amount), 0)::BIGINT AS total_customer_refunds,
      COALESCE(SUM(crd.organizer_refund_debit), 0)::BIGINT AS total_organizer_refund_debits,
      COUNT(crd.id) AS refund_count
    FROM calculated_refund_debits crd
    GROUP BY crd.comm_id
  ),
  community_payout_totals AS (
    SELECT
      pi.community_id AS comm_id,
      COALESCE(SUM(CASE WHEN pi.status = 'success' THEN pi.amount ELSE 0 END), 0)::BIGINT AS confirmed_payouts,
      COALESCE(SUM(CASE WHEN pi.status = 'pending_confirmation' THEN pi.amount ELSE 0 END), 0)::BIGINT AS pending_payouts,
      COALESCE(SUM(CASE WHEN pi.status = 'disputed' THEN pi.amount ELSE 0 END), 0)::BIGINT AS disputed_payouts,
      COUNT(pi.id) AS payout_count
    FROM public.payout_items pi
    WHERE (p_community_id IS NULL OR pi.community_id = p_community_id)
    GROUP BY pi.community_id
  ),
  community_reconciled AS (
    SELECT
      tc.id AS community_id,
      tc.name AS community_name,
      tc.stored_wallet::BIGINT AS stored_wallet_balance,
      COALESCE(cj.journal_balance, 0)::BIGINT AS audit_ledger_balance,
      (COALESCE(cps.organizer_sales_earned, 0) - COALESCE(crt.total_organizer_refund_debits, 0) - COALESCE(cpt.confirmed_payouts, 0)
        + COALESCE((SELECT SUM(wc.amount) FROM public.wallet_corrections wc WHERE wc.community_id = tc.id), 0))::BIGINT AS primary_transaction_balance,
      COALESCE(cpt.pending_payouts, 0)::BIGINT AS in_flight_pending_payouts,
      COALESCE(cpt.disputed_payouts, 0)::BIGINT AS disputed_payouts,
      COALESCE((ca.avail->>'pending_clawback_liability')::BIGINT, 0)::BIGINT AS pending_clawback_liability,
      COALESCE((ca.avail->>'uncommitted_balance')::BIGINT, 0)::BIGINT AS uncommitted_wallet_balance,
      COALESCE(cps.gross_sales, 0)::BIGINT AS gross_sales,
      COALESCE(cps.platform_fees_collected, 0)::BIGINT AS platform_fees,
      COALESCE(cps.organizer_sales_earned, 0)::BIGINT AS organizer_sales_earned,
      COALESCE(crt.total_customer_refunds, 0)::BIGINT AS customer_refunds,
      COALESCE(crt.total_organizer_refund_debits, 0)::BIGINT AS organizer_refund_debits,
      COALESCE(cpt.confirmed_payouts, 0)::BIGINT AS confirmed_payouts,
      COALESCE(cps.payment_count, 0) AS payment_count,
      COALESCE(crt.refund_count, 0) AS refund_count,
      COALESCE(cpt.payout_count, 0) AS payout_count
    FROM target_communities tc
    LEFT JOIN community_availability ca ON ca.comm_id = tc.id
    LEFT JOIN community_journal cj ON cj.comm_id = tc.id
    LEFT JOIN community_primary_sales cps ON cps.comm_id = tc.id
    LEFT JOIN community_refund_totals crt ON crt.comm_id = tc.id
    LEFT JOIN community_payout_totals cpt ON cpt.comm_id = tc.id
  ),
  evaluated_communities AS (
    SELECT
      cr.*,
      (cr.stored_wallet_balance - cr.audit_ledger_balance)::BIGINT AS stored_vs_ledger_diff,
      (cr.stored_wallet_balance - cr.primary_transaction_balance)::BIGINT AS stored_vs_primary_diff,
      (cr.audit_ledger_balance - cr.primary_transaction_balance)::BIGINT AS ledger_vs_primary_diff,
      CASE
        WHEN cr.stored_wallet_balance = cr.primary_transaction_balance
         AND cr.stored_wallet_balance = cr.audit_ledger_balance
         AND (cr.in_flight_pending_payouts + cr.disputed_payouts) <= cr.stored_wallet_balance
         AND cr.disputed_payouts = 0
        THEN 'CLEAN'
        ELSE 'DISCREPANCY'
      END AS status,
      ARRAY_REMOVE(ARRAY[
        CASE WHEN cr.stored_wallet_balance != cr.primary_transaction_balance THEN 'STORED_VS_PRIMARY_MISMATCH' END,
        CASE WHEN cr.stored_wallet_balance = cr.primary_transaction_balance AND cr.audit_ledger_balance != cr.stored_wallet_balance THEN 'STORED_VS_LEDGER_MISMATCH' END,
        CASE WHEN (cr.in_flight_pending_payouts + cr.disputed_payouts) > cr.stored_wallet_balance THEN 'LOCKED_PAYOUTS_EXCEED_WALLET' END,
        CASE WHEN cr.disputed_payouts > 0 THEN 'HAS_DISPUTED_PAYOUTS' END
      ], NULL) AS discrepancy_types
    FROM community_reconciled cr
  )
  SELECT
    COALESCE(jsonb_agg(
      jsonb_build_object(
        'community_id', ec.community_id,
        'community_name', ec.community_name,
        'stored_wallet_balance', ec.stored_wallet_balance,
        'audit_ledger_balance', ec.audit_ledger_balance,
        'primary_transaction_balance', ec.primary_transaction_balance,
        'in_flight_pending_payouts', ec.in_flight_pending_payouts,
        'disputed_payouts', ec.disputed_payouts,
        'pending_clawback_liability', ec.pending_clawback_liability,
        'uncommitted_wallet_balance', ec.uncommitted_wallet_balance,
        'status', ec.status,
        'stored_vs_ledger_diff', ec.stored_vs_ledger_diff,
        'stored_vs_primary_diff', ec.stored_vs_primary_diff,
        'ledger_vs_primary_diff', ec.ledger_vs_primary_diff,
        'discrepancy_types', ec.discrepancy_types,
        'metrics', jsonb_build_object(
          'gross_sales', ec.gross_sales,
          'platform_fees', ec.platform_fees,
          'organizer_sales_earned', ec.organizer_sales_earned,
          'customer_refunds', ec.customer_refunds,
          'organizer_refund_debits', ec.organizer_refund_debits,
          'confirmed_payouts', ec.confirmed_payouts,
          'payment_count', ec.payment_count,
          'refund_count', ec.refund_count,
          'payout_count', ec.payout_count
        )
      )
      ORDER BY
        CASE WHEN ec.status = 'DISCREPANCY' THEN 0 ELSE 1 END,
        ec.community_name ASC
    ), '[]'::JSONB),
    COUNT(*),
    COUNT(*) FILTER (WHERE ec.status = 'CLEAN'),
    COUNT(*) FILTER (WHERE ec.status = 'DISCREPANCY'),
    COALESCE(SUM(ec.gross_sales), 0),
    COALESCE(SUM(ec.platform_fees), 0),
    COALESCE(SUM(ec.organizer_sales_earned), 0),
    COALESCE(SUM(ec.customer_refunds), 0),
    COALESCE(SUM(ec.organizer_refund_debits), 0),
    COALESCE(SUM(ec.confirmed_payouts), 0),
    COALESCE(SUM(ec.in_flight_pending_payouts), 0),
    COALESCE(SUM(ec.disputed_payouts), 0),
    COALESCE(SUM(ec.stored_wallet_balance), 0),
    COALESCE(SUM(ec.uncommitted_wallet_balance), 0),
    COALESCE(SUM(ec.payment_count), 0),
    COALESCE(SUM(ec.refund_count), 0),
    COALESCE(SUM(ec.payout_count), 0)
  INTO
    v_community_recon,
    v_total_communities,
    v_clean_communities,
    v_discrepant_communities,
    v_gross_revenue_paise,
    v_platform_fee_paise,
    v_organizer_share_paise,
    v_customer_refunds_paise,
    v_organizer_refund_debits_paise,
    v_confirmed_payouts_paise,
    v_pending_payouts_paise,
    v_disputed_payouts_paise,
    v_total_stored_wallet_paise,
    v_total_uncommitted_payable_paise,
    v_total_payments,
    v_total_refunds,
    v_total_payouts
  FROM evaluated_communities ec;

  -- --------------------------------------------------------------------------
  -- 2. PAYMENT DISCREPANCY AUDIT
  -- --------------------------------------------------------------------------
  WITH flagged_payments AS (
    -- 2.1 Orphan Payments (no registration)
    SELECT
      p.id AS payment_id,
      p.razorpay_payment_id,
      p.amount,
      p.status,
      'ORPHAN_PAYMENT' AS discrepancy_type,
      'Payment record exists without a corresponding registration' AS discrepancy_details,
      NULL::UUID AS community_id,
      p.created_at
    FROM public.payments p
    WHERE p.registration_id IS NULL
       OR NOT EXISTS (SELECT 1 FROM public.registrations r WHERE r.id = p.registration_id)

    UNION ALL

    -- 2.2 Payment Without Confirmed Registration
    SELECT
      p.id AS payment_id,
      p.razorpay_payment_id,
      p.amount,
      p.status,
      'PAYMENT_WITHOUT_CONFIRMED_REGISTRATION' AS discrepancy_type,
      ('Payment marked success but registration status is ' || COALESCE(r.status, 'missing')) AS discrepancy_details,
      e.community_id,
      p.created_at
    FROM public.payments p
    JOIN public.registrations r ON r.id = p.registration_id
    JOIN public.events e ON e.id = r.event_id
    WHERE p.status = 'success'
      AND r.status NOT IN ('confirmed', 'attended', 'cancelled')
      AND (p_community_id IS NULL OR e.community_id = p_community_id)

    UNION ALL

    -- 2.3 Duplicate Payment IDs
    SELECT
      p.id AS payment_id,
      p.razorpay_payment_id,
      p.amount,
      p.status,
      'DUPLICATE_PAYMENT_ID' AS discrepancy_type,
      ('Duplicate razorpay_payment_id reused across multiple payment rows: ' || p.razorpay_payment_id) AS discrepancy_details,
      e.community_id,
      p.created_at
    FROM public.payments p
    LEFT JOIN public.registrations r ON r.id = p.registration_id
    LEFT JOIN public.events e ON e.id = r.event_id
    WHERE p.razorpay_payment_id IS NOT NULL
      AND (p_community_id IS NULL OR e.community_id = p_community_id)
      AND EXISTS (
        SELECT 1 FROM public.payments p2
        WHERE p2.razorpay_payment_id = p.razorpay_payment_id
          AND p2.id <> p.id
      )

    UNION ALL

    -- 2.4 Currency Amount / Fee Split Mismatch
    SELECT
      p.id AS payment_id,
      p.razorpay_payment_id,
      p.amount,
      p.status,
      'SPLIT_AMOUNT_MISMATCH' AS discrepancy_type,
      ('Total amount ' || p.amount || ' != organizer_share ' || COALESCE(p.organizer_share, 0) || ' + platform_fee ' || COALESCE(p.platform_fee, 0)) AS discrepancy_details,
      e.community_id,
      p.created_at
    FROM public.payments p
    JOIN public.registrations r ON r.id = p.registration_id
    JOIN public.events e ON e.id = r.event_id
    WHERE (p.organizer_share IS NOT NULL OR p.platform_fee IS NOT NULL)
      AND p.amount <> (COALESCE(p.organizer_share, 0) + COALESCE(p.platform_fee, 0))
      AND (p_community_id IS NULL OR e.community_id = p_community_id)

    UNION ALL

    -- 2.5 Stuck Pending Payments (> 24 hours)
    SELECT
      p.id AS payment_id,
      p.razorpay_payment_id,
      p.amount,
      p.status,
      'STUCK_PENDING_PAYMENT' AS discrepancy_type,
      ('Payment pending for > 24 hours without capture or cleanup (created ' || to_char(p.created_at, 'YYYY-MM-DD HH24:MI:SS') || ')') AS discrepancy_details,
      e.community_id,
      p.created_at
    FROM public.payments p
    LEFT JOIN public.registrations r ON r.id = p.registration_id
    LEFT JOIN public.events e ON e.id = r.event_id
    WHERE p.status = 'pending'
      AND p.created_at < (clock_timestamp() - INTERVAL '24 hours')
      AND (p_community_id IS NULL OR e.community_id = p_community_id)

    UNION ALL

    -- 2.6 Legacy Unpartitioned Payment Splits
    SELECT
      p.id AS payment_id,
      p.razorpay_payment_id,
      p.amount,
      p.status,
      'LEGACY_UNPARTITIONED_SPLIT' AS discrepancy_type,
      'Payment confirmed without persisted checkout-time split columns (platform_fee or organizer_share NULL)' AS discrepancy_details,
      e.community_id,
      p.created_at
    FROM public.payments p
    JOIN public.registrations r ON r.id = p.registration_id
    JOIN public.events e ON e.id = r.event_id
    WHERE p.status = 'success'
      AND (p.platform_fee IS NULL OR p.organizer_share IS NULL)
      AND (p_community_id IS NULL OR e.community_id = p_community_id)
  )
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'payment_id', fp.payment_id,
      'razorpay_payment_id', fp.razorpay_payment_id,
      'amount', fp.amount,
      'status', fp.status,
      'discrepancy_type', fp.discrepancy_type,
      'discrepancy_details', fp.discrepancy_details,
      'community_id', fp.community_id,
      'created_at', fp.created_at
    )
    ORDER BY fp.created_at DESC
  ), '[]'::JSONB)
  INTO v_payment_discrepancies
  FROM flagged_payments fp;

  -- --------------------------------------------------------------------------
  -- 3. REFUND DISCREPANCY AUDIT
  -- --------------------------------------------------------------------------
  WITH flagged_refunds AS (
    -- 3.1 Orphan Refund History
    SELECT
      prh.id AS refund_history_id,
      prh.payment_id,
      prh.razorpay_refund_id,
      prh.amount,
      'ORPHAN_REFUND' AS discrepancy_type,
      'Refund history record without corresponding payment row' AS discrepancy_details,
      prh.created_at
    FROM public.payment_refund_history prh
    WHERE prh.payment_id IS NULL
       OR NOT EXISTS (SELECT 1 FROM public.payments p WHERE p.id = prh.payment_id)

    UNION ALL

    -- 3.2 Cumulative Refund Exceeding Capture Amount (per sale/capture, not
    -- mutable payments.amount which reflects only the latest capture).
    SELECT * FROM (
      WITH refund_capture_totals AS (
        SELECT
          prh.id AS refund_history_id,
          prh.payment_id,
          prh.razorpay_refund_id,
          prh.amount,
          prh.created_at,
          COALESCE(ps.gross_amount, po.amount, p.amount, 0)::BIGINT AS source_amount,
          COALESCE(prh.community_id, e.community_id) AS community_id,
          ROW_NUMBER() OVER (
            PARTITION BY COALESCE(prh.sale_id::text, prh.payment_order_id::text, prh.payment_id::text)
            ORDER BY prh.created_at DESC, prh.id DESC
          ) AS rn,
          SUM(COALESCE(prh.refund_amount, prh.amount, 0)) OVER (
            PARTITION BY COALESCE(prh.sale_id::text, prh.payment_order_id::text, prh.payment_id::text)
          )::BIGINT AS capture_refund_total
        FROM public.payment_refund_history prh
        LEFT JOIN public.payment_sales ps ON ps.id = prh.sale_id
        LEFT JOIN public.payment_orders po ON po.id = prh.payment_order_id
        LEFT JOIN public.payments p ON p.id = prh.payment_id
        LEFT JOIN public.events e ON e.id = prh.event_id
      )
      SELECT
        refund_history_id, payment_id, razorpay_refund_id, amount,
        'REFUND_EXCEEDING_CAPTURE' AS discrepancy_type,
        ('Cumulative refund total ' || capture_refund_total || ' exceeds capture source amount ' || source_amount) AS discrepancy_details,
        created_at
      FROM refund_capture_totals
      WHERE rn = 1 AND source_amount > 0 AND capture_refund_total > source_amount
        AND (p_community_id IS NULL OR community_id = p_community_id)
    ) cumulative_refunds

    UNION ALL

    -- 3.3 Duplicate Refund Reference ID
    SELECT
      prh.id AS refund_history_id,
      prh.payment_id,
      prh.razorpay_refund_id,
      prh.amount,
      'DUPLICATE_REFUND_ID' AS discrepancy_type,
      ('Duplicate razorpay_refund_id reused: ' || prh.razorpay_refund_id) AS discrepancy_details,
      prh.created_at
    FROM public.payment_refund_history prh
    LEFT JOIN public.events e ON e.id = prh.event_id
    WHERE prh.razorpay_refund_id IS NOT NULL
      AND (p_community_id IS NULL OR e.community_id = p_community_id)
      AND EXISTS (
        SELECT 1 FROM public.payment_refund_history prh2
        WHERE prh2.razorpay_refund_id = prh.razorpay_refund_id
          AND prh2.id <> prh.id
      )

    UNION ALL

    -- 3.4 Stuck Pending / Failed Cancellation Queue Tasks
    SELECT
      rtq.id AS refund_history_id,
      rtq.payment_id,
      rtq.razorpay_refund_id,
      rtq.amount,
      ('CANCELLATION_QUEUE_' || UPPER(rtq.status)) AS discrepancy_type,
      ('Queue task stuck or exhausted retries: attempt ' || rtq.attempt_count || '/' || rtq.max_attempts || ' — ' || COALESCE(rtq.error_message, 'no error logged')) AS discrepancy_details,
      rtq.created_at
    FROM public.refund_task_queue rtq
    LEFT JOIN public.events e ON e.id = rtq.event_id
    WHERE (
        rtq.status IN ('failed', 'uncertain', 'manual_review')
        OR (rtq.status = 'pending' AND rtq.created_at < (clock_timestamp() - INTERVAL '24 hours'))
        OR rtq.attempt_count >= rtq.max_attempts
      )
      AND (p_community_id IS NULL OR e.community_id = p_community_id)

    UNION ALL

    -- 3.5 Clawback settled while the linked customer refund is not processed
    SELECT
      cb.refund_id AS refund_history_id,
      cb.payment_id,
      h.razorpay_refund_id,
      cb.amount,
      'CLAWBACK_WITHOUT_PROCESSED_REFUND' AS discrepancy_type,
      ('Organizer clawback of ' || cb.amount || ' marked done while linked refund status is ' || COALESCE(h.refund_status, 'missing')) AS discrepancy_details,
      cb.created_at
    FROM public.refund_clawbacks cb
    JOIN public.payment_refund_history h ON h.id = cb.refund_id
    LEFT JOIN public.events e ON e.id = h.event_id
    WHERE cb.state = 'done'
      AND COALESCE(h.refund_status, '') <> 'processed'
      AND (p_community_id IS NULL OR e.community_id = p_community_id)
  )
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'refund_history_id', fr.refund_history_id,
      'payment_id', fr.payment_id,
      'razorpay_refund_id', fr.razorpay_refund_id,
      'amount', fr.amount,
      'discrepancy_type', fr.discrepancy_type,
      'discrepancy_details', fr.discrepancy_details,
      'created_at', fr.created_at
    )
    ORDER BY fr.created_at DESC
  ), '[]'::JSONB)
  INTO v_refund_discrepancies
  FROM flagged_refunds fr;

  -- --------------------------------------------------------------------------
  -- 4. SETTLEMENT DISCREPANCY AUDIT
  -- --------------------------------------------------------------------------
  WITH flagged_settlements AS (
    -- 4.1 Pending Payouts Exceeding Current Wallet Balance
    SELECT
      pi.id AS settlement_id,
      pi.community_id,
      pi.event_id,
      pi.amount,
      pi.status,
      pi.utr,
      'PENDING_EXCEEDS_WALLET' AS discrepancy_type,
      ('In-flight pending payout ' || pi.amount || ' exceeds current community wallet ' || c.wallet_balance) AS discrepancy_details,
      pi.created_at
    FROM public.payout_items pi
    JOIN public.communities c ON c.id = pi.community_id
    WHERE pi.status = 'pending_confirmation'
      AND pi.amount > c.wallet_balance
      AND (p_community_id IS NULL OR pi.community_id = p_community_id)

    UNION ALL

    -- 4.2 Disputed Manual Payouts
    SELECT
      pi.id AS settlement_id,
      pi.community_id,
      pi.event_id,
      pi.amount,
      pi.status,
      pi.utr,
      'DISPUTED_PAYOUT' AS discrepancy_type,
      ('Payout disputed by organizer: ' || COALESCE(pi.dispute_reason, 'No reason specified')) AS discrepancy_details,
      pi.created_at
    FROM public.payout_items pi
    WHERE pi.status = 'disputed'
      AND (p_community_id IS NULL OR pi.community_id = p_community_id)

    UNION ALL

    -- 4.3 Duplicate Normalized UTRs (global safety check; index prevents new ones)
    SELECT
      pi1.id AS settlement_id,
      pi1.community_id,
      pi1.event_id,
      pi1.amount,
      pi1.status,
      pi1.utr,
      'DUPLICATE_ACTIVE_UTR' AS discrepancy_type,
      ('UTR ' || pi1.utr || ' is recorded across multiple payout items') AS discrepancy_details,
      pi1.created_at
    FROM public.payout_items pi1
    JOIN public.payout_items pi2
      ON UPPER(BTRIM(COALESCE(pi2.utr, ''))) = UPPER(BTRIM(COALESCE(pi1.utr, '')))
      AND pi2.id <> pi1.id
    WHERE pi1.utr IS NOT NULL
      AND BTRIM(pi1.utr) <> ''
      AND (p_community_id IS NULL OR pi1.community_id = p_community_id)
  )
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'settlement_id', fs.settlement_id,
      'community_id', fs.community_id,
      'event_id', fs.event_id,
      'amount', fs.amount,
      'status', fs.status,
      'utr', fs.utr,
      'discrepancy_type', fs.discrepancy_type,
      'discrepancy_details', fs.discrepancy_details,
      'created_at', fs.created_at
    )
    ORDER BY fs.created_at DESC
  ), '[]'::JSONB)
  INTO v_settlement_discrepancies
  FROM flagged_settlements fs;

  -- --------------------------------------------------------------------------
  -- 5. ASSEMBLE FINAL AUDIT REPORT
  -- --------------------------------------------------------------------------
  RETURN jsonb_build_object(
    'reconciliation_timestamp', v_timestamp,
    'summary', jsonb_build_object(
      'total_communities_audited', v_total_communities,
      'clean_communities_count', v_clean_communities,
      'discrepant_communities_count', v_discrepant_communities,
      'total_payments_audited', v_total_payments,
      'total_refunds_audited', v_total_refunds,
      'total_payouts_audited', v_total_payouts,
      'total_discrepancies_found', (
        v_discrepant_communities +
        jsonb_array_length(v_payment_discrepancies) +
        jsonb_array_length(v_refund_discrepancies) +
        jsonb_array_length(v_settlement_discrepancies)
      )
    ),
    'settlement_overview', jsonb_build_object(
      'gross_revenue_paise', v_gross_revenue_paise,
      'platform_fee_paise', v_platform_fee_paise,
      'organizer_share_paise', v_organizer_share_paise,
      'customer_refunds_paise', v_customer_refunds_paise,
      'organizer_refund_debits_paise', v_organizer_refund_debits_paise,
      'confirmed_payouts_paise', v_confirmed_payouts_paise,
      'pending_payouts_paise', v_pending_payouts_paise,
      'disputed_payouts_paise', v_disputed_payouts_paise,
      'total_stored_wallet_paise', v_total_stored_wallet_paise,
      'total_uncommitted_payable_paise', v_total_uncommitted_payable_paise
    ),
    'three_way_wallet_reconciliation', v_community_recon,
    'payment_discrepancies', v_payment_discrepancies,
    'refund_discrepancies', v_refund_discrepancies,
    'settlement_discrepancies', v_settlement_discrepancies,
    'sale_reconciliation', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'sale_id', s.id,
        'payment_id', s.payment_id,
        'razorpay_payment_id', s.razorpay_payment_id,
        'event_id', s.event_id,
        'community_id', s.community_id,
        'gross_amount', s.gross_amount,
        'ticket_amount', s.ticket_amount,
        'captured_at', s.captured_at,
        'total_refunded', COALESCE(rt.total_refunded, 0),
        'refund_count', COALESCE(rt.refund_count, 0)
      ) ORDER BY s.captured_at DESC)
      FROM public.payment_sales s
      LEFT JOIN (
        SELECT prh.sale_id,
               COALESCE(SUM(COALESCE(prh.refund_amount, prh.amount, 0)), 0)::BIGINT AS total_refunded,
               COUNT(*)::bigint AS refund_count
        FROM public.payment_refund_history prh
        WHERE prh.sale_id IS NOT NULL
        GROUP BY prh.sale_id
      ) rt ON rt.sale_id = s.id
      WHERE (p_community_id IS NULL OR s.community_id = p_community_id)
    ), '[]'::JSONB)
  );
END;
$function$;
