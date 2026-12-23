-- RBAC 1-19 and the TIX authorization, privacy and lifecycle rules, enforced in
-- the database. Edge functions and the apps sit on top of these checks.

-- ─── 1. Administrator identity needs the second factor (AUTH-2, WAL-17) ──────
-- is_admin_user() backs every admin RPC and RLS policy, so requiring AAL2 here
-- closes all of them at once. is_admin_account() only answers "is this the
-- admin's account", which sign-in needs before the MFA challenge.
CREATE OR REPLACE FUNCTION public.is_admin_account()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.is_admin);
$$;

CREATE OR REPLACE FUNCTION public.is_admin_user()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT public.is_admin_account()
     AND (NOT public.is_mfa_enforced() OR public.is_request_aal2());
$$;

-- ─── 2. Organizer permissions ────────────────────────────────────────────────
-- Conditions shared by owner and staff, community-wide and event grants.
CREATE OR REPLACE FUNCTION public._organizer_operation_open(p_user_id uuid, p_community_id uuid, p_permission text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.communities c
    JOIN public.profiles u ON u.id = p_user_id
    WHERE c.id = p_community_id
      AND p_permission IN (
        'events.view','events.create','events.edit','events.cancel','check_in.scan','check_in.view',
        'members.view','members.manage','media.manage','payout.view','payout.manage','community.edit',
        'discussions.moderate','coupons.manage')
      AND u.deleted_at IS NULL AND u.suspended_at IS NULL
      AND c.deleted_at IS NULL
      AND NOT public.is_user_suspended(c.owner_id)
      -- RBAC-16 / TIX-18: closing leaves viewing, entry and money recovery.
      AND (c.deletion_grace_started_at IS NULL OR p_permission IN (
        'events.view','events.cancel','check_in.scan','check_in.view','members.view','payout.view','payout.manage'))
      -- Permanently closed: only the owner's own records remain readable.
      AND (c.closed_at IS NULL OR (c.owner_id = p_user_id AND p_permission IN (
        'events.view','check_in.view','members.view','payout.view','payout.manage')))
  );
$$;

CREATE OR REPLACE FUNCTION public.user_has_community_permission(p_user_id uuid, p_community_id uuid, p_permission text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT COALESCE(
    (EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_user_id AND p.is_admin)
      AND (NOT public.is_mfa_enforced() OR (auth.uid() = p_user_id AND public.is_request_aal2())))
    OR (public._organizer_operation_open(p_user_id, p_community_id, p_permission) AND (
      EXISTS (SELECT 1 FROM public.communities c WHERE c.id = p_community_id AND c.owner_id = p_user_id)
      OR (p_permission <> 'payout.manage' AND EXISTS (   -- RBAC-10: receipt confirmation is the owner's
        SELECT 1 FROM public.organizer_access_grants g
        WHERE g.community_id = p_community_id AND g.event_id IS NULL AND g.user_id = p_user_id
          AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now())
          AND p_permission = ANY(g.permissions)))
    )), false);
$$;

CREATE OR REPLACE FUNCTION public.user_has_event_permission(p_user_id uuid, p_event_id uuid, p_permission text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.events e
    WHERE e.id = p_event_id AND (
      public.user_has_community_permission(p_user_id, e.community_id, p_permission)
      OR (p_permission IN ('events.view','events.edit','events.cancel','check_in.scan','check_in.view',
                           'discussions.moderate','coupons.manage')
        AND e.deleted_at IS NULL
        AND public._organizer_operation_open(p_user_id, e.community_id, p_permission)
        AND EXISTS (
          SELECT 1 FROM public.organizer_access_grants g
          WHERE g.event_id = e.id AND g.community_id = e.community_id AND g.user_id = p_user_id
            AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now())
            AND p_permission = ANY(g.permissions)))
    ));
$$;

-- RBAC-8: a coupon scope is manageable through the community or that one event.
CREATE OR REPLACE FUNCTION public.user_can_manage_coupon_scope(p_user_id uuid, p_community_id uuid, p_event_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT public.user_has_community_permission(p_user_id, p_community_id, 'coupons.manage')
      OR (p_event_id IS NOT NULL AND public.user_has_event_permission(p_user_id, p_event_id, 'coupons.manage'));
$$;

DO $$
DECLARE v text := pg_get_functiondef('public.save_coupon(uuid,uuid,text,jsonb,jsonb)'::regprocedure); w text;
BEGIN
  w := replace(v, 'public.user_has_community_permission(p_actor, v_community_id, ''coupons.manage'')',
                  'public.user_can_manage_coupon_scope(p_actor, v_community_id, v_event_id)');
  w := replace(w, 'public.user_has_community_permission(p_actor, s.community_id, ''coupons.manage'')',
                  'public.user_can_manage_coupon_scope(p_actor, s.community_id, s.event_id)');
  IF w LIKE '%user_has_community_permission%' OR w = v THEN RAISE EXCEPTION 'save_coupon was not rewritten'; END IF;
  EXECUTE w;
END $$;

CREATE OR REPLACE FUNCTION public.is_community_owner(community_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.communities c WHERE c.id = $1 AND c.owner_id = auth.uid())
     AND NOT public.is_user_suspended(auth.uid());
$$;

-- RBAC-17: ORGANIZER / MODERATOR membership roles no longer confer anything.
CREATE OR REPLACE FUNCTION public.is_community_team(p_community_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT public.is_community_owner(p_community_id);
$$;

CREATE OR REPLACE FUNCTION public.has_any_community_access(p_community_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT public.is_admin_user() OR public.is_community_owner(p_community_id) OR (
    public._organizer_operation_open(auth.uid(), p_community_id, 'events.view') AND EXISTS (
      SELECT 1 FROM public.organizer_access_grants g
      WHERE g.community_id = p_community_id AND g.user_id = auth.uid()
        AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now())));
$$;

-- The parameter was shadowed by the column, so any membership matched.
CREATE OR REPLACE FUNCTION public.is_community_member(community_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.community_members cm WHERE cm.community_id = $1 AND cm.user_id = auth.uid());
$$;

CREATE OR REPLACE FUNCTION public.has_ticket_in_community(p_community_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.registrations r JOIN public.events e ON e.id = r.event_id
    WHERE e.community_id = p_community_id AND r.user_id = auth.uid());
$$;

-- ─── 3. Row-level policies ───────────────────────────────────────────────────
-- TIX-18 / RBAC-3: a closing or hidden community must not take away tickets.
DROP POLICY IF EXISTS block_closure_events_select ON public.events;
DROP POLICY IF EXISTS block_closure_communities_select ON public.communities;
DROP POLICY IF EXISTS block_closure_registrations_select ON public.registrations;
DROP POLICY IF EXISTS block_closure_community_members_select ON public.community_members;
DROP POLICY IF EXISTS events_registered_read ON public.events;
CREATE POLICY events_registered_read ON public.events FOR SELECT USING (public.is_registered_for_event(id));
CREATE POLICY communities_ticket_holder_read ON public.communities FOR SELECT TO authenticated
  USING (public.has_ticket_in_community(id));

-- TIX-16 / RBAC-7: deletion is the owner's, never a consequence of edit access.
DROP POLICY IF EXISTS events_grant_delete ON public.events;
DROP POLICY IF EXISTS events_team_insert ON public.events;
DROP POLICY IF EXISTS events_team_update ON public.events;
REVOKE INSERT, TRUNCATE ON public.events FROM anon, authenticated;
REVOKE DELETE ON public.events FROM anon;
GRANT INSERT (community_id, created_by, title, description, image_url, video_url, category, start_date, end_date,
  location, latitude, longitude, capacity, price, status, discussion_enabled, discussion_restricted)
  ON public.events TO authenticated;

-- RBAC-11 / TIX-14: staff read attendees through event_attendees, without codes.
-- Ticket codes are for the holder and the check-in service only, so the owner
-- and the administrator use the view as well.
DROP POLICY IF EXISTS registrations_grant_read ON public.registrations;
DROP POLICY IF EXISTS registrations_team_read ON public.registrations;
DROP POLICY IF EXISTS admin_read_all_registrations ON public.registrations;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.registrations FROM anon, authenticated;
CREATE OR REPLACE VIEW public.event_attendees WITH (security_barrier = true) AS
  SELECT r.id, r.event_id, r.user_id, r.status, r.registered_at, r.checked_in, r.checked_in_at, r.checked_in_by, r.deleted_at
  FROM public.registrations r
  WHERE public.has_event_permission(r.event_id, 'check_in.view') OR public.has_event_permission(r.event_id, 'payout.view');
REVOKE ALL ON public.event_attendees FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.event_attendees TO authenticated, service_role;

-- RBAC-9: finance rows for the owner or an explicit finance grant.
DROP POLICY IF EXISTS payment_refund_history_team_read ON public.payment_refund_history;
CREATE POLICY payment_refund_history_finance_read ON public.payment_refund_history FOR SELECT TO authenticated
  USING (public.has_registration_permission(registration_id, 'payout.view'));
DROP POLICY IF EXISTS refund_task_queue_team_read ON public.refund_task_queue;
CREATE POLICY refund_task_queue_finance_read ON public.refund_task_queue FOR SELECT TO authenticated
  USING (public.is_admin_user() OR public.has_event_permission(event_id, 'payout.view'));
DROP POLICY IF EXISTS cancellation_jobs_team_read ON public.event_cancellation_jobs;
CREATE POLICY cancellation_jobs_scoped_read ON public.event_cancellation_jobs FOR SELECT TO authenticated
  USING (public.is_admin_user() OR public.has_event_permission(event_id, 'events.cancel')
         OR public.has_event_permission(event_id, 'payout.view'));

-- RBAC-13: rights come from ownership or a live grant, never from created_by.
DROP POLICY IF EXISTS media_owner_delete ON public.media;
DROP POLICY IF EXISTS media_owner_insert ON public.media;
REVOKE UPDATE, TRUNCATE ON public.media FROM anon, authenticated;
DROP POLICY IF EXISTS media_public_read ON public.media;
CREATE POLICY media_public_read ON public.media FOR SELECT USING (
  (mediable_type = 'community' AND EXISTS (SELECT 1 FROM public.communities c
    WHERE c.id = mediable_id AND c.visibility = 'public' AND c.deleted_at IS NULL AND NOT c.is_hidden))
  OR (mediable_type = 'event' AND EXISTS (SELECT 1 FROM public.events e JOIN public.communities c ON c.id = e.community_id
    WHERE e.id = mediable_id AND e.status <> 'draft' AND e.deleted_at IS NULL AND c.visibility = 'public'
      AND c.deleted_at IS NULL AND NOT c.is_hidden))
  OR (mediable_type = 'event' AND public.is_registered_for_event(mediable_id)));

-- RBAC-15: moderators remove; only the author edits; the owner is untouchable.
CREATE OR REPLACE FUNCTION public.can_moderate_message(p_event_id uuid, p_author uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT public.has_event_permission(p_event_id, 'discussions.moderate') AND NOT EXISTS (
    SELECT 1 FROM public.events e JOIN public.communities c ON c.id = e.community_id
    WHERE e.id = p_event_id AND c.owner_id = p_author AND c.owner_id <> auth.uid() AND NOT public.is_admin_user());
$$;
CREATE OR REPLACE FUNCTION public.can_post_in_discussion(p_event_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT NOT public.is_user_suspended(auth.uid())
    AND NOT EXISTS (SELECT 1 FROM public.event_restricted_users x WHERE x.event_id = p_event_id AND x.user_id = auth.uid())
    AND EXISTS (
      SELECT 1 FROM public.events e JOIN public.communities c ON c.id = e.community_id
      WHERE e.id = p_event_id AND e.discussion_enabled AND e.deleted_at IS NULL
        AND c.deleted_at IS NULL AND c.closed_at IS NULL
        AND (public.has_event_permission(e.id, 'discussions.moderate')
             OR (NOT e.discussion_restricted AND public.is_community_member(e.community_id))));
$$;
DROP POLICY IF EXISTS event_messages_delete_admin ON public.event_messages;
DROP POLICY IF EXISTS event_messages_grant_delete ON public.event_messages;
DROP POLICY IF EXISTS event_messages_grant_update ON public.event_messages;
DROP POLICY IF EXISTS event_messages_team_select ON public.event_messages;
DROP POLICY IF EXISTS event_messages_update ON public.event_messages;
DROP POLICY IF EXISTS event_messages_insert ON public.event_messages;
DROP POLICY IF EXISTS event_messages_select ON public.event_messages;
CREATE POLICY event_messages_moderator_delete ON public.event_messages FOR DELETE TO authenticated
  USING (public.can_moderate_message(event_id, user_id));
CREATE POLICY event_messages_author_update ON public.event_messages FOR UPDATE TO authenticated
  USING (user_id = auth.uid() AND public.can_post_in_discussion(event_id)) WITH CHECK (user_id = auth.uid());
CREATE POLICY event_messages_insert ON public.event_messages FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid() AND public.can_post_in_discussion(event_id));
CREATE POLICY event_messages_select ON public.event_messages FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.events e JOIN public.communities c ON c.id = e.community_id
    WHERE e.id = event_id AND e.discussion_enabled AND e.deleted_at IS NULL
      AND ((NOT c.is_hidden AND c.visibility = 'public') OR public.is_registered_for_event(e.id))));
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.event_messages FROM anon, authenticated;
GRANT INSERT (event_id, user_id, content), UPDATE (content), DELETE ON public.event_messages TO authenticated;

DROP POLICY IF EXISTS event_restricted_users_delete ON public.event_restricted_users;
DROP POLICY IF EXISTS event_restricted_users_insert ON public.event_restricted_users;
DROP POLICY IF EXISTS event_restricted_users_select_admin ON public.event_restricted_users;
DROP POLICY IF EXISTS event_restricted_users_grant_insert ON public.event_restricted_users;
CREATE POLICY event_restricted_users_grant_insert ON public.event_restricted_users FOR INSERT TO authenticated
  WITH CHECK (created_by = auth.uid() AND user_id <> auth.uid() AND public.can_moderate_message(event_id, user_id));
REVOKE UPDATE, TRUNCATE ON public.event_restricted_users FROM anon, authenticated;

-- Tables with no client write path keep none (RBAC-19, defence in depth).
-- join_requests is unused by every app.
DROP POLICY IF EXISTS block_closure_join_requests ON public.join_requests;
REVOKE ALL ON public.join_requests FROM anon, authenticated;
REVOKE UPDATE, TRUNCATE ON public.community_members FROM anon, authenticated;
REVOKE INSERT, TRUNCATE ON public.communities FROM anon, authenticated;
REVOKE INSERT, TRUNCATE ON public.notifications FROM anon, authenticated;
REVOKE UPDATE ON public.notifications FROM anon, authenticated;
GRANT UPDATE (read) ON public.notifications TO authenticated;
REVOKE ALL ON public.community_beneficiaries FROM anon;

-- AUTH-8: suspension state is the account holder's own business.
CREATE OR REPLACE FUNCTION public.get_my_account_status()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT jsonb_build_object('suspended', suspended_at IS NOT NULL, 'deleted', deleted_at IS NOT NULL)
  FROM public.profiles WHERE id = auth.uid();
$$;
REVOKE SELECT (suspended_at) ON public.profiles FROM anon, authenticated;

-- ─── 4. Community and event write guards ─────────────────────────────────────
CREATE OR REPLACE FUNCTION public.guard_communities_privileged_columns()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $$
DECLARE v_locked text[] := ARRAY['wallet_balance','cashfree_beneficiary_id','platform_fee_amount','commission_percent',
  'commission_on','verification_status','owner_id','member_count','event_count','is_hidden','deleted_at','closed_at',
  'deletion_grace_started_at','deletion_purging_at','is_hidden_before_deletion','created_at','id'];
  k text;
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN RETURN NEW; END IF;
  FOREACH k IN ARRAY v_locked LOOP
    IF to_jsonb(NEW) -> k IS DISTINCT FROM to_jsonb(OLD) -> k
       AND NOT (k IN ('is_hidden', 'verification_status') AND public.is_admin_user()) THEN
      RAISE EXCEPTION 'This community field cannot be changed from a client' USING ERRCODE = '42501';
    END IF;
  END LOOP;
  -- TIX-17: standard hiding needs no active event or unresolved obligation.
  IF NEW.is_hidden AND NOT OLD.is_hidden THEN
    IF EXISTS (SELECT 1 FROM public.events e WHERE e.community_id = NEW.id AND e.deleted_at IS NULL
               AND (e.status = 'cancelling' OR (e.status = 'published' AND e.end_date > now()))) THEN
      RAISE EXCEPTION 'This community has an active event. It can be hidden once every event has ended or been cancelled.'
        USING ERRCODE = 'P0001';
    END IF;
    IF NEW.wallet_balance < 0
       OR EXISTS (SELECT 1 FROM public.payout_items p WHERE p.community_id = NEW.id AND p.status IN ('pending_confirmation','disputed'))
       OR EXISTS (SELECT 1 FROM public.payments p JOIN public.registrations r ON r.id = p.registration_id
                  JOIN public.events e ON e.id = r.event_id
                  WHERE e.community_id = NEW.id
                    AND p.refund_status IN ('requested','approved','pending','queued','failed')) THEN
      RAISE EXCEPTION 'This community has unresolved refunds, payouts or a negative balance. Resolve them before hiding it.'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.log_community_visibility()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (auth.uid(), CASE WHEN NEW.is_hidden THEN 'community_hidden' ELSE 'community_unhidden' END, 'community', NEW.id,
          jsonb_build_object('old', OLD.is_hidden, 'new', NEW.is_hidden));
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_log_community_visibility ON public.communities;
CREATE TRIGGER trg_log_community_visibility AFTER UPDATE OF is_hidden ON public.communities
  FOR EACH ROW WHEN (OLD.is_hidden IS DISTINCT FROM NEW.is_hidden) EXECUTE FUNCTION public.log_community_visibility();

CREATE OR REPLACE FUNCTION public.guard_event_lifecycle_transition()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $$
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN RETURN NEW; END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('draft', 'published') THEN
      RAISE EXCEPTION 'Event lifecycle status "%" cannot be set directly; new events must be draft or published', NEW.status
        USING ERRCODE = '42501';
    END IF;
    NEW.created_by := auth.uid();   -- TIX-1: the real creator, whatever was sent
  ELSE
    IF OLD.status IN ('cancelling', 'cancelled', 'completed') THEN
      RAISE EXCEPTION 'Event in lifecycle status "%" cannot be modified directly; use the cancellation workflow', OLD.status
        USING ERRCODE = '42501';
    END IF;
    IF OLD.status = 'published' AND OLD.end_date <= clock_timestamp() THEN   -- TIX-9
      RAISE EXCEPTION 'This event has ended and can no longer be edited' USING ERRCODE = '42501';
    END IF;
    IF NEW.status NOT IN ('draft', 'published') THEN
      RAISE EXCEPTION 'Event status transition to "%" must go through the cancellation workflow', NEW.status
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- TIX-3. Drafts may be incomplete. An edit may not blank a published field,
  -- but events published before this rule can still change their other fields.
  IF btrim(COALESCE(NEW.title, '')) = '' THEN RAISE EXCEPTION 'Event title is required'; END IF;
  IF NEW.status = 'published' THEN
    IF btrim(COALESCE(NEW.description, '')) = '' AND (TG_OP = 'INSERT' OR OLD.status <> 'published' OR OLD.description IS DISTINCT FROM NEW.description) THEN
      RAISE EXCEPTION 'Event description is required'; END IF;
    IF btrim(COALESCE(NEW.location, '')) = '' AND (TG_OP = 'INSERT' OR OLD.status <> 'published' OR OLD.location IS DISTINCT FROM NEW.location) THEN
      RAISE EXCEPTION 'Venue address is required'; END IF;
    IF (NEW.latitude IS NULL OR NEW.longitude IS NULL) AND (TG_OP = 'INSERT' OR OLD.status <> 'published'
        OR OLD.latitude IS DISTINCT FROM NEW.latitude OR OLD.longitude IS DISTINCT FROM NEW.longitude) THEN
      RAISE EXCEPTION 'Event map location is required'; END IF;
  END IF;
  IF NEW.latitude NOT BETWEEN -90 AND 90 OR NEW.longitude NOT BETWEEN -180 AND 180 THEN
    RAISE EXCEPTION 'Event map location is invalid';
  END IF;
  RETURN NEW;
END $$;

-- TIX-16: only a draft nobody has ever booked, paid or been refunded for.
CREATE OR REPLACE FUNCTION public.guard_event_delete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF COALESCE(auth.role(), '') NOT IN ('anon', 'authenticated') THEN RETURN OLD; END IF;
  IF OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'Only draft events can be deleted. Cancel a published event instead.' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.registrations WHERE event_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.payment_orders WHERE event_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.payment_sales WHERE event_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.payment_refund_history WHERE event_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.payout_items WHERE event_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.coupon_scopes WHERE event_id = OLD.id) THEN
    RAISE EXCEPTION 'This event has booking, payment or coupon records and cannot be deleted.' USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS trg_guard_event_delete ON public.events;
CREATE TRIGGER trg_guard_event_delete BEFORE DELETE ON public.events FOR EACH ROW EXECUTE FUNCTION public.guard_event_delete();

-- REF-22: closure stops new activity. Refunds must still release seats and
-- cancellation must still finish, so only content edits and publishing are blocked.
CREATE OR REPLACE FUNCTION public.prevent_event_activity_on_closure()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v_internal text[] := ARRAY['booked_count', 'updated_at', 'status'];
BEGIN
  IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - v_internal) = (to_jsonb(OLD) - v_internal)
     AND (NEW.status = OLD.status OR NEW.status IN ('cancelling', 'cancelled', 'completed')) THEN
    RETURN NEW;
  END IF;
  IF public.is_community_in_closure_grace(NEW.community_id) THEN
    RAISE EXCEPTION 'Cannot create/update activity while community closure is scheduled';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_block_events_closure ON public.events;
CREATE TRIGGER trg_block_events_closure BEFORE INSERT OR UPDATE ON public.events
  FOR EACH ROW EXECUTE FUNCTION public.prevent_event_activity_on_closure();

-- RBAC-16: permanent closure ends every grant for good.
CREATE OR REPLACE FUNCTION public.revoke_grants_on_community_closed()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  WITH gone AS (
    UPDATE public.organizer_access_grants SET revoked_at = now(), updated_at = now()
    WHERE community_id = NEW.id AND revoked_at IS NULL RETURNING id, event_id, permissions)
  INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
  SELECT NEW.id, auth.uid(), 'access.revoked', 'access_grant', id, 'Access ended because the community closed',
         jsonb_build_object('reason', 'community_closed', 'event_id', event_id, 'permissions', permissions) FROM gone;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_revoke_grants_on_close ON public.communities;
CREATE TRIGGER trg_revoke_grants_on_close AFTER UPDATE OF closed_at ON public.communities
  FOR EACH ROW WHEN (OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL) EXECUTE FUNCTION public.revoke_grants_on_community_closed();

-- RBAC-18: moderation leaves a trace with the actual actor.
CREATE OR REPLACE FUNCTION public.log_moderation_activity()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v_row jsonb := to_jsonb(COALESCE(NEW, OLD)); v_community uuid; v_action text;
BEGIN
  IF auth.uid() IS NULL OR (TG_TABLE_NAME = 'event_messages' AND (v_row->>'user_id')::uuid = auth.uid()) THEN RETURN NULL; END IF;
  SELECT community_id INTO v_community FROM public.events WHERE id = (v_row->>'event_id')::uuid;
  IF v_community IS NULL THEN RETURN NULL; END IF;
  v_action := CASE WHEN TG_TABLE_NAME = 'event_messages' THEN 'discussion.message_removed'
                   WHEN TG_OP = 'INSERT' THEN 'discussion.user_restricted' ELSE 'discussion.user_unrestricted' END;
  INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
  VALUES (v_community, auth.uid(), v_action,
    CASE WHEN TG_TABLE_NAME = 'event_messages' THEN 'event_message' ELSE 'profile' END,
    CASE WHEN TG_TABLE_NAME = 'event_messages' THEN (v_row->>'id')::uuid ELSE (v_row->>'user_id')::uuid END,
    CASE v_action WHEN 'discussion.message_removed' THEN 'Removed a discussion message'
      WHEN 'discussion.user_restricted' THEN 'Restricted a person from a discussion' ELSE 'Lifted a discussion restriction' END,
    jsonb_strip_nulls(jsonb_build_object('event_id', v_row->>'event_id', 'affected_user_id', v_row->>'user_id', 'removed_text', v_row->>'content')));
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_event_messages_moderation ON public.event_messages;
CREATE TRIGGER trg_event_messages_moderation AFTER DELETE ON public.event_messages FOR EACH ROW EXECUTE FUNCTION public.log_moderation_activity();
DROP TRIGGER IF EXISTS trg_restricted_users_moderation ON public.event_restricted_users;
CREATE TRIGGER trg_restricted_users_moderation AFTER INSERT OR DELETE ON public.event_restricted_users FOR EACH ROW EXECUTE FUNCTION public.log_moderation_activity();

-- ─── 5. Scanning and attendee lists (TIX-12/13/14/19, RBAC-11) ────────────────
-- A withdrawn code is remembered only as a hash, so the door can say
-- "cancelled" instead of "invalid". The hash can never admit anyone.
ALTER TABLE public.registrations ADD COLUMN IF NOT EXISTS retired_qr_hash text;
CREATE INDEX IF NOT EXISTS registrations_retired_qr_hash_idx ON public.registrations (retired_qr_hash) WHERE retired_qr_hash IS NOT NULL;
CREATE OR REPLACE FUNCTION public.remember_retired_qr()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $$
BEGIN
  NEW.retired_qr_hash := encode(sha256(convert_to(OLD.qr_code, 'UTF8')), 'hex');
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_remember_retired_qr ON public.registrations;
CREATE TRIGGER trg_remember_retired_qr BEFORE UPDATE ON public.registrations FOR EACH ROW
  WHEN (OLD.qr_code IS NOT NULL AND NEW.qr_code IS DISTINCT FROM OLD.qr_code) EXECUTE FUNCTION public.remember_retired_qr();

CREATE OR REPLACE FUNCTION public.scan_ticket(p_actor uuid, p_qr_code text, p_registration_id uuid, p_event_id uuid, p_community_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v_reg public.registrations%ROWTYPE; v_event public.events%ROWTYPE; v_name text; v_retired boolean := false; v_base jsonb;
BEGIN
  IF p_registration_id IS NOT NULL THEN
    SELECT * INTO v_reg FROM public.registrations WHERE id = p_registration_id AND deleted_at IS NULL;
  ELSIF COALESCE(p_qr_code, '') <> '' THEN
    SELECT * INTO v_reg FROM public.registrations WHERE qr_code = p_qr_code AND deleted_at IS NULL;
    IF NOT FOUND THEN
      SELECT * INTO v_reg FROM public.registrations
      WHERE retired_qr_hash = encode(sha256(convert_to(p_qr_code, 'UTF8')), 'hex') LIMIT 1;
      v_retired := FOUND;
    END IF;
  END IF;
  IF v_reg.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_code', 'message', 'This is not a valid ticket code.');
  END IF;

  -- Same lock order as booking and refunds: event, then registration.
  SELECT * INTO v_event FROM public.events WHERE id = v_reg.event_id FOR NO KEY UPDATE;
  SELECT * INTO v_reg FROM public.registrations WHERE id = v_reg.id FOR NO KEY UPDATE;

  IF NOT public.user_has_event_permission(p_actor, v_event.id, 'check_in.scan') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_authorized', 'message', 'You are not allowed to check in tickets for this event.');
  END IF;
  IF p_community_id IS NOT NULL AND v_event.community_id <> p_community_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'wrong_community', 'message', 'This ticket belongs to another community''s event.');
  END IF;
  IF p_event_id IS NOT NULL AND v_event.id <> p_event_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'wrong_event', 'message', 'Wrong event: this ticket is for "' || v_event.title || '".');
  END IF;

  SELECT COALESCE(NULLIF(btrim(concat_ws(' ', first_name, last_name)), ''), username, 'Unknown') INTO v_name
  FROM public.profiles WHERE id = v_reg.user_id;
  v_base := jsonb_build_object('ok', false, 'attendee_name', v_name, 'event_title', v_event.title,
    'event_id', v_event.id, 'registration_id', v_reg.id, 'already_checked_in', false);

  IF v_event.status IN ('cancelled', 'cancelling') OR v_event.deleted_at IS NOT NULL THEN
    RETURN v_base || jsonb_build_object('code', 'event_cancelled', 'message', 'This event was cancelled. The ticket is no longer valid.');
  END IF;
  IF v_retired THEN
    RETURN v_base || CASE WHEN v_reg.status IN ('confirmed', 'attended')
      THEN jsonb_build_object('code', 'code_replaced', 'message', 'This code was replaced by a newer ticket. Ask for the current one.')
      ELSE jsonb_build_object('code', 'ticket_cancelled', 'message', 'This ticket was cancelled.') END;
  END IF;
  IF v_reg.status = 'attended' OR v_reg.checked_in THEN
    RETURN v_base || jsonb_build_object('ok', true, 'code', 'already_checked_in', 'message', 'Already checked in',
      'already_checked_in', true, 'checked_in_at', v_reg.checked_in_at);
  END IF;
  IF v_reg.status IN ('cancelled', 'expired') THEN
    RETURN v_base || jsonb_build_object('code', 'ticket_cancelled', 'message', 'This ticket was cancelled or expired.');
  END IF;
  IF v_reg.status <> 'confirmed' OR (
       EXISTS (SELECT 1 FROM public.payments p WHERE p.registration_id = v_reg.id)
       AND NOT EXISTS (SELECT 1 FROM public.payments p WHERE p.registration_id = v_reg.id AND p.status = 'success')) THEN
    RETURN v_base || jsonb_build_object('code', 'not_confirmed', 'message', 'This booking is not confirmed or paid.');
  END IF;
  IF COALESCE(v_event.end_date, v_event.start_date) <= clock_timestamp() OR v_event.status <> 'published' THEN
    RETURN v_base || jsonb_build_object('code', 'event_ended', 'message', 'Check-in is closed because this event has ended.');
  END IF;

  UPDATE public.registrations SET checked_in = true, checked_in_at = clock_timestamp(), checked_in_by = p_actor,
    status = 'attended', updated_at = clock_timestamp() WHERE id = v_reg.id;
  INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
  VALUES (v_event.community_id, p_actor, 'check_in.scanned', 'registration', v_reg.id,
    'Checked in ' || v_name || ' — ' || v_event.title,
    jsonb_build_object('event_id', v_event.id, 'event_title', v_event.title, 'attendee_name', v_name,
      'method', CASE WHEN p_registration_id IS NULL THEN 'scan' ELSE 'manual' END));
  RETURN v_base || jsonb_build_object('ok', true, 'code', 'checked_in', 'message', 'Checked in successfully');
END $$;

-- Events this person can run a door for, with exact counts.
CREATE OR REPLACE FUNCTION public.checkin_events(p_actor uuid, p_community_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.start_date DESC), '[]'::jsonb) FROM (
    SELECT e.id, e.title, e.start_date, p.can_scan, p.can_view,
      (SELECT count(*) FROM public.registrations r WHERE r.event_id = e.id AND r.deleted_at IS NULL AND r.status IN ('confirmed','attended')) AS total,
      (SELECT count(*) FROM public.registrations r WHERE r.event_id = e.id AND r.deleted_at IS NULL AND r.status = 'attended') AS checked_in
    FROM public.events e
    CROSS JOIN LATERAL (SELECT public.user_has_event_permission(p_actor, e.id, 'check_in.scan') AS can_scan,
                               public.user_has_event_permission(p_actor, e.id, 'check_in.view') AS can_view) p
    WHERE e.community_id = p_community_id AND e.deleted_at IS NULL AND e.status = 'published'
      AND COALESCE(e.end_date, e.start_date) > now() AND (p.can_scan OR p.can_view)
  ) x;
$$;

-- One page of attendees plus exact totals. p_mode 'lookup' needs the scan
-- permission, 'records' the view permission. Email only for the owner.
CREATE OR REPLACE FUNCTION public.checkin_attendees(p_actor uuid, p_community_id uuid, p_event_id uuid, p_mode text,
  p_query text DEFAULT NULL, p_limit int DEFAULT 50, p_offset int DEFAULT 0)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  WITH me AS (
    SELECT EXISTS (SELECT 1 FROM public.communities c WHERE c.id = p_community_id AND c.owner_id = p_actor) AS owner
  ), ev AS (
    SELECT e.id, e.title FROM public.events e
    WHERE e.community_id = p_community_id AND (p_event_id IS NULL OR e.id = p_event_id)
      AND e.deleted_at IS NULL AND e.status = 'published' AND COALESCE(e.end_date, e.start_date) > now()
      AND public.user_has_event_permission(p_actor, e.id, CASE p_mode WHEN 'lookup' THEN 'check_in.scan' ELSE 'check_in.view' END)
  ), rows AS (
    SELECT r.id, r.status, r.checked_in_at, r.registered_at, r.event_id, ev.title AS event_title,
      COALESCE(NULLIF(btrim(concat_ws(' ', p.first_name, p.last_name)), ''), p.username, 'Unknown') AS attendee_name,
      p.username, CASE WHEN me.owner THEN p.email END AS email
    FROM public.registrations r JOIN ev ON ev.id = r.event_id CROSS JOIN me
    LEFT JOIN public.profiles p ON p.id = r.user_id
    WHERE r.deleted_at IS NULL AND r.status IN ('confirmed', 'attended')
  ), hits AS (
    SELECT * FROM rows WHERE COALESCE(btrim(p_query), '') = '' OR
      position(lower(btrim(p_query)) IN lower(concat_ws(' ', attendee_name, '@' || username, email, id::text, event_title))) > 0
  ), page AS (
    SELECT * FROM hits ORDER BY checked_in_at DESC NULLS LAST, registered_at DESC, id
    LIMIT LEAST(GREATEST(p_limit, 1), 100) OFFSET GREATEST(p_offset, 0)
  )
  SELECT jsonb_build_object(
    'allowed', EXISTS (SELECT 1 FROM ev),
    'total', (SELECT count(*) FROM rows),
    'checked_in', (SELECT count(*) FROM rows WHERE status = 'attended'),
    'matches', (SELECT count(*) FROM hits),
    'rows', COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(to_jsonb(page)) ORDER BY checked_in_at DESC NULLS LAST, registered_at DESC, id) FROM page), '[]'::jsonb));
$$;

-- RBAC-10: staff finance viewers see where money went, not the account number.
DO $$
DECLARE v text := pg_get_functiondef('public.get_payout_transfers(uuid)'::regprocedure); w text;
BEGIN
  w := replace(v, '''bank_account_number'', cb.bank_account_number, ''bank_ifsc'', cb.bank_ifsc',
    '''bank_account_number'', CASE WHEN v_full THEN cb.bank_account_number ELSE ''••••'' || right(cb.bank_account_number, 4) END, ''bank_ifsc'', CASE WHEN v_full THEN cb.bank_ifsc END');
  w := replace(w, '''admin_notes'', tr.admin_notes', '''admin_notes'', CASE WHEN v_full THEN tr.admin_notes END');
  w := replace(w, 'v_is_admin boolean; v_result jsonb;', 'v_is_admin boolean; v_full boolean; v_result jsonb;');
  w := replace(w, 'v_is_admin := public.is_admin_user();', 'v_is_admin := public.is_admin_user();
  v_full := v_is_admin OR public.is_community_owner(p_community_id);');
  IF (length(w) - length(replace(w, 'v_full', ''))) / 6 <> 5 THEN RAISE EXCEPTION 'get_payout_transfers was not rewritten'; END IF;
  EXECUTE w;
END $$;

-- ─── 6. Customer notifications (TIX-6/7/20) ──────────────────────────────────
CREATE OR REPLACE FUNCTION public.notify_new_event()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF public.community_sales_block_reason(NEW.community_id) IS NOT NULL THEN RETURN NEW; END IF;
  INSERT INTO public.notifications (user_id, type, title, body, payload)
  SELECT cm.user_id, 'new_event', 'New event created', 'A new event "' || NEW.title || '" has been posted.',
         jsonb_build_object('type', 'event', 'id', NEW.id)
  FROM public.community_members cm
  WHERE cm.community_id = NEW.community_id AND cm.user_id IS DISTINCT FROM NEW.created_by
    -- Unpublishing and publishing again is not a new event.
    AND NOT EXISTS (SELECT 1 FROM public.notifications n
      WHERE n.user_id = cm.user_id AND n.type = 'new_event' AND n.payload->>'id' = NEW.id::text);
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.notify_event_updated()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v_msg text := 'The event "' || NEW.title || '" has been updated:';
BEGIN
  IF OLD.start_date IS DISTINCT FROM NEW.start_date OR OLD.end_date IS DISTINCT FROM NEW.end_date THEN
    v_msg := v_msg || ' · new time ' || to_char(NEW.start_date AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY HH12:MI AM')
      || ' to ' || to_char(NEW.end_date AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY HH12:MI AM') || ' IST';
  END IF;
  IF OLD.location IS DISTINCT FROM NEW.location THEN
    v_msg := v_msg || ' · venue ' || COALESCE(NEW.location, 'removed');
  ELSIF OLD.latitude IS DISTINCT FROM NEW.latitude OR OLD.longitude IS DISTINCT FROM NEW.longitude THEN
    v_msg := v_msg || ' · the map location of the venue changed';
  END IF;
  INSERT INTO public.notifications (user_id, type, title, body, payload)
  SELECT r.user_id, 'event_updated', 'Event updated', v_msg, jsonb_build_object('type', 'event', 'id', NEW.id)
  FROM public.registrations r
  WHERE r.event_id = NEW.id AND r.status IN ('confirmed', 'attended') AND r.deleted_at IS NULL
    AND r.user_id IS DISTINCT FROM auth.uid();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_notify_event_updated ON public.events;
CREATE TRIGGER trg_notify_event_updated AFTER UPDATE ON public.events FOR EACH ROW
  WHEN (NEW.status = 'published' AND OLD.status = 'published' AND (
    (OLD.start_date, OLD.end_date, OLD.location, OLD.latitude, OLD.longitude)
      IS DISTINCT FROM (NEW.start_date, NEW.end_date, NEW.location, NEW.latitude, NEW.longitude)))
  EXECUTE FUNCTION public.notify_event_updated();

-- AUTH-5: an unverified address must not receive a grant or a notification.
CREATE OR REPLACE FUNCTION public.get_user_id_by_email(p_email text)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT id FROM auth.users WHERE email = lower(btrim(p_email)) AND email_confirmed_at IS NOT NULL LIMIT 1;
$$;

-- ─── 7. Function privileges ──────────────────────────────────────────────────
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    '_organizer_operation_open(uuid,uuid,text)', 'user_can_manage_coupon_scope(uuid,uuid,uuid)',
    'scan_ticket(uuid,text,uuid,uuid,uuid)', 'checkin_events(uuid,uuid)', 'checkin_attendees(uuid,uuid,uuid,text,text,int,int)',
    'is_user_suspended(uuid)', 'is_user_member_of_community(uuid,uuid)', 'is_member_of_closure_community(uuid)',
    'current_user_blocked_by_community_closure()', 'get_user_id_by_email(text)',
    'guard_event_delete()', 'log_community_visibility()', 'prevent_event_activity_on_closure()', 'revoke_grants_on_community_closed()',
    'log_moderation_activity()', 'remember_retired_qr()'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['can_suspend_user(uuid)', 'get_payout_transfers(uuid)', 'is_admin_account()',
    'get_my_account_status()', 'has_ticket_in_community(uuid)', 'can_post_in_discussion(uuid)', 'can_moderate_message(uuid,uuid)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated, service_role', f);
  END LOOP;
END $$;
