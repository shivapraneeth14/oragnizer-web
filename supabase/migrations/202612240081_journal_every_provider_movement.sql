-- Every movement at Razorpay is in the journal exactly once, by its Razorpay id.
--   payment that is no booking   external -X, clearing +X
--   refund                       external +R; clearing until the whole refund is complete
--   more than was owed           external +E, platform -E (never the organizer)
--   refund that came back        the reverse, and the refund is owed again
-- The organizer is debited once, by the refund group, as before. An ordinary sale
-- or refund gets the same entries as before. Existing journal rows do not change.

ALTER TABLE public.financial_journal ADD COLUMN IF NOT EXISTS razorpay_payment_id text;
CREATE INDEX IF NOT EXISTS idx_fj_capture ON public.financial_journal (razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL;
DO $$ DECLARE c text; BEGIN
  SELECT conname INTO STRICT c FROM pg_constraint WHERE conrelid = 'public.financial_journal'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%provider_fee%';
  EXECUTE format('ALTER TABLE public.financial_journal DROP CONSTRAINT %I', c);
END $$;
ALTER TABLE public.financial_journal ADD CONSTRAINT financial_journal_entry_type_check CHECK (entry_type IN (
  'ticket_sale_organizer', 'platform_fee', 'platform_coupon_funding', 'customer_in', 'customer_refund', 'organizer_clawback',
  'payout_settle', 'payout_release', 'chargeback', 'provider_fee', 'correction', 'refund_excess'));

-- What Razorpay reports about each refund, whoever made it.
CREATE TABLE public.provider_refunds (
  razorpay_refund_id text PRIMARY KEY,
  razorpay_payment_id text NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0),
  status text NOT NULL CHECK (status IN ('pending', 'processed', 'failed', 'returned')),
  first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  processed_at timestamptz,
  returned_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX idx_provider_refunds_capture ON public.provider_refunds (razorpay_payment_id);
-- The last comparison of each payment with Razorpay.
CREATE TABLE public.provider_payment_checks (
  razorpay_payment_id text PRIMARY KEY,
  provider_net bigint NOT NULL,
  journal_net bigint NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.provider_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.provider_payment_checks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.provider_refunds, public.provider_payment_checks FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.provider_refunds, public.provider_payment_checks TO service_role;
CREATE TRIGGER trg_provider_refunds_no_delete BEFORE DELETE ON public.provider_refunds FOR EACH ROW EXECUTE FUNCTION public.block_financial_mutation();
CREATE TRIGGER trg_provider_refunds_no_truncate BEFORE TRUNCATE ON public.provider_refunds FOR EACH STATEMENT EXECUTE FUNCTION public.block_ledger_truncate();

-- Where the refund money of one Razorpay payment stands in the journal.
--   captured  money in that is no booking        sent   refunds recorded
--   clearing  + owed to the customer, - sent before the refund was complete
--   excess    borne by Chigzo                    complete  the sale has been reversed
CREATE FUNCTION public.capture_ledger(p_capture text)
RETURNS TABLE (sale_id uuid, payment_id uuid, event_id uuid, community_id uuid, due bigint, complete boolean,
               captured bigint, sent bigint, clearing bigint, excess bigint, net bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  WITH s AS (SELECT * FROM public.payment_sales WHERE razorpay_payment_id = p_capture),
  j AS (SELECT * FROM public.financial_journal WHERE razorpay_payment_id = p_capture
        UNION SELECT * FROM public.financial_journal WHERE sale_id = (SELECT id FROM s)),
  t AS (SELECT
      COALESCE(-sum(amount) FILTER (WHERE account_kind = 'external' AND entry_type = 'customer_in' AND j.sale_id IS NULL), 0)::bigint AS captured,
      COALESCE(sum(amount) FILTER (WHERE account_kind = 'external' AND entry_type = 'customer_refund'), 0)::bigint AS sent,
      COALESCE(sum(amount) FILTER (WHERE account_kind = 'clearing' AND entry_type IN ('customer_in', 'customer_refund')), 0)::bigint AS clearing,
      COALESCE(-sum(amount) FILTER (WHERE account_kind = 'platform' AND entry_type = 'refund_excess'), 0)::bigint AS excess,
      COALESCE(-sum(amount) FILTER (WHERE account_kind = 'external' AND entry_type IN ('customer_in', 'customer_refund')), 0)::bigint AS net,
      COALESCE(bool_or(entry_type = 'organizer_clawback'), false) AS clawed
    FROM j)
  SELECT s.id, s.payment_id, s.event_id, s.community_id, s.customer_ticket_amount::bigint,
    s.id IS NOT NULL AND (t.clawed OR (s.ticket_amount = 0 AND EXISTS (
      SELECT 1 FROM public.payment_refund_history h WHERE h.sale_id = s.id AND h.refund_status IN ('processed')))),
    t.captured, t.sent, t.clearing, t.excess, t.net
  FROM t LEFT JOIN s ON true
$$;

CREATE FUNCTION public.lock_capture(p_capture text) RETURNS void LANGUAGE sql SET search_path TO '' AS
$$ SELECT pg_advisory_xact_lock(hashtextextended('capture:' || p_capture, 0)) $$;

-- The part of one refund already in the journal.
CREATE FUNCTION public.refund_recorded(p_refund_id text) RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT COALESCE(sum(amount), 0)::bigint FROM public.financial_journal
  WHERE refund_id = p_refund_id AND account_kind = 'external' AND entry_type = 'customer_refund'
$$;
CREATE INDEX IF NOT EXISTS idx_fj_refund ON public.financial_journal (refund_id) WHERE refund_id IS NOT NULL;

-- Money that reached the customer for one payment: what Razorpay reported, and older refunds known only from the journal.
CREATE FUNCTION public.capture_refunded_total(p_capture text) RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT (SELECT COALESCE(sum(amount), 0) FROM public.provider_refunds WHERE razorpay_payment_id = p_capture AND status = 'processed')::bigint
    + (SELECT COALESCE(sum(j.amount), 0) FROM public.financial_journal j
       WHERE (j.razorpay_payment_id = p_capture OR j.sale_id = (SELECT id FROM public.payment_sales WHERE razorpay_payment_id = p_capture))
         AND j.account_kind = 'external' AND j.entry_type = 'customer_refund'
         AND NOT EXISTS (SELECT 1 FROM public.provider_refunds r WHERE r.razorpay_refund_id = j.refund_id))::bigint
$$;

-- LED 7: money received that is no booking. It is owed back in full.
CREATE FUNCTION public.record_unbooked_capture(p_capture text, p_amount bigint, p_payment_id uuid, p_event_id uuid,
  p_source text DEFAULT 'live', p_reason text DEFAULT 'payment received without a booking')
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE base jsonb;
BEGIN
  IF p_capture IS NULL OR p_capture LIKE 'zero\_%' OR COALESCE(p_amount, 0) <= 0 THEN RETURN false; END IF;
  PERFORM public.lock_capture(p_capture);
  IF EXISTS (SELECT 1 FROM public.payment_sales WHERE razorpay_payment_id = p_capture)
     OR EXISTS (SELECT 1 FROM public.financial_journal WHERE idempotency_key = 'capture:' || p_capture || ':external') THEN RETURN false; END IF;
  base := jsonb_build_object('entry_type', 'customer_in', 'payment_id', p_payment_id, 'event_id', p_event_id, 'reason', p_reason,
    'source', p_source, 'razorpay_payment_id', p_capture);
  PERFORM public.post_journal(gen_random_uuid(), jsonb_build_array(
    base || jsonb_build_object('account_kind', 'external', 'amount', -p_amount, 'idempotency_key', 'capture:' || p_capture || ':external'),
    base || jsonb_build_object('account_kind', 'clearing', 'amount', p_amount, 'idempotency_key', 'capture:' || p_capture || ':clearing')));
  RETURN true;
END $$;

CREATE FUNCTION public.guard_sale_of_unbooked_capture() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.financial_journal WHERE idempotency_key = 'capture:' || NEW.razorpay_payment_id || ':external') THEN
    RAISE EXCEPTION 'This payment is already recorded as owed back to the customer' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_guard_unbooked_capture BEFORE INSERT ON public.payment_sales FOR EACH ROW EXECUTE FUNCTION public.guard_sale_of_unbooked_capture();

-- Posts one change of the money refunded at Razorpay. The other side follows from
-- what is owed, so the order in which notices arrive does not matter.
CREATE FUNCTION public.post_refund_change(p_capture text, p_refund_id text, p_change bigint, p_event text, p_source text DEFAULT 'live', p_reason text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE l record; v_sent bigint; v_clear bigint; v_excess bigint; base jsonb; legs jsonb;
BEGIN
  IF p_change = 0 THEN RETURN; END IF;
  SELECT * INTO l FROM public.capture_ledger(p_capture);
  v_sent := l.sent + p_change;
  IF l.sale_id IS NOT NULL AND NOT l.complete THEN      -- waits for the rest, or for an admin
    v_excess := LEAST(l.excess, v_sent); v_clear := v_excess - v_sent;
  ELSIF l.sale_id IS NULL AND l.captured = 0 THEN        -- the payment itself is not recorded yet
    v_excess := 0; v_clear := -v_sent;
  ELSE
    v_clear := GREATEST(CASE WHEN l.sale_id IS NULL THEN l.captured ELSE l.due END - v_sent, 0);
    v_excess := GREATEST(v_sent - CASE WHEN l.sale_id IS NULL THEN l.captured ELSE l.due END, 0);
  END IF;
  base := jsonb_build_object('sale_id', l.sale_id, 'payment_id', COALESCE(l.payment_id, (SELECT id FROM public.payments WHERE razorpay_payment_id = p_capture)),
    'event_id', l.event_id, 'refund_id', p_refund_id, 'source', p_source, 'razorpay_payment_id', p_capture,
    'reason', COALESCE(p_reason, CASE WHEN p_change < 0 THEN 'refund returned to Razorpay' ELSE 'refund at Razorpay' END));
  legs := jsonb_build_array(base || jsonb_build_object('entry_type', 'customer_refund', 'account_kind', 'external', 'amount', p_change,
    'idempotency_key', 'refund:' || p_refund_id || ':' || p_event || ':external'));
  IF v_clear <> l.clearing THEN legs := legs || (base || jsonb_build_object('entry_type', 'customer_refund', 'account_kind', 'clearing',
    'amount', v_clear - l.clearing, 'idempotency_key', 'refund:' || p_refund_id || ':' || p_event || ':clearing')); END IF;
  IF v_excess <> l.excess THEN legs := legs || (base || jsonb_build_object('entry_type', 'refund_excess', 'account_kind', 'platform',
    'amount', l.excess - v_excess, 'idempotency_key', 'refund:' || p_refund_id || ':' || p_event || ':platform')); END IF;
  PERFORM public.post_journal(gen_random_uuid(), legs);
END $$;

-- Keeps what Razorpay says about a refund. Late, older notices change nothing.
-- Returns the state that counts; 'returned?' = a completed refund now reads as failed and must be verified first.
CREATE FUNCTION public.note_provider_refund(p_refund_id text, p_capture text, p_amount bigint, p_status text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE r public.provider_refunds%ROWTYPE; v text := CASE p_status WHEN 'processed' THEN 'processed' WHEN 'failed' THEN 'failed' ELSE 'pending' END;
BEGIN
  PERFORM public.lock_capture(p_capture);
  SELECT * INTO r FROM public.provider_refunds WHERE razorpay_refund_id = p_refund_id;
  IF NOT FOUND THEN
    IF v = 'failed' AND public.refund_recorded(p_refund_id) > 0 THEN RETURN 'returned?'; END IF;
    INSERT INTO public.provider_refunds (razorpay_refund_id, razorpay_payment_id, amount, status, processed_at)
    VALUES (p_refund_id, p_capture, p_amount, v, CASE WHEN v = 'processed' THEN clock_timestamp() END);
    RETURN v;
  END IF;
  IF (r.razorpay_payment_id, r.amount) IS DISTINCT FROM (p_capture, p_amount) THEN
    RAISE EXCEPTION 'Refund % was recorded before with another payment or amount', p_refund_id;
  END IF;
  IF r.status = 'processed' AND v = 'failed' THEN RETURN 'returned?'; END IF;
  IF r.status IN ('processed', 'returned') OR r.status = v THEN RETURN r.status; END IF;
  UPDATE public.provider_refunds SET status = v, updated_at = clock_timestamp(),
    processed_at = CASE WHEN v = 'processed' THEN clock_timestamp() END WHERE razorpay_refund_id = p_refund_id;
  RETURN v;
END $$;

-- Posts whatever part of a processed refund the journal does not hold yet.
CREATE FUNCTION public.post_processed_refund(p_refund_id text, p_source text DEFAULT 'live', p_reason text DEFAULT NULL)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE r public.provider_refunds%ROWTYPE; v bigint;
BEGIN
  SELECT * INTO STRICT r FROM public.provider_refunds WHERE razorpay_refund_id = p_refund_id AND status = 'processed';
  PERFORM public.lock_capture(r.razorpay_payment_id);
  v := r.amount - public.refund_recorded(p_refund_id);
  IF v <= 0 THEN RETURN 0; END IF;     -- less than recorded is reported by the comparison with Razorpay
  PERFORM public.post_refund_change(r.razorpay_payment_id, p_refund_id, v, 'processed', p_source, p_reason);
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION public.post_journal(p_group_id uuid, p_entries jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_sum      bigint := 0;
  v_inserted int;
BEGIN
  IF p_entries IS NULL OR jsonb_typeof(p_entries) <> 'array' OR jsonb_array_length(p_entries) = 0 THEN
    RAISE EXCEPTION 'post_journal: p_entries must be a non-empty json array';
  END IF;

  SELECT COALESCE(SUM((x->>'amount')::bigint), 0) INTO v_sum
  FROM jsonb_array_elements(p_entries) x;
  IF v_sum <> 0 THEN
    RAISE EXCEPTION 'post_journal: group % is not zero-sum (sum=%)', p_group_id, v_sum;
  END IF;

  PERFORM set_config('app.journal_writing', 'on', true);

  WITH ins AS (
    INSERT INTO public.financial_journal(
      group_id, entry_type, account_kind, community_id, amount, currency,
      sale_id, payment_id, refund_id, clawback_id, payout_id, event_id, coupon_id,
      reason, idempotency_key, source, actor_id, razorpay_payment_id)
    SELECT
      p_group_id,
      e->>'entry_type',
      (e->>'account_kind')::public.journal_account_kind,
      NULLIF(e->>'community_id','')::uuid,
      (e->>'amount')::bigint,
      COALESCE(NULLIF(e->>'currency',''),'INR'),
      NULLIF(e->>'sale_id','')::uuid,
      NULLIF(e->>'payment_id','')::uuid,
      NULLIF(e->>'refund_id',''),
      NULLIF(e->>'clawback_id','')::uuid,
      NULLIF(e->>'payout_id','')::uuid,
      NULLIF(e->>'event_id','')::uuid,
      NULLIF(e->>'coupon_id','')::uuid,
      NULLIF(e->>'reason',''),
      e->>'idempotency_key',
      NULLIF(e->>'source',''),
      NULLIF(e->>'actor_id','')::uuid,
      NULLIF(e->>'razorpay_payment_id','')
    FROM jsonb_array_elements(p_entries) e
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING community_id, account_kind, amount
  ),
  deltas AS (
    SELECT community_id AS cid, SUM(amount) AS d
    FROM ins
    WHERE account_kind = 'organizer_wallet' AND community_id IS NOT NULL
    GROUP BY community_id
  ),
  upd AS (
    UPDATE public.communities c
    SET wallet_balance = wallet_balance + d.d   -- genuine negative allowed; no clamp
    FROM deltas d
    WHERE c.id = d.cid
    RETURNING c.id
  )
  SELECT (SELECT count(*) FROM ins) INTO v_inserted;

  PERFORM set_config('app.journal_writing', 'off', true);

  -- A repeat is a no-op only when it says exactly what was recorded the first time.
  IF v_inserted <> jsonb_array_length(p_entries) AND (v_inserted <> 0 OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_entries) e
    LEFT JOIN public.financial_journal j ON j.idempotency_key = e->>'idempotency_key'
    WHERE (j.amount, j.entry_type, j.account_kind::text, j.community_id) IS DISTINCT FROM
          ((e->>'amount')::bigint, e->>'entry_type', e->>'account_kind', NULLIF(e->>'community_id','')::uuid))) THEN
    RAISE EXCEPTION 'post_journal: group % repeats a recorded movement with different contents', p_group_id;
  END IF;

  RETURN jsonb_build_object('ok', true, 'group_id', p_group_id, 'legs_inserted', v_inserted);
END $function$;

CREATE OR REPLACE FUNCTION public.confirm_payment_order(p_payment_id uuid, p_razorpay_order_id text DEFAULT NULL::text, p_expected_amount bigint DEFAULT NULL::bigint, p_expected_currency text DEFAULT 'INR'::text, p_razorpay_payment_id text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_reg public.registrations%ROWTYPE;
  v_event public.events%ROWTYPE;
  v_community public.communities%ROWTYPE;
  v_order public.payment_orders%ROWTYPE;
  v_has_order BOOLEAN := FALSE;
  v_redemption public.coupon_redemptions%ROWTYPE;
  v_has_redemption BOOLEAN := FALSE;
  v_coupon public.coupons%ROWTYPE;
  v_capture_id TEXT;
  v_expected_amount bigint;
  v_expected_currency TEXT;
  v_updated bigint;
  v_sale_id UUID;
  v_usage bigint;
  v_user_usage bigint;
  v_other_holds bigint;
  v_late BOOLEAN := FALSE;
  v_refund_reason TEXT;
  v_should_refund BOOLEAN := FALSE;
  v_base bigint;
  v_discount bigint;
  v_customer bigint;
  v_fee_net bigint;
  v_gst bigint;
  v_fee_total bigint;
  v_organizer bigint;
  v_promo bigint;
  v_platform_fee bigint;
  v_coupon_code TEXT;
  v_funding TEXT;
  v_order_id UUID;
BEGIN
  SET LOCAL lock_timeout = '5s';

  SELECT p.registration_id, r.event_id
  INTO v_reg.id, v_event.id
  FROM public.payments p
  JOIN public.registrations r ON r.id = p.registration_id
  WHERE p.id = p_payment_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment or registration not found', 'code', 'payment_not_found');
  END IF;

  -- Fixed lock order: event → registration → payment → order → coupon.
  SELECT * INTO v_event FROM public.events WHERE id = v_event.id FOR NO KEY UPDATE;
  SELECT * INTO v_reg FROM public.registrations WHERE id = v_reg.id FOR NO KEY UPDATE;
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR NO KEY UPDATE;

  IF p_razorpay_order_id IS NOT NULL THEN
    SELECT * INTO v_order FROM public.payment_orders
    WHERE payment_id = p_payment_id AND razorpay_order_id = p_razorpay_order_id
    LIMIT 1 FOR UPDATE;
    v_has_order := FOUND;
  END IF;

  IF NOT v_has_order AND p_razorpay_payment_id IS NOT NULL THEN
    SELECT * INTO v_order FROM public.payment_orders
    WHERE razorpay_payment_id = p_razorpay_payment_id
    LIMIT 1 FOR UPDATE;
    IF FOUND AND v_order.payment_id = p_payment_id THEN
      v_has_order := TRUE;
    END IF;
  END IF;

  IF NOT v_has_order AND v_payment.active_payment_order_id IS NOT NULL THEN
    SELECT * INTO v_order FROM public.payment_orders
    WHERE id = v_payment.active_payment_order_id FOR UPDATE;
    v_has_order := FOUND;
  END IF;

  IF NOT v_has_order AND v_payment.razorpay_order_id IS NOT NULL THEN
    SELECT * INTO v_order FROM public.payment_orders
    WHERE payment_id = p_payment_id AND razorpay_order_id = v_payment.razorpay_order_id
    LIMIT 1 FOR UPDATE;
    v_has_order := FOUND;
  END IF;

  v_capture_id := COALESCE(p_razorpay_payment_id, v_payment.razorpay_payment_id);
  IF v_capture_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Razorpay payment id is required to confirm a booking', 'code', 'missing_capture');
  END IF;

  -- A capture already used by any other confirmed sale is a duplicate capture.
  IF EXISTS (SELECT 1 FROM public.payment_sales WHERE razorpay_payment_id = v_capture_id) THEN
    IF v_payment.status IN ('success', 'refunded') AND v_payment.razorpay_payment_id = v_capture_id THEN
      RETURN jsonb_build_object('action', 'skipped', 'payment_id', p_payment_id, 'reason', CASE WHEN v_payment.status = 'refunded' THEN 'already_refunded' ELSE 'already_confirmed' END);
    END IF;
    RETURN jsonb_build_object(
      'action', 'refund_required', 'reason', 'duplicate_capture',
      'payment_id', p_payment_id, 'payment_order_id', v_order.id
    );
  END IF;

  -- If the booking has already been fulfilled by another capture, this is a
  -- duplicate capture and must receive a full refund without affecting it.
  IF v_payment.status IN ('success', 'refunded') THEN
    IF v_payment.razorpay_payment_id = v_capture_id THEN
      RETURN jsonb_build_object('action', 'skipped', 'payment_id', p_payment_id, 'reason', CASE WHEN v_payment.status = 'refunded' THEN 'already_refunded' ELSE 'already_confirmed' END);
    END IF;
    RETURN jsonb_build_object(
      'action', 'refund_required', 'reason', 'duplicate_capture',
      'payment_id', p_payment_id, 'payment_order_id', v_order.id
    );
  END IF;

  -- PAY-9/21: a closed checkout is not proof that no money will arrive.
  IF v_payment.status <> 'pending' THEN
    IF v_payment.razorpay_payment_id = v_capture_id THEN
      -- Same capture again: its refund obligation is already recorded here.
      RETURN jsonb_build_object(
        'action', 'refund_required', 'reason', COALESCE(v_payment.failure_reason, 'payment_not_pending'),
        'payment_id', p_payment_id, 'payment_order_id', v_order.id
      );
    ELSIF v_payment.razorpay_payment_id IS NOT NULL
       OR v_payment.refund_status IS NOT NULL
       OR v_payment.refund_amount_due IS NOT NULL
       OR v_payment.refund_claim_state <> 'none' THEN
      -- The row already tracks another capture: this one is owed separately.
      RETURN jsonb_build_object(
        'action', 'refund_required', 'reason', 'duplicate_capture',
        'payment_id', p_payment_id, 'payment_order_id', v_order.id
      );
    END IF;
    -- Closed unpaid with no money recorded: fall through. The eligibility
    -- checks below either fulfil this late capture or record a full refund.
    v_late := TRUE;
  END IF;

  v_expected_amount := CASE WHEN v_has_order THEN v_order.amount ELSE v_payment.amount END;
  -- PAY-18: 'zero_' marks a booking with nothing to pay. It may never stand in for money.
  IF (v_capture_id LIKE 'zero\_%') <> (v_expected_amount = 0)
     OR (v_expected_amount = 0 AND v_capture_id IS DISTINCT FROM 'zero_' || v_order.id) THEN
    RETURN jsonb_build_object('error', 'This payment does not match the checkout', 'code', 'amount_mismatch');
  END IF;
  v_expected_currency := CASE WHEN v_has_order THEN v_order.currency ELSE COALESCE(v_payment.currency, 'INR') END;
  IF p_expected_amount IS NOT NULL AND p_expected_amount <> v_expected_amount THEN
    RETURN jsonb_build_object('error', 'Captured payment amount does not match the checkout amount', 'code', 'amount_mismatch');
  END IF;
  IF p_expected_currency IS NOT NULL AND p_expected_currency <> v_expected_currency THEN
    RETURN jsonb_build_object('error', 'Captured payment currency does not match the checkout currency', 'code', 'currency_mismatch');
  END IF;

  IF v_has_order THEN
    UPDATE public.payment_orders
    SET razorpay_payment_id = v_capture_id,
        captured_amount = COALESCE(p_expected_amount, v_order.amount),
        captured_currency = COALESCE(p_expected_currency, v_order.currency),
        provider_status = 'captured',
        updated_at = now()
    WHERE id = v_order.id;
  END IF;

  -- Snapshot values are authoritative once an order exists.
  IF v_has_order THEN
    v_base := v_order.base_ticket_amount;
    v_discount := v_order.discount_amount;
    v_customer := v_order.customer_ticket_amount;
    v_fee_net := v_order.platform_fee_net;
    v_gst := v_order.platform_fee_gst;
    v_fee_total := v_order.platform_fee;
    v_organizer := v_order.organizer_share;
    v_promo := v_order.platform_coupon_cost;
    v_coupon_code := v_order.coupon_code_snapshot;
    v_funding := v_order.coupon_funding_source;
    v_order_id := v_order.id;
  ELSE
    v_fee_total := GREATEST(COALESCE(v_payment.platform_fee, 0), 0);
    v_gst := GREATEST(COALESCE(v_payment.platform_fee_gst, 0), 0);
    v_fee_net := GREATEST(v_fee_total - v_gst, 0);
    v_base := COALESCE(v_payment.base_ticket_amount, GREATEST(v_payment.amount - v_fee_total + COALESCE(v_payment.discount_amount, 0), 0));
    v_discount := COALESCE(v_payment.discount_amount, 0);
    v_customer := COALESCE(v_payment.customer_ticket_amount, GREATEST(v_payment.amount - v_fee_total, 0));
    v_organizer := COALESCE(v_payment.organizer_share, GREATEST(v_customer, 0));
    v_promo := COALESCE(v_payment.platform_coupon_cost, 0);
    v_coupon_code := v_payment.coupon_code_snapshot;
    v_funding := v_payment.coupon_funding_source;
  END IF;

  -- Booking/event eligibility.
  IF v_event.deleted_at IS NOT NULL OR v_event.status IN ('cancelled', 'cancelling', 'completed')
     OR COALESCE(v_event.end_date, v_event.start_date) < now()
     OR public.community_sales_block_reason(v_event.community_id) IN ('community_unavailable', 'community_closing') THEN
    v_should_refund := TRUE;
    v_refund_reason := 'late_capture_event_unavailable';
  ELSIF v_reg.user_id IS NULL OR public.is_user_suspended(v_reg.user_id) THEN
    v_should_refund := TRUE;
    v_refund_reason := 'late_capture_customer_ineligible';
  ELSIF v_reg.status = 'cancelled' THEN
    v_should_refund := TRUE;
    v_refund_reason := 'late_capture_registration_cancelled';
  ELSIF v_reg.status IN ('confirmed', 'attended') THEN
    v_should_refund := TRUE;
    v_refund_reason := 'duplicate_or_invalid_capture';
  END IF;

  -- Capacity: the current registration's own hold is excluded; it needs a slot.
  IF NOT v_should_refund AND v_event.capacity IS NOT NULL THEN
    SELECT COUNT(*) INTO v_other_holds
    FROM public.registrations r
    WHERE r.event_id = v_event.id
      AND r.id <> v_reg.id
      AND r.status = 'pending'
      AND r.hold_expires_at > now();
    IF v_event.booked_count + v_other_holds >= v_event.capacity THEN
      v_should_refund := TRUE;
      v_refund_reason := 'late_capture_capacity_full';
    END IF;
  END IF;

  -- Coupon capacity/per-user revalidation. Archived/paused/expired coupons
  -- are still honoured for a valid locked order when fulfilment is possible.
  IF NOT v_should_refund AND v_has_order AND v_order.coupon_id IS NOT NULL THEN
    SELECT * INTO v_redemption FROM public.coupon_redemptions
    WHERE payment_order_id = v_order.id FOR UPDATE;
    v_has_redemption := FOUND;
    v_late := v_late OR now() > v_order.expires_at;

    IF v_has_redemption AND v_redemption.status = 'reserved' THEN
      -- The reservation is still live and already holds its usage slot.
      NULL;
    ELSE
      SELECT * INTO v_coupon FROM public.coupons WHERE id = v_order.coupon_id FOR UPDATE;
      IF NOT FOUND THEN
        v_should_refund := TRUE;
        v_refund_reason := 'late_capture_coupon_missing';
      ELSE
        SELECT COUNT(*) INTO v_usage FROM public.coupon_redemptions
        WHERE coupon_id = v_coupon.id
          AND status IN ('reserved', 'redeemed', 'refunded')
          AND (NOT v_has_redemption OR id <> v_redemption.id);
        IF v_coupon.max_uses IS NOT NULL AND v_usage >= v_coupon.max_uses THEN
          v_should_refund := TRUE;
          v_refund_reason := 'late_capture_coupon_limit';
        ELSIF v_coupon.max_uses_per_user IS NOT NULL THEN
          SELECT COUNT(*) INTO v_user_usage FROM public.coupon_redemptions
          WHERE coupon_id = v_coupon.id
            AND user_id = v_order.user_id
            AND status IN ('reserved', 'redeemed', 'refunded')
            AND (NOT v_has_redemption OR id <> v_redemption.id);
          IF v_user_usage >= v_coupon.max_uses_per_user THEN
            v_should_refund := TRUE;
            v_refund_reason := 'late_capture_coupon_user_limit';
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  IF v_should_refund THEN
    IF v_has_order THEN
      UPDATE public.payment_orders
      SET local_status = 'refund_required', updated_at = now()
      WHERE id = v_order.id;
    END IF;
    UPDATE public.coupon_redemptions
    SET status = CASE WHEN status = 'reserved' THEN 'released' ELSE status END,
        released_at = CASE WHEN status = 'reserved' THEN now() ELSE released_at END,
        updated_at = now()
    WHERE (v_has_order AND payment_order_id = v_order.id)
       OR (v_has_order AND payment_id = p_payment_id AND status = 'reserved');
    UPDATE public.payments
    SET status = 'failed',
        failure_reason = v_refund_reason,
        refund_reason = COALESCE(refund_reason, v_refund_reason),
        refund_amount_due = COALESCE(refund_amount_due, v_expected_amount),
        razorpay_payment_id = COALESCE(razorpay_payment_id, v_capture_id),
        organizer_share = NULL,
        ticket_price = 0,
        updated_at = now()
    WHERE id = p_payment_id;
    UPDATE public.registrations
    SET status = CASE WHEN status IN ('pending', 'expired') THEN 'cancelled' ELSE status END,
        hold_expires_at = NULL,
        qr_code = CASE WHEN status IN ('pending', 'expired') THEN NULL ELSE qr_code END,
        updated_at = now()
    WHERE id = v_reg.id AND status NOT IN ('confirmed', 'attended');
    PERFORM public.record_unbooked_capture(v_capture_id, v_expected_amount, p_payment_id, v_event.id);
    RETURN jsonb_build_object(
      'action', 'refund_required',
      'reason', v_refund_reason,
      'payment_id', p_payment_id,
      'payment_order_id', v_order_id
    );
  END IF;

  -- Consume a capacity slot atomically.
  UPDATE public.events
  SET booked_count = booked_count + 1, updated_at = now()
  WHERE id = v_event.id
    AND (capacity IS NULL OR booked_count < capacity);
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    IF v_has_order THEN
      UPDATE public.payment_orders SET local_status = 'refund_required', updated_at = now() WHERE id = v_order.id;
    END IF;
    UPDATE public.payments
    SET status = 'failed', failure_reason = 'late_capture_capacity_full',
        refund_reason = COALESCE(refund_reason, 'late_capture_capacity_full'),
        refund_amount_due = COALESCE(refund_amount_due, v_expected_amount),
        razorpay_payment_id = COALESCE(razorpay_payment_id, v_capture_id),
        organizer_share = NULL,
        ticket_price = 0,
        updated_at = now()
    WHERE id = p_payment_id;
    UPDATE public.registrations
    SET status = CASE WHEN status IN ('pending', 'expired') THEN 'cancelled' ELSE status END,
        hold_expires_at = NULL, qr_code = NULL, updated_at = now()
    WHERE id = v_reg.id AND status NOT IN ('confirmed', 'attended');
    UPDATE public.coupon_redemptions
    SET status = 'released',
        released_at = COALESCE(released_at, now()),
        updated_at = now()
    WHERE status = 'reserved'
      AND (
        (v_has_order AND payment_order_id = v_order.id)
        OR payment_id = p_payment_id
      );
    PERFORM public.record_unbooked_capture(v_capture_id, v_expected_amount, p_payment_id, v_event.id);
    RETURN jsonb_build_object('action', 'refund_required', 'reason', 'late_capture_capacity_full', 'payment_id', p_payment_id);
  END IF;

  -- Winning order: supersede any other in-flight quote for this booking and
  -- release their unused coupon reservations. Any later capture is a duplicate.
  IF v_has_order THEN
    UPDATE public.payment_orders
    SET local_status = 'superseded', updated_at = now()
    WHERE payment_id = p_payment_id
      AND id <> v_order.id
      AND local_status IN ('creating', 'active', 'provider_uncertain');
    UPDATE public.coupon_redemptions
    SET status = 'released', released_at = now(), updated_at = now()
    WHERE payment_id = p_payment_id
      AND status = 'reserved'
      AND payment_order_id IS DISTINCT FROM v_order.id;

    UPDATE public.payment_orders
    SET local_status = 'won', provider_status = 'captured', updated_at = now()
    WHERE id = v_order.id;

    INSERT INTO public.coupon_redemptions (
      coupon_id, payment_order_id, payment_id, registration_id, user_id,
      event_id, community_id, status, discount_amount, funding_source, expires_at
    )
    SELECT po.coupon_id, po.id, p_payment_id, v_reg.id, po.user_id,
           po.event_id, po.community_id, 'redeemed', po.discount_amount,
           po.coupon_funding_source, po.expires_at
    FROM public.payment_orders po
    WHERE po.id = v_order_id AND po.coupon_id IS NOT NULL
    ON CONFLICT (payment_order_id) WHERE payment_order_id IS NOT NULL DO UPDATE
      SET status = 'redeemed',
          redeemed_at = now(),
          released_at = NULL,
          updated_at = now();
  END IF;

  UPDATE public.payments
  SET status = 'success',
      amount = v_expected_amount,
      coupon_id = CASE WHEN v_has_order THEN v_order.coupon_id ELSE coupon_id END,
      razorpay_payment_id = v_capture_id,
      razorpay_order_id = COALESCE(v_order.razorpay_order_id, razorpay_order_id),
      platform_fee = v_fee_total,
      platform_fee_gst = v_gst,
      organizer_share = v_organizer,
      ticket_price = v_organizer,
      base_ticket_amount = v_base,
      discount_amount = v_discount,
      customer_ticket_amount = v_customer,
      platform_coupon_cost = v_promo,
      coupon_code_snapshot = v_coupon_code,
      coupon_funding_source = v_funding,
      active_payment_order_id = COALESCE(v_order_id, active_payment_order_id),
      failure_reason = NULL,
      updated_at = clock_timestamp()
  WHERE id = p_payment_id;

  UPDATE public.registrations
  SET status = 'confirmed',
      hold_expires_at = NULL,
      deleted_at = NULL,
      qr_code = 'cluvo_' || encode(
        sha256((gen_random_uuid()::text || gen_random_uuid()::text || clock_timestamp()::text)::bytea),
        'hex'
      ),
      updated_at = clock_timestamp()
  WHERE id = v_reg.id;

  SELECT * INTO v_community FROM public.communities WHERE id = v_event.community_id;

  INSERT INTO public.payment_sales (
    payment_id, registration_id, event_id, community_id, user_id,
    razorpay_order_id, razorpay_payment_id, attempt_count, currency,
    gross_amount, ticket_amount, platform_fee, platform_fee_gst,
    base_ticket_amount, discount_amount, customer_ticket_amount,
    coupon_id, coupon_code_snapshot, coupon_funding_source,
    platform_coupon_cost, payment_order_id, captured_at, source
  ) VALUES (
    p_payment_id, v_reg.id, v_event.id, v_event.community_id, v_reg.user_id,
    COALESCE(v_order.razorpay_order_id, v_payment.razorpay_order_id, CASE WHEN v_expected_amount = 0 THEN v_capture_id ELSE 'order_' || p_payment_id::text END),
    v_capture_id,
    GREATEST(COALESCE(v_payment.attempt_count, 0), 1),
    v_expected_currency,
    v_expected_amount,
    v_organizer,
    v_fee_total,
    v_gst,
    v_base,
    v_discount,
    v_customer,
    COALESCE(v_order.coupon_id, v_payment.coupon_id),
    v_coupon_code,
    v_funding,
    v_promo,
    v_order_id,
    clock_timestamp(),
    'live'
  )
  ON CONFLICT (razorpay_payment_id) DO NOTHING
  RETURNING id INTO v_sale_id;

  IF v_sale_id IS NOT NULL THEN
    PERFORM public.credit_wallet(v_community.id, v_organizer, v_event.id, p_payment_id);
  END IF;

  INSERT INTO public.payment_audit_log (action, payment_id, details)
  VALUES ('payment_confirmed', p_payment_id, jsonb_build_object(
    'event_id', v_event.id,
    'amount', v_expected_amount,
    'base_ticket_amount', v_base,
    'discount_amount', v_discount,
    'customer_ticket_amount', v_customer,
    'platform_fee', v_fee_total,
    'platform_fee_gst', v_gst,
    'organizer_share', v_organizer,
    'platform_coupon_cost', v_promo,
    'coupon_funding_source', v_funding,
    'payment_order_id', v_order_id,
    'sale_id', v_sale_id,
    'late_capture', v_late
  ));

  RETURN jsonb_build_object(
    'action', 'confirmed',
    'payment_id', p_payment_id,
    'sale_id', v_sale_id,
    'payment_order_id', v_order_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_capture_refund(p_payment_order_id uuid, p_reason text, p_amount bigint DEFAULT NULL::bigint, p_razorpay_payment_id text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_order public.payment_orders%ROWTYPE;
  v_payment public.payments%ROWTYPE;
  v_hist public.payment_refund_history%ROWTYPE;
  v_amount bigint;
  v_attempt bigint;
  v_capture TEXT;
BEGIN
  IF p_reason IS NULL OR p_reason NOT IN ('duplicate_capture', 'capture_amount_mismatch') THEN
    RETURN jsonb_build_object('error', 'Invalid extra-capture refund reason');
  END IF;

  PERFORM public._lock_checkout((SELECT registration_id FROM public.payment_orders WHERE id = p_payment_order_id));
  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_payment_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment order not found');
  END IF;
  v_capture := COALESCE(p_razorpay_payment_id, v_order.razorpay_payment_id);
  IF v_capture IS NULL THEN
    RETURN jsonb_build_object('error', 'Extra capture has no provider payment id');
  END IF;
  -- Never refund, as "extra", money that is a recorded sale or is already
  -- tracked by the booking payment's own refund obligation.
  IF EXISTS (SELECT 1 FROM public.payment_sales WHERE razorpay_payment_id = v_capture)
     OR EXISTS (SELECT 1 FROM public.payments WHERE razorpay_payment_id = v_capture) THEN
    RETURN jsonb_build_object('error', 'This capture belongs to a booking payment, not an extra capture');
  END IF;

  IF v_order.razorpay_payment_id IS NULL THEN
    UPDATE public.payment_orders
    SET razorpay_payment_id = v_capture,
        captured_amount = COALESCE(p_amount, amount),
        captured_currency = COALESCE(captured_currency, currency),
        provider_status = 'captured',
        local_status = CASE WHEN local_status IN ('won', 'refund_required') THEN local_status ELSE 'duplicate_capture' END,
        updated_at = now()
    WHERE id = v_order.id
    RETURNING * INTO v_order;
  END IF;

  IF v_order.razorpay_payment_id = v_capture THEN
    v_amount := GREATEST(COALESCE(v_order.captured_amount, 0), 0);
    IF v_amount <= 0 THEN
      v_amount := GREATEST(COALESCE(v_order.amount, 0), 0);
    END IF;
  ELSE
    -- Another capture on an order that already has one. The order keeps its
    -- original capture identity; this obligation carries its own.
    v_amount := GREATEST(COALESCE(p_amount, 0), 0);
  END IF;
  IF v_amount <= 0 THEN
    RETURN jsonb_build_object('error', 'Extra capture refund amount is invalid');
  END IF;
  IF p_amount IS NOT NULL AND p_amount > 0 AND p_amount <> v_amount THEN
    RETURN jsonb_build_object('error', 'Extra capture refund must equal the actual captured amount');
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = v_order.payment_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment record not found');
  END IF;

  SELECT * INTO v_hist FROM public.payment_refund_history
  WHERE razorpay_payment_id = v_capture AND source = 'extra_capture'
  ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
  PERFORM public.record_unbooked_capture(v_capture, v_amount, v_order.payment_id, v_order.event_id);

  IF v_hist.id IS NOT NULL THEN
    IF v_hist.refund_status = 'processed' THEN
      RETURN jsonb_build_object(
        'ok', true, 'already_refunded', true,
        'obligation_id', v_hist.id,
        'razorpay_refund_id', v_hist.razorpay_refund_id,
        'refund_status', v_hist.refund_status,
        'refund_amount', v_hist.refund_amount
      );
    END IF;
    IF v_hist.refund_status IN ('requested', 'pending', 'queued', 'approved')
       AND v_hist.refund_claim_at IS NOT NULL
       AND v_hist.refund_claim_at > now() - interval '15 minutes' THEN
      RETURN jsonb_build_object('conflict', true, 'obligation_id', v_hist.id);
    END IF;
    IF v_hist.refund_amount <> v_amount THEN
      RETURN jsonb_build_object('error', 'Refund obligation amount is locked');
    END IF;

    v_attempt := COALESCE(v_hist.refund_attempt_count, 0) + 1;
    UPDATE public.payment_refund_history
    SET refund_status = 'requested',
        refund_claim_at = now(),
        refund_attempt_count = v_attempt,
        updated_at = now()
    WHERE id = v_hist.id;

    INSERT INTO public.payment_audit_log (action, payment_id, details)
    VALUES ('capture_refund_reclaimed', v_order.payment_id, jsonb_build_object(
      'obligation_id', v_hist.id, 'payment_order_id', v_order.id,
      'razorpay_payment_id', v_capture, 'attempt', v_attempt, 'reason', p_reason
    ));

    RETURN jsonb_build_object(
      'ok', true, 'obligation_id', v_hist.id,
      'razorpay_payment_id', v_capture,
      'refund_amount', v_amount, 'attempt', v_attempt,
      'returned', (SELECT count(*) FROM public.provider_refunds WHERE razorpay_payment_id = v_capture AND status = 'returned'),
      'provider_order_id', v_order.razorpay_order_id
    );
  END IF;

  INSERT INTO public.payment_refund_history (
    payment_id, registration_id, event_id, payment_order_id, community_id,
    amount, payment_amount, platform_fee, refund_amount, fee_kept,
    organizer_clawed, platform_coupon_cost_reversed,
    refund_status, refund_reason, currency, source,
    refund_claim_at, refund_attempt_count, requested_at, created_at, updated_at, razorpay_payment_id
  ) VALUES (
    v_order.payment_id, v_order.registration_id, v_order.event_id, v_order.id, v_order.community_id,
    v_amount, COALESCE(v_payment.amount, v_order.amount), 0, v_amount, 0,
    0, 0,
    'requested', p_reason, v_order.currency, 'extra_capture',
    now(), 1, now(), now(), now(), v_capture
  ) RETURNING * INTO v_hist;

  INSERT INTO public.payment_audit_log (action, payment_id, details)
  VALUES ('capture_refund_obligation_created', v_order.payment_id, jsonb_build_object(
    'obligation_id', v_hist.id, 'payment_order_id', v_order.id,
    'razorpay_payment_id', v_capture,
    'refund_amount', v_amount, 'reason', p_reason
  ));

  RETURN jsonb_build_object(
    'ok', true, 'obligation_id', v_hist.id,
    'razorpay_payment_id', v_capture,
    'refund_amount', v_amount, 'attempt', 1,
    'provider_order_id', v_order.razorpay_order_id
  );
END;
$function$;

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
  v_outside_refunds BOOLEAN := false;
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

  -- A refund made at Razorpay for a ticket that is still valid: an admin decides first.
  SELECT EXISTS (
    SELECT 1 FROM public.payment_sales s JOIN public.financial_journal j ON j.sale_id = s.id
    WHERE s.event_id = p_event_id AND j.account_kind = 'clearing' AND j.entry_type = 'customer_refund'
    GROUP BY s.id HAVING SUM(j.amount) < 0
  ) OR EXISTS (
    SELECT 1 FROM public.payment_sales s JOIN public.provider_refunds r ON r.razorpay_payment_id = s.razorpay_payment_id
    WHERE s.event_id = p_event_id AND r.status = 'pending'
  ) INTO v_outside_refunds;

  -- (c) The money has reached the bank. A sale that was refunded in full is not waited for.
  v_unsettled := EXISTS (
    SELECT 1 FROM public.payment_sales s
    WHERE s.event_id = p_event_id AND public.sale_awaits_settlement(s));

  v_obligations_cleared := NOT (v_open_refunds OR v_outside_refunds OR v_pending_clawbacks OR v_open_chargebacks OR v_unsettled);
  v_eligible := v_ended AND v_obligations_cleared;

  v_available := CASE WHEN v_eligible THEN v_retained ELSE 0 END;

  v_reason := CASE
    WHEN NOT v_ended THEN 'Event has not officially ended yet; payouts unlock after the event end time (no extra waiting period).'
    WHEN v_open_refunds THEN 'Pending or failed customer refunds on this event must be resolved before payout.'
    WHEN v_outside_refunds THEN 'A refund was made at Razorpay for a valid ticket of this event. An admin must resolve it before payout.'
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
    'outside_refunds', v_outside_refunds,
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

CREATE OR REPLACE FUNCTION public.admin_adopt_provider_refund(p_task_id uuid, p_admin_id uuid, p_razorpay_refund_id text, p_notes text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_task RECORD;
  v_payment RECORD;
  v_reg RECORD;
  v_sale RECORD;
  v_refund_amount bigint;
  v_clean_refund_id TEXT;
  v_settled JSONB;
  v_clawback_state TEXT := 'none';
  v_refund_row_id UUID;
BEGIN
  -- 1. Verify admin privilege
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_admin_id AND is_admin = TRUE) THEN
    RETURN jsonb_build_object('error', 'Unauthorized: Admin privileges required');
  END IF;

  v_clean_refund_id := trim(p_razorpay_refund_id);

  -- 2. Validate refund ID format (Must start with rfnd_ and be >= 10 chars)
  IF v_clean_refund_id IS NULL OR length(v_clean_refund_id) < 10 OR NOT (v_clean_refund_id ~ '^rfnd_[A-Za-z0-9]+$') THEN
    RETURN jsonb_build_object('error', 'Invalid Razorpay Refund ID format (must match rfnd_[A-Za-z0-9]+)');
  END IF;

  -- 3. Lock task row
  SELECT * INTO v_task FROM public.refund_task_queue WHERE id = p_task_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Refund task not found');
  END IF;

  IF v_task.status = 'completed' THEN
    RETURN jsonb_build_object('error', 'Task is already completed');
  END IF;

  IF v_task.payment_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Task has no associated payment');
  END IF;

  -- 4. Cross-Payment Deduplication
  IF EXISTS (
    SELECT 1 FROM public.payments WHERE razorpay_refund_id = v_clean_refund_id AND id <> v_task.payment_id
    UNION
    SELECT 1 FROM public.payment_refund_history WHERE razorpay_refund_id = v_clean_refund_id AND payment_id <> v_task.payment_id
  ) THEN
    RETURN jsonb_build_object('error', 'Razorpay refund ID is already associated with another payment');
  END IF;

  -- 5. Lock Payment Row
  SELECT * INTO v_payment FROM public.payments WHERE id = v_task.payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment not found');
  END IF;

  -- The sale this refund reverses. Snapshot its amounts so a later requote
  -- cannot change the value of a historical refund.
  SELECT s.* INTO v_sale
  FROM public.payment_sales s
  WHERE s.id = public.current_sale_id(v_payment.id);

  v_refund_amount := COALESCE(v_sale.customer_ticket_amount, v_payment.amount);

  -- 6. Active In-Flight Worker Protection (< 15 minutes)
  IF v_payment.refund_claim_state = 'claimed' THEN
    IF v_payment.refund_claim_at IS NOT NULL
       AND v_payment.refund_claim_at > clock_timestamp() - interval '15 minutes' THEN
      RETURN jsonb_build_object(
        'error', 'Task is currently being processed by an active worker. Please wait before adopting.'
      );
    END IF;
  END IF;

  SELECT r.id, r.event_id, r.status INTO v_reg FROM public.registrations r WHERE r.id = v_payment.registration_id;
  IF v_reg.status = 'attended' THEN
    RETURN jsonb_build_object(
      'error', 'not_refundable_attended',
      'message', 'Cannot adopt refund: Attendee has already attended the event'
    );
  END IF;

  -- 7. The same settlement as every other refund: history, organizer debit once, coupon cost, journal.
  IF v_payment.refund_status IS DISTINCT FROM 'processed' THEN
    UPDATE public.payments
    SET refund_claim_state = 'claimed', refund_claim_at = clock_timestamp(),
        refund_amount_due = v_refund_amount,
        refund_reason = COALESCE(NULLIF(refund_reason, ''), 'event_cancellation_manual_adopt')
    WHERE id = v_payment.id;
  END IF;
  v_settled := public.settle_payment_refund(v_payment.id, v_clean_refund_id, 'processed', v_refund_amount);
  IF v_settled->>'error' IS NOT NULL OR NOT COALESCE((v_settled->>'settled')::boolean, false) THEN
    RAISE EXCEPTION 'The refund could not be recorded: %', COALESCE(v_settled->>'error', 'it does not cover what is owed');
  END IF;
  SELECT refund_clawback_state INTO v_clawback_state FROM public.payments WHERE id = v_payment.id;
  SELECT id INTO v_refund_row_id FROM public.payment_refund_history WHERE payment_id = v_payment.id AND razorpay_refund_id = v_clean_refund_id;

  -- 12. Cancel registration and decrement capacity
  PERFORM public.cancel_registration_and_decrement(v_task.registration_id, clock_timestamp());

  -- 13. Complete Queue Task
  UPDATE public.refund_task_queue
  SET status = 'completed',
      amount = v_refund_amount,
      razorpay_refund_id = v_clean_refund_id,
      error_message = 'Adopted verified provider refund: ' || COALESCE(p_notes, ''),
      updated_at = clock_timestamp()
  WHERE id = p_task_id;

  -- 14. Update Job Progress
  PERFORM public.update_cancellation_job_progress(v_task.job_id);

  -- 15. Audit Log
  INSERT INTO public.payment_audit_log (action, payment_id, details)
  VALUES ('admin_adopt_provider_refund', v_payment.id,
    jsonb_build_object(
      'admin_id', p_admin_id,
      'task_id', p_task_id,
      'refund_id', v_clean_refund_id,
      'amount', v_refund_amount,
      'notes', p_notes,
      'sale_id', v_sale.id,
      'refund_row_id', v_refund_row_id,
      'clawback_state', v_clawback_state
    ));

  RETURN jsonb_build_object(
    'ok', true,
    'task_id', p_task_id,
    'refund_id', v_clean_refund_id,
    'amount', v_refund_amount,
    'clawback_state', v_clawback_state
  );
END;
$function$;
CREATE OR REPLACE FUNCTION public.coupon_scope_options(p_actor uuid, p_creator_type text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH who AS (SELECT p_creator_type = 'admin' AND EXISTS (SELECT 1 FROM public.profiles WHERE id = p_actor AND is_admin) AS admin),
  near AS (  -- cheap filter first, the real check second
    SELECT id FROM public.communities WHERE owner_id = p_actor
    UNION SELECT community_id FROM public.organizer_access_grants WHERE user_id = p_actor AND revoked_at IS NULL
    UNION SELECT id FROM public.communities, who WHERE who.admin),
  ev AS (SELECT e.id, e.title, e.community_id, e.status, e.price, e.start_date,
      (SELECT c.commission_percent FROM public.communities c WHERE c.id = e.community_id) AS commission_percent,
      (SELECT p.gst_percent FROM public.platform_pricing_config p LIMIT 1) AS gst_percent
    FROM public.events e JOIN near n ON n.id = e.community_id, who
    WHERE e.deleted_at IS NULL AND e.price > 0 AND e.status IN ('draft','published') AND COALESCE(e.end_date, e.start_date) > now()
      AND (who.admin OR public.user_can_manage_coupon_scope(p_actor, e.community_id, e.id))),
  co AS (SELECT c.id, c.name, (who.admin OR public.user_can_manage_coupon_scope(p_actor, c.id, NULL)) AS whole
    FROM public.communities c JOIN near n ON n.id = c.id, who WHERE c.deleted_at IS NULL AND c.closed_at IS NULL)
  SELECT jsonb_build_object(
    'communities', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'whole_community', whole) ORDER BY name), '[]'::jsonb)
      FROM co WHERE whole OR EXISTS (SELECT 1 FROM ev WHERE ev.community_id = co.id)),
    'events', (SELECT COALESCE(jsonb_agg(to_jsonb(ev) ORDER BY start_date DESC), '[]'::jsonb) FROM ev)) $function$;


-- The organizer's reversal, once per sale. Refund money already recorded is taken
-- from clearing; an ordinary refund has none and gets the same three entries as before.
CREATE OR REPLACE FUNCTION public.journal_post_refund(p_clawback_id uuid)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE
  cb public.refund_clawbacks%ROWTYPE; s public.payment_sales%ROWTYPE; l record;
  v_promo bigint; v_due bigint; v_out bigint; v_excess bigint; v_ref text; legs jsonb;
BEGIN
  SELECT * INTO cb FROM public.refund_clawbacks WHERE id = p_clawback_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','clawback_not_found'); END IF;
  SELECT * INTO STRICT s FROM public.payment_sales WHERE id = cb.sale_id;
  PERFORM public.lock_capture(s.razorpay_payment_id);
  SELECT * INTO l FROM public.capture_ledger(s.razorpay_payment_id);

  v_promo := CASE WHEN s.coupon_funding_source = 'platform' THEN COALESCE(s.platform_coupon_cost, 0) ELSE 0 END;
  v_due := cb.amount - v_promo;
  IF v_due <> l.due OR NOT EXISTS (SELECT 1 FROM public.payment_refund_history WHERE sale_id = s.id AND refund_status = 'processed') THEN
    RAISE EXCEPTION 'The refund of sale % is not complete', s.id;
  END IF;
  SELECT MAX(razorpay_refund_id) INTO v_ref FROM public.payment_refund_history WHERE sale_id = s.id AND refund_status = 'processed';
  v_out := GREATEST(v_due - l.sent, 0);
  v_excess := l.sent + v_out - v_due;

  legs := jsonb_build_array(
    jsonb_build_object(
      'entry_type','organizer_clawback','account_kind','organizer_wallet',
      'community_id',cb.community_id,'amount', -cb.amount,
      'sale_id',cb.sale_id,'payment_id',cb.payment_id,'event_id',cb.event_id,
      'refund_id',cb.refund_id,'clawback_id',cb.id,
      'reason','organizer earnings reversed on refund','source','live',
      'idempotency_key','claw:'||cb.id||':org'),
    jsonb_build_object(
      'entry_type','customer_refund','account_kind','external',
      'amount', v_out,
      'sale_id',cb.sale_id,'refund_id',COALESCE(v_ref,cb.refund_id::text),'clawback_id',cb.id,
      'reason','customer refund out','source','live',
      'idempotency_key','claw:'||cb.id||':ext'),
    jsonb_build_object(
      'entry_type','platform_coupon_funding','account_kind','platform',
      'amount', v_promo,
      'sale_id',cb.sale_id,'clawback_id',cb.id,
      'reason','platform-funded promo reversed on refund','source','live',
      'idempotency_key','claw:'||cb.id||':plat'));
  IF l.clearing <> 0 THEN legs := legs || jsonb_build_object(
      'entry_type','customer_refund','account_kind','clearing','amount', -l.clearing,
      'sale_id',cb.sale_id,'clawback_id',cb.id,'reason','refund money sent earlier, now complete','source','live',
      'idempotency_key','claw:'||cb.id||':clearing'); END IF;
  IF v_excess <> l.excess THEN legs := legs || jsonb_build_object(
      'entry_type','refund_excess','account_kind','platform','amount', l.excess - v_excess,
      'sale_id',cb.sale_id,'clawback_id',cb.id,'reason','refunded above what was owed','source','live',
      'idempotency_key','claw:'||cb.id||':excess'); END IF;
  RETURN public.post_journal(cb.id, legs);
END $function$;

ALTER FUNCTION public.settle_payment_refund(uuid, text, text, bigint) RENAME TO settle_payment_refund_base;
-- Records the movement under its own refund id, and completes the refund only when
-- everything owed has reached the customer (REF 13-15).
CREATE FUNCTION public.settle_payment_refund(p_payment_id uuid, p_refund_id text DEFAULT NULL, p_status text DEFAULT 'processed', p_amount bigint DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE p public.payments%ROWTYPE; v_capture text; v_amount bigint; v_state text; v_total bigint; res jsonb;
BEGIN
  SELECT * INTO p FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  v_amount := COALESCE(p_amount, CASE WHEN p.razorpay_refund_id = p_refund_id THEN p.refunded_amount END, p.refund_amount_due);
  IF NOT FOUND OR p.razorpay_payment_id IS NULL OR COALESCE(p_refund_id, '') NOT LIKE 'rfnd\_%' OR COALESCE(v_amount, 0) <= 0
     OR (p.refund_claim_state = 'none' AND p.refund_status IS NULL AND p.razorpay_refund_id IS NULL) THEN
    RETURN public.settle_payment_refund_base(p_payment_id, p_refund_id, p_status, p_amount);
  END IF;
  -- The refund may belong to an earlier booking on the same row.
  v_capture := COALESCE((SELECT razorpay_payment_id FROM public.provider_refunds WHERE razorpay_refund_id = p_refund_id),
    (SELECT razorpay_payment_id FROM public.payment_refund_history WHERE razorpay_refund_id = p_refund_id AND payment_id = p_payment_id), p.razorpay_payment_id);
  v_state := public.note_provider_refund(p_refund_id, v_capture, v_amount, COALESCE(NULLIF(p_status, ''), 'processed'));

  IF v_state = 'returned' THEN
    RETURN jsonb_build_object('ok', true, 'settled', false, 'returned', true, 'refund_status', p.refund_status, 'wallet_debited', false);
  ELSIF v_state <> 'processed' THEN
    RETURN public.settle_payment_refund_base(p_payment_id, p_refund_id, p_status, p_amount);
  END IF;
  IF v_capture <> p.razorpay_payment_id OR (p.refund_status = 'processed' AND p.razorpay_refund_id IS DISTINCT FROM p_refund_id) THEN
    PERFORM public.post_processed_refund(p_refund_id);
    RETURN jsonb_build_object('ok', true, 'settled', true, 'already_settled', true, 'refund_status', 'processed', 'wallet_debited', false);
  END IF;

  v_total := public.capture_refunded_total(v_capture);
  IF v_total < p.refund_amount_due THEN
    PERFORM public.post_processed_refund(p_refund_id);
    IF p.razorpay_refund_id = p_refund_id THEN      -- our refund arrived, but the whole did not: the rest is still owed
      UPDATE public.payments SET refund_status = 'failed', refund_claim_state = 'failed', updated_at = now() WHERE id = p.id;
      UPDATE public.payment_refund_history SET refund_status = 'failed', updated_at = now()
      WHERE payment_id = p.id AND razorpay_refund_id = p_refund_id AND refund_status <> 'processed';
    END IF;
    RETURN jsonb_build_object('ok', true, 'settled', false, 'partial', true, 'refund_status', p.refund_status, 'wallet_debited', false);
  END IF;
  res := public.settle_payment_refund_base(p_payment_id, p_refund_id, 'processed', v_total);
  IF res->>'error' IS NULL THEN PERFORM public.post_processed_refund(p_refund_id); END IF;
  RETURN res;
END $$;

ALTER FUNCTION public.complete_capture_refund(uuid, boolean, text, text, bigint) RENAME TO complete_capture_refund_base;
CREATE FUNCTION public.complete_capture_refund(p_obligation_id uuid, p_success boolean, p_refund_id text DEFAULT NULL, p_status text DEFAULT NULL, p_amount bigint DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE h public.payment_refund_history%ROWTYPE; v_state text; res jsonb;
BEGIN
  SELECT * INTO h FROM public.payment_refund_history WHERE id = p_obligation_id AND source = 'extra_capture' FOR UPDATE;
  IF NOT FOUND OR h.razorpay_payment_id IS NULL OR COALESCE(p_refund_id, '') NOT LIKE 'rfnd\_%' THEN
    RETURN public.complete_capture_refund_base(p_obligation_id, p_success, p_refund_id, p_status, p_amount);
  END IF;
  v_state := public.note_provider_refund(p_refund_id, h.razorpay_payment_id, COALESCE(NULLIF(p_amount, 0), h.refund_amount),
    CASE WHEN p_success THEN COALESCE(NULLIF(p_status, ''), 'processed') ELSE 'failed' END);
  IF v_state = 'returned' THEN RETURN jsonb_build_object('ok', true, 'settled', false, 'returned', true, 'obligation_id', h.id); END IF;
  IF v_state = 'processed' THEN
    PERFORM public.post_processed_refund(p_refund_id);
    IF h.refund_status <> 'processed' AND public.capture_refunded_total(h.razorpay_payment_id) < h.refund_amount THEN
      UPDATE public.payment_refund_history SET refund_status = 'failed', refund_claim_at = NULL, updated_at = now() WHERE id = h.id;
      RETURN jsonb_build_object('ok', true, 'settled', false, 'partial', true, 'owed', true, 'obligation_id', h.id);
    END IF;
  END IF;
  RETURN public.complete_capture_refund_base(p_obligation_id, p_success, p_refund_id, CASE WHEN v_state = 'processed' THEN 'processed' ELSE p_status END, p_amount);
END $$;

-- REF 17: only a refund verified as returned may leave 'processed'.
CREATE OR REPLACE FUNCTION public.guard_finished_refund() RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $function$
begin
  if new.refund_status = 'failed' and new.razorpay_refund_id = old.razorpay_refund_id
     and exists (select 1 from public.provider_refunds r where r.razorpay_refund_id = old.razorpay_refund_id and r.status = 'returned') then
    return new;
  end if;
  -- payments is reused when a customer books again: that clears or replaces the
  -- refund id. Only the same refund may not go back to an unfinished state.
  if tg_table_name = 'payment_refund_history'
     or (new.refund_status is not null and new.razorpay_refund_id is not distinct from old.razorpay_refund_id) then
    raise exception 'A completed refund cannot change from processed to %', coalesce(new.refund_status, 'none')
      using errcode = '23514';
  end if;
  return new;
end
$function$;

-- One refund as Razorpay reports it, from the webhook or the worker. Safe to repeat.
-- p_verified: the caller has just read this refund from Razorpay.
CREATE FUNCTION public.record_provider_refund(p_refund_id text, p_capture text, p_amount bigint, p_status text,
  p_verified boolean DEFAULT false, p_source text DEFAULT 'live', p_reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE p public.payments%ROWTYPE; h public.payment_refund_history%ROWTYPE; v_state text; v_back bigint; v_posted bigint := 0; v_owed bigint; l record;
BEGIN
  IF COALESCE(p_refund_id, '') NOT LIKE 'rfnd\_%' OR p_capture IS NULL OR COALESCE(p_amount, 0) <= 0 THEN
    RETURN jsonb_build_object('error', 'A refund id, its payment id and amount are required');
  END IF;
  -- Same lock order as the refund functions: payment, refund record, capture.
  SELECT * INTO p FROM public.payments WHERE razorpay_payment_id = p_capture FOR UPDATE;
  SELECT * INTO h FROM public.payment_refund_history WHERE razorpay_payment_id = p_capture
  ORDER BY (razorpay_refund_id = p_refund_id) DESC NULLS LAST, created_at DESC LIMIT 1 FOR UPDATE;
  IF p.id IS NULL AND h.id IS NULL AND NOT EXISTS (SELECT 1 FROM public.payment_sales WHERE razorpay_payment_id = p_capture)
     AND NOT EXISTS (SELECT 1 FROM public.payment_orders WHERE razorpay_payment_id = p_capture)
     AND NOT EXISTS (SELECT 1 FROM public.financial_journal WHERE razorpay_payment_id = p_capture) THEN
    RETURN jsonb_build_object('ok', true, 'unknown', true);    -- another product on the same Razorpay account
  END IF;
  PERFORM public.lock_capture(p_capture);
  IF h.source = 'extra_capture' THEN
    PERFORM public.record_unbooked_capture(p_capture, h.refund_amount, h.payment_id, h.event_id);
  ELSIF p.status IN ('failed', 'refunded') THEN                -- does nothing when there is a sale
    PERFORM public.record_unbooked_capture(p_capture, p.amount, p.id, h.event_id);
  END IF;

  v_state := public.note_provider_refund(p_refund_id, p_capture, p_amount, p_status);
  IF v_state = 'processed' THEN
    v_posted := public.post_processed_refund(p_refund_id, p_source, p_reason);
    SELECT * INTO l FROM public.capture_ledger(p_capture);
    -- A returned refund of an earlier booking has been sent again.
    IF v_posted > 0 AND p.id IS NULL AND l.complete AND l.clearing = 0 AND h.refund_status = 'failed' AND h.source <> 'extra_capture' THEN
      UPDATE public.payment_refund_history SET refund_status = 'processed', razorpay_refund_id = p_refund_id, processed_at = now(), updated_at = now() WHERE id = h.id;
    END IF;
  ELSIF v_state = 'returned?' THEN
    IF NOT p_verified THEN RETURN jsonb_build_object('ok', true, 'needs_verification', true); END IF;
    v_back := public.refund_recorded(p_refund_id);
    INSERT INTO public.provider_refunds (razorpay_refund_id, razorpay_payment_id, amount, status, returned_at)
    VALUES (p_refund_id, p_capture, p_amount, 'returned', clock_timestamp())
    ON CONFLICT (razorpay_refund_id) DO UPDATE SET status = 'returned', returned_at = clock_timestamp(), updated_at = clock_timestamp();
    PERFORM public.post_refund_change(p_capture, p_refund_id, -v_back, 'returned', p_source, p_reason);
    SELECT * INTO l FROM public.capture_ledger(p_capture);
    v_owed := GREATEST(l.clearing, 0);
    IF v_owed > 0 THEN      -- the customer is owed again; the organizer has already been debited and is not debited twice
      UPDATE public.payments SET refund_status = 'failed', refund_claim_state = 'failed', razorpay_refund_id = p_refund_id,
        refund_amount_due = COALESCE(l.due, l.captured), updated_at = now()
      WHERE id = p.id AND refund_status = 'processed' AND razorpay_refund_id = p_refund_id;
      UPDATE public.payment_refund_history SET refund_status = 'failed', processed_at = NULL, refund_claim_at = NULL, updated_at = now()
      WHERE razorpay_payment_id = p_capture AND razorpay_refund_id = p_refund_id AND refund_status = 'processed';
    END IF;
    INSERT INTO public.payment_audit_log (action, payment_id, details)
    SELECT 'refund_returned', COALESCE(p.id, h.payment_id, l.payment_id), jsonb_build_object('refund_id', p_refund_id, 'razorpay_payment_id', p_capture, 'amount', v_back, 'owed_again', v_owed)
    WHERE COALESCE(p.id, h.payment_id, l.payment_id) IS NOT NULL;
    INSERT INTO public.admin_alerts (severity, category, title, details)
    VALUES ('critical', 'payment', 'A completed refund came back', jsonb_build_object('dedupe_key', 'returned:' || p_refund_id,
      'razorpay_refund_id', p_refund_id, 'razorpay_payment_id', p_capture, 'payment_id', COALESCE(p.id, h.payment_id), 'amount', v_back, 'owed_again', v_owed,
      'message', 'Razorpay returned this refund. What is still owed is sent again automatically. The organizer is not debited again.'));
    RETURN jsonb_build_object('ok', true, 'returned', true, 'owed', v_owed);
  END IF;
  SELECT * INTO l FROM public.capture_ledger(p_capture);
  RETURN jsonb_build_object('ok', true, 'state', v_state, 'posted', v_posted, 'excess', l.excess,
    'unresolved', l.sale_id IS NOT NULL AND NOT l.complete AND (l.clearing < 0 OR v_state = 'pending'));
END $$;

-- Refunds that came back after the customer had booked again: the payment row now
-- belongs to the new booking, so the worker sends these on their own.
CREATE FUNCTION public.list_returned_refunds_owed()
RETURNS TABLE (razorpay_payment_id text, owed bigint, attempt bigint) LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT r.razorpay_payment_id, l.clearing, r.n FROM (
    SELECT razorpay_payment_id, count(*) AS n FROM public.provider_refunds WHERE status = 'returned' GROUP BY 1) r
  CROSS JOIN LATERAL public.capture_ledger(r.razorpay_payment_id) l
  WHERE l.clearing > 0
    AND NOT EXISTS (SELECT 1 FROM public.payments p WHERE p.razorpay_payment_id = r.razorpay_payment_id)
    AND NOT EXISTS (SELECT 1 FROM public.payment_refund_history h WHERE h.razorpay_payment_id = r.razorpay_payment_id AND h.source = 'extra_capture')
$$;

-- A refund made on the Razorpay Dashboard for a ticket that stays valid: Chigzo bears it.
CREATE FUNCTION public.admin_accept_refund_loss(p_razorpay_payment_id text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE p public.payments%ROWTYPE; l record; base jsonb;
BEGIN
  PERFORM public.assert_admin_mfa();
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(auth.jwt()->'amr', '[]'::jsonb)) a
                 WHERE a->>'method' = 'totp' AND (a->>'timestamp')::bigint > extract(epoch FROM now()) - 600) THEN
    RAISE EXCEPTION 'mfa_fresh_required: enter a new authenticator code.' USING ERRCODE = '42501';
  END IF;
  IF length(btrim(COALESCE(p_reason, ''))) < 10 THEN RETURN jsonb_build_object('ok', false, 'error', 'Give a reason of 10 letters or more.'); END IF;
  SELECT * INTO p FROM public.payments WHERE razorpay_payment_id = p_razorpay_payment_id FOR UPDATE;
  PERFORM public.lock_capture(p_razorpay_payment_id);
  SELECT * INTO l FROM public.capture_ledger(p_razorpay_payment_id);
  IF l.sale_id IS NULL OR l.complete OR l.clearing >= 0 THEN RETURN jsonb_build_object('ok', false, 'error', 'There is no open refund to accept for this payment.'); END IF;
  IF p.status IS DISTINCT FROM 'success' OR p.refund_claim_state <> 'none' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'This ticket is being refunded. Wait for that to finish.'); END IF;
  base := jsonb_build_object('sale_id', l.sale_id, 'payment_id', l.payment_id, 'event_id', l.event_id, 'razorpay_payment_id', p_razorpay_payment_id,
    'reason', btrim(p_reason), 'source', 'live', 'actor_id', auth.uid());
  PERFORM public.post_journal(gen_random_uuid(), jsonb_build_array(
    base || jsonb_build_object('entry_type', 'customer_refund', 'account_kind', 'clearing', 'amount', -l.clearing, 'idempotency_key', 'refundloss:' || p_razorpay_payment_id || ':' || l.sent || ':clearing'),
    base || jsonb_build_object('entry_type', 'refund_excess', 'account_kind', 'platform', 'amount', l.clearing, 'idempotency_key', 'refundloss:' || p_razorpay_payment_id || ':' || l.sent || ':platform')));
  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (auth.uid(), 'refund_loss_accepted', 'payment', l.payment_id, jsonb_build_object('razorpay_payment_id', p_razorpay_payment_id, 'amount', -l.clearing, 'reason', btrim(p_reason)));
  UPDATE public.admin_alerts SET status = 'resolved', resolved_at = clock_timestamp()
  WHERE status IN ('open', 'acknowledged') AND details->>'razorpay_payment_id' = p_razorpay_payment_id AND details->>'action' = 'record_refund';
  RETURN jsonb_build_object('ok', true, 'amount', -l.clearing);
END $$;

-- LED 14, REC 1: captured minus refunded at Razorpay against the journal, payment by payment.
-- Returns our payments that differ. p_final: everything Razorpay knows has been recorded, so a difference is an alert.
CREATE FUNCTION public.compare_provider_payments(p_items jsonb, p_final boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE i record; l record; v_net bigint; bad jsonb := '[]'; n int := 0;
BEGIN
  FOR i IN SELECT * FROM jsonb_to_recordset(p_items) AS x(id text, order_id text, amount bigint, refunded bigint) LOOP
    SELECT * INTO l FROM public.capture_ledger(i.id);
    CONTINUE WHEN l.sale_id IS NULL AND l.captured = 0 AND l.sent = 0
      AND NOT EXISTS (SELECT 1 FROM public.payment_orders WHERE razorpay_order_id = i.order_id)
      AND NOT EXISTS (SELECT 1 FROM public.payments WHERE razorpay_order_id = i.order_id OR razorpay_payment_id = i.id);
    n := n + 1; v_net := i.amount - COALESCE(i.refunded, 0);
    INSERT INTO public.provider_payment_checks (razorpay_payment_id, provider_net, journal_net) VALUES (i.id, v_net, l.net)
    ON CONFLICT (razorpay_payment_id) DO UPDATE SET provider_net = EXCLUDED.provider_net, journal_net = EXCLUDED.journal_net, checked_at = clock_timestamp();
    IF v_net = l.net AND l.sent = COALESCE(i.refunded, 0) THEN   -- in and out both, not only what is left
      UPDATE public.admin_alerts SET status = 'resolved', resolved_at = clock_timestamp()
      WHERE status IN ('open', 'acknowledged') AND details->>'dedupe_key' = 'journal_diff:' || i.id;
    ELSE
      bad := bad || jsonb_build_object('id', i.id, 'razorpay', v_net, 'journal', l.net);
      IF p_final AND NOT EXISTS (SELECT 1 FROM public.admin_alerts WHERE status IN ('open', 'acknowledged') AND details->>'dedupe_key' = 'journal_diff:' || i.id) THEN
        INSERT INTO public.admin_alerts (severity, category, title, details)
        VALUES ('critical', 'payment', 'The journal does not match Razorpay', jsonb_build_object('dedupe_key', 'journal_diff:' || i.id,
          'razorpay_payment_id', i.id, 'kept_at_razorpay', v_net, 'kept_in_journal', l.net, 'refunded_at_razorpay', COALESCE(i.refunded, 0), 'refunded_in_journal', l.sent));
      END IF;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'compared', n, 'different', bad);
END $$;

-- Older payments, the longest unchecked first; recent ones are read from Razorpay every time.
CREATE FUNCTION public.list_payments_to_compare(p_limit int DEFAULT 25)
RETURNS TABLE (razorpay_payment_id text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT k.id FROM (SELECT s.razorpay_payment_id AS id FROM public.payment_sales s WHERE s.gross_amount > 0 AND s.razorpay_payment_id LIKE 'pay\_%'
    UNION SELECT j.razorpay_payment_id FROM public.financial_journal j WHERE j.razorpay_payment_id LIKE 'pay\_%'
    UNION SELECT h.razorpay_payment_id FROM public.payment_refund_history h WHERE h.razorpay_payment_id LIKE 'pay\_%'
    UNION SELECT p.razorpay_payment_id FROM public.payments p WHERE p.razorpay_payment_id LIKE 'pay\_%') k
  LEFT JOIN public.provider_payment_checks c ON c.razorpay_payment_id = k.id
  WHERE c.checked_at IS NULL OR c.checked_at < now() - interval '6 hours' OR c.provider_net <> c.journal_net
  ORDER BY c.checked_at NULLS FIRST LIMIT LEAST(GREATEST(p_limit, 1), 100)
$$;

DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN (
    'capture_ledger', 'lock_capture', 'refund_recorded', 'capture_refunded_total', 'record_unbooked_capture', 'guard_sale_of_unbooked_capture', 'post_refund_change',
    'note_provider_refund', 'post_processed_refund', 'settle_payment_refund', 'settle_payment_refund_base', 'complete_capture_refund', 'complete_capture_refund_base',
    'record_provider_refund', 'list_returned_refunds_owed', 'admin_accept_refund_loss', 'compare_provider_payments', 'list_payments_to_compare') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION public.admin_accept_refund_loss(text, text) TO authenticated;
