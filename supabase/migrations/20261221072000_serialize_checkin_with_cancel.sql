-- Serialize check-in with cancellation/refund/event cancellation using the
-- same event → registration lock order as the cancellation RPCs.
CREATE OR REPLACE FUNCTION public.check_in_registration(
  p_qr_code TEXT,
  p_checked_in_by UUID DEFAULT NULL
)
RETURNS TABLE(
  success BOOLEAN,
  message TEXT,
  attendee_name TEXT,
  event_title TEXT,
  event_id UUID,
  registration_id UUID,
  already_checked_in BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_reg_id UUID;
  v_event_id UUID;
  v_community_id UUID;
  v_reg RECORD;
  v_event RECORD;
  v_name TEXT;
BEGIN
  SELECT r.id, r.event_id, e.community_id
  INTO v_reg_id, v_event_id, v_community_id
  FROM public.registrations r
  JOIN public.events e ON e.id = r.event_id
  WHERE r.qr_code = p_qr_code
    AND r.deleted_at IS NULL;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'Invalid QR code'::TEXT, NULL::TEXT, NULL::TEXT, NULL::UUID, NULL::UUID, FALSE;
    RETURN;
  END IF;

  -- Fixed lock order: event → registration (same as cancel/refund flows).
  SELECT * INTO v_event FROM public.events WHERE id = v_event_id FOR UPDATE;
  SELECT * INTO v_reg FROM public.registrations WHERE id = v_reg_id FOR UPDATE;

  SELECT COALESCE(
    NULLIF(trim(coalesce(first_name, '') || ' ' || coalesce(last_name, '')), ''),
    username,
    'Unknown'
  ) INTO v_name
  FROM public.profiles WHERE id = v_reg.user_id;

  IF v_reg.status = 'attended' THEN
    RETURN QUERY SELECT TRUE, 'Already checked in'::TEXT, v_name, v_event.title, v_event.id, v_reg.id, TRUE;
    RETURN;
  END IF;
  IF v_event.status IN ('cancelled', 'cancelling') THEN
    RETURN QUERY SELECT FALSE, 'Event cancelled'::TEXT, v_name, v_event.title, v_event.id, v_reg.id, FALSE;
    RETURN;
  END IF;
  IF v_reg.status IN ('cancelled', 'expired') THEN
    RETURN QUERY SELECT FALSE, 'Registration cancelled or expired'::TEXT, v_name, v_event.title, v_event.id, v_reg.id, FALSE;
    RETURN;
  END IF;
  IF v_reg.checked_in THEN
    RETURN QUERY SELECT TRUE, 'Already checked in'::TEXT, v_name, v_event.title, v_event.id, v_reg.id, TRUE;
    RETURN;
  END IF;
  IF v_reg.status <> 'confirmed' THEN
    RETURN QUERY SELECT FALSE, 'Registration not confirmed'::TEXT, v_name, v_event.title, v_event.id, v_reg.id, FALSE;
    RETURN;
  END IF;
  IF v_event.end_date IS NOT NULL AND v_event.end_date < now() THEN
    RETURN QUERY SELECT FALSE, 'Event has ended'::TEXT, v_name, v_event.title, v_event.id, v_reg.id, FALSE;
    RETURN;
  END IF;

  UPDATE public.registrations
  SET checked_in = TRUE,
      checked_in_at = now(),
      checked_in_by = p_checked_in_by,
      status = 'attended',
      updated_at = now()
  WHERE id = v_reg.id AND status = 'confirmed' AND checked_in = FALSE;

  INSERT INTO public.organizer_activity (
    community_id, actor_id, action, target_type, target_id, summary, details
  ) VALUES (
    v_community_id, p_checked_in_by, 'check_in.scanned', 'registration', v_reg.id,
    'Scanned ticket for ' || COALESCE(v_name, 'Unknown') || ' — ' || v_event.title,
    jsonb_build_object('event_id', v_event.id, 'event_title', v_event.title, 'attendee_name', v_name)
  );

  RETURN QUERY SELECT TRUE, 'Checked in successfully'::TEXT, v_name, v_event.title, v_event.id, v_reg.id, FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.check_in_registration(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_in_registration(TEXT, UUID) TO service_role;
