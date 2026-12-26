-- TIX-7 (owner decision 24 Dec 2026): an upcoming event may be rescheduled. Once it
-- has started its start is fixed and its end may only move later: customers are
-- told, and nobody gets a new refund right. Ended, cancelled and cancelling
-- events keep their schedule. These rules hold for every role, not only the apps.
ALTER TABLE public.event_schedule_changes ADD COLUMN extended boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.event_schedule_changes.extended IS 'A later end for a running event: not a reschedule, no refund right';

CREATE FUNCTION public.guard_event_schedule() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_started boolean := OLD.start_date <= clock_timestamp();
BEGIN
  IF OLD.status = 'draft' THEN RETURN NEW; END IF;
  -- The edit form works in whole minutes; stray seconds are not a change.
  IF date_trunc('minute', NEW.start_date) = date_trunc('minute', OLD.start_date) THEN NEW.start_date := OLD.start_date; END IF;
  IF date_trunc('minute', NEW.end_date) = date_trunc('minute', OLD.end_date) THEN NEW.end_date := OLD.end_date; END IF;

  -- Otherwise: back to draft, new schedule, published again.
  IF NEW.status = 'draft' AND v_started THEN
    RAISE EXCEPTION 'This event has started and can no longer go back to draft' USING ERRCODE = '42501';
  END IF;
  IF (NEW.start_date, NEW.end_date) IS NOT DISTINCT FROM (OLD.start_date, OLD.end_date) THEN RETURN NEW; END IF;

  IF OLD.status <> 'published' OR NEW.status IN ('cancelling', 'cancelled', 'completed') THEN
    RAISE EXCEPTION 'The schedule of a % event cannot be changed', CASE WHEN OLD.status = 'published' THEN NEW.status ELSE OLD.status END USING ERRCODE = '42501';
  END IF;
  IF OLD.end_date <= clock_timestamp() THEN
    RAISE EXCEPTION 'This event has ended and its schedule can no longer be changed' USING ERRCODE = '42501';
  END IF;
  IF OLD.cancellation_requested_at IS NOT NULL THEN
    RAISE EXCEPTION 'This event is waiting for a cancellation decision, so its schedule cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF v_started AND NEW.start_date IS DISTINCT FROM OLD.start_date THEN
    RAISE EXCEPTION 'This event has started, so its start time can no longer be changed' USING ERRCODE = '42501';
  END IF;
  IF v_started AND (NEW.end_date > OLD.end_date) IS NOT TRUE THEN   -- an earlier end would unlock its payout early
    RAISE EXCEPTION 'This event has started, so its end time can only be moved later' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_event_schedule() FROM PUBLIC, anon, authenticated;
-- Runs before trg_events_validate_* (triggers fire in name order), so stray seconds are gone by then.
CREATE TRIGGER trg_events_schedule BEFORE UPDATE OF start_date, end_date, status ON public.events
  FOR EACH ROW EXECUTE FUNCTION public.guard_event_schedule();

-- The schedule rules moved to guard_event_schedule.
CREATE OR REPLACE FUNCTION public.guard_event_lifecycle_transition()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
END $function$;

CREATE OR REPLACE FUNCTION public.cancellation_terms(p_registration_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE e public.events%ROWTYPE; v_booked timestamptz; c public.event_schedule_changes%ROWTYPE; v_moved boolean; v_until timestamptz;
BEGIN
  SELECT ev.* INTO e FROM public.registrations r JOIN public.events ev ON ev.id = r.event_id WHERE r.id = p_registration_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- A paid booking counts from the checkout in which the customer agreed to the date.
  SELECT COALESCE(
      (SELECT COALESCE(o.created_at, (SELECT max(s.captured_at) FROM public.payment_sales s WHERE s.payment_id = p.id))
         FROM public.payments p LEFT JOIN public.payment_orders o ON o.id = p.active_payment_order_id
        WHERE p.registration_id = r.id AND p.status = 'success' LIMIT 1), r.registered_at)
    INTO v_booked FROM public.registrations r WHERE r.id = p_registration_id;
  -- Extending a running event is not a reschedule and gives nobody a refund right.
  -- The schedule this customer booked; if the event has moved back to it, the one just before now.
  SELECT * INTO c FROM public.event_schedule_changes s WHERE s.event_id = e.id AND NOT s.extended AND s.changed_at > v_booked ORDER BY s.changed_at LIMIT 1;
  v_moved := FOUND;
  IF v_moved AND (c.previous_start, c.previous_end) = (e.start_date, e.end_date) THEN
    SELECT * INTO c FROM public.event_schedule_changes s WHERE s.event_id = e.id AND NOT s.extended ORDER BY s.changed_at DESC LIMIT 1;
  END IF;
  v_until := CASE WHEN v_moved THEN e.start_date ELSE e.start_date - interval '24 hours' END;
  RETURN jsonb_build_object('rescheduled', v_moved, 'cancel_until', v_until, 'in_time', clock_timestamp() < v_until,
    'closed_message', CASE WHEN v_moved THEN 'This event has started, so the ticket can no longer be refunded.'
      ELSE 'Cancellations close 24 hours before the event starts. Your ticket stays valid.' END,
    'previous_start', c.previous_start, 'previous_end', c.previous_end, 'start', e.start_date, 'end', e.end_date);
END $function$;

CREATE OR REPLACE FUNCTION public.notify_event_updated()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  -- The edit form works in whole minutes; dropping stray seconds is not a reschedule.
  v_moved boolean := date_trunc('minute', OLD.start_date) <> date_trunc('minute', NEW.start_date)
                  OR date_trunc('minute', OLD.end_date) <> date_trunc('minute', NEW.end_date);
  -- Its start is fixed by then (guard_event_schedule), so a change after the start is a later end.
  v_extended boolean := v_moved AND OLD.start_date = NEW.start_date AND OLD.start_date <= clock_timestamp();
  v_msg text := 'The event "' || NEW.title || '" has been updated:';
  v_when constant text := 'DD Mon YYYY HH12:MI AM';
BEGIN
  IF v_moved THEN
    INSERT INTO public.event_schedule_changes (event_id, community_id, changed_by, previous_start, previous_end, new_start, new_end, confirmed_bookings, extended)
    VALUES (NEW.id, NEW.community_id, auth.uid(), OLD.start_date, OLD.end_date, NEW.start_date, NEW.end_date, NEW.booked_count, v_extended);
    v_msg := '"' || NEW.title || '" has a new schedule. Before: '
      || to_char(OLD.start_date AT TIME ZONE 'Asia/Kolkata', v_when) || ' to ' || to_char(OLD.end_date AT TIME ZONE 'Asia/Kolkata', v_when)
      || ' IST. Now: ' || to_char(NEW.start_date AT TIME ZONE 'Asia/Kolkata', v_when) || ' to ' || to_char(NEW.end_date AT TIME ZONE 'Asia/Kolkata', v_when) || ' IST.';
    IF v_extended THEN
      v_msg := '"' || NEW.title || '" now runs until ' || to_char(NEW.end_date AT TIME ZONE 'Asia/Kolkata', v_when)
        || ' IST instead of ' || to_char(OLD.end_date AT TIME ZONE 'Asia/Kolkata', v_when) || ' IST. Your ticket stays valid.';
    END IF;
  END IF;
  IF OLD.location IS DISTINCT FROM NEW.location THEN
    v_msg := v_msg || ' · venue ' || COALESCE(NEW.location, 'removed');
  ELSIF OLD.latitude IS DISTINCT FROM NEW.latitude OR OLD.longitude IS DISTINCT FROM NEW.longitude THEN
    v_msg := v_msg || ' · the map location of the venue changed';
  ELSIF NOT v_moved THEN
    RETURN NEW;
  END IF;
  INSERT INTO public.notifications (user_id, type, title, body, payload)
  SELECT r.user_id, 'event_updated', CASE WHEN v_extended THEN 'Event extended' WHEN v_moved THEN 'Event rescheduled' ELSE 'Event updated' END,
    v_msg || CASE WHEN NOT v_moved OR v_extended OR r.status = 'attended' THEN '' ELSE ' Your ticket stays valid. If you can''t attend, open the event and choose "Can''t attend" before '
      || to_char(NEW.start_date AT TIME ZONE 'Asia/Kolkata', v_when) || ' IST'
      || CASE WHEN EXISTS (SELECT 1 FROM public.payments p WHERE p.registration_id = r.id AND p.status = 'success' AND p.customer_ticket_amount > 0)
           THEN ' to get your ticket price back. The platform fee is not refunded.' ELSE ' to give up your place.' END END,
    jsonb_build_object('type', 'event', 'id', NEW.id) || CASE WHEN v_moved THEN jsonb_build_object(CASE WHEN v_extended THEN 'extended' ELSE 'rescheduled' END, true,
      'previous_start', OLD.start_date, 'previous_end', OLD.end_date, 'start', NEW.start_date, 'end', NEW.end_date) ELSE '{}' END
  FROM public.registrations r
  WHERE r.event_id = NEW.id AND r.status IN ('confirmed', 'attended') AND r.deleted_at IS NULL
    AND r.user_id IS DISTINCT FROM auth.uid();
  RETURN NEW;
END $function$;
