-- =====================================================================
-- Phase 3 · G4 — basic chargeback detection + recording + alert
-- (WAL-21, LED-12, PAY-13 open item: basic detection, actual-money recording
--  and admin alerts ONLY — no dispute-defense feature, no automatic organizer
--  liability). Detection mechanism: reconciliation polling of Razorpay disputes
--  (owner-approved) — no new public webhook endpoint.
--
-- The money movement is recorded through the existing journal_post_chargeback
-- primitive: external −amount + clearing +amount (unresolved responsibility),
-- the organizer wallet is NEVER touched automatically. Liability can only be
-- assigned later by an MFA + evidence correction (LED-13).
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.payment_chargebacks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id text NOT NULL UNIQUE,              -- Razorpay dispute id (dedupe gate)
  payment_id uuid REFERENCES public.payments(id),
  razorpay_payment_id text,
  community_id uuid REFERENCES public.communities(id),
  amount bigint NOT NULL,                        -- paise actually moved
  status text,                                   -- provider dispute status
  reason text,
  journal_group_id uuid,                         -- the chargeback journal group (once recorded)
  raw jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.payment_chargebacks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS payment_chargebacks_admin_read ON public.payment_chargebacks;
CREATE POLICY payment_chargebacks_admin_read ON public.payment_chargebacks
  FOR SELECT USING (public.is_admin_user());

-- Idempotent recorder: records the money movement + alert exactly once per
-- dispute. A repeat call for the same dispute only refreshes status/raw.
CREATE OR REPLACE FUNCTION public.record_chargeback(
  p_dispute_id text, p_razorpay_payment_id text, p_amount bigint,
  p_status text DEFAULT NULL, p_reason text DEFAULT NULL, p_raw jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE
  v_dispute text := btrim(COALESCE(p_dispute_id,''));
  v_payment_id uuid; v_community uuid; v_group uuid; v_inserted boolean := false;
BEGIN
  IF NOT (public.is_admin_user() IS TRUE OR COALESCE(auth.role(),'') = 'service_role') THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can record a chargeback.';
  END IF;
  IF v_dispute = '' THEN RETURN jsonb_build_object('ok', false, 'error', 'dispute_id_required'); END IF;
  IF p_amount IS NULL OR p_amount <= 0 THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_amount'); END IF;

  -- Resolve the local payment + community (metadata only; the money legs are
  -- external/clearing, not organizer).
  SELECT p.id INTO v_payment_id FROM public.payments p
    WHERE p.razorpay_payment_id = p_razorpay_payment_id LIMIT 1;
  SELECT s.community_id INTO v_community FROM public.payment_sales s
    WHERE s.razorpay_payment_id = p_razorpay_payment_id LIMIT 1;

  -- Dedupe gate: one row per dispute. Only the first insert records the money.
  v_group := gen_random_uuid();
  INSERT INTO public.payment_chargebacks (dispute_id, payment_id, razorpay_payment_id, community_id,
      amount, status, reason, journal_group_id, raw)
  VALUES (v_dispute, v_payment_id, p_razorpay_payment_id, v_community,
      p_amount, p_status, p_reason, v_group, p_raw)
  ON CONFLICT (dispute_id) DO UPDATE
     SET status = EXCLUDED.status, raw = COALESCE(EXCLUDED.raw, public.payment_chargebacks.raw),
         updated_at = clock_timestamp()
  RETURNING (xmax = 0) INTO v_inserted;   -- true when a new row was inserted

  IF NOT v_inserted THEN
    RETURN jsonb_build_object('ok', true, 'recorded', false, 'reason', 'already_recorded', 'dispute_id', v_dispute);
  END IF;

  -- Record the actual money movement once: external −amount, clearing +amount.
  PERFORM public.journal_post_chargeback(v_group, v_payment_id, p_amount,
    COALESCE(p_reason, 'chargeback dispute ' || v_dispute));

  -- Critical alert (dedup by dispute). No organizer liability is assigned.
  IF NOT EXISTS (SELECT 1 FROM public.admin_alerts
                 WHERE status IN ('open','acknowledged')
                   AND details->>'dedupe_key' = 'chargeback:' || v_dispute) THEN
    INSERT INTO public.admin_alerts (severity, category, title, details, status)
    VALUES ('critical','payment','Chargeback recorded',
      jsonb_build_object('dedupe_key','chargeback:'||v_dispute, 'dispute_id', v_dispute,
        'razorpay_payment_id', p_razorpay_payment_id, 'community_id', v_community,
        'amount', p_amount, 'status', p_status,
        'message', 'Provider chargeback recorded to the clearing account (not the organizer). Assign responsibility only via an MFA + evidence correction.'),
      'open');
  END IF;

  RETURN jsonb_build_object('ok', true, 'recorded', true, 'dispute_id', v_dispute,
    'journal_group_id', v_group, 'amount', p_amount, 'community_id', v_community);
END $fn$;

REVOKE ALL ON FUNCTION public.record_chargeback(text, text, bigint, text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_chargeback(text, text, bigint, text, text, jsonb) TO service_role;
