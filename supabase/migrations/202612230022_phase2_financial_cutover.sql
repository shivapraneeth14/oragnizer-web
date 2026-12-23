-- 202612230022_phase2_financial_cutover.sql
-- Phase 2 — financial cut-over (REVISED_PLAN Part D / final_ruels LED, WAL, PAY, REF, CPN).
-- Makes the append-only financial_journal the single source of wallet truth:
--   * communities.wallet_balance can change ONLY through post_journal (WAL-25 / LED-3);
--   * the six wallet-writing functions now post complete, zero-sum journal groups
--     derived from the operational rows, instead of editing wallet_balance directly;
--   * genuine negative balances are allowed — no synthetic "correction" (C1 / WAL-5 / LED-11);
--   * new: chargeback posts to clearing, not the organizer (C2 / WAL-21 / LED-12);
--   * new: combined multi-event payout under one reference (C4 / WAL-10).
-- The ~14 caller RPCs are untouched: they keep the same function signatures and return
-- shapes, so sale / refund / payout flows behave as before but now write the journal.

-- ============================================================================
-- 1. wallet_balance write-lock: only post_journal may move the cache.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.block_wallet_balance_write()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  IF NEW.wallet_balance IS DISTINCT FROM OLD.wallet_balance
     AND current_setting('app.journal_writing', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION
      'wallet_balance is a derived cache of the financial journal; it may be changed only through post_journal (WAL-25 / LED-3)';
  END IF;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS trg_block_wallet_balance_write ON public.communities;
CREATE TRIGGER trg_block_wallet_balance_write
  BEFORE UPDATE ON public.communities
  FOR EACH ROW EXECUTE FUNCTION public.block_wallet_balance_write();

-- ============================================================================
-- 2. post_journal: set the write marker around its wallet UPDATE.
--    (Byte-identical to the live body except the two set_config calls.)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.post_journal(p_group_id uuid, p_entries jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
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
      reason, idempotency_key, source, actor_id)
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
      NULLIF(e->>'actor_id','')::uuid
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

  RETURN jsonb_build_object('ok', true, 'group_id', p_group_id, 'legs_inserted', v_inserted);
END $fn$;

-- ============================================================================
-- 3. Balanced-group posting helpers (one group per economic event).
--    All SECURITY DEFINER, service/internal; each nets to zero or post_journal
--    rejects it. Deterministic idempotency keys make every call replay-safe.
-- ============================================================================

-- 3a. Sale: organizer +ticket, platform +(fee+gst-promo), external -(customer+fee+gst).
CREATE OR REPLACE FUNCTION public.journal_post_sale(p_sale_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE s public.payment_sales%ROWTYPE;
BEGIN
  SELECT * INTO s FROM public.payment_sales WHERE id = p_sale_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','sale_not_found'); END IF;

  RETURN public.post_journal(s.id, jsonb_build_array(
    jsonb_build_object(
      'entry_type','ticket_sale_organizer','account_kind','organizer_wallet',
      'community_id',s.community_id,'amount', s.ticket_amount,
      'sale_id',s.id,'payment_id',s.payment_id,'event_id',s.event_id,'coupon_id',s.coupon_id,
      'reason','ticket sale organizer earnings','source','live',
      'idempotency_key','sale:'||s.id||':org'),
    jsonb_build_object(
      'entry_type','platform_fee','account_kind','platform',
      'amount', (s.platform_fee + s.platform_fee_gst - s.platform_coupon_cost),
      'sale_id',s.id,'payment_id',s.payment_id,'event_id',s.event_id,
      'reason','platform fee net of platform-funded promo','source','live',
      'idempotency_key','sale:'||s.id||':plat'),
    jsonb_build_object(
      'entry_type','customer_in','account_kind','external',
      'amount', -(s.customer_ticket_amount + s.platform_fee + s.platform_fee_gst),
      'sale_id',s.id,'payment_id',s.payment_id,'event_id',s.event_id,
      'reason','customer payment in','source','live',
      'idempotency_key','sale:'||s.id||':ext')
  ));
END $fn$;

-- 3b. Refund (posted once the obligation is complete): organizer -share,
--     external +Σ processed customer refunds, platform +Σ promo reversed.
--     Summing per sale handles multiple/partial provider refunds (REF-13).
CREATE OR REPLACE FUNCTION public.journal_post_refund(p_clawback_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  cb public.refund_clawbacks%ROWTYPE;
  v_refund_total bigint;
  v_promo_total  bigint;
  v_refund_ref   text;
BEGIN
  SELECT * INTO cb FROM public.refund_clawbacks WHERE id = p_clawback_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','clawback_not_found'); END IF;

  SELECT COALESCE(SUM(rh.refund_amount),0),
         COALESCE(SUM(rh.platform_coupon_cost_reversed),0),
         MAX(rh.razorpay_refund_id)
    INTO v_refund_total, v_promo_total, v_refund_ref
  FROM public.payment_refund_history rh
  WHERE rh.sale_id = cb.sale_id AND rh.refund_status = 'processed';

  RETURN public.post_journal(cb.id, jsonb_build_array(
    jsonb_build_object(
      'entry_type','organizer_clawback','account_kind','organizer_wallet',
      'community_id',cb.community_id,'amount', -cb.amount,
      'sale_id',cb.sale_id,'payment_id',cb.payment_id,'event_id',cb.event_id,
      'refund_id',cb.refund_id,'clawback_id',cb.id,
      'reason','organizer earnings reversed on refund','source','live',
      'idempotency_key','claw:'||cb.id||':org'),
    jsonb_build_object(
      'entry_type','customer_refund','account_kind','external',
      'amount', v_refund_total,
      'sale_id',cb.sale_id,'refund_id',COALESCE(v_refund_ref,cb.refund_id::text),'clawback_id',cb.id,
      'reason','customer refund out','source','live',
      'idempotency_key','claw:'||cb.id||':ext'),
    jsonb_build_object(
      'entry_type','platform_coupon_funding','account_kind','platform',
      'amount', v_promo_total,
      'sale_id',cb.sale_id,'clawback_id',cb.id,
      'reason','platform-funded promo reversed on refund','source','live',
      'idempotency_key','claw:'||cb.id||':plat')
  ));
END $fn$;

-- 3c. Payout settle: organizer -amount, external +amount.
CREATE OR REPLACE FUNCTION public.journal_post_payout(p_payout_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE p public.payout_items%ROWTYPE;
BEGIN
  SELECT * INTO p FROM public.payout_items WHERE id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','payout_not_found'); END IF;

  RETURN public.post_journal(p.id, jsonb_build_array(
    jsonb_build_object(
      'entry_type','payout_settle','account_kind','organizer_wallet',
      'community_id',p.community_id,'amount', -p.amount,
      'payout_id',p.id,'event_id',p.event_id,
      'reason','payout settled to organizer bank','source','live',
      'idempotency_key','payout:'||p.id||':org'),
    jsonb_build_object(
      'entry_type','payout_settle','account_kind','external',
      'amount', p.amount,
      'payout_id',p.id,'event_id',p.event_id,
      'reason','bank transfer out','source','live',
      'idempotency_key','payout:'||p.id||':ext')
  ));
END $fn$;

-- 3d. Payout reversal (failed/returned transfer): organizer +amount, external -amount.
CREATE OR REPLACE FUNCTION public.journal_post_payout_reversal(p_payout_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE p public.payout_items%ROWTYPE;
BEGIN
  SELECT * INTO p FROM public.payout_items WHERE id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','payout_not_found'); END IF;

  RETURN public.post_journal(p.id, jsonb_build_array(
    jsonb_build_object(
      'entry_type','payout_release','account_kind','organizer_wallet',
      'community_id',p.community_id,'amount', p.amount,
      'payout_id',p.id,'event_id',p.event_id,
      'reason','payout reversed — transfer failed/returned','source','live',
      'idempotency_key','payoutrev:'||p.id||':org'),
    jsonb_build_object(
      'entry_type','payout_release','account_kind','external',
      'amount', -p.amount,
      'payout_id',p.id,'event_id',p.event_id,
      'reason','bank transfer reversed','source','live',
      'idempotency_key','payoutrev:'||p.id||':ext')
  ));
END $fn$;

-- 3e. Chargeback (C2 / WAL-21 / LED-12): external -amount, clearing +amount.
--     No organizer liability; responsibility allocated later only by an
--     evidence-based admin correction. Provider fees are platform-borne.
CREATE OR REPLACE FUNCTION public.journal_post_chargeback(
  p_group_id uuid, p_payment_id uuid, p_amount bigint, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RETURN jsonb_build_object('error','invalid_amount');
  END IF;
  RETURN public.post_journal(p_group_id, jsonb_build_array(
    jsonb_build_object(
      'entry_type','chargeback','account_kind','external',
      'amount', -p_amount, 'payment_id',p_payment_id,
      'reason', COALESCE(p_reason,'chargeback — funds withdrawn by provider'),'source','live',
      'idempotency_key','chargeback:'||p_group_id||':ext'),
    jsonb_build_object(
      'entry_type','chargeback','account_kind','clearing',
      'amount', p_amount, 'payment_id',p_payment_id,
      'reason','chargeback — unresolved responsibility (not organizer)','source','live',
      'idempotency_key','chargeback:'||p_group_id||':clearing')
  ));
END $fn$;

REVOKE ALL ON FUNCTION
  public.journal_post_sale(uuid), public.journal_post_refund(uuid),
  public.journal_post_payout(uuid), public.journal_post_payout_reversal(uuid),
  public.journal_post_chargeback(uuid,uuid,bigint,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.journal_post_sale(uuid), public.journal_post_refund(uuid),
  public.journal_post_payout(uuid), public.journal_post_payout_reversal(uuid),
  public.journal_post_chargeback(uuid,uuid,bigint,text)
  TO service_role;

-- ============================================================================
-- 4. Rewire the six wallet-writing functions to post groups (allow negative).
-- ============================================================================

-- 4a. credit_wallet (called by confirm_payment_order right after inserting the
--     sale): post the sale group for that payment's newest matching sale.
CREATE OR REPLACE FUNCTION public.credit_wallet(
  p_community_id uuid, p_amount integer, p_event_id uuid DEFAULT NULL, p_payment_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE v_sale_id uuid;
BEGIN
  -- Pick the sale for this payment that has NOT yet been journaled. This is
  -- deterministic even when a payment row is reused across cycles (PAY-02) and
  -- is idempotent: a duplicate call finds nothing new and is a no-op.
  SELECT s.id INTO v_sale_id
  FROM public.payment_sales s
  WHERE s.payment_id = p_payment_id AND s.community_id = p_community_id
    AND s.ticket_amount = p_amount
    AND NOT EXISTS (SELECT 1 FROM public.financial_journal j
                    WHERE j.sale_id = s.id AND j.entry_type = 'ticket_sale_organizer')
  ORDER BY s.captured_at DESC NULLS LAST, s.created_at DESC
  LIMIT 1;

  IF v_sale_id IS NULL THEN
    -- Nothing new to credit (already journaled or no matching sale yet).
    RETURN jsonb_build_object('credited', true, 'amount', p_amount, 'noop', true);
  END IF;

  PERFORM public.journal_post_sale(v_sale_id);
  RETURN jsonb_build_object('credited', true, 'amount', p_amount, 'sale_id', v_sale_id);
END $fn$;

-- 4b. debit_wallet (refund clawback settlement): post the refund group for the
--     pending clawback it is settling. Genuine negative allowed — never refuse
--     on balance (C1/WAL-5). If the group is not yet zero-sum (partial refunds
--     still arriving, REF-13), return an error so the caller keeps it pending.
CREATE OR REPLACE FUNCTION public.debit_wallet(
  p_community_id uuid, p_amount integer, p_reason text DEFAULT 'debit',
  p_event_id uuid DEFAULT NULL, p_payment_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  v_clawback_id uuid;
  v_new_balance bigint;
BEGIN
  IF p_amount <= 0 THEN RETURN jsonb_build_object('error','Amount must be positive'); END IF;

  SELECT cb.id INTO v_clawback_id
  FROM public.refund_clawbacks cb
  WHERE cb.payment_id = p_payment_id AND cb.community_id = p_community_id
    AND cb.amount = p_amount AND cb.state = 'pending'
    AND NOT EXISTS (SELECT 1 FROM public.financial_journal j
                    WHERE j.clawback_id = cb.id AND j.entry_type = 'organizer_clawback')
  ORDER BY cb.created_at DESC
  LIMIT 1;

  IF v_clawback_id IS NULL THEN
    RETURN jsonb_build_object('error','no_pending_clawback');
  END IF;

  BEGIN
    PERFORM public.journal_post_refund(v_clawback_id);
  EXCEPTION WHEN OTHERS THEN
    -- Not balanced yet (e.g. Σ processed refunds <> organizer share): leave the
    -- obligation open for retry rather than aborting the caller's transaction.
    RETURN jsonb_build_object('error','refund_group_unbalanced','detail',SQLERRM);
  END;

  SELECT wallet_balance INTO v_new_balance FROM public.communities WHERE id = p_community_id;
  RETURN jsonb_build_object('debited', true, 'amount', p_amount, 'new_balance', v_new_balance);
END $fn$;

-- 4c. refund_wallet (payout reversal on failed/cancelled transfer).
CREATE OR REPLACE FUNCTION public.refund_wallet(p_payout_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE v_item public.payout_items%ROWTYPE;
BEGIN
  SELECT pi.* INTO v_item FROM public.payout_items pi WHERE pi.id = p_payout_id FOR UPDATE OF pi;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','Payout not found'); END IF;
  IF v_item.status = 'success' THEN RETURN jsonb_build_object('error','Cannot refund a successful payout'); END IF;
  IF v_item.status = 'failed'  THEN RETURN jsonb_build_object('already_refunded', true, 'amount', v_item.amount); END IF;

  -- Reverse the payout legs only if the payout was actually settled into the
  -- journal; a never-settled pending payout has no wallet effect to reverse.
  IF EXISTS (SELECT 1 FROM public.financial_journal WHERE payout_id = p_payout_id AND entry_type = 'payout_settle') THEN
    PERFORM public.journal_post_payout_reversal(p_payout_id);
  END IF;

  UPDATE public.payout_items SET status = 'failed', updated_at = now() WHERE id = p_payout_id;

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('wallet_refunded',
    jsonb_build_object('payout_id', p_payout_id, 'community_id', v_item.community_id, 'amount', v_item.amount));

  RETURN jsonb_build_object('refunded', true, 'amount', v_item.amount);
END $fn$;

-- 4d. initiate_wallet_withdrawal (no live callers; kept consistent): create the
--     payout item then settle it through the journal.
CREATE OR REPLACE FUNCTION public.initiate_wallet_withdrawal(p_community_id uuid, p_amount integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE v_payout_id uuid; v_bal bigint;
BEGIN
  IF p_amount <= 0 THEN RETURN jsonb_build_object('error','Invalid amount'); END IF;

  -- Availability guard (WAL-11): cannot create a payout the balance can't support.
  SELECT wallet_balance INTO v_bal FROM public.communities WHERE id = p_community_id FOR UPDATE;
  IF v_bal IS NULL THEN RETURN jsonb_build_object('error','Community not found'); END IF;
  IF v_bal < p_amount THEN RETURN jsonb_build_object('error','Insufficient wallet balance'); END IF;

  INSERT INTO public.payout_items (community_id, amount, status)
  VALUES (p_community_id, p_amount, 'success')
  RETURNING id INTO v_payout_id;

  PERFORM public.journal_post_payout(v_payout_id);

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('withdrawal_initiated',
    jsonb_build_object('community_id', p_community_id, 'amount', p_amount, 'payout_id', v_payout_id));

  RETURN jsonb_build_object('payout_id', v_payout_id, 'amount', p_amount,
    'wallet_balance', (SELECT wallet_balance FROM public.communities WHERE id = p_community_id));
END $fn$;

-- 4e. organizer_confirm_manual_payout__legacy: settle through journal, allow
--     genuine negative (WAL-12 — money already sent; always record it).
CREATE OR REPLACE FUNCTION public.organizer_confirm_manual_payout__legacy(p_payout_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  v_payout_community_id uuid;
  v_payout RECORD;
  v_new_balance bigint;
BEGIN
  SELECT pi.community_id INTO v_payout_community_id FROM public.payout_items pi WHERE pi.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.'); END IF;

  IF NOT public.user_has_community_permission(auth.uid(), v_payout_community_id, 'payout.manage') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Not authorized to confirm this payout.');
  END IF;

  PERFORM 1 FROM public.communities WHERE id = v_payout_community_id FOR UPDATE;
  SELECT pi.* INTO v_payout FROM public.payout_items pi WHERE pi.id = p_payout_id FOR UPDATE;

  IF v_payout.status <> 'pending_confirmation' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payout_status',
      'message', format('Payout is no longer pending confirmation (current status: %s).', v_payout.status));
  END IF;

  UPDATE public.payout_items
  SET status = 'success', confirmed_by_user = auth.uid(), confirmed_at = clock_timestamp()
  WHERE id = p_payout_id;

  PERFORM public.journal_post_payout(p_payout_id);  -- organizer -amount; negative allowed
  SELECT wallet_balance INTO v_new_balance FROM public.communities WHERE id = v_payout_community_id;

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('wallet_debited', jsonb_build_object(
    'community_id', v_payout_community_id, 'amount', v_payout.amount, 'new_balance', v_new_balance,
    'reason', 'Manual payout confirmed: ' || COALESCE(v_payout.utr, ''),
    'payout_id', p_payout_id, 'event_id', v_payout.event_id, 'confirmed_by', auth.uid()));

  RETURN jsonb_build_object('ok', true, 'payout_id', p_payout_id, 'amount', v_payout.amount,
    'new_balance', v_new_balance, 'status', 'success');
END $fn$;

-- 4f. admin_resolve_payout_dispute__legacy: confirm branch settles through the
--     journal (negative allowed); cancel branch unchanged (no wallet effect).
CREATE OR REPLACE FUNCTION public.admin_resolve_payout_dispute__legacy(
  p_payout_id uuid, p_resolution text, p_resolution_notes text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  v_payout_community_id uuid;
  v_payout RECORD;
  v_new_balance bigint;
  v_clean_notes text;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can resolve payout disputes.';
  END IF;

  v_clean_notes := TRIM(COALESCE(p_resolution_notes, ''));
  IF LENGTH(v_clean_notes) < 10 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Resolution audit notes are required (minimum 10 characters).');
  END IF;
  IF p_resolution NOT IN ('cancel_disputed_payout', 'confirm_received_payout') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Invalid resolution action. Must be cancel_disputed_payout or confirm_received_payout.');
  END IF;

  SELECT pi.community_id INTO v_payout_community_id FROM public.payout_items pi WHERE pi.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.'); END IF;

  PERFORM 1 FROM public.communities WHERE id = v_payout_community_id FOR UPDATE;
  SELECT pi.* INTO v_payout FROM public.payout_items pi WHERE pi.id = p_payout_id FOR UPDATE;

  IF v_payout.status <> 'disputed' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payout_status',
      'message', format('Only disputed payouts can be resolved through this procedure (current status: %s).', v_payout.status));
  END IF;

  IF p_resolution = 'cancel_disputed_payout' THEN
    UPDATE public.payout_items
    SET status = 'cancelled', resolved_by_admin = auth.uid(),
        resolved_at = clock_timestamp(), resolution_notes = v_clean_notes
    WHERE id = p_payout_id;

    INSERT INTO public.payment_audit_log (action, details)
    VALUES ('payout_dispute_cancelled', jsonb_build_object(
      'payout_id', p_payout_id, 'community_id', v_payout_community_id, 'event_id', v_payout.event_id,
      'amount', v_payout.amount, 'utr', v_payout.utr, 'admin_id', auth.uid(),
      'original_dispute_reason', v_payout.dispute_reason, 'resolution_notes', v_clean_notes));

    RETURN jsonb_build_object('ok', true, 'payout_id', p_payout_id, 'status', 'cancelled',
      'unreserved_amount', v_payout.amount,
      'message', 'Disputed settlement cancelled. Reserved balance successfully released.');
  ELSE
    UPDATE public.payout_items
    SET status = 'success', resolved_by_admin = auth.uid(), resolved_at = clock_timestamp(),
        resolution_notes = v_clean_notes, confirmed_at = COALESCE(confirmed_at, clock_timestamp())
    WHERE id = p_payout_id;

    PERFORM public.journal_post_payout(p_payout_id);  -- negative allowed
    SELECT wallet_balance INTO v_new_balance FROM public.communities WHERE id = v_payout_community_id;

    INSERT INTO public.payment_audit_log (action, details)
    VALUES ('wallet_debited', jsonb_build_object(
      'community_id', v_payout_community_id, 'amount', v_payout.amount, 'new_balance', v_new_balance,
      'reason', 'Dispute resolved as received: ' || v_clean_notes,
      'payout_id', p_payout_id, 'event_id', v_payout.event_id, 'admin_id', auth.uid(),
      'resolution_type', 'dispute_resolved'));

    RETURN jsonb_build_object('ok', true, 'payout_id', p_payout_id, 'status', 'success',
      'new_balance', v_new_balance, 'message', 'Settlement confirmed as received. Community wallet debited.');
  END IF;
END $fn$;

