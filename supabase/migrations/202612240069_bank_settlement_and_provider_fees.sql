-- WAL rule 7: a payout waits until Razorpay has settled the event's payments to the bank.
-- LED rules 8 and 12: what Razorpay charges is a platform expense in the journal and
-- never touches an organizer's wallet. Both come from Razorpay's settlement report.
SET lock_timeout = '10s';

CREATE TABLE public.provider_settlements (
  razorpay_payment_id text PRIMARY KEY,
  settlement_id text NOT NULL,
  settled_at timestamptz NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0),
  fee bigint NOT NULL CHECK (fee >= 0),
  tax bigint NOT NULL DEFAULT 0 CHECK (tax >= 0),
  recorded_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.provider_settlements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.provider_settlements FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.provider_settlements TO service_role;
CREATE TRIGGER trg_provider_settlements_immutable BEFORE DELETE OR UPDATE ON public.provider_settlements
  FOR EACH ROW EXECUTE FUNCTION public.block_financial_mutation();
CREATE TRIGGER trg_provider_settlements_no_truncate BEFORE TRUNCATE ON public.provider_settlements
  FOR EACH STATEMENT EXECUTE FUNCTION public.block_ledger_truncate();

CREATE FUNCTION public.sale_awaits_settlement(s public.payment_sales) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT s.razorpay_payment_id IS NOT NULL AND s.gross_amount > 0
    AND NOT EXISTS (SELECT 1 FROM public.provider_settlements p WHERE p.razorpay_payment_id = s.razorpay_payment_id)
    AND NOT EXISTS (SELECT 1 FROM public.payment_refund_history h WHERE h.sale_id = s.id AND h.refund_status = 'processed') $$;

-- One settlement report, applied once however often it is read.
CREATE FUNCTION public.record_provider_settlements(p_items jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE i jsonb; v_id text; v_pay text; v_fee bigint; v_new boolean; v_local uuid; v_settled int := 0; v_fees bigint := 0; r jsonb;
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('record_provider_settlements'));
  FOR i IN SELECT * FROM jsonb_array_elements(COALESCE(p_items, '[]'::jsonb)) LOOP
    v_id := i->>'entity_id'; v_fee := COALESCE((i->>'fee')::bigint, 0);
    CONTINUE WHEN (i->>'settled')::boolean IS NOT TRUE OR i->>'type' NOT IN ('payment', 'refund') OR v_id IS NULL;
    v_pay := CASE WHEN i->>'type' = 'payment' THEN v_id ELSE i->>'payment_id' END;
    -- Only money this platform knows: the Razorpay account may hold other payments.
    SELECT payment_id INTO v_local FROM (
      SELECT s.payment_id FROM public.payment_sales s WHERE s.razorpay_payment_id = v_pay
      UNION ALL SELECT o.payment_id FROM public.payment_orders o WHERE o.razorpay_payment_id = v_pay
      UNION ALL SELECT h.payment_id FROM public.payment_refund_history h WHERE h.razorpay_payment_id = v_pay) k LIMIT 1;
    CONTINUE WHEN NOT FOUND;
    IF i->>'type' = 'payment' THEN
      INSERT INTO public.provider_settlements (razorpay_payment_id, settlement_id, settled_at, amount, fee, tax)
      VALUES (v_id, i->>'settlement_id', to_timestamp((i->>'settled_at')::bigint), (i->>'amount')::bigint, v_fee, COALESCE((i->>'tax')::bigint, 0))
      ON CONFLICT DO NOTHING;
      GET DIAGNOSTICS v_new = ROW_COUNT;
      IF v_new THEN v_settled := v_settled + 1; END IF;
    END IF;
    IF v_fee > 0 AND NOT EXISTS (SELECT 1 FROM public.financial_journal WHERE idempotency_key = 'fee:' || v_id || ':platform') THEN
      r := public.post_journal(gen_random_uuid(), jsonb_build_array(
        jsonb_build_object('entry_type', 'provider_fee', 'account_kind', 'platform', 'amount', -v_fee, 'payment_id', v_local,
          'reason', 'Razorpay charge for ' || v_id, 'source', 'live', 'idempotency_key', 'fee:' || v_id || ':platform'),
        jsonb_build_object('entry_type', 'provider_fee', 'account_kind', 'external', 'amount', v_fee, 'payment_id', v_local,
          'reason', 'Razorpay charge for ' || v_id, 'source', 'live', 'idempotency_key', 'fee:' || v_id || ':external')));
      IF r ? 'error' THEN RAISE EXCEPTION 'provider fee for % not recorded: %', v_id, r->>'error'; END IF;
      v_fees := v_fees + v_fee;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'settled', v_settled, 'fees', v_fees);
END $$;

-- What is still on its way: how far back to read, and what is late (over 7 days).
CREATE FUNCTION public.settlements_outstanding() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT jsonb_build_object('count', count(*), 'since', min(s.captured_at),
    'overdue', count(*) FILTER (WHERE s.captured_at < now() - interval '7 days'))
  FROM public.payment_sales s WHERE public.sale_awaits_settlement(s) $$;

REVOKE ALL ON FUNCTION public.sale_awaits_settlement(public.payment_sales), public.record_provider_settlements(jsonb), public.settlements_outstanding() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sale_awaits_settlement(public.payment_sales), public.record_provider_settlements(jsonb), public.settlements_outstanding() TO service_role;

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
      AND COALESCE(pc.status,'') NOT IN ('won','closed','reversed')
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
