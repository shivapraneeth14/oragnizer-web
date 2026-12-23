-- =====================================================================
-- Phase 4 · Backend MFA enforcement (AAL2) for privileged admin ops + WAL-17.
-- dev + TEST only. Production untouched.
--
-- Audit finding: no admin SECURITY DEFINER function re-checked the AAL
-- (step-up) claim, so a password-only (aal1) admin token could perform
-- every privileged operation — wallet corrections, projection rebuilds,
-- payouts — and full bank account numbers were readable by any admin via a
-- plain RLS SELECT with no step-up and no audit trail.
--
-- This migration:
--   1. Adds reusable AAL2 assertions (is_request_aal2 / assert_admin_mfa /
--      assert_mfa_when_enforced). service_role (backend) always passes.
--   2. WAL-19 — gates admin_rebuild_wallet_projection with UNCONDITIONAL
--      AAL2 (wallet correction = MFA reauth required).
--   3. WAL-17 — masks bank account numbers for admins; full reveal only via
--      admin_reveal_beneficiary (AAL2 + audit). Drops the plain admin SELECT.
--   4. Defense-in-depth — gates the admin payout/refund money-mutation
--      wrappers with AAL2 WHEN MFA IS ENFORCED, and revokes the stray
--      client (anon/authenticated) EXECUTE on __legacy functions that
--      would otherwise bypass the wrapper-level gate.
-- No change to MFA enrollment, factors, or recovery codes.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Reusable AAL2 assertions
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_request_aal2()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT
    COALESCE(auth.role() = 'service_role', false)
    OR COALESCE(
      (NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'aal') = 'aal2',
      false
    );
$$;
COMMENT ON FUNCTION public.is_request_aal2() IS
  'True when the caller is service_role (backend) or presents an AAL2 (MFA step-up) JWT claim.';

-- Unconditional: caller must be an admin AND stepped up to AAL2.
CREATE OR REPLACE FUNCTION public.assert_admin_mfa()
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: administrator access is required for this operation.'
      USING ERRCODE = '42501';
  END IF;
  IF NOT public.is_request_aal2() THEN
    RAISE EXCEPTION 'mfa_required: this operation requires multi-factor step-up (AAL2). Re-authenticate with your authenticator and retry.'
      USING ERRCODE = '42501';
  END IF;
END $$;

-- Defense-in-depth: require AAL2 only while MFA enforcement is switched on.
-- service_role (backend jobs) always passes via is_request_aal2().
CREATE OR REPLACE FUNCTION public.assert_mfa_when_enforced()
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF public.is_mfa_enforced() AND NOT public.is_request_aal2() THEN
    RAISE EXCEPTION 'mfa_required: this operation requires multi-factor step-up (AAL2). Re-authenticate with your authenticator and retry.'
      USING ERRCODE = '42501';
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- 2. WAL-19 — wallet projection rebuild now requires AAL2 (unconditional)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_rebuild_wallet_projection(p_community_id uuid, p_reason text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE
  v_before bigint;
  v_journal bigint;
  v_reason text := btrim(COALESCE(p_reason, ''));
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can rebuild a wallet projection.';
  END IF;
  PERFORM public.assert_admin_mfa();  -- WAL-19: correction requires MFA reauth
  IF length(v_reason) < 10 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reason_required',
      'message', 'A reason (min 10 characters) is required to rebuild a wallet projection.');
  END IF;

  SELECT wallet_balance INTO v_before FROM public.communities WHERE id = p_community_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'community_not_found'); END IF;

  SELECT COALESCE(SUM(amount), 0) INTO v_journal
  FROM public.financial_journal
  WHERE account_kind = 'organizer_wallet' AND community_id = p_community_id;

  IF v_before = v_journal THEN
    RETURN jsonb_build_object('ok', true, 'changed', false,
      'community_id', p_community_id, 'balance', v_journal,
      'message', 'Already matches the journal; nothing to rebuild.');
  END IF;

  PERFORM set_config('app.journal_writing', 'on', true);
  UPDATE public.communities SET wallet_balance = v_journal WHERE id = p_community_id;
  PERFORM set_config('app.journal_writing', 'off', true);

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('wallet_projection_rebuilt', jsonb_build_object(
    'community_id', p_community_id, 'before', v_before, 'after', v_journal,
    'journal_sum', v_journal, 'reason', v_reason, 'admin_id', auth.uid(),
    'note', 'Cache rebuilt to equal Σ organizer journal legs (LED-3). No financial movement posted; journal history unchanged.'));

  RETURN jsonb_build_object('ok', true, 'changed', true,
    'community_id', p_community_id, 'before', v_before, 'after', v_journal);
END $function$;

-- ---------------------------------------------------------------------
-- 3. WAL-17 — mask bank account numbers; full reveal only via MFA + audit
-- ---------------------------------------------------------------------
-- Remove the plain admin SELECT: admins can no longer read raw account
-- numbers off the table. Owners keep owner_manage_beneficiaries (own rows).
DROP POLICY IF EXISTS admin_read_all_beneficiaries ON public.community_beneficiaries;

-- Masked list for the admin portal (no full account number).
CREATE OR REPLACE FUNCTION public.admin_list_beneficiaries_masked(p_community_id uuid)
RETURNS TABLE(
  id uuid, account_holder text, acct_last4 text, bank_ifsc text,
  label text, is_active boolean
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $function$
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: administrator access is required.' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT b.id, b.account_holder,
           RIGHT(COALESCE(b.bank_account_number, ''), 4) AS acct_last4,
           b.bank_ifsc, b.label, b.is_active
    FROM public.community_beneficiaries b
    WHERE b.community_id = p_community_id
    ORDER BY b.is_active DESC, b.updated_at DESC;
END $function$;

-- Full reveal — AAL2 required, writes an audit row every time.
CREATE OR REPLACE FUNCTION public.admin_reveal_beneficiary(p_community_id uuid, p_beneficiary_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE v_row public.community_beneficiaries;
BEGIN
  PERFORM public.assert_admin_mfa();  -- WAL-17: reveal requires MFA step-up

  IF p_beneficiary_id IS NOT NULL THEN
    SELECT * INTO v_row FROM public.community_beneficiaries
    WHERE id = p_beneficiary_id AND community_id = p_community_id;
  ELSE
    SELECT * INTO v_row FROM public.community_beneficiaries
    WHERE community_id = p_community_id AND is_active = true
    ORDER BY updated_at DESC LIMIT 1;
  END IF;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'beneficiary_not_found');
  END IF;

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('beneficiary_full_reveal', jsonb_build_object(
    'community_id', p_community_id, 'beneficiary_id', v_row.id,
    'admin_id', auth.uid(), 'acct_last4', RIGHT(COALESCE(v_row.bank_account_number, ''), 4),
    'note', 'Admin revealed full bank account number for payout verification (WAL-17). AAL2 enforced.'));

  RETURN jsonb_build_object(
    'ok', true, 'id', v_row.id, 'account_holder', v_row.account_holder,
    'bank_account_number', v_row.bank_account_number, 'bank_ifsc', v_row.bank_ifsc,
    'label', v_row.label, 'is_active', v_row.is_active);
END $function$;

GRANT EXECUTE ON FUNCTION public.admin_list_beneficiaries_masked(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_reveal_beneficiary(uuid, uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------
-- 4. Defense-in-depth — gate admin money-mutation wrappers with AAL2 when
--    MFA is enforced, and close the wrapper-bypass on client-callable
--    __legacy functions.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_record_manual_payout(p_community_id uuid, p_amount integer, p_utr text, p_payment_method text DEFAULT 'IMPS'::text, p_event_id uuid DEFAULT NULL::uuid, p_admin_notes text DEFAULT NULL::text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE v_result jsonb;
BEGIN
  PERFORM public.assert_mfa_when_enforced();
  BEGIN
    v_result := public.admin_record_manual_payout__legacy(p_community_id, p_amount, p_utr, p_payment_method, p_event_id, p_admin_notes);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING ERRCODE='23505',
      MESSAGE='A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.',
      DETAIL=jsonb_build_object('ok',false,'error','duplicate_payout_utr','message','A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.')::TEXT;
  END;
  IF v_result IS NOT NULL AND (v_result->>'ok'='false' OR (v_result ? 'error' AND NOT (v_result ? 'ok'))) THEN
    PERFORM public._raise_payout_business_error(v_result);
  END IF;
  RETURN v_result;
END $function$;

CREATE OR REPLACE FUNCTION public.admin_record_combined_payout(p_community_id uuid, p_allocations jsonb, p_utr text, p_payment_method text DEFAULT 'IMPS'::text, p_admin_notes text DEFAULT NULL::text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE v_result jsonb;
BEGIN
  PERFORM public.assert_mfa_when_enforced();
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
END $function$;

CREATE OR REPLACE FUNCTION public.admin_reissue_disputed_payout(p_payout_id uuid, p_utr text, p_payment_method text DEFAULT NULL::text, p_admin_notes text DEFAULT NULL::text, p_evidence jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE v_result jsonb;
BEGIN
  PERFORM public.assert_mfa_when_enforced();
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
END $function$;

CREATE OR REPLACE FUNCTION public.admin_resolve_payout_dispute(p_payout_id uuid, p_resolution text, p_resolution_notes text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE v_result jsonb;
BEGIN
  PERFORM public.assert_mfa_when_enforced();
  BEGIN
    v_result := public.admin_resolve_payout_dispute__legacy(p_payout_id, p_resolution, p_resolution_notes);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING ERRCODE='23505',
      MESSAGE='A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.',
      DETAIL=jsonb_build_object('ok',false,'error','duplicate_payout_utr','message','A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.')::TEXT;
  END;
  IF v_result IS NOT NULL AND (v_result->>'ok'='false' OR (v_result ? 'error' AND NOT (v_result ? 'ok'))) THEN
    PERFORM public._raise_payout_business_error(v_result);
  END IF;
  RETURN v_result;
END $function$;

CREATE OR REPLACE FUNCTION public.admin_cancel_manual_payout(p_payout_id uuid, p_cancel_reason text)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE v_result jsonb;
BEGIN
  PERFORM public.assert_mfa_when_enforced();
  BEGIN
    v_result := public.admin_cancel_manual_payout__legacy(p_payout_id, p_cancel_reason);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING ERRCODE='23505',
      MESSAGE='A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.',
      DETAIL=jsonb_build_object('ok',false,'error','duplicate_payout_utr','message','A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.')::TEXT;
  END;
  IF v_result IS NOT NULL AND (v_result->>'ok'='false' OR (v_result ? 'error' AND NOT (v_result ? 'ok'))) THEN
    PERFORM public._raise_payout_business_error(v_result);
  END IF;
  RETURN v_result;
END $function$;

-- Close the wrapper-bypass: these __legacy functions were directly callable
-- by anon/authenticated, which would skip the AAL2 gate above. Only the
-- SECURITY DEFINER wrappers (and service_role) may call them now.
REVOKE EXECUTE ON FUNCTION public.admin_record_combined_payout__legacy(uuid, jsonb, text, text, text) FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.admin_reissue_disputed_payout__legacy(uuid, text, text, text, jsonb) FROM anon, authenticated;
