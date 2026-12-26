-- ============================================================================
-- Defect CHIGZO-L-03: payout/admin RPC error semantics.
--
-- Keep existing payout business logic inside private __legacy functions, then
-- expose wrappers that convert business rejections into PostgREST-recognized
-- error responses (400 validation/conflict, 403 unauthorized, 409 duplicate)
-- and map concurrent unique violations to clean duplicate/conflict errors.
-- ============================================================================

CREATE OR REPLACE FUNCTION public._raise_payout_business_error(p_result jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_err TEXT := LOWER(COALESCE(p_result->>'error', p_result->>'message', 'request_failed'));
  v_msg TEXT := COALESCE(NULLIF(p_result->>'message', ''), NULLIF(p_result->>'error', ''), 'Request failed');
  v_code TEXT;
BEGIN
  IF v_err LIKE '%duplicate_payout_utr%' OR v_err LIKE '%duplicate%utr%' OR v_err LIKE '%conflict%' THEN
    v_code := '23505';
  ELSIF v_err LIKE '%unauthorized%' OR v_err LIKE '%not authorized%' THEN
    v_code := '42501';
  ELSE
    v_code := 'P0001';
  END IF;
  RAISE EXCEPTION USING ERRCODE = v_code, MESSAGE = v_msg, DETAIL = p_result::TEXT;
END;
$function$;

REVOKE ALL ON FUNCTION public._raise_payout_business_error(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._raise_payout_business_error(jsonb) TO service_role;


ALTER FUNCTION public.admin_record_manual_payout(uuid, integer, text, text, uuid, text) RENAME TO admin_record_manual_payout__legacy;
REVOKE ALL ON FUNCTION public.admin_record_manual_payout__legacy(uuid, integer, text, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_record_manual_payout__legacy(uuid, integer, text, text, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_record_manual_payout(p_community_id uuid, p_amount integer, p_utr text, p_payment_method text DEFAULT 'IMPS'::text, p_event_id uuid DEFAULT NULL::uuid, p_admin_notes text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  BEGIN
    v_result := public.admin_record_manual_payout__legacy(p_community_id, p_amount, p_utr, p_payment_method, p_event_id, p_admin_notes);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.',
      DETAIL = jsonb_build_object('ok', false, 'error', 'duplicate_payout_utr', 'message', 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.')::TEXT;
  END;

  IF v_result IS NOT NULL AND (
    v_result->>'ok' = 'false'
    OR (v_result ? 'error' AND NOT (v_result ? 'ok'))
  ) THEN
    PERFORM public._raise_payout_business_error(v_result);
  END IF;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_record_manual_payout(uuid, integer, text, text, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_record_manual_payout(uuid, integer, text, text, uuid, text) TO authenticated, service_role;


ALTER FUNCTION public.admin_reissue_disputed_payout(uuid, text, text, text) RENAME TO admin_reissue_disputed_payout__legacy;
REVOKE ALL ON FUNCTION public.admin_reissue_disputed_payout__legacy(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reissue_disputed_payout__legacy(uuid, text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_reissue_disputed_payout(p_payout_id uuid, p_utr text, p_payment_method text DEFAULT NULL::text, p_admin_notes text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  BEGIN
    v_result := public.admin_reissue_disputed_payout__legacy(p_payout_id, p_utr, p_payment_method, p_admin_notes);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.',
      DETAIL = jsonb_build_object('ok', false, 'error', 'duplicate_payout_utr', 'message', 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.')::TEXT;
  END;

  IF v_result IS NOT NULL AND (
    v_result->>'ok' = 'false'
    OR (v_result ? 'error' AND NOT (v_result ? 'ok'))
  ) THEN
    PERFORM public._raise_payout_business_error(v_result);
  END IF;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_reissue_disputed_payout(uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_reissue_disputed_payout(uuid, text, text, text) TO authenticated, service_role;


ALTER FUNCTION public.admin_request_payout_reconfirmation(uuid, text) RENAME TO admin_request_payout_reconfirmation__legacy;
REVOKE ALL ON FUNCTION public.admin_request_payout_reconfirmation__legacy(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_request_payout_reconfirmation__legacy(uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_request_payout_reconfirmation(p_payout_id uuid, p_admin_notes text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  BEGIN
    v_result := public.admin_request_payout_reconfirmation__legacy(p_payout_id, p_admin_notes);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.',
      DETAIL = jsonb_build_object('ok', false, 'error', 'duplicate_payout_utr', 'message', 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.')::TEXT;
  END;

  IF v_result IS NOT NULL AND (
    v_result->>'ok' = 'false'
    OR (v_result ? 'error' AND NOT (v_result ? 'ok'))
  ) THEN
    PERFORM public._raise_payout_business_error(v_result);
  END IF;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_request_payout_reconfirmation(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_request_payout_reconfirmation(uuid, text) TO authenticated, service_role;


ALTER FUNCTION public.admin_cancel_manual_payout(uuid, text) RENAME TO admin_cancel_manual_payout__legacy;
REVOKE ALL ON FUNCTION public.admin_cancel_manual_payout__legacy(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_cancel_manual_payout__legacy(uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_cancel_manual_payout(p_payout_id uuid, p_cancel_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  BEGIN
    v_result := public.admin_cancel_manual_payout__legacy(p_payout_id, p_cancel_reason);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.',
      DETAIL = jsonb_build_object('ok', false, 'error', 'duplicate_payout_utr', 'message', 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.')::TEXT;
  END;

  IF v_result IS NOT NULL AND (
    v_result->>'ok' = 'false'
    OR (v_result ? 'error' AND NOT (v_result ? 'ok'))
  ) THEN
    PERFORM public._raise_payout_business_error(v_result);
  END IF;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_cancel_manual_payout(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_cancel_manual_payout(uuid, text) TO authenticated, service_role;


ALTER FUNCTION public.admin_resolve_payout_dispute(uuid, text, text) RENAME TO admin_resolve_payout_dispute__legacy;
REVOKE ALL ON FUNCTION public.admin_resolve_payout_dispute__legacy(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_resolve_payout_dispute__legacy(uuid, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_resolve_payout_dispute(p_payout_id uuid, p_resolution text, p_resolution_notes text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  BEGIN
    v_result := public.admin_resolve_payout_dispute__legacy(p_payout_id, p_resolution, p_resolution_notes);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.',
      DETAIL = jsonb_build_object('ok', false, 'error', 'duplicate_payout_utr', 'message', 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.')::TEXT;
  END;

  IF v_result IS NOT NULL AND (
    v_result->>'ok' = 'false'
    OR (v_result ? 'error' AND NOT (v_result ? 'ok'))
  ) THEN
    PERFORM public._raise_payout_business_error(v_result);
  END IF;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_resolve_payout_dispute(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_resolve_payout_dispute(uuid, text, text) TO authenticated, service_role;


ALTER FUNCTION public.organizer_confirm_manual_payout(uuid) RENAME TO organizer_confirm_manual_payout__legacy;
REVOKE ALL ON FUNCTION public.organizer_confirm_manual_payout__legacy(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.organizer_confirm_manual_payout__legacy(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.organizer_confirm_manual_payout(p_payout_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  BEGIN
    v_result := public.organizer_confirm_manual_payout__legacy(p_payout_id);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.',
      DETAIL = jsonb_build_object('ok', false, 'error', 'duplicate_payout_utr', 'message', 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.')::TEXT;
  END;

  IF v_result IS NOT NULL AND (
    v_result->>'ok' = 'false'
    OR (v_result ? 'error' AND NOT (v_result ? 'ok'))
  ) THEN
    PERFORM public._raise_payout_business_error(v_result);
  END IF;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.organizer_confirm_manual_payout(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.organizer_confirm_manual_payout(uuid) TO authenticated, service_role;


ALTER FUNCTION public.organizer_dispute_manual_payout(uuid, text) RENAME TO organizer_dispute_manual_payout__legacy;
REVOKE ALL ON FUNCTION public.organizer_dispute_manual_payout__legacy(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.organizer_dispute_manual_payout__legacy(uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.organizer_dispute_manual_payout(p_payout_id uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  BEGIN
    v_result := public.organizer_dispute_manual_payout__legacy(p_payout_id, p_reason);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.',
      DETAIL = jsonb_build_object('ok', false, 'error', 'duplicate_payout_utr', 'message', 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.')::TEXT;
  END;

  IF v_result IS NOT NULL AND (
    v_result->>'ok' = 'false'
    OR (v_result ? 'error' AND NOT (v_result ? 'ok'))
  ) THEN
    PERFORM public._raise_payout_business_error(v_result);
  END IF;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.organizer_dispute_manual_payout(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.organizer_dispute_manual_payout(uuid, text) TO authenticated, service_role;


ALTER FUNCTION public.admin_resolve_refund_task(uuid, text, uuid, text, text, jsonb) RENAME TO admin_resolve_refund_task__legacy;
REVOKE ALL ON FUNCTION public.admin_resolve_refund_task__legacy(uuid, text, uuid, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_resolve_refund_task__legacy(uuid, text, uuid, text, text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_resolve_refund_task(p_task_id uuid, p_resolution_type text, p_admin_id uuid, p_razorpay_refund_id text, p_notes text, p_evidence jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  BEGIN
    v_result := public.admin_resolve_refund_task__legacy(p_task_id, p_resolution_type, p_admin_id, p_razorpay_refund_id, p_notes, p_evidence);
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505',
      MESSAGE = 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.',
      DETAIL = jsonb_build_object('ok', false, 'error', 'duplicate_payout_utr', 'message', 'A payout with this UTR / Bank Reference already exists. Each UTR can be used for only one payout.')::TEXT;
  END;

  IF v_result IS NOT NULL AND (
    v_result->>'ok' = 'false'
    OR (v_result ? 'error' AND NOT (v_result ? 'ok'))
  ) THEN
    PERFORM public._raise_payout_business_error(v_result);
  END IF;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_resolve_refund_task(uuid, text, uuid, text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_resolve_refund_task(uuid, text, uuid, text, text, jsonb) TO authenticated, service_role;


NOTIFY pgrst, 'reload schema';
