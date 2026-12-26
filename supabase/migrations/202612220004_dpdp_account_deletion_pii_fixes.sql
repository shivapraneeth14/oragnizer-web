-- ============================================================================
-- DPDP account deletion + PII scrub fixes.
--
-- 1. guard_audit_append_only is table-aware: audit_log has no payment_id and
--    must allow controlled PII scrub / FK SET NULL on actor_id while remaining
--    delete-blocked and immutable in identity fields.
-- 2. payment_sales immutable trigger allows ONLY the controlled user_id -> NULL
--    PII detach (money columns and every other value must be identical).
-- 3. delete_user_auth_cascade cleans dependent personal rows (notifications,
--    reviews), scrubs PII in audit logs, detaches user links from immutable
--    ledgers while preserving all financial rows/amounts, then deletes auth user.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.guard_audit_append_only()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Audit ledger is append-only: DELETE on % is not allowed', TG_TABLE_NAME;
  END IF;

  IF TG_TABLE_NAME = 'payment_audit_log' THEN
    IF current_setting('app.allow_payment_audit_scrub', true) = 'on'
       AND NEW.id = OLD.id
       AND NEW.action = OLD.action
       AND NEW.payment_id IS NOT DISTINCT FROM OLD.payment_id
       AND NEW.created_at = OLD.created_at THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Audit ledger is append-only: UPDATE on payment_audit_log is not allowed';
  END IF;

  IF TG_TABLE_NAME = 'audit_log' THEN
    -- Controlled PII scrub (actor/target/details) preserves immutable identity.
    IF current_setting('app.allow_audit_log_scrub', true) = 'on'
       AND NEW.id = OLD.id
       AND NEW.action = OLD.action
       AND NEW.target_type IS NOT DISTINCT FROM OLD.target_type
       AND NEW.created_at = OLD.created_at THEN
      RETURN NEW;
    END IF;
    -- FK audit_log.actor_id -> profiles(id) ON DELETE SET NULL.
    IF OLD.actor_id IS NOT NULL
       AND NEW.actor_id IS NULL
       AND NEW.id = OLD.id
       AND NEW.action = OLD.action
       AND NEW.target_type IS NOT DISTINCT FROM OLD.target_type
       AND NEW.target_id IS NOT DISTINCT FROM OLD.target_id
       AND NEW.details IS NOT DISTINCT FROM OLD.details
       AND NEW.created_at = OLD.created_at THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Audit ledger is append-only: UPDATE on audit_log is not allowed';
  END IF;

  RAISE EXCEPTION 'Audit ledger is append-only: % on % is not allowed', TG_OP, TG_TABLE_NAME;
END;
$function$;

CREATE OR REPLACE FUNCTION public.block_financial_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
BEGIN
  -- Narrow PII detach for DPDP account deletion: only payment_sales.user_id
  -- may move from a user UUID to NULL, under a controlled setting, and every
  -- financial/other column must remain byte-for-byte equal.
  IF TG_TABLE_NAME = 'payment_sales'
     AND TG_OP = 'UPDATE'
     AND current_setting('app.allow_ledger_pii_detach', true) = 'on'
     AND OLD.user_id IS NOT NULL
     AND NEW.user_id IS NULL
     AND (to_jsonb(NEW) - 'user_id') = (to_jsonb(OLD) - 'user_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Financial records are append-only: % on %', TG_OP, TG_TABLE_NAME;
END;
$function$;

CREATE OR REPLACE FUNCTION public.detach_user_financial_links(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
  v_role text;
  v_email text;
  v_payment_sales integer := 0;
  v_registrations integer := 0;
  v_orders integer := 0;
  v_redemptions integer := 0;
  v_audit integer := 0;
  v_payment_audit integer := 0;
BEGIN
  IF v_claims IS NULL OR (v_claims::jsonb ->> 'role') <> 'service_role' THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  SELECT COALESCE(u.email, p.email) INTO v_email
  FROM auth.users u
  LEFT JOIN public.profiles p ON p.id = u.id
  WHERE u.id = p_user_id;

  -- Detach user link from immutable sale ledger (money columns unchanged).
  PERFORM set_config('app.allow_ledger_pii_detach', 'on', true);
  UPDATE public.payment_sales SET user_id = NULL WHERE user_id = p_user_id;
  GET DIAGNOSTICS v_payment_sales = ROW_COUNT;
  PERFORM set_config('app.allow_ledger_pii_detach', 'off', true);

  -- Mutable operational links.
  UPDATE public.registrations SET user_id = NULL WHERE user_id = p_user_id;
  GET DIAGNOSTICS v_registrations = ROW_COUNT;
  UPDATE public.payment_orders SET user_id = NULL WHERE user_id = p_user_id;
  GET DIAGNOSTICS v_orders = ROW_COUNT;
  UPDATE public.coupon_redemptions SET user_id = NULL WHERE user_id = p_user_id;
  GET DIAGNOSTICS v_redemptions = ROW_COUNT;

  -- Scrub PII from audit_log while preserving immutable action/target_type/created_at.
  PERFORM set_config('app.allow_audit_log_scrub', 'on', true);
  UPDATE public.audit_log a
  SET actor_id = CASE WHEN a.actor_id = p_user_id THEN NULL ELSE a.actor_id END,
      target_id = CASE WHEN a.target_type = 'user' AND a.target_id = p_user_id THEN NULL ELSE a.target_id END,
      details = CASE
        WHEN a.details IS NOT NULL AND (
          a.details::text LIKE '%' || p_user_id::TEXT || '%'
          OR (v_email IS NOT NULL AND a.details::text LIKE '%' || v_email || '%')
        )
        THEN replace(
          replace(a.details::text, p_user_id::TEXT, '[redacted]'),
          COALESCE(v_email, '__no_email__'),
          '[redacted]'
        )::jsonb
        ELSE a.details
      END
  WHERE a.actor_id = p_user_id
     OR (a.target_type = 'user' AND a.target_id = p_user_id)
     OR (a.details IS NOT NULL AND (
          a.details::text LIKE '%' || p_user_id::TEXT || '%'
          OR (v_email IS NOT NULL AND a.details::text LIKE '%' || v_email || '%')
        ));
  GET DIAGNOSTICS v_audit = ROW_COUNT;
  PERFORM set_config('app.allow_audit_log_scrub', 'off', true);

  -- Scrub PII from financial audit details (financial fields remain).
  PERFORM set_config('app.allow_payment_audit_scrub', 'on', true);
  UPDATE public.payment_audit_log pa
  SET details = replace(
    replace(pa.details::text, p_user_id::TEXT, '[redacted]'),
    COALESCE(v_email, '__no_email__'),
    '[redacted]'
  )::jsonb
  WHERE pa.details IS NOT NULL
    AND (
      pa.details::text LIKE '%' || p_user_id::TEXT || '%'
      OR (v_email IS NOT NULL AND pa.details::text LIKE '%' || v_email || '%')
    );
  GET DIAGNOSTICS v_payment_audit = ROW_COUNT;
  PERFORM set_config('app.allow_payment_audit_scrub', 'off', true);

  RETURN jsonb_build_object(
    'payment_sales', v_payment_sales,
    'registrations', v_registrations,
    'payment_orders', v_orders,
    'coupon_redemptions', v_redemptions,
    'audit_log', v_audit,
    'payment_audit_log', v_payment_audit
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.detach_user_financial_links(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.detach_user_financial_links(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.delete_user_auth_cascade(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_claims text := nullif(current_setting('request.jwt.claims', true), '');
  v_role text;
  v_deleted boolean := false;
BEGIN
  IF v_claims IS NULL THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;
  v_role := (v_claims::jsonb ->> 'role')::text;
  IF v_role <> 'service_role' THEN
    RAISE EXCEPTION 'Permission denied';
  END IF;

  -- Community ownership must be resolved before account deletion.
  IF EXISTS (SELECT 1 FROM public.communities WHERE owner_id = p_user_id) THEN
    RAISE EXCEPTION 'User still owns a community; delete or transfer community first';
  END IF;

  -- Personal rows with NO ACTION FKs to profiles.
  DELETE FROM public.notifications WHERE user_id = p_user_id;
  DELETE FROM public.reviews WHERE user_id = p_user_id;

  -- Personal/operational rows that do not cascade from profiles.
  DELETE FROM public.event_messages WHERE user_id = p_user_id;
  DELETE FROM public.wishlist WHERE user_id = p_user_id;
  DELETE FROM public.waitlist_entries WHERE user_id = p_user_id;
  DELETE FROM public.join_requests WHERE user_id = p_user_id;
  DELETE FROM public.community_members WHERE user_id = p_user_id;
  DELETE FROM public.community_applications WHERE user_id = p_user_id;
  DELETE FROM public.organizer_access_grants WHERE user_id = p_user_id;
  DELETE FROM public.user_blocks WHERE blocker_id = p_user_id OR blocked_id = p_user_id;
  DELETE FROM public.password_reset_otps WHERE user_id = p_user_id;
  DELETE FROM public.consent_log WHERE user_id = p_user_id;

  -- Controlled PII scrub/detach for audits + immutable financial ledger links.
  PERFORM public.detach_user_financial_links(p_user_id);

  DELETE FROM auth.users WHERE id = p_user_id;
  v_deleted := FOUND;
  RETURN v_deleted;
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_user_auth_cascade(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_user_auth_cascade(uuid) TO service_role;
