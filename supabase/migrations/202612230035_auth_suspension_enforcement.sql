-- =====================================================================
-- Phase 4 · Group 2 — suspension enforcement at the authorization + booking
-- chokepoints (final_ruels §06 AUTH-10/11). dev + TEST only.
--
--  * A suspended actor fails every delegated/organizer permission.
--  * A community whose OWNER is suspended is restricted for non-admins
--    (its delegates cannot act on it) — scoped to that community only (AUTH-11);
--    admin retains access to manage it.
--  * A suspended user cannot reserve new ticket capacity (AUTH-10 customer path).
-- Request-time checks here are the authoritative gate (JWTs are stateless);
-- session revocation in Group 1 only shortens the window.
-- =====================================================================

CREATE OR REPLACE FUNCTION public.user_has_community_permission(p_user_id uuid, p_community_id uuid, p_permission text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $function$
  SELECT p_user_id IS NOT NULL AND p_permission IS NOT NULL
    -- AUTH-10: a suspended identity performs no restricted operation (admins can't be suspended).
    AND NOT public.is_user_suspended(p_user_id)
    AND (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = p_user_id AND p.is_admin = TRUE
    )
    OR (
      p_permission <> 'refunds.manage'
      -- AUTH-11: owner suspension restricts that community for non-admins.
      AND NOT EXISTS (
        SELECT 1 FROM public.communities c
        WHERE c.id = p_community_id AND public.is_user_suspended(c.owner_id)
      )
      AND (
        EXISTS (
          SELECT 1 FROM public.communities c
          WHERE c.id = p_community_id AND c.owner_id = p_user_id
        )
        OR EXISTS (
          SELECT 1 FROM public.community_members cm
          WHERE cm.community_id = p_community_id
            AND cm.user_id = p_user_id
            AND (
              cm.role = 'OWNER'
              OR (cm.role = 'ORGANIZER' AND p_permission IN (
                'events.view','events.create','events.edit','events.cancel',
                'check_in.scan','check_in.view',
                'members.view','members.manage',
                'media.manage',
                'payout.view','payout.manage',
                'discussions.moderate'
              ))
              OR (cm.role = 'MODERATOR' AND p_permission IN (
                'events.view','events.create','events.edit','events.cancel',
                'check_in.scan','check_in.view',
                'members.view',
                'discussions.moderate'
              ))
            )
        )
        OR EXISTS (
          SELECT 1 FROM public.organizer_access_grants g
          WHERE g.community_id = p_community_id
            AND g.event_id IS NULL
            AND g.user_id = p_user_id
            AND g.revoked_at IS NULL
            AND (g.expires_at IS NULL OR g.expires_at > now())
            AND p_permission = ANY(g.permissions)
            AND p_permission <> 'refunds.manage'
        )
      )
    )
  );
$function$;

-- Booking chokepoint: a suspended user cannot reserve new capacity (AUTH-10).
CREATE OR REPLACE FUNCTION public.reserve_ticket_capacity(p_event_id uuid, p_user_id uuid, p_hold_duration_seconds integer DEFAULT 600)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $function$
DECLARE
  v_event RECORD;
  v_active_holds INTEGER := 0;
  v_reg RECORD;
  v_payment RECORD;
  v_hold_expires TIMESTAMPTZ;
  v_reg_id UUID;
BEGIN
  -- AUTH-10: suspended accounts cannot start a new booking by any path.
  IF public.is_user_suspended(p_user_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'account_suspended',
      'message', 'Your account is suspended and cannot book tickets.');
  END IF;

  SELECT id, capacity, booked_count, status, deleted_at, start_date, price
  INTO v_event
  FROM public.events
  WHERE id = p_event_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_not_found', 'message', 'Event not found');
  END IF;

  IF v_event.deleted_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_deleted', 'message', 'Event has been deleted');
  END IF;

  IF v_event.status IN ('cancelled', 'cancelling') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_cancelled', 'message', 'Event has been cancelled');
  END IF;

  IF v_event.status != 'published' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_unavailable', 'message', 'Event is not available');
  END IF;

  IF v_event.start_date IS NOT NULL AND v_event.start_date < clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_started', 'message', 'Event has already started');
  END IF;

  SELECT id, status, hold_expires_at
  INTO v_reg
  FROM public.registrations
  WHERE event_id = p_event_id AND user_id = p_user_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_reg.status IN ('confirmed', 'attended') THEN
      RETURN jsonb_build_object('ok', false, 'error', 'already_registered', 'message', 'You are already registered for this event');
    END IF;

    SELECT id, status, refund_status, refund_claim_state
    INTO v_payment
    FROM public.payments
    WHERE registration_id = v_reg.id
    FOR UPDATE;

    IF FOUND THEN
      IF v_payment.status = 'success' THEN
        RETURN jsonb_build_object('ok', false, 'error', 'already_paid', 'message', 'You have already paid for this event');
      END IF;

      IF v_payment.refund_claim_state = 'claimed'
         OR (v_payment.refund_status IS NOT NULL AND v_payment.refund_status NOT IN ('processed', 'failed')) THEN
        RETURN jsonb_build_object(
          'ok', false,
          'error', 'refund_in_progress',
          'message', 'A refund for your previous booking is being processed. You can rebook once it completes.'
        );
      END IF;
    END IF;

    IF v_reg.status = 'pending' AND v_reg.hold_expires_at > clock_timestamp() THEN
      RETURN jsonb_build_object(
        'ok', true,
        'registration_id', v_reg.id,
        'hold_expires_at', v_reg.hold_expires_at,
        'price', v_event.price,
        'reused_hold', true
      );
    END IF;
  END IF;

  IF v_event.capacity IS NOT NULL THEN
    SELECT COUNT(*) INTO v_active_holds
    FROM public.registrations
    WHERE event_id = p_event_id
      AND status = 'pending'
      AND hold_expires_at > clock_timestamp()
      AND (v_reg.id IS NULL OR id != v_reg.id);

    IF (v_event.booked_count + v_active_holds) >= v_event.capacity THEN
      RETURN jsonb_build_object(
        'ok', false,
        'error', 'capacity_held',
        'message', 'All available tickets are currently reserved in checkout. Please try again in a few minutes if a reservation expires.'
      );
    END IF;
  END IF;

  v_hold_expires := clock_timestamp() + (p_hold_duration_seconds || ' seconds')::interval;

  IF v_reg.id IS NOT NULL THEN
    UPDATE public.registrations
    SET status = 'pending',
        hold_expires_at = v_hold_expires,
        updated_at = clock_timestamp(),
        deleted_at = NULL
    WHERE id = v_reg.id
      AND status NOT IN ('confirmed', 'attended')
    RETURNING id INTO v_reg_id;
  ELSE
    INSERT INTO public.registrations (
      event_id, user_id, status, hold_expires_at, registered_at, updated_at
    ) VALUES (
      p_event_id, p_user_id, 'pending', v_hold_expires, clock_timestamp(), clock_timestamp()
    )
    ON CONFLICT (event_id, user_id) DO UPDATE
    SET status = 'pending',
        hold_expires_at = EXCLUDED.hold_expires_at,
        updated_at = clock_timestamp(),
        deleted_at = NULL
    WHERE public.registrations.status NOT IN ('confirmed', 'attended')
    RETURNING id INTO v_reg_id;
  END IF;

  IF v_reg_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'already_registered', 'message', 'You are already registered for this event');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'registration_id', v_reg_id,
    'hold_expires_at', v_hold_expires,
    'price', v_event.price,
    'reused_hold', false
  );
END;
$function$;
