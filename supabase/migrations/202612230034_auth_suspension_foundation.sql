-- =====================================================================
-- Phase 4 · Group 1 — account suspension foundation + admin self-target guards
-- (final_ruels §06 AUTH-2/3/9/10/11/12/21). dev + TEST only.
--
-- Adds personal-account suspension (independent of the existing 30-day deletion
-- grace), an admin self-target backstop that no path can bypass, an eligibility
-- check (no active obligations), and admin-only suspend/restore RPCs. Enforcement
-- in the authorization + booking chokepoints lands in Group 2 (migration 35).
-- =====================================================================

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS suspended_at timestamptz,
  ADD COLUMN IF NOT EXISTS suspended_by uuid,
  ADD COLUMN IF NOT EXISTS suspension_reason text;

-- Clients may never write suspension fields directly (same rule as is_admin /
-- deletion columns) — only the admin RPCs (SECURITY DEFINER) may.
CREATE OR REPLACE FUNCTION public.guard_profiles_privileged_columns()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $function$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF NEW.is_admin                     IS DISTINCT FROM OLD.is_admin
       OR NEW.email                     IS DISTINCT FROM OLD.email
       OR NEW.deleted_at                IS DISTINCT FROM OLD.deleted_at
       OR NEW.deletion_grace_started_at IS DISTINCT FROM OLD.deletion_grace_started_at
       OR NEW.deletion_purging_at       IS DISTINCT FROM OLD.deletion_purging_at
       OR NEW.suspended_at              IS DISTINCT FROM OLD.suspended_at
       OR NEW.suspended_by              IS DISTINCT FROM OLD.suspended_by
       OR NEW.suspension_reason         IS DISTINCT FROM OLD.suspension_reason
    THEN
      RAISE EXCEPTION 'This profile field cannot be changed from a client'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

-- AUTH-3 backstop: the administrator account can never be suspended or scheduled
-- for deletion, by ANY path (client, service_role, or an internal definer bug).
CREATE OR REPLACE FUNCTION public.protect_admin_from_lifecycle()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $function$
BEGIN
  IF NEW.is_admin IS TRUE AND (
       NEW.suspended_at IS NOT NULL
    OR NEW.deletion_grace_started_at IS NOT NULL
    OR NEW.deletion_purging_at IS NOT NULL
    OR NEW.deleted_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'The administrator account cannot be suspended or deleted (AUTH-3).'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_protect_admin_from_lifecycle ON public.profiles;
CREATE TRIGGER trg_protect_admin_from_lifecycle
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_admin_from_lifecycle();

-- Fast status helper (used by Group 2 enforcement; NOT admin-gated).
CREATE OR REPLACE FUNCTION public.is_user_suspended(p_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $function$
  SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_user_id AND suspended_at IS NOT NULL);
$function$;

GRANT EXECUTE ON FUNCTION public.is_user_suspended(uuid) TO authenticated, service_role;

-- AUTH-9 eligibility: suspension is allowed only with no active obligations.
CREATE OR REPLACE FUNCTION public.can_suspend_user(p_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE
  v_upcoming_tickets int; v_active_holds int; v_pending_payments int;
  v_outstanding_refunds int; v_active_owned_events int; v_owner_pending_payouts int;
  v_owner_wallet_neg int; v_blockers jsonb := '{}'::jsonb;
BEGIN
  IF NOT (public.is_admin_user() IS TRUE OR COALESCE(auth.role(),'') = 'service_role') THEN
    RAISE EXCEPTION 'Unauthorized: only administrators may check suspension eligibility.';
  END IF;

  SELECT count(*) INTO v_upcoming_tickets
  FROM public.registrations r JOIN public.events e ON e.id = r.event_id
  WHERE r.user_id = p_user_id AND r.status = 'confirmed'
    AND e.deleted_at IS NULL AND (e.end_date IS NULL OR e.end_date > now());

  SELECT count(*) INTO v_active_holds
  FROM public.registrations r
  WHERE r.user_id = p_user_id AND r.status = 'pending' AND r.hold_expires_at > now();

  SELECT count(*) INTO v_pending_payments
  FROM public.payments p JOIN public.registrations r ON r.id = p.registration_id
  WHERE r.user_id = p_user_id AND p.status = 'pending';

  SELECT count(*) INTO v_outstanding_refunds
  FROM public.payments p JOIN public.registrations r ON r.id = p.registration_id
  WHERE r.user_id = p_user_id
    AND p.refund_status IN ('requested','approved','pending','queued','failed');

  SELECT count(*) INTO v_active_owned_events
  FROM public.events e JOIN public.communities c ON c.id = e.community_id
  WHERE c.owner_id = p_user_id AND c.deleted_at IS NULL AND e.deleted_at IS NULL
    AND e.status = 'published' AND (e.end_date IS NULL OR e.end_date > now());

  SELECT count(*) INTO v_owner_pending_payouts
  FROM public.payout_items pi JOIN public.communities c ON c.id = pi.community_id
  WHERE c.owner_id = p_user_id AND pi.status IN ('pending_confirmation','disputed');

  SELECT count(*) INTO v_owner_wallet_neg
  FROM public.communities c
  WHERE c.owner_id = p_user_id AND c.deleted_at IS NULL AND COALESCE(c.wallet_balance,0) < 0;

  IF v_upcoming_tickets   > 0 THEN v_blockers := v_blockers || jsonb_build_object('upcoming_confirmed_tickets', v_upcoming_tickets); END IF;
  IF v_active_holds       > 0 THEN v_blockers := v_blockers || jsonb_build_object('active_checkout_holds', v_active_holds); END IF;
  IF v_pending_payments   > 0 THEN v_blockers := v_blockers || jsonb_build_object('pending_payments', v_pending_payments); END IF;
  IF v_outstanding_refunds> 0 THEN v_blockers := v_blockers || jsonb_build_object('outstanding_refunds', v_outstanding_refunds); END IF;
  IF v_active_owned_events> 0 THEN v_blockers := v_blockers || jsonb_build_object('active_owned_events', v_active_owned_events); END IF;
  IF v_owner_pending_payouts > 0 THEN v_blockers := v_blockers || jsonb_build_object('owner_pending_payouts', v_owner_pending_payouts); END IF;
  IF v_owner_wallet_neg   > 0 THEN v_blockers := v_blockers || jsonb_build_object('owner_negative_wallet_communities', v_owner_wallet_neg); END IF;

  RETURN jsonb_build_object('ok', v_blockers = '{}'::jsonb, 'blockers', v_blockers);
END;
$function$;

GRANT EXECUTE ON FUNCTION public.can_suspend_user(uuid) TO authenticated, service_role;

-- Admin-only suspend (AUTH-9/10/21): eligibility-gated, blocks admin target,
-- best-effort session revocation, audited.
CREATE OR REPLACE FUNCTION public.admin_suspend_user(p_target uuid, p_reason text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE v_t public.profiles%ROWTYPE; v_elig jsonb; v_reason text := btrim(COALESCE(p_reason,''));
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: only an administrator may suspend accounts.';
  END IF;
  IF length(v_reason) < 5 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reason_required',
      'message', 'A suspension reason of at least 5 characters is required.');
  END IF;
  SELECT * INTO v_t FROM public.profiles WHERE id = p_target;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'user_not_found'); END IF;
  IF v_t.id = auth.uid() OR v_t.is_admin IS TRUE THEN
    RETURN jsonb_build_object('ok', false, 'error', 'cannot_suspend_admin',
      'message', 'The administrator account cannot be suspended (AUTH-3).');
  END IF;
  IF v_t.suspended_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'already_suspended', true, 'target', p_target);
  END IF;

  v_elig := public.can_suspend_user(p_target);
  IF (v_elig->>'ok') <> 'true' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'suspension_blocked',
      'message', 'The account has active obligations and cannot be suspended yet (AUTH-9).',
      'blockers', v_elig->'blockers');
  END IF;

  UPDATE public.profiles
    SET suspended_at = now(), suspended_by = auth.uid(), suspension_reason = v_reason, updated_at = now()
    WHERE id = p_target;

  -- Best-effort: drop existing sessions (request-time checks are authoritative).
  BEGIN
    DELETE FROM auth.sessions WHERE user_id = p_target;
  EXCEPTION WHEN OTHERS THEN NULL;
  END;

  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (auth.uid(), 'user_suspended', 'profile', p_target,
    jsonb_build_object('reason', v_reason, 'old_state', 'active', 'new_state', 'suspended'));

  RETURN jsonb_build_object('ok', true, 'suspended', true, 'target', p_target);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_suspend_user(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_suspend_user(uuid, text) TO authenticated, service_role;

-- Admin-only restore (AUTH-10/12): independent of deletion state.
CREATE OR REPLACE FUNCTION public.admin_restore_user(p_target uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE v_t public.profiles%ROWTYPE;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: only an administrator may restore accounts.';
  END IF;
  SELECT * INTO v_t FROM public.profiles WHERE id = p_target;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'user_not_found'); END IF;
  IF v_t.suspended_at IS NULL THEN
    RETURN jsonb_build_object('ok', true, 'already_active', true, 'target', p_target);
  END IF;

  UPDATE public.profiles
    SET suspended_at = NULL, suspended_by = NULL, suspension_reason = NULL, updated_at = now()
    WHERE id = p_target;

  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (auth.uid(), 'user_restored', 'profile', p_target,
    jsonb_build_object('old_state', 'suspended', 'new_state', 'active'));

  RETURN jsonb_build_object('ok', true, 'restored', true, 'target', p_target);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_restore_user(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_restore_user(uuid) TO authenticated, service_role;

-- AUTH-3: the purge path must also refuse the administrator account.
CREATE OR REPLACE FUNCTION public.delete_user_auth_cascade(p_user_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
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

  IF EXISTS (SELECT 1 FROM public.profiles WHERE id = p_user_id AND is_admin = true) THEN
    RAISE EXCEPTION 'The administrator account cannot be deleted (AUTH-3)';
  END IF;

  IF EXISTS (SELECT 1 FROM public.communities WHERE owner_id = p_user_id) THEN
    RAISE EXCEPTION 'User still owns a community; delete or transfer community first';
  END IF;

  DELETE FROM public.notifications WHERE user_id = p_user_id;
  DELETE FROM public.reviews WHERE user_id = p_user_id;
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

  PERFORM public.detach_user_financial_links(p_user_id);

  DELETE FROM auth.users WHERE id = p_user_id;
  v_deleted := FOUND;
  RETURN v_deleted;
END;
$function$;
