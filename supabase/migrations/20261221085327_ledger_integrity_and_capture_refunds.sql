-- ============================================================================
-- CLUVO — Financial ledger integrity + capture-only refund obligations
--
-- 1. Refund obligations become immutable after insert except provider/lifecycle
--    status fields. Deletion is blocked.
-- 2. Audit ledgers are append-only (PII scrub via one controlled RPC only).
-- 3. Ledger links use RESTRICT instead of CASCADE.
-- 4. Anon/authenticated DML grants are removed from financial/audit tables.
-- 5. Extra-capture refunds get a unified obligation claim/complete lifecycle
--    stored in payment_refund_history and linked to a payment_order.
-- ============================================================================

ALTER TABLE public.payment_refund_history
  ADD COLUMN IF NOT EXISTS refund_claim_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refund_attempt_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE public.payment_refund_history
  DROP CONSTRAINT IF EXISTS payment_refund_history_payment_id_fkey,
  DROP CONSTRAINT IF EXISTS payment_refund_history_registration_id_fkey,
  DROP CONSTRAINT IF EXISTS payment_refund_history_payment_order_id_fkey;

ALTER TABLE public.payment_refund_history
  ADD CONSTRAINT payment_refund_history_payment_id_fkey
    FOREIGN KEY (payment_id) REFERENCES public.payments(id) ON DELETE RESTRICT,
  ADD CONSTRAINT payment_refund_history_registration_id_fkey
    FOREIGN KEY (registration_id) REFERENCES public.registrations(id) ON DELETE RESTRICT,
  ADD CONSTRAINT payment_refund_history_payment_order_id_fkey
    FOREIGN KEY (payment_order_id) REFERENCES public.payment_orders(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_payment_refund_history_order
  ON public.payment_refund_history (payment_order_id)
  WHERE payment_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payment_refund_history_capture_state
  ON public.payment_refund_history (source, refund_status)
  WHERE source = 'extra_capture';

-- ----------------------------------------------------------------------------
-- Refund ledger immutability guard
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_refund_history_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Refund ledger is append-only: DELETE on payment_refund_history is not allowed';
  END IF;

  IF NEW.payment_id IS DISTINCT FROM OLD.payment_id
     OR NEW.registration_id IS DISTINCT FROM OLD.registration_id
     OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.payment_order_id IS DISTINCT FROM OLD.payment_order_id
     OR NEW.sale_id IS DISTINCT FROM OLD.sale_id
     OR NEW.community_id IS DISTINCT FROM OLD.community_id
     OR NEW.amount IS DISTINCT FROM OLD.amount
     OR NEW.payment_amount IS DISTINCT FROM OLD.payment_amount
     OR NEW.platform_fee IS DISTINCT FROM OLD.platform_fee
     OR NEW.refund_amount IS DISTINCT FROM OLD.refund_amount
     OR NEW.fee_kept IS DISTINCT FROM OLD.fee_kept
     OR NEW.organizer_clawed IS DISTINCT FROM OLD.organizer_clawed
     OR NEW.platform_coupon_cost_reversed IS DISTINCT FROM OLD.platform_coupon_cost_reversed
     OR NEW.refund_reason IS DISTINCT FROM OLD.refund_reason
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.requested_at IS DISTINCT FROM OLD.requested_at THEN
    RAISE EXCEPTION 'Refund ledger financial terms are immutable after obligation creation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_refund_history_mutation ON public.payment_refund_history;
CREATE TRIGGER trg_guard_refund_history_mutation
  BEFORE UPDATE OR DELETE ON public.payment_refund_history
  FOR EACH ROW EXECUTE FUNCTION public.guard_refund_history_mutation();

-- ----------------------------------------------------------------------------
-- Audit logs append-only. payment_audit_log details may be PII-scrubbed only
-- through the controlled service-role RPC below.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_audit_append_only()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND TG_TABLE_NAME = 'payment_audit_log'
     AND current_setting('app.allow_payment_audit_scrub', true) = 'on'
     AND NEW.id = OLD.id
     AND NEW.action = OLD.action
     AND NEW.payment_id IS NOT DISTINCT FROM OLD.payment_id
     AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Audit ledger is append-only: % on % is not allowed', TG_OP, TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_payment_audit_append_only ON public.payment_audit_log;
CREATE TRIGGER trg_guard_payment_audit_append_only
  BEFORE UPDATE OR DELETE ON public.payment_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.guard_audit_append_only();

DROP TRIGGER IF EXISTS trg_guard_audit_log_append_only ON public.audit_log;
CREATE TRIGGER trg_guard_audit_log_append_only
  BEFORE UPDATE OR DELETE ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.guard_audit_append_only();

CREATE OR REPLACE FUNCTION public.scrub_payment_audit_details(p_updates JSONB)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row JSONB;
  v_count INTEGER := 0;
BEGIN
  IF p_updates IS NULL OR jsonb_typeof(p_updates) <> 'array' THEN
    RETURN 0;
  END IF;
  PERFORM set_config('app.allow_payment_audit_scrub', 'on', true);
  FOR v_row IN SELECT value FROM jsonb_array_elements(p_updates) LOOP
    IF v_row ? 'id' AND v_row ? 'details' THEN
      UPDATE public.payment_audit_log
      SET details = v_row->'details'
      WHERE id = (v_row->>'id')::UUID;
      v_count := v_count + 1;
    END IF;
  END LOOP;
  PERFORM set_config('app.allow_payment_audit_scrub', 'off', true);
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.scrub_payment_audit_details(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.scrub_payment_audit_details(JSONB) TO service_role;

-- ----------------------------------------------------------------------------
-- Remove client DML from financial, ledger, audit and coupon tables.
-- SELECT policies remain for the existing scoped read surfaces.
-- ----------------------------------------------------------------------------
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON
  public.payments,
  public.payment_sales,
  public.payment_refund_history,
  public.payment_audit_log,
  public.audit_log,
  public.refund_clawbacks,
  public.refund_task_queue,
  public.refund_workflows,
  public.payment_orders,
  public.coupons,
  public.coupon_scopes,
  public.coupon_redemptions,
  public.platform_pricing_config
FROM anon, authenticated;

-- ----------------------------------------------------------------------------
-- Capture-only refund obligations (extra captures / amount mismatches)
-- These never touch booking status, sale ledger, wallet or coupon state.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_capture_refund(
  p_payment_order_id UUID,
  p_reason TEXT,
  p_amount INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.payment_orders%ROWTYPE;
  v_payment public.payments%ROWTYPE;
  v_hist public.payment_refund_history%ROWTYPE;
  v_amount INTEGER;
  v_attempt INTEGER;
BEGIN
  IF p_reason IS NULL OR p_reason NOT IN ('duplicate_capture', 'capture_amount_mismatch') THEN
    RETURN jsonb_build_object('error', 'Invalid extra-capture refund reason');
  END IF;

  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_payment_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment order not found');
  END IF;
  IF v_order.razorpay_payment_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Extra capture has no provider payment id');
  END IF;

  v_amount := GREATEST(COALESCE(v_order.captured_amount, 0), 0);
  IF v_amount <= 0 THEN
    v_amount := GREATEST(COALESCE(v_order.amount, 0), 0);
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
  WHERE payment_order_id = v_order.id AND source = 'extra_capture'
  ORDER BY created_at DESC LIMIT 1 FOR UPDATE;

  IF FOUND THEN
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
      'razorpay_payment_id', v_order.razorpay_payment_id, 'attempt', v_attempt, 'reason', p_reason
    ));

    RETURN jsonb_build_object(
      'ok', true, 'obligation_id', v_hist.id,
      'razorpay_payment_id', v_order.razorpay_payment_id,
      'refund_amount', v_amount, 'attempt', v_attempt,
      'provider_order_id', v_order.razorpay_order_id
    );
  END IF;

  INSERT INTO public.payment_refund_history (
    payment_id, registration_id, event_id, payment_order_id, community_id,
    amount, payment_amount, platform_fee, refund_amount, fee_kept,
    organizer_clawed, platform_coupon_cost_reversed,
    refund_status, refund_reason, currency, source,
    refund_claim_at, refund_attempt_count, requested_at, created_at, updated_at
  ) VALUES (
    v_order.payment_id, v_order.registration_id, v_order.event_id, v_order.id, v_order.community_id,
    v_amount, COALESCE(v_payment.amount, v_order.amount), 0, v_amount, 0,
    0, 0,
    'requested', p_reason, v_order.currency, 'extra_capture',
    now(), 1, now(), now(), now()
  ) RETURNING * INTO v_hist;

  INSERT INTO public.payment_audit_log (action, payment_id, details)
  VALUES ('capture_refund_obligation_created', v_order.payment_id, jsonb_build_object(
    'obligation_id', v_hist.id, 'payment_order_id', v_order.id,
    'razorpay_payment_id', v_order.razorpay_payment_id,
    'refund_amount', v_amount, 'reason', p_reason
  ));

  RETURN jsonb_build_object(
    'ok', true, 'obligation_id', v_hist.id,
    'razorpay_payment_id', v_order.razorpay_payment_id,
    'refund_amount', v_amount, 'attempt', 1,
    'provider_order_id', v_order.razorpay_order_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_capture_refund(
  p_obligation_id UUID,
  p_success BOOLEAN,
  p_refund_id TEXT DEFAULT NULL,
  p_status TEXT DEFAULT NULL,
  p_amount INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_hist public.payment_refund_history%ROWTYPE;
  v_status TEXT;
BEGIN
  SELECT * INTO v_hist FROM public.payment_refund_history
  WHERE id = p_obligation_id AND source = 'extra_capture'
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Capture refund obligation not found');
  END IF;

  IF v_hist.refund_status = 'processed' THEN
    RETURN jsonb_build_object(
      'ok', true, 'settled', true, 'already_settled', true,
      'obligation_id', v_hist.id, 'razorpay_refund_id', v_hist.razorpay_refund_id
    );
  END IF;

  IF NOT COALESCE(p_success, false) THEN
    UPDATE public.payment_refund_history
    SET refund_status = 'failed',
        razorpay_refund_id = COALESCE(p_refund_id, razorpay_refund_id),
        refund_claim_at = NULL,
        updated_at = now()
    WHERE id = v_hist.id;
    INSERT INTO public.payment_audit_log (action, payment_id, details)
    VALUES ('capture_refund_failed', v_hist.payment_id, jsonb_build_object(
      'obligation_id', v_hist.id, 'refund_id', p_refund_id,
      'reason', v_hist.refund_reason, 'note', 'Refund remains owed and will be retried'
    ));
    RETURN jsonb_build_object('ok', true, 'settled', false, 'owed', true, 'obligation_id', v_hist.id);
  END IF;

  v_status := COALESCE(NULLIF(p_status, ''), 'processed');
  IF v_status NOT IN ('processed', 'pending', 'queued') THEN
    v_status := 'pending';
  END IF;

  UPDATE public.payment_refund_history
  SET refund_status = v_status,
      razorpay_refund_id = COALESCE(p_refund_id, razorpay_refund_id),
      refund_claim_at = CASE WHEN v_status = 'processed' THEN NULL ELSE refund_claim_at END,
      processed_at = CASE WHEN v_status = 'processed' THEN COALESCE(processed_at, now()) ELSE processed_at END,
      updated_at = now()
  WHERE id = v_hist.id;

  INSERT INTO public.payment_audit_log (action, payment_id, details)
  VALUES (CASE WHEN v_status = 'processed' THEN 'capture_refund_settled' ELSE 'capture_refund_issued' END,
          v_hist.payment_id, jsonb_build_object(
    'obligation_id', v_hist.id, 'payment_order_id', v_hist.payment_order_id,
    'refund_id', p_refund_id, 'refund_status', v_status,
    'refund_amount', v_hist.refund_amount, 'reason', v_hist.refund_reason
  ));

  RETURN jsonb_build_object(
    'ok', true, 'settled', v_status = 'processed', 'obligation_id', v_hist.id,
    'razorpay_refund_id', COALESCE(p_refund_id, v_hist.razorpay_refund_id),
    'refund_status', v_status
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_capture_refund(UUID, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_capture_refund(UUID, BOOLEAN, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_capture_refund(UUID, TEXT, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_capture_refund(UUID, BOOLEAN, TEXT, TEXT, INTEGER) TO service_role;
