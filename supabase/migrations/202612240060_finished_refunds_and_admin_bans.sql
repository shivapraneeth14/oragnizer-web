-- 1. A payment that arrived too late and was fully refunded no longer blocks
--    account deletion or community closure for ever. The order keeps saying
--    "refund_required" (that is what happened); what counts is whether its refund
--    is finished. Second captures, which were not looked at before, count too.
-- 2. A discussion restriction placed by the platform admin can no longer be
--    lifted, or replaced with a shorter one, by the community.
SET lock_timeout = '10s';

CREATE FUNCTION public.capture_refund_unfinished(o public.payment_orders)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT o.local_status IN ('refund_required','duplicate_capture') AND COALESCE(o.captured_amount, o.amount) >
    COALESCE((SELECT sum(h.amount) FROM public.payment_refund_history h
              WHERE h.razorpay_payment_id = o.razorpay_payment_id AND h.refund_status = 'processed'), 0) $$;
REVOKE ALL ON FUNCTION public.capture_refund_unfinished(public.payment_orders) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.account_deletion_blockers(p_user_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('code', code, 'message', msg) ORDER BY ord), '[]'::jsonb) FROM (
    SELECT 1 ord, 'administrator' code, 'An administrator account cannot be deleted.' msg
      FROM public.profiles WHERE id = p_user_id AND is_admin
    UNION ALL
    SELECT 2, 'owns_community', 'You are the organizer of ' || string_agg('"' || name || '"', ', ') || '. Contact support at chigzo.app@gmail.com to close it first.'
      FROM public.communities WHERE owner_id = p_user_id AND closed_at IS NULL HAVING count(*) > 0
    UNION ALL
    SELECT 3, 'community_balance', 'A closed community of yours still has money to settle.'
      FROM public.communities c WHERE c.owner_id = p_user_id AND c.closed_at IS NOT NULL
        AND (c.wallet_balance <> 0 OR EXISTS (SELECT 1 FROM public.payout_items p WHERE p.community_id = c.id
             AND p.status IN ('pending','processing','pending_confirmation','disputed'))) HAVING count(*) > 0
    UNION ALL
    SELECT 4, 'active_tickets', 'You have ' || count(*) || ' ticket(s) for events that have not ended. Cancel them or wait for the events to end.'
      FROM public.registrations r JOIN public.events e ON e.id = r.event_id
      WHERE r.user_id = p_user_id AND r.status = 'confirmed' AND e.status NOT IN ('cancelled')
        AND COALESCE(e.end_date, e.start_date) > now() HAVING count(*) > 0
    UNION ALL
    SELECT 5, 'payment_in_progress', 'A payment is still being processed. Wait for it to complete or fail.'
      FROM (SELECT p.id FROM public.payments p JOIN public.registrations r ON r.id = p.registration_id
              WHERE r.user_id = p_user_id AND p.status = 'pending'
            UNION ALL SELECT o.id FROM public.payment_orders o WHERE o.user_id = p_user_id
              AND o.local_status IN ('creating','active','provider_uncertain')
            UNION ALL SELECT r.id FROM public.registrations r WHERE r.user_id = p_user_id AND r.status = 'pending' AND r.hold_expires_at > now()) x
      HAVING count(*) > 0
    UNION ALL
    -- A failed refund is still owed, however old it is.
    SELECT 6, 'refund_outstanding', 'A refund is still owed or being processed. It must be completed first.'
      FROM public.payments p JOIN public.registrations r ON r.id = p.registration_id
      WHERE r.user_id = p_user_id AND (p.refund_claim_state = 'claimed' OR COALESCE(p.refund_amount_due, 0) > 0
        OR p.refund_status IN ('requested','approved','pending','queued','failed')
        OR EXISTS (SELECT 1 FROM public.payment_orders o WHERE o.payment_id = p.id AND public.capture_refund_unfinished(o))) HAVING count(*) > 0
    UNION ALL
    SELECT 7, 'team_member', 'You are on the team of ' || string_agg('"' || c.name || '"', ', ') || '. Leave those communities first.'
      FROM public.community_members m JOIN public.communities c ON c.id = m.community_id
      WHERE m.user_id = p_user_id AND m.role IN ('MODERATOR','ORGANIZER') AND c.closed_at IS NULL HAVING count(*) > 0
  ) b;
$function$;

CREATE OR REPLACE FUNCTION public.community_closure_blockers(p_community_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH pays AS (SELECT p.* FROM public.payments p JOIN public.registrations r ON r.id = p.registration_id
                JOIN public.events e ON e.id = r.event_id WHERE e.community_id = p_community_id)
  SELECT COALESCE(jsonb_agg(jsonb_build_object('code', code, 'message', msg) ORDER BY ord), '[]'::jsonb) FROM (
    -- An event that has passed its end is finished, whatever its label says.
    SELECT 1 ord, 'active_events' code, count(*) || ' event(s) have not ended or been cancelled.' msg
      FROM public.events e WHERE e.community_id = p_community_id AND e.deleted_at IS NULL
        AND (e.status = 'cancelling' OR (e.status NOT IN ('completed','cancelled') AND COALESCE(e.end_date, e.start_date) > now()))
      HAVING count(*) > 0
    UNION ALL
    SELECT 2, 'bookings_in_progress', count(*) || ' booking(s) are still being paid for.'
      FROM public.registrations r JOIN public.events e ON e.id = r.event_id
      WHERE e.community_id = p_community_id AND r.status = 'pending' HAVING count(*) > 0
    UNION ALL
    SELECT 3, 'payments_in_progress', 'A payment is still being processed.'
      FROM (SELECT id FROM pays WHERE status = 'pending' UNION ALL
            SELECT id FROM public.payment_orders WHERE community_id = p_community_id
              AND local_status IN ('creating','active','provider_uncertain')) x HAVING count(*) > 0
    UNION ALL
    SELECT 4, 'refunds_outstanding', count(*) || ' refund(s) are still owed or being processed.'
      FROM pays WHERE refund_claim_state = 'claimed' OR COALESCE(refund_amount_due, 0) > 0
        OR refund_status IN ('requested','approved','pending','queued','failed')
        OR EXISTS (SELECT 1 FROM public.payment_orders o WHERE o.payment_id = pays.id AND public.capture_refund_unfinished(o)) HAVING count(*) > 0
    UNION ALL
    SELECT 5, 'cancellation_in_progress', 'An event cancellation is still being processed.'
      FROM public.event_cancellation_jobs j JOIN public.events e ON e.id = j.event_id
      WHERE e.community_id = p_community_id AND j.status <> 'completed' HAVING count(*) > 0
    UNION ALL
    SELECT 6, 'payouts_open', count(*) || ' payout(s) are waiting for confirmation or disputed.'
      FROM public.payout_items WHERE community_id = p_community_id
        AND status IN ('pending','processing','pending_confirmation','disputed') HAVING count(*) > 0
    UNION ALL
    SELECT 7, 'wallet_balance', 'The wallet balance is not zero.'
      FROM public.communities WHERE id = p_community_id AND wallet_balance <> 0
    UNION ALL
    SELECT 8, 'active_subscription', 'A subscription is still active.'
      FROM public.community_subscriptions WHERE community_id = p_community_id AND status = 'active' HAVING count(*) > 0
  ) b;
$function$;

ALTER TABLE public.discussion_bans ADD COLUMN placed_by_admin boolean NOT NULL DEFAULT false;
UPDATE public.discussion_bans b SET placed_by_admin = true FROM public.profiles p WHERE p.id = b.created_by AND p.is_admin;

CREATE OR REPLACE FUNCTION public._apply_discussion_ban(p_actor uuid, p_community_id uuid, p_event_id uuid, p_user_id uuid, p_duration text, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_admin boolean := EXISTS (SELECT 1 FROM public.profiles WHERE id = p_actor AND is_admin); v_expires timestamptz; v_id uuid; v_name text; v_reason text := left(NULLIF(btrim(COALESCE(p_reason, '')), ''), 500);
BEGIN
  IF p_duration NOT IN ('24h','7d','30d','indefinite') THEN RAISE EXCEPTION 'Choose 24 hours, 7 days, 30 days or indefinite'; END IF;
  v_expires := CASE p_duration WHEN '24h' THEN now() + interval '24 hours' WHEN '7d' THEN now() + interval '7 days' WHEN '30d' THEN now() + interval '30 days' END;
  SELECT name INTO v_name FROM public.communities WHERE id = p_community_id FOR KEY SHARE;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_community_id::text || p_user_id::text, 0));
  IF NOT v_admin AND EXISTS (SELECT 1 FROM public.discussion_bans WHERE community_id = p_community_id AND user_id = p_user_id
      AND placed_by_admin AND lifted_at IS NULL AND (expires_at IS NULL OR expires_at > now()) AND event_id IS NOT DISTINCT FROM p_event_id) THEN
    RAISE EXCEPTION 'Chigzo has already restricted this person. Only Chigzo can change that.' USING ERRCODE = '42501'; END IF;
  UPDATE public.discussion_bans SET lifted_at = now(), lifted_by = p_actor   -- a new decision replaces the old one
    WHERE community_id = p_community_id AND user_id = p_user_id AND lifted_at IS NULL
      AND (expires_at IS NULL OR expires_at > now()) AND event_id IS NOT DISTINCT FROM p_event_id;
  INSERT INTO public.discussion_bans (community_id, event_id, user_id, reason, duration, created_by, expires_at, placed_by_admin)
  VALUES (p_community_id, p_event_id, p_user_id, v_reason, p_duration, p_actor, v_expires, v_admin) RETURNING id INTO v_id;
  IF p_event_id IS NULL THEN
    DELETE FROM public.community_members WHERE community_id = p_community_id AND user_id = p_user_id AND role <> 'OWNER';
  END IF;
  INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
  VALUES (p_community_id, p_actor, 'discussion.user_restricted', 'profile', p_user_id, 'Restricted a person from discussions',
    jsonb_strip_nulls(jsonb_build_object('ban_id', v_id, 'event_id', p_event_id, 'duration', p_duration, 'reason', v_reason)));
  INSERT INTO public.notifications (user_id, type, title, body, payload)
  VALUES (p_user_id, 'discussion_restricted', 'Discussion access restricted',
    'You cannot post in ' || CASE WHEN p_event_id IS NULL THEN 'discussions of ' ELSE 'an event discussion of ' END || v_name
      || CASE p_duration WHEN '24h' THEN ' for 24 hours.' WHEN '7d' THEN ' for 7 days.' WHEN '30d' THEN ' for 30 days.' ELSE ' until this is lifted.' END
      || ' Your tickets are not affected.' || COALESCE(' Reason: ' || v_reason, ''),
    jsonb_build_object('type', CASE WHEN p_event_id IS NULL THEN 'community' ELSE 'event' END, 'id', COALESCE(p_event_id, p_community_id)));
  RETURN jsonb_build_object('ok', true, 'ban_id', v_id, 'expires_at', v_expires, 'scope', CASE WHEN p_event_id IS NULL THEN 'community' ELSE 'event' END);
END $function$;

CREATE OR REPLACE FUNCTION public.lift_discussion_ban(p_ban_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE b public.discussion_bans%ROWTYPE;
BEGIN
  SELECT * INTO b FROM public.discussion_bans WHERE id = p_ban_id FOR UPDATE;
  IF NOT FOUND OR NOT (public.has_community_permission(b.community_id, 'discussions.moderate')
      OR (b.event_id IS NOT NULL AND public.has_event_permission(b.event_id, 'discussions.moderate'))) THEN
    RAISE EXCEPTION 'You are not allowed to lift this restriction' USING ERRCODE = '42501'; END IF;
  IF b.user_id = auth.uid() AND NOT public.is_admin_user() THEN RAISE EXCEPTION 'You cannot lift your own restriction' USING ERRCODE = '42501'; END IF;
  IF b.placed_by_admin AND NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Chigzo placed this restriction, so only Chigzo can lift it' USING ERRCODE = '42501'; END IF;
  IF b.placed_by_admin THEN PERFORM public.assert_admin_mfa(); END IF;
  IF b.lifted_at IS NOT NULL OR b.expires_at <= now() THEN RETURN jsonb_build_object('ok', true, 'already_ended', true); END IF;
  UPDATE public.discussion_bans SET lifted_at = now(), lifted_by = auth.uid() WHERE id = p_ban_id;
  INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
  VALUES (b.community_id, auth.uid(), 'discussion.user_unrestricted', 'profile', b.user_id, 'Lifted a discussion restriction',
    jsonb_strip_nulls(jsonb_build_object('ban_id', b.id, 'event_id', b.event_id)));
  INSERT INTO public.notifications (user_id, type, title, body, payload)
  SELECT b.user_id, 'discussion_unrestricted', 'Discussion access restored',
    'You can take part in discussions of ' || c.name || ' again' || CASE WHEN b.event_id IS NULL THEN '. Join the community again if you want to be a member.' ELSE '.' END,
    jsonb_build_object('type', 'community', 'id', c.id) FROM public.communities c WHERE c.id = b.community_id;
  RETURN jsonb_build_object('ok', true);
END $function$;
