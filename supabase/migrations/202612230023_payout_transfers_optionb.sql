-- =====================================================================
-- Option B: parent payout_transfers + payout_items as allocations
-- One UTR = one transfer. payout_items keep utr/status as SYNCED MIRRORS
-- so availability functions, reconciliation, UI and the Phase-2 journal
-- helpers keep working unchanged. UTR global-uniqueness moves to the parent.
-- =====================================================================

-- ---------- 1. Parent table ----------
CREATE TABLE IF NOT EXISTS public.payout_transfers (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id         uuid NOT NULL REFERENCES public.communities(id),
  beneficiary_id       uuid REFERENCES public.community_beneficiaries(id),
  utr                  text NOT NULL,
  payment_method       text NOT NULL DEFAULT 'IMPS',
  total_amount         bigint NOT NULL CHECK (total_amount > 0),
  status               text NOT NULL DEFAULT 'pending_confirmation'
                         CHECK (status IN ('pending_confirmation','success','disputed','cancelled','failed')),
  replaces_transfer_id uuid REFERENCES public.payout_transfers(id),
  reissue_evidence     text,
  returned_amount      bigint NOT NULL DEFAULT 0,
  recorded_by_admin    uuid,
  confirmed_by_user    uuid,
  confirmed_at         timestamptz,
  resolved_by_admin    uuid,
  resolved_at          timestamptz,
  resolution_notes     text,
  dispute_reason       text,
  admin_notes          text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS payout_transfers_utr_global_unique
  ON public.payout_transfers (upper(btrim(utr)))
  WHERE utr IS NOT NULL AND btrim(utr) <> '';
CREATE INDEX IF NOT EXISTS idx_payout_transfers_community ON public.payout_transfers(community_id);
CREATE INDEX IF NOT EXISTS idx_payout_transfers_status    ON public.payout_transfers(status);

DROP TRIGGER IF EXISTS trg_payout_transfers_updated ON public.payout_transfers;
CREATE TRIGGER trg_payout_transfers_updated BEFORE UPDATE ON public.payout_transfers
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.payout_transfers ENABLE ROW LEVEL SECURITY;

-- ---------- 2. Link allocations to the parent ----------
ALTER TABLE public.payout_items ADD COLUMN IF NOT EXISTS transfer_id uuid REFERENCES public.payout_transfers(id);

-- ---------- 3. Backfill one transfer per existing payout_item (1:1) ----------
DO $backfill$
DECLARE r RECORD; v_tid uuid;
BEGIN
  FOR r IN SELECT * FROM public.payout_items WHERE transfer_id IS NULL LOOP
    INSERT INTO public.payout_transfers (
      community_id, beneficiary_id, utr, payment_method, total_amount, status,
      recorded_by_admin, confirmed_by_user, confirmed_at,
      resolved_by_admin, resolved_at, resolution_notes, dispute_reason, admin_notes,
      created_at, updated_at
    ) VALUES (
      r.community_id, r.beneficiary_id, COALESCE(r.utr,''), COALESCE(r.payment_method,'IMPS'),
      r.amount, r.status,
      r.recorded_by_admin, r.confirmed_by_user, r.confirmed_at,
      r.resolved_by_admin, r.resolved_at, r.resolution_notes, r.dispute_reason, r.admin_notes,
      r.created_at, COALESCE(r.updated_at, now())
    ) RETURNING id INTO v_tid;
    UPDATE public.payout_items SET transfer_id = v_tid WHERE id = r.id;
  END LOOP;
END
$backfill$;

-- Remap reissue chains (item.replaces_payout_id -> transfer.replaces_transfer_id)
UPDATE public.payout_transfers t
SET replaces_transfer_id = old_i.transfer_id
FROM public.payout_items new_i
JOIN public.payout_items old_i ON old_i.id = new_i.replaces_payout_id
WHERE new_i.transfer_id = t.id AND new_i.replaces_payout_id IS NOT NULL;

ALTER TABLE public.payout_items ALTER COLUMN transfer_id SET NOT NULL;

-- ---------- 4. Move UTR uniqueness to the parent ----------
DROP INDEX IF EXISTS public.payout_items_utr_global_unique;
DROP INDEX IF EXISTS public.uq_payout_items_active_transfer;
-- An event may appear at most once per transfer (community-wide = sentinel).
CREATE UNIQUE INDEX IF NOT EXISTS uq_payout_items_transfer_event
  ON public.payout_items (transfer_id, COALESCE(event_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX IF NOT EXISTS idx_payout_items_transfer ON public.payout_items (transfer_id);

GRANT ALL ON public.payout_transfers TO service_role;

-- ---------- RLS: admins & payout-viewers may read transfers; writes via RPC/service_role only ----------
DROP POLICY IF EXISTS payout_transfers_admin_read ON public.payout_transfers;
CREATE POLICY payout_transfers_admin_read ON public.payout_transfers
  FOR SELECT TO authenticated
  USING (public.is_admin_user() OR public.user_has_community_permission(auth.uid(), community_id, 'payout.view'));

-- =====================================================================
-- Option B RPCs — all lifecycle operations act on the PARENT transfer and
-- mirror status onto every allocation (payout_items) so availability,
-- reconciliation and the journal keep working. One transfer_settle per
-- allocation on success. UTR uniqueness enforced on payout_transfers.
-- =====================================================================

-- Drop the old 4-arg reissue overloads so PostgREST cannot match stale logic.
DROP FUNCTION IF EXISTS public.admin_reissue_disputed_payout(uuid, text, text, text);
DROP FUNCTION IF EXISTS public.admin_reissue_disputed_payout__legacy(uuid, text, text, text);

-- ---------- RECORD single-event / community payout ----------
CREATE OR REPLACE FUNCTION public.admin_record_manual_payout__legacy(
  p_community_id uuid, p_amount integer, p_utr text,
  p_payment_method text DEFAULT 'IMPS', p_event_id uuid DEFAULT NULL, p_admin_notes text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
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
END $fn$;

-- ---------- RECORD combined multi-event payout (one UTR, N allocations) ----------
CREATE OR REPLACE FUNCTION public.admin_record_combined_payout__legacy(
  p_community_id uuid, p_allocations jsonb, p_utr text,
  p_payment_method text DEFAULT 'IMPS', p_admin_notes text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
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

  -- Validate every allocation; lock & check each event; accumulate total.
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
END $fn$;

CREATE OR REPLACE FUNCTION public.admin_record_combined_payout(
  p_community_id uuid, p_allocations jsonb, p_utr text,
  p_payment_method text DEFAULT 'IMPS', p_admin_notes text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE v_result jsonb;
BEGIN
  BEGIN
    v_result := public.admin_record_combined_payout__legacy(p_community_id, p_allocations, p_utr, p_payment_method, p_admin_notes);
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

-- ---------- ORGANIZER CONFIRM (entire transfer) ----------
CREATE OR REPLACE FUNCTION public.organizer_confirm_manual_payout__legacy(p_payout_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE v_tid uuid; v_comm uuid; v_t RECORD; v_item RECORD; v_new_balance bigint;
BEGIN
  SELECT pi.transfer_id, pi.community_id INTO v_tid, v_comm FROM public.payout_items pi WHERE pi.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.'); END IF;
  IF NOT public.user_has_community_permission(auth.uid(), v_comm, 'payout.manage') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Not authorized to confirm this payout.'); END IF;

  PERFORM 1 FROM public.communities WHERE id = v_comm FOR UPDATE;
  SELECT * INTO v_t FROM public.payout_transfers WHERE id = v_tid FOR UPDATE;
  IF v_t.status <> 'pending_confirmation' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payout_status',
      'message', format('Payout is no longer pending confirmation (current status: %s).', v_t.status)); END IF;

  UPDATE public.payout_transfers SET status='success', confirmed_by_user=auth.uid(), confirmed_at=clock_timestamp()
  WHERE id = v_tid;
  UPDATE public.payout_items SET status='success', confirmed_by_user=auth.uid(), confirmed_at=clock_timestamp()
  WHERE transfer_id = v_tid;

  FOR v_item IN SELECT id FROM public.payout_items WHERE transfer_id = v_tid LOOP
    PERFORM public.journal_post_payout(v_item.id);
  END LOOP;

  SELECT wallet_balance INTO v_new_balance FROM public.communities WHERE id = v_comm;
  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('wallet_debited', jsonb_build_object('community_id', v_comm, 'amount', v_t.total_amount,
    'new_balance', v_new_balance, 'reason', 'Manual payout confirmed: ' || COALESCE(v_t.utr,''),
    'transfer_id', v_tid, 'confirmed_by', auth.uid()));

  RETURN jsonb_build_object('ok', true, 'payout_id', p_payout_id, 'transfer_id', v_tid,
    'amount', v_t.total_amount, 'new_balance', v_new_balance, 'status', 'success');
END $fn$;

-- ---------- ORGANIZER DISPUTE (entire transfer) ----------
CREATE OR REPLACE FUNCTION public.organizer_dispute_manual_payout__legacy(p_payout_id uuid, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE v_tid uuid; v_comm uuid; v_t RECORD;
BEGIN
  IF p_reason IS NULL OR TRIM(p_reason) = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'A reason is required to dispute a payout.'); END IF;
  SELECT pi.transfer_id, pi.community_id INTO v_tid, v_comm FROM public.payout_items pi WHERE pi.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.'); END IF;
  IF NOT public.user_has_community_permission(auth.uid(), v_comm, 'payout.manage') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Not authorized to dispute this payout.'); END IF;

  PERFORM 1 FROM public.communities WHERE id = v_comm FOR UPDATE;
  SELECT * INTO v_t FROM public.payout_transfers WHERE id = v_tid FOR UPDATE;
  IF v_t.status <> 'pending_confirmation' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payout_status',
      'message', format('Only payouts in pending confirmation state can be disputed (current status: %s).', v_t.status)); END IF;

  UPDATE public.payout_transfers SET status='disputed', dispute_reason=TRIM(p_reason),
    confirmed_by_user=auth.uid(), confirmed_at=clock_timestamp() WHERE id = v_tid;
  UPDATE public.payout_items SET status='disputed', dispute_reason=TRIM(p_reason),
    confirmed_by_user=auth.uid(), confirmed_at=clock_timestamp() WHERE transfer_id = v_tid;

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('payout_disputed', jsonb_build_object('transfer_id', v_tid, 'community_id', v_comm,
    'amount', v_t.total_amount, 'utr', v_t.utr, 'dispute_reason', TRIM(p_reason), 'user_id', auth.uid()));

  RETURN jsonb_build_object('ok', true, 'payout_id', p_payout_id, 'transfer_id', v_tid,
    'amount', v_t.total_amount, 'status', 'disputed');
END $fn$;

-- ---------- ADMIN CANCEL pending transfer ----------
CREATE OR REPLACE FUNCTION public.admin_cancel_manual_payout__legacy(p_payout_id uuid, p_cancel_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE v_tid uuid; v_comm uuid; v_t RECORD; v_clean text;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can cancel manual payouts.'; END IF;
  v_clean := TRIM(COALESCE(p_cancel_reason, ''));
  IF LENGTH(v_clean) < 5 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Cancellation reason is required (minimum 5 characters).'); END IF;
  SELECT pi.transfer_id, pi.community_id INTO v_tid, v_comm FROM public.payout_items pi WHERE pi.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.'); END IF;

  PERFORM 1 FROM public.communities WHERE id = v_comm FOR UPDATE;
  SELECT * INTO v_t FROM public.payout_transfers WHERE id = v_tid FOR UPDATE;
  IF v_t.status != 'pending_confirmation' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payout_status',
      'message', format('Only pending settlements can be cancelled via this procedure (current status: %s). Use dispute resolution for disputed records.', v_t.status)); END IF;

  UPDATE public.payout_transfers SET status='cancelled', resolved_by_admin=auth.uid(),
    resolved_at=clock_timestamp(), resolution_notes=v_clean WHERE id = v_tid;
  UPDATE public.payout_items SET status='cancelled', resolved_by_admin=auth.uid(),
    resolved_at=clock_timestamp(), resolution_notes=v_clean WHERE transfer_id = v_tid;

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('manual_payout_cancelled', jsonb_build_object('transfer_id', v_tid, 'community_id', v_comm,
    'amount', v_t.total_amount, 'utr', v_t.utr, 'admin_id', auth.uid(), 'reason', v_clean));

  RETURN jsonb_build_object('ok', true, 'payout_id', p_payout_id, 'transfer_id', v_tid, 'status', 'cancelled',
    'unreserved_amount', v_t.total_amount, 'message', 'Pending settlement cancelled. Reserved balance released.');
END $fn$;

-- ---------- ADMIN RESOLVE DISPUTE (cancel / confirm-received, entire transfer) ----------
CREATE OR REPLACE FUNCTION public.admin_resolve_payout_dispute__legacy(p_payout_id uuid, p_resolution text, p_resolution_notes text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE v_tid uuid; v_comm uuid; v_t RECORD; v_item RECORD; v_new_balance bigint; v_clean text;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can resolve payout disputes.'; END IF;
  v_clean := TRIM(COALESCE(p_resolution_notes, ''));
  IF LENGTH(v_clean) < 10 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Resolution audit notes are required (minimum 10 characters).'); END IF;
  IF p_resolution NOT IN ('cancel_disputed_payout', 'confirm_received_payout') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Invalid resolution action. Must be cancel_disputed_payout or confirm_received_payout.'); END IF;
  SELECT pi.transfer_id, pi.community_id INTO v_tid, v_comm FROM public.payout_items pi WHERE pi.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.'); END IF;

  PERFORM 1 FROM public.communities WHERE id = v_comm FOR UPDATE;
  SELECT * INTO v_t FROM public.payout_transfers WHERE id = v_tid FOR UPDATE;
  IF v_t.status <> 'disputed' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payout_status',
      'message', format('Only disputed payouts can be resolved through this procedure (current status: %s).', v_t.status)); END IF;

  IF p_resolution = 'cancel_disputed_payout' THEN
    UPDATE public.payout_transfers SET status='cancelled', resolved_by_admin=auth.uid(),
      resolved_at=clock_timestamp(), resolution_notes=v_clean WHERE id = v_tid;
    UPDATE public.payout_items SET status='cancelled', resolved_by_admin=auth.uid(),
      resolved_at=clock_timestamp(), resolution_notes=v_clean WHERE transfer_id = v_tid;
    INSERT INTO public.payment_audit_log (action, details)
    VALUES ('payout_dispute_cancelled', jsonb_build_object('transfer_id', v_tid, 'community_id', v_comm,
      'amount', v_t.total_amount, 'utr', v_t.utr, 'admin_id', auth.uid(),
      'original_dispute_reason', v_t.dispute_reason, 'resolution_notes', v_clean));
    RETURN jsonb_build_object('ok', true, 'payout_id', p_payout_id, 'transfer_id', v_tid, 'status', 'cancelled',
      'unreserved_amount', v_t.total_amount, 'message', 'Disputed settlement cancelled. Reserved balance successfully released.');
  ELSE
    UPDATE public.payout_transfers SET status='success', resolved_by_admin=auth.uid(),
      resolved_at=clock_timestamp(), resolution_notes=v_clean, confirmed_at=COALESCE(confirmed_at, clock_timestamp())
    WHERE id = v_tid;
    UPDATE public.payout_items SET status='success', resolved_by_admin=auth.uid(),
      resolved_at=clock_timestamp(), resolution_notes=v_clean, confirmed_at=COALESCE(confirmed_at, clock_timestamp())
    WHERE transfer_id = v_tid;
    FOR v_item IN SELECT id FROM public.payout_items WHERE transfer_id = v_tid LOOP
      PERFORM public.journal_post_payout(v_item.id);
    END LOOP;
    SELECT wallet_balance INTO v_new_balance FROM public.communities WHERE id = v_comm;
    INSERT INTO public.payment_audit_log (action, details)
    VALUES ('wallet_debited', jsonb_build_object('community_id', v_comm, 'amount', v_t.total_amount,
      'new_balance', v_new_balance, 'reason', 'Dispute resolved as received: ' || v_clean,
      'transfer_id', v_tid, 'admin_id', auth.uid(), 'resolution_type', 'dispute_resolved'));
    RETURN jsonb_build_object('ok', true, 'payout_id', p_payout_id, 'transfer_id', v_tid, 'status', 'success',
      'new_balance', v_new_balance, 'message', 'Settlement confirmed as received. Community wallet debited.');
  END IF;
END $fn$;

-- ---------- ADMIN RECONFIRM (disputed -> pending_confirmation, SAME UTR, SAME transfer) ----------
CREATE OR REPLACE FUNCTION public.admin_request_payout_reconfirmation__legacy(p_payout_id uuid, p_admin_notes text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE v_tid uuid; v_comm uuid; v_t RECORD; v_clean text;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can request payout reconfirmation.'; END IF;
  v_clean := TRIM(COALESCE(p_admin_notes, ''));
  IF LENGTH(v_clean) < 10 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Resolution audit notes are required (minimum 10 characters).'); END IF;
  SELECT pi.transfer_id, pi.community_id INTO v_tid, v_comm FROM public.payout_items pi WHERE pi.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.'); END IF;

  PERFORM 1 FROM public.communities WHERE id = v_comm FOR UPDATE;
  SELECT * INTO v_t FROM public.payout_transfers WHERE id = v_tid FOR UPDATE;
  IF v_t.status != 'disputed' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_payout_status',
      'message', format('Only disputed payouts can be reconfirmed (current status: %s).', v_t.status)); END IF;

  -- No re-reservation occurs: the transfer stays continuously reserved
  -- (disputed and pending_confirmation are both in the locked set), so it
  -- cannot reduce availability for anyone. We only flip status + re-notify.
  UPDATE public.payout_transfers SET status='pending_confirmation',
    resolution_notes='Re-confirmation requested: ' || v_clean, resolved_at=NULL WHERE id = v_tid;
  UPDATE public.payout_items SET status='pending_confirmation',
    resolution_notes='Re-confirmation requested: ' || v_clean, resolved_at=NULL WHERE transfer_id = v_tid;

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('payout_reconfirmation_requested', jsonb_build_object('transfer_id', v_tid, 'community_id', v_comm,
    'amount', v_t.total_amount, 'utr', v_t.utr, 'admin_id', auth.uid(), 'notes', v_clean));

  RETURN jsonb_build_object('ok', true, 'payout_id', p_payout_id, 'transfer_id', v_tid,
    'amount', v_t.total_amount, 'status', 'pending_confirmation',
    'message', 'Re-confirmation requested. The organizer will receive a confirmation request.');
END $fn$;

-- ---------- ADMIN REISSUE (disputed/failed -> new transfer, evidence-gated) ----------
CREATE OR REPLACE FUNCTION public.admin_reissue_disputed_payout__legacy(
  p_payout_id uuid, p_utr text, p_payment_method text DEFAULT NULL,
  p_admin_notes text DEFAULT NULL, p_failure_evidence text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE
  v_tid uuid; v_comm uuid; v_t RECORD; v_item RECORD;
  v_normalized_utr text; v_evidence text; v_new_tid uuid;
  v_wallet_before bigint; v_wallet_after bigint; v_returned bigint := 0;
  v_event_avail jsonb; v_available bigint; v_comm_avail jsonb; v_uncommitted bigint;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can reissue a payout.'; END IF;
  v_normalized_utr := UPPER(TRIM(COALESCE(p_utr, '')));
  IF v_normalized_utr = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'UTR / Bank transaction reference is required.'); END IF;
  v_evidence := TRIM(COALESCE(p_failure_evidence, ''));
  IF LENGTH(v_evidence) < 10 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reissue_evidence_required',
      'message', 'Verified evidence that the original transfer failed or the funds were returned is required (minimum 10 characters). A database status alone is not proof.'); END IF;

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

  -- Record any verified returned funds: reverse ONLY legs that were actually
  -- settled (a disputed transfer was never debited, so nothing to reverse).
  -- Reversal must never phantom-credit a wallet that was never debited.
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

  -- Close out the original transfer, preserving its UTR + history.
  UPDATE public.payout_transfers SET status='cancelled', resolved_by_admin=auth.uid(),
    resolved_at=clock_timestamp(), returned_amount=v_returned, reissue_evidence=v_evidence,
    resolution_notes='Reissued with new UTR. Returned funds: ' || v_returned || ' paise. ' || COALESCE(p_admin_notes,'')
  WHERE id = v_tid;
  UPDATE public.payout_items SET status='cancelled', resolved_by_admin=auth.uid(),
    resolved_at=clock_timestamp(),
    resolution_notes='Reissued with new UTR. ' || COALESCE(p_admin_notes,'') WHERE transfer_id = v_tid;

  -- Recheck eligibility against availability now that the original is released.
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

  -- Create the new transfer (new UTR) and clone allocations.
  INSERT INTO public.payout_transfers (community_id, beneficiary_id, utr, payment_method,
    total_amount, status, replaces_transfer_id, reissue_evidence, admin_notes, recorded_by_admin)
  VALUES (v_comm, v_t.beneficiary_id, v_normalized_utr, COALESCE(p_payment_method, v_t.payment_method, 'IMPS'),
    v_t.total_amount, 'pending_confirmation', v_tid, v_evidence, p_admin_notes, auth.uid())
  RETURNING id INTO v_new_tid;

  INSERT INTO public.payout_items (transfer_id, community_id, event_id, amount, currency, status,
    utr, beneficiary_id, payment_method, admin_notes, recorded_by_admin, replaces_payout_id)
  SELECT v_new_tid, community_id, event_id, amount, 'INR', 'pending_confirmation',
    v_normalized_utr, beneficiary_id, COALESCE(p_payment_method, payment_method, 'IMPS'), p_admin_notes, auth.uid(), id
  FROM public.payout_items WHERE transfer_id = v_tid;

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('payout_dispute_reissued', jsonb_build_object('old_transfer_id', v_tid, 'new_transfer_id', v_new_tid,
    'community_id', v_comm, 'amount', v_t.total_amount, 'old_utr', v_t.utr, 'new_utr', v_normalized_utr,
    'returned_amount', v_returned, 'evidence', v_evidence, 'admin_id', auth.uid()));

  RETURN jsonb_build_object('ok', true, 'old_transfer_id', v_tid, 'new_transfer_id', v_new_tid,
    'amount', v_t.total_amount, 'returned_amount', v_returned, 'old_status', v_t.status,
    'new_status', 'pending_confirmation',
    'message', 'Original transfer closed; new pending transfer created with a new UTR. Organizer must confirm receipt.');
END $fn$;

-- Reissue public wrapper gains the mandatory evidence argument.
CREATE OR REPLACE FUNCTION public.admin_reissue_disputed_payout(
  p_payout_id uuid, p_utr text, p_payment_method text DEFAULT NULL,
  p_admin_notes text DEFAULT NULL, p_failure_evidence text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE v_result jsonb;
BEGIN
  BEGIN
    v_result := public.admin_reissue_disputed_payout__legacy(p_payout_id, p_utr, p_payment_method, p_admin_notes, p_failure_evidence);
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

GRANT EXECUTE ON FUNCTION public.admin_record_combined_payout(uuid, jsonb, text, text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_reissue_disputed_payout(uuid, text, text, text, text) TO authenticated, service_role;
