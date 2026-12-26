-- TIX-7 / REF-1 (owner decision 24 Dec 2026): an event may be rescheduled. Tickets
-- stay valid; whoever booked before the change may cancel for a ticket refund
-- until the new start. Everyone who books afterwards has the ordinary 24 hours.
CREATE TABLE public.event_schedule_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,          -- no foreign key: the history outlives the event
  community_id uuid NOT NULL,
  changed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  previous_start timestamptz NOT NULL, previous_end timestamptz NOT NULL,
  new_start timestamptz NOT NULL, new_end timestamptz NOT NULL,
  confirmed_bookings integer NOT NULL
);
CREATE INDEX idx_event_schedule_changes_event ON public.event_schedule_changes (event_id, changed_at);
CREATE INDEX idx_event_schedule_changes_changed_by ON public.event_schedule_changes (changed_by);
ALTER TABLE public.event_schedule_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.event_schedule_changes FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.event_schedule_changes TO authenticated, service_role;
CREATE POLICY schedule_changes_read ON public.event_schedule_changes FOR SELECT TO authenticated
  USING (public.is_admin_user() OR public.has_event_permission(event_id, 'events.view') OR public.has_event_permission(event_id, 'events.edit'));

CREATE FUNCTION public.keep_schedule_history() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  -- Only a deleted account may be unlinked.
  IF TG_OP = 'UPDATE' AND NEW.changed_by IS NULL AND to_jsonb(NEW) - 'changed_by' = to_jsonb(OLD) - 'changed_by' THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'The schedule history cannot be changed' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION public.keep_schedule_history() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER trg_keep_schedule_history BEFORE UPDATE OR DELETE ON public.event_schedule_changes FOR EACH ROW EXECUTE FUNCTION public.keep_schedule_history();
CREATE TRIGGER trg_keep_schedule_history_all BEFORE TRUNCATE ON public.event_schedule_changes FOR EACH STATEMENT EXECUTE FUNCTION public.keep_schedule_history();

-- The one place that decides until when a booking may be cancelled.
CREATE FUNCTION public.cancellation_terms(p_registration_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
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
  -- The schedule this customer booked; if the event has moved back to it, the one just before now.
  SELECT * INTO c FROM public.event_schedule_changes s WHERE s.event_id = e.id AND s.changed_at > v_booked ORDER BY s.changed_at LIMIT 1;
  v_moved := FOUND;
  IF v_moved AND (c.previous_start, c.previous_end) = (e.start_date, e.end_date) THEN
    SELECT * INTO c FROM public.event_schedule_changes s WHERE s.event_id = e.id ORDER BY s.changed_at DESC LIMIT 1;
  END IF;
  v_until := CASE WHEN v_moved THEN e.start_date ELSE e.start_date - interval '24 hours' END;
  RETURN jsonb_build_object('rescheduled', v_moved, 'cancel_until', v_until, 'in_time', clock_timestamp() < v_until,
    'closed_message', CASE WHEN v_moved THEN 'This event has started, so the ticket can no longer be refunded.'
      ELSE 'Cancellations close 24 hours before the event starts. Your ticket stays valid.' END,
    'previous_start', c.previous_start, 'previous_end', c.previous_end, 'start', e.start_date, 'end', e.end_date);
END $$;
REVOKE ALL ON FUNCTION public.cancellation_terms(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancellation_terms(uuid) TO service_role;

CREATE FUNCTION public.my_cancellation_terms(p_event_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.cancellation_terms(r.id) FROM public.registrations r
  WHERE r.event_id = p_event_id AND r.user_id = auth.uid() AND r.status IN ('confirmed', 'attended') AND r.deleted_at IS NULL LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.my_cancellation_terms(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_cancellation_terms(uuid) TO authenticated;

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
  v_msg text := 'The event "' || NEW.title || '" has been updated:';
  v_when constant text := 'DD Mon YYYY HH12:MI AM';
BEGIN
  IF v_moved THEN
    INSERT INTO public.event_schedule_changes (event_id, community_id, changed_by, previous_start, previous_end, new_start, new_end, confirmed_bookings)
    VALUES (NEW.id, NEW.community_id, auth.uid(), OLD.start_date, OLD.end_date, NEW.start_date, NEW.end_date, NEW.booked_count);
    v_msg := '"' || NEW.title || '" has a new schedule. Before: '
      || to_char(OLD.start_date AT TIME ZONE 'Asia/Kolkata', v_when) || ' to ' || to_char(OLD.end_date AT TIME ZONE 'Asia/Kolkata', v_when)
      || ' IST. Now: ' || to_char(NEW.start_date AT TIME ZONE 'Asia/Kolkata', v_when) || ' to ' || to_char(NEW.end_date AT TIME ZONE 'Asia/Kolkata', v_when) || ' IST.';
  END IF;
  IF OLD.location IS DISTINCT FROM NEW.location THEN
    v_msg := v_msg || ' · venue ' || COALESCE(NEW.location, 'removed');
  ELSIF OLD.latitude IS DISTINCT FROM NEW.latitude OR OLD.longitude IS DISTINCT FROM NEW.longitude THEN
    v_msg := v_msg || ' · the map location of the venue changed';
  ELSIF NOT v_moved THEN
    RETURN NEW;
  END IF;
  INSERT INTO public.notifications (user_id, type, title, body, payload)
  SELECT r.user_id, 'event_updated', CASE WHEN v_moved THEN 'Event rescheduled' ELSE 'Event updated' END,
    v_msg || CASE WHEN NOT v_moved OR r.status = 'attended' THEN '' ELSE ' Your ticket stays valid. If you can''t attend, open the event and choose "Can''t attend" before '
      || to_char(NEW.start_date AT TIME ZONE 'Asia/Kolkata', v_when) || ' IST'
      || CASE WHEN EXISTS (SELECT 1 FROM public.payments p WHERE p.registration_id = r.id AND p.status = 'success' AND p.customer_ticket_amount > 0)
           THEN ' to get your ticket price back. The platform fee is not refunded.' ELSE ' to give up your place.' END END,
    jsonb_build_object('type', 'event', 'id', NEW.id) || CASE WHEN v_moved THEN jsonb_build_object('rescheduled', true,
      'previous_start', OLD.start_date, 'previous_end', OLD.end_date, 'start', NEW.start_date, 'end', NEW.end_date) ELSE '{}' END
  FROM public.registrations r
  WHERE r.event_id = NEW.id AND r.status IN ('confirmed', 'attended') AND r.deleted_at IS NULL
    AND r.user_id IS DISTINCT FROM auth.uid();
  RETURN NEW;
END $function$;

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
    IF OLD.status = 'published' AND (NEW.start_date, NEW.end_date) IS DISTINCT FROM (OLD.start_date, OLD.end_date) THEN
      IF NEW.end_date <= clock_timestamp() THEN   -- ending it "in the past" would unlock its payout early
        RAISE EXCEPTION 'The new end time must be in the future' USING ERRCODE = '42501';
      END IF;
      IF OLD.cancellation_requested_at IS NOT NULL THEN
        RAISE EXCEPTION 'This event is waiting for a cancellation decision and cannot be rescheduled' USING ERRCODE = '42501';
      END IF;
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

CREATE OR REPLACE FUNCTION public.customer_cancel_registration_and_claim_refund(p_payment_id uuid, p_user_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_reg_id UUID;
  v_event_id UUID;
  v_terms JSONB;
  v_event_status TEXT;
  v_reg_user_id UUID;
  v_reg_status TEXT;
  v_community_id UUID;
  v_payment public.payments%ROWTYPE;
  v_decremented BOOLEAN := FALSE;
  v_refund_due bigint;
  v_zero JSONB;
BEGIN
  SELECT p.registration_id, r.event_id, r.user_id, e.community_id
  INTO v_reg_id, v_event_id, v_reg_user_id, v_community_id
  FROM public.payments p
  JOIN public.registrations r ON r.id = p.registration_id
  LEFT JOIN public.events e ON e.id = r.event_id
  WHERE p.id = p_payment_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment or registration not found', 'message', 'We could not find that booking payment.');
  END IF;
  IF v_reg_user_id IS DISTINCT FROM p_user_id THEN
    RETURN jsonb_build_object('error', 'Unauthorized: Not the registration owner', 'message', 'You can only cancel your own booking.');
  END IF;

  IF v_event_id IS NOT NULL THEN
    SELECT e.status INTO v_event_status
    FROM public.events e WHERE e.id = v_event_id FOR UPDATE;
    IF v_event_status IN ('cancelled', 'cancelling') THEN
      RETURN jsonb_build_object('error', 'event_cancelled', 'message', 'This event has been cancelled. Any eligible refund is handled by the organizer cancellation process.');
    END IF;
  END IF;

  SELECT r.status INTO v_reg_status FROM public.registrations r WHERE r.id = v_reg_id FOR UPDATE;
  IF v_reg_status = 'attended' THEN
    RETURN jsonb_build_object('error', 'not_refundable_attended', 'message', 'You have already attended this event, so this ticket cannot be refunded.');
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;

  IF v_reg_status = 'cancelled' THEN
    RETURN jsonb_build_object(
      'ok', true, 'already_cancelled', true, 'payment_id', p_payment_id,
      'registration_id', v_reg_id,
      'amount', COALESCE(v_payment.refund_amount_due, v_payment.refunded_amount, 0),
      'refund_status', v_payment.refund_status,
      'refund_claim_state', v_payment.refund_claim_state,
      'razorpay_refund_id', v_payment.razorpay_refund_id,
      'decremented_capacity', FALSE
    );
  END IF;

  -- TIX-08: the old payment is already refunded, so this ticket is a newer
  -- (free) booking: release it. Nothing further is owed for it.
  IF v_payment.refund_claim_state = 'issued'
     AND v_payment.refund_status IN ('requested', 'pending', 'queued', 'approved', 'processed') THEN
    v_decremented := public.cancel_registration_and_decrement(v_reg_id, clock_timestamp());
    IF v_decremented IS NOT TRUE THEN
      RETURN jsonb_build_object('error', 'cancel_failed', 'message', 'This ticket could not be cancelled. Refresh and try again.');
    END IF;
    RETURN jsonb_build_object(
      'ok', true, 'already_refunded', true, 'payment_id', p_payment_id,
      'registration_id', v_reg_id,
      'amount', COALESCE(v_payment.refund_amount_due, v_payment.refunded_amount, 0),
      'refund_status', v_payment.refund_status,
      'razorpay_refund_id', v_payment.razorpay_refund_id,
      'decremented_capacity', v_reg_status = 'confirmed'
    );
  END IF;

  -- REF-1 / TIX-7: more than 24 hours before the start, or until the start when
  -- the event was rescheduled after this booking.
  v_terms := public.cancellation_terms(v_reg_id);
  IF (v_terms->>'in_time')::boolean IS NOT TRUE THEN
    RETURN jsonb_build_object('error', 'cancellation_closed', 'message', v_terms->>'closed_message');
  END IF;

  IF v_payment.status NOT IN ('success', 'failed') OR v_payment.razorpay_payment_id IS NULL THEN
    RETURN jsonb_build_object('error', 'payment_not_refundable', 'message', 'This payment cannot be refunded in its current state.');
  END IF;

  v_refund_due := COALESCE(
    v_payment.refund_amount_due,
    CASE WHEN v_payment.status = 'success'
      THEN COALESCE(v_payment.customer_ticket_amount, GREATEST(v_payment.amount - v_payment.platform_fee, 0))
      ELSE v_payment.amount END
  );

  UPDATE public.registrations
  SET status = 'cancelled', qr_code = NULL, deleted_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE id = v_reg_id;

  IF v_reg_status = 'confirmed' AND v_event_id IS NOT NULL THEN
    UPDATE public.events SET booked_count = GREATEST(0, COALESCE(booked_count, 0) - 1), updated_at = clock_timestamp()
    WHERE id = v_event_id;
    v_decremented := TRUE;
  END IF;

  PERFORM public.record_refund_claim_obligation(
    p_payment_id, v_reg_id, v_event_id, v_community_id,
    'registration_cancellation', v_refund_due,
    COALESCE(v_payment.refund_attempt_count, 0) + 1
  );

  UPDATE public.payments
  SET refund_claim_state = 'claimed',
      refund_claim_at = clock_timestamp(),
      refund_attempt_count = COALESCE(refund_attempt_count, 0) + 1,
      refund_reason = 'registration_cancellation',
      refund_amount_due = v_refund_due,
      refund_status = CASE WHEN refund_status = 'failed' THEN NULL ELSE refund_status END,
      refund_clawback_state = CASE
        WHEN refund_status = 'failed' THEN refund_clawback_state
        WHEN v_payment.status = 'success' THEN 'pending'
        ELSE 'none' END,
      refund_wallet_debited_attempt = CASE WHEN refund_status = 'failed' THEN refund_wallet_debited_attempt ELSE 0 END,
      updated_at = clock_timestamp()
  WHERE id = p_payment_id;

  UPDATE public.coupon_redemptions
  SET status = 'refunded', refunded_at = now(), updated_at = now()
  WHERE payment_id = p_payment_id AND status = 'redeemed';

  IF v_refund_due = 0 THEN
    v_zero := public.settle_payment_refund(p_payment_id, NULL, 'processed', 0);
    IF v_zero ? 'error' THEN RAISE EXCEPTION 'zero refund could not be settled: %', v_zero->>'error'; END IF;
  END IF;

  INSERT INTO public.payment_audit_log (action, payment_id, details) VALUES ('booking_cancelled', p_payment_id,
    jsonb_build_object('cancelled_by', p_user_id, 'role', 'customer', 'registration_id', v_reg_id, 'refund_due', v_refund_due,
      'rescheduled', v_terms->'rescheduled', 'booked_schedule_start', v_terms->'previous_start'));

  RETURN jsonb_build_object(
    'ok', true, 'settled_zero', v_refund_due = 0, 'payment_id', p_payment_id, 'registration_id', v_reg_id,
    'event_id', v_event_id, 'community_id', v_community_id,
    'amount', v_refund_due, 'payment_amount', v_payment.amount,
    'platform_fee', v_payment.platform_fee,
    'razorpay_payment_id', v_payment.razorpay_payment_id,
    'claim_attempt', COALESCE(v_payment.refund_attempt_count, 0) + 1,
    'decremented_capacity', v_decremented
  );
END;
$function$;
