-- Small defects left in the final report of 24 Dec 2026.

-- WAL-20: Chigzo's own promotion cost is not for organizers or customers. Admin
-- screens read it through the statements. Column by column, so it cannot come back by accident.
DO $$ DECLARE t text; c text; BEGIN
  FOREACH t IN ARRAY ARRAY['payments', 'payment_refund_history'] LOOP
    SELECT string_agg(quote_ident(attname), ', ') INTO c FROM pg_attribute
     WHERE attrelid = ('public.' || t)::regclass AND attnum > 0 AND NOT attisdropped AND attname NOT LIKE 'platform_coupon_cost%';
    EXECUTE format('REVOKE SELECT ON public.%I FROM authenticated', t);
    EXECUTE format('GRANT SELECT (%s) ON public.%I TO authenticated', c, t);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.admin_suspend_user(p_target uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
      'message', 'The administrator account cannot be suspended.');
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

  IF EXISTS (SELECT 1 FROM public.profiles WHERE id = p_user_id AND is_admin = true) THEN
    RAISE EXCEPTION 'The administrator account cannot be deleted';
  END IF;

  IF EXISTS (SELECT 1 FROM public.communities WHERE owner_id = p_user_id AND closed_at IS NULL) THEN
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
  UPDATE public.consent_log SET subject_ref = encode(sha256(convert_to(p_user_id::text, 'UTF8')), 'hex'), user_id = NULL WHERE user_id = p_user_id;

  PERFORM public.detach_user_financial_links(p_user_id);

  DELETE FROM auth.users WHERE id = p_user_id;
  v_deleted := FOUND;
  RETURN v_deleted;
END;
$function$;

CREATE OR REPLACE FUNCTION public.protect_admin_from_lifecycle()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  IF NEW.is_admin IS TRUE AND (
       NEW.suspended_at IS NOT NULL
    OR NEW.deletion_grace_started_at IS NOT NULL
    OR NEW.deletion_purging_at IS NOT NULL
    OR NEW.deleted_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'The administrator account cannot be suspended or deleted.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.reserve_ticket_capacity(p_event_id uuid, p_user_id uuid, p_hold_duration_seconds bigint DEFAULT 600)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_event RECORD;
  v_active_holds bigint := 0;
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

  SELECT id, community_id, capacity, booked_count, status, deleted_at, start_date, end_date, price, cancellation_requested_at
  INTO v_event
  FROM public.events
  WHERE id = p_event_id
  FOR NO KEY UPDATE;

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

  -- REF-2: a pending cancellation request stops new sales.
  IF v_event.cancellation_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'sales_paused', 'message', 'Ticket sales for this event are paused');
  END IF;

  -- PAY-19 / TIX-9: bookable during a live event, until its official end.
  IF COALESCE(v_event.end_date, v_event.start_date) < clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_ended', 'message', 'This event has ended');
  END IF;

  -- PAY-20 / TIX-17: no new sales for hidden, suspended, closing or closed.
  IF public.community_sales_block_reason(v_event.community_id) = 'sales_paused' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'sales_paused', 'message', 'Bookings on Chigzo are paused for a short time. Please try again later.');
  END IF;
  IF public.community_sales_block_reason(v_event.community_id) IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_unavailable', 'message', 'This event is not open for booking');
  END IF;

  SELECT id, status, hold_expires_at
  INTO v_reg
  FROM public.registrations
  WHERE event_id = p_event_id AND user_id = p_user_id
  FOR NO KEY UPDATE;

  IF FOUND THEN
    IF v_reg.status IN ('confirmed', 'attended') THEN
      RETURN jsonb_build_object('ok', false, 'error', 'already_registered', 'message', 'You are already registered for this event');
    END IF;

    SELECT id, status, refund_status, refund_claim_state
    INTO v_payment
    FROM public.payments
    WHERE registration_id = v_reg.id
    FOR NO KEY UPDATE;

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

CREATE OR REPLACE FUNCTION public.register_free_event(p_event_id uuid, p_user_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_event RECORD;
  v_reg RECORD;
  v_reg_exists BOOLEAN := FALSE;
  v_active_holds bigint := 0;
  v_reg_id UUID;
  v_qr_code TEXT;
BEGIN
  -- Strict lock timeout to prevent queueing under high contention
  SET LOCAL lock_timeout = '3s';

  -- Security Gate: Assert caller authorization if called within an authenticated JWT session
  IF auth.uid() IS NOT NULL AND auth.uid() != p_user_id AND NOT public.is_admin_user() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'unauthorized', 'message', 'Cannot register on behalf of another user');
  END IF;

  -- AUTH-10: a suspended account cannot register for events.
  IF public.is_user_suspended(p_user_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'account_suspended', 'message', 'This account is suspended and cannot register for events.');
  END IF;

  -- Global Lock Hierarchy Level 1: Lock Event Row FIRST
  SELECT id, community_id, capacity, booked_count, status, deleted_at, start_date, end_date, price, cancellation_requested_at
  INTO v_event
  FROM public.events
  WHERE id = p_event_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_not_found', 'message', 'Event not found');
  END IF;

  IF v_event.deleted_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_deleted', 'message', 'This event has been deleted');
  END IF;

  IF v_event.status IN ('cancelled', 'cancelling') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_cancelled', 'message', 'This event has been cancelled');
  END IF;

  IF v_event.status = 'completed' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_completed', 'message', 'This event has ended');
  END IF;

  IF v_event.status != 'published' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_unavailable', 'message', 'This event is not available');
  END IF;

  -- Enforce Free Event Scope: Must have zero price
  IF COALESCE(v_event.price, 0) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'payment_required', 'message', 'Please proceed to payment');
  END IF;

  -- Community Closure Grace Guard
  IF public.is_community_in_closure_grace(v_event.community_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'community_closing', 'message', 'Cannot register while community closure is scheduled');
  END IF;

  -- REF-2: a pending cancellation request stops new sales.
  IF v_event.cancellation_requested_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'sales_paused', 'message', 'Ticket sales for this event are paused');
  END IF;

  -- PAY-19 / TIX-9: bookable during a live event, until its official end.
  IF COALESCE(v_event.end_date, v_event.start_date) < clock_timestamp() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_ended', 'message', 'This event has ended');
  END IF;

  -- PAY-20 / TIX-17: no new sales for hidden, suspended, closing or closed.
  IF public.community_sales_block_reason(v_event.community_id) = 'sales_paused' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'sales_paused', 'message', 'Bookings on Chigzo are paused for a short time. Please try again later.');
  END IF;
  IF public.community_sales_block_reason(v_event.community_id) IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'event_unavailable', 'message', 'This event is not open for booking');
  END IF;

  -- Global Lock Hierarchy Level 2: Lock User Registration Row SECOND (if exists)
  SELECT id, status, qr_code
  INTO v_reg
  FROM public.registrations
  WHERE event_id = p_event_id AND user_id = p_user_id
  FOR NO KEY UPDATE;

  -- Explicitly capture existence before any subsequent SQL statement clobbers FOUND
  v_reg_exists := FOUND;

  -- Idempotency Guard: Sequential double-taps return existing ticket without incrementing count
  IF v_reg_exists AND v_reg.status IN ('confirmed', 'attended') THEN
    RETURN jsonb_build_object(
      'ok', true,
      'already_registered', true,
      'registration_id', v_reg.id,
      'booked_count', v_event.booked_count
    );
  END IF;

  -- Concurrency-Safe Capacity Check incorporating active checkout holds
  IF v_event.capacity IS NOT NULL THEN
    SELECT COALESCE(COUNT(*), 0)
    INTO v_active_holds
    FROM public.registrations
    WHERE event_id = p_event_id
      AND status = 'pending'
      AND hold_expires_at > clock_timestamp()
      AND (NOT v_reg_exists OR id != v_reg.id);

    IF (v_event.booked_count + v_active_holds + 1) > v_event.capacity THEN
      RETURN jsonb_build_object('ok', false, 'error', 'capacity_full', 'message', 'Event is full');
    END IF;
  END IF;

  -- Strong random QR code: identical strength to paid tickets (two UUIDs).
  v_qr_code := encode(sha256((gen_random_uuid()::text || gen_random_uuid()::text || clock_timestamp()::text)::bytea), 'hex');

  -- Atomically increment event booked_count
  UPDATE public.events
  SET booked_count = booked_count + 1,
      updated_at = clock_timestamp()
  WHERE id = p_event_id;

  -- Atomically create or restore confirmed registration
  IF v_reg_exists THEN
    UPDATE public.registrations
    SET status = 'confirmed',
        hold_expires_at = NULL,
        qr_code = v_qr_code,
        registered_at = clock_timestamp(),
        deleted_at = NULL,
        updated_at = clock_timestamp()
    WHERE id = v_reg.id;
    v_reg_id := v_reg.id;
  ELSE
    INSERT INTO public.registrations (
      event_id,
      user_id,
      status,
      qr_code,
      hold_expires_at,
      registered_at,
      updated_at
    ) VALUES (
      p_event_id,
      p_user_id,
      'confirmed',
      v_qr_code,
      NULL,
      clock_timestamp(),
      clock_timestamp()
    ) RETURNING id INTO v_reg_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'already_registered', false,
    'registration_id', v_reg_id,
    'booked_count', v_event.booked_count + 1
  );
END;
$function$;

