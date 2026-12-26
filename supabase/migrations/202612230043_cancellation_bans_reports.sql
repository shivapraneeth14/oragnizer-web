-- Phase 4 (REF-2, TIX-15, FEAT-6..13): organizer cancellation needs admin
-- approval; discussion bans with scope and duration; reports with evidence,
-- grouping and real moderation actions.

-- ── 1. Cancellation approval ────────────────────────────────────────────────
ALTER TABLE public.events ADD COLUMN IF NOT EXISTS cancellation_requested_at timestamptz;
COMMENT ON COLUMN public.events.cancellation_requested_at IS
  'Set while an organizer cancellation request waits for an admin. New sales stop; nothing is refunded yet.';

CREATE TABLE public.event_cancellation_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events(id) ON DELETE RESTRICT,
  community_id uuid NOT NULL REFERENCES public.communities(id) ON DELETE RESTRICT,
  requested_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reason text CHECK (char_length(reason) <= 1000),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','lapsed')),
  decided_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  decided_at timestamptz,
  decision_note text CHECK (char_length(decision_note) <= 1000),
  job_id uuid REFERENCES public.event_cancellation_jobs(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT event_cancellation_requests_decided CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE UNIQUE INDEX uq_event_cancellation_request_pending ON public.event_cancellation_requests(event_id) WHERE status = 'pending';
CREATE INDEX idx_event_cancellation_requests_event ON public.event_cancellation_requests(event_id, created_at DESC);
CREATE INDEX idx_event_cancellation_requests_community ON public.event_cancellation_requests(community_id);
CREATE INDEX idx_event_cancellation_requests_status ON public.event_cancellation_requests(status, created_at);
ALTER TABLE public.event_cancellation_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.event_cancellation_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.event_cancellation_requests TO authenticated;
GRANT ALL ON public.event_cancellation_requests TO service_role;
CREATE POLICY event_cancellation_requests_read ON public.event_cancellation_requests FOR SELECT TO authenticated
  USING (public.is_admin_user() OR public.has_event_permission(event_id, 'events.view') OR public.has_event_permission(event_id, 'events.cancel'));

CREATE OR REPLACE FUNCTION public.request_event_cancellation(p_actor uuid, p_event_id uuid, p_reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v_event public.events%ROWTYPE; v_id uuid; v_reason text := left(NULLIF(btrim(COALESCE(p_reason, '')), ''), 1000);
BEGIN
  SELECT * INTO v_event FROM public.events WHERE id = p_event_id FOR NO KEY UPDATE;
  IF NOT FOUND OR v_event.deleted_at IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'Event not found', 'code', 404); END IF;
  IF NOT public.user_has_event_permission(p_actor, p_event_id, 'events.cancel') THEN
    RETURN jsonb_build_object('error', 'You are not allowed to cancel this event', 'code', 403); END IF;
  IF v_event.status IN ('cancelling', 'cancelled') THEN
    RETURN jsonb_build_object('error', 'This event is already cancelled', 'code', 409); END IF;
  IF v_event.status <> 'published' THEN
    RETURN jsonb_build_object('error', 'Only a published event can be cancelled. Delete the draft instead.', 'code', 400); END IF;
  IF COALESCE(v_event.end_date, v_event.start_date) <= clock_timestamp() THEN
    RETURN jsonb_build_object('error', 'This event has ended and can no longer be cancelled', 'code', 400); END IF;

  SELECT id INTO v_id FROM public.event_cancellation_requests WHERE event_id = p_event_id AND status = 'pending';
  IF v_id IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'already_requested', true, 'request_id', v_id, 'status', 'pending'); END IF;

  INSERT INTO public.event_cancellation_requests (event_id, community_id, requested_by, reason)
  VALUES (p_event_id, v_event.community_id, p_actor, v_reason) RETURNING id INTO v_id;
  UPDATE public.events SET cancellation_requested_at = clock_timestamp() WHERE id = p_event_id;

  INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
  VALUES (v_event.community_id, p_actor, 'event.cancellation_requested', 'event', p_event_id,
    'Asked to cancel event "' || v_event.title || '"', jsonb_strip_nulls(jsonb_build_object('request_id', v_id, 'reason', v_reason)));
  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (p_actor, 'event_cancellation_requested', 'event', p_event_id, jsonb_build_object('request_id', v_id));
  INSERT INTO public.admin_alerts (severity, category, title, details)
  VALUES ('warning', 'community', 'Event cancellation needs approval',
    jsonb_build_object('event_id', p_event_id, 'event_title', v_event.title, 'request_id', v_id));
  RETURN jsonb_build_object('ok', true, 'request_id', v_id, 'status', 'pending');
END $$;

-- Closes a request and everything that hangs on it. Internal.
CREATE OR REPLACE FUNCTION public._close_cancellation_request(p_request_id uuid, p_status text, p_admin uuid, p_note text, p_job uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE r public.event_cancellation_requests%ROWTYPE; v_title text;
BEGIN
  UPDATE public.event_cancellation_requests SET status = p_status, decided_by = p_admin, decided_at = clock_timestamp(),
    decision_note = p_note, job_id = p_job WHERE id = p_request_id RETURNING * INTO r;
  SELECT title INTO v_title FROM public.events WHERE id = r.event_id;
  UPDATE public.admin_alerts SET status = 'resolved', resolved_at = now()
    WHERE status <> 'resolved' AND title = 'Event cancellation needs approval' AND details->>'request_id' = r.id::text;
  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (p_admin, 'event_cancellation_' || p_status, 'event', r.event_id,
    jsonb_strip_nulls(jsonb_build_object('request_id', r.id, 'note', p_note, 'job_id', p_job)));
  INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
  VALUES (r.community_id, p_admin, 'event.cancellation_' || p_status, 'event', r.event_id,
    CASE p_status WHEN 'approved' THEN 'Chigzo approved cancelling "' WHEN 'rejected' THEN 'Chigzo declined cancelling "'
      ELSE 'The event ended before a decision on cancelling "' END || v_title || '"',
    jsonb_strip_nulls(jsonb_build_object('request_id', r.id, 'note', p_note)));
  INSERT INTO public.notifications (user_id, type, title, body, payload)
  SELECT DISTINCT u.id, 'event_cancellation_' || p_status,
    CASE p_status WHEN 'approved' THEN 'Cancellation approved' WHEN 'rejected' THEN 'Cancellation declined' ELSE 'Cancellation request closed' END,
    CASE p_status WHEN 'approved' THEN '"' || v_title || '" is cancelled. Eligible refunds have started.'
      WHEN 'rejected' THEN '"' || v_title || '" stays open and ticket sales continue.' || COALESCE(' Reason: ' || p_note, '')
      ELSE '"' || v_title || '" ended before the cancellation request was decided, so it was not cancelled.' END,
    jsonb_build_object('type', 'event', 'id', r.event_id)
  FROM (SELECT r.requested_by AS id UNION SELECT owner_id FROM public.communities WHERE id = r.community_id) u WHERE u.id IS NOT NULL;
END $$;

CREATE OR REPLACE FUNCTION public.decide_event_cancellation(p_request_id uuid, p_approve boolean, p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE r public.event_cancellation_requests%ROWTYPE; v_event public.events%ROWTYPE; v_result jsonb;
  v_note text := left(NULLIF(btrim(COALESCE(p_note, '')), ''), 1000);
BEGIN
  IF NOT public.is_admin_user() THEN RAISE EXCEPTION 'Admin access required' USING ERRCODE = '42501'; END IF;
  SELECT * INTO r FROM public.event_cancellation_requests WHERE id = p_request_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'Cancellation request not found'); END IF;
  SELECT * INTO v_event FROM public.events WHERE id = r.event_id FOR UPDATE;
  SELECT * INTO r FROM public.event_cancellation_requests WHERE id = p_request_id FOR UPDATE;
  IF r.status <> 'pending' THEN
    RETURN jsonb_build_object('error', 'This request was already ' || r.status, 'status', r.status); END IF;

  IF COALESCE(v_event.end_date, v_event.start_date) <= clock_timestamp() THEN
    UPDATE public.events SET cancellation_requested_at = NULL WHERE id = v_event.id;
    PERFORM public._close_cancellation_request(r.id, 'lapsed', auth.uid(), v_note, NULL);
    RETURN jsonb_build_object('error', 'This event has already ended, so it can no longer be cancelled', 'status', 'lapsed');
  END IF;
  IF NOT p_approve THEN
    IF v_note IS NULL THEN RETURN jsonb_build_object('error', 'Tell the organizer why the request is declined'); END IF;
    UPDATE public.events SET cancellation_requested_at = NULL WHERE id = v_event.id;
    PERFORM public._close_cancellation_request(r.id, 'rejected', auth.uid(), v_note, NULL);
    RETURN jsonb_build_object('ok', true, 'status', 'rejected');
  END IF;

  v_result := public.cancel_event_and_enqueue_refunds(r.event_id, auth.uid());
  IF v_result ? 'error' OR NOT COALESCE((v_result->>'ok')::boolean, false) THEN
    RAISE EXCEPTION '%', COALESCE(v_result->>'error', v_result->>'message', 'Cancellation could not be started'); END IF;
  PERFORM public._close_cancellation_request(r.id, 'approved', auth.uid(), v_note, (v_result->>'job_id')::uuid);
  RETURN v_result || jsonb_build_object('status', 'approved', 'event_status', v_result->>'status');
END $$;

-- An undecided request ends with the event (REF-4: no cancellation after end).
CREATE OR REPLACE FUNCTION public.lapse_ended_cancellation_requests()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE x record; n integer := 0;
BEGIN
  FOR x IN SELECT e.id AS event_id, q.id FROM public.event_cancellation_requests q JOIN public.events e ON e.id = q.event_id
    WHERE q.status = 'pending' AND COALESCE(e.end_date, e.start_date) <= clock_timestamp()
    ORDER BY e.end_date LIMIT 200 FOR UPDATE OF e SKIP LOCKED
  LOOP
    PERFORM 1 FROM public.event_cancellation_requests WHERE id = x.id AND status = 'pending' FOR UPDATE;
    CONTINUE WHEN NOT FOUND;
    UPDATE public.events SET cancellation_requested_at = NULL WHERE id = x.event_id;
    PERFORM public._close_cancellation_request(x.id, 'lapsed', NULL, NULL, NULL);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule('lapse-cancellation-requests', '*/10 * * * *', 'select public.lapse_ended_cancellation_requests()');
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.request_event_cancellation(uuid,uuid,text), public._close_cancellation_request(uuid,text,uuid,text,uuid),
  public.lapse_ended_cancellation_requests(), public.decide_event_cancellation(uuid,boolean,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_event_cancellation(uuid,uuid,text), public.lapse_ended_cancellation_requests() TO service_role;
GRANT EXECUTE ON FUNCTION public.decide_event_cancellation(uuid,boolean,text) TO authenticated;

-- New sales stop while a request is pending. Payments already in flight settle.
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
  v_active_holds INTEGER := 0;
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

CREATE OR REPLACE FUNCTION public.reserve_ticket_capacity(p_event_id uuid, p_user_id uuid, p_hold_duration_seconds integer DEFAULT 600)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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

CREATE OR REPLACE FUNCTION public.prepare_payment_order(p_payment_id uuid, p_registration_id uuid, p_user_id uuid, p_event_id uuid, p_community_id uuid, p_coupon_id uuid, p_code text, p_discount_amount integer, p_receipt text, p_expires_at timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_reg public.registrations%ROWTYPE;
  v_reg_event public.events%ROWTYPE;
  v_event public.events%ROWTYPE;
  v_community public.communities%ROWTYPE;
  v_coupon public.coupons%ROWTYPE;
  v_cfg public.platform_pricing_config%ROWTYPE;
  v_base INTEGER;
  v_fee_net INTEGER;
  v_gst INTEGER;
  v_fee_total INTEGER;
  v_raw INTEGER;
  v_discount INTEGER;
  v_max_safe INTEGER;
  v_customer INTEGER;
  v_funding TEXT;
  v_organizer INTEGER;
  v_promo INTEGER;
  v_amount INTEGER;
  v_usage INTEGER;
  v_user_usage INTEGER;
  v_existing public.payment_orders%ROWTYPE;
  v_unresolved public.payment_orders%ROWTYPE;
  v_order public.payment_orders%ROWTYPE;
BEGIN
  -- AUTH-10: a suspended account cannot initiate a purchase.
  IF public.is_user_suspended(p_user_id) THEN
    RETURN jsonb_build_object('error', 'This account is suspended and cannot make purchases.', 'code', 'account_suspended');
  END IF;
  SELECT * INTO v_cfg FROM public.platform_pricing_config WHERE id = TRUE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Pricing configuration is unavailable', 'code', 'pricing_config_missing');
  END IF;
  IF NOT v_cfg.coupons_enabled AND p_coupon_id IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'Coupons are temporarily unavailable. Please try again later.', 'code', 'coupons_disabled');
  END IF;

  -- Fixed lock order shared with confirm/expire: event → registration → payment.
  PERFORM 1 FROM public.events WHERE id = p_event_id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.registrations WHERE id = p_registration_id FOR NO KEY UPDATE;
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR NO KEY UPDATE;
  IF NOT FOUND OR v_payment.registration_id <> p_registration_id THEN
    RETURN jsonb_build_object('error', 'Payment record not found', 'code', 'payment_not_found');
  END IF;

  -- Defense in depth: prove the payment/registration/user/event/community
  -- mapping from the database instead of trusting caller-supplied ids.
  SELECT * INTO v_reg FROM public.registrations WHERE id = p_registration_id;
  SELECT * INTO v_reg_event FROM public.events WHERE id = v_reg.event_id;
  IF v_reg.id IS NULL
     OR v_reg_event.id IS NULL
     OR v_reg.user_id IS DISTINCT FROM p_user_id
     OR v_reg.event_id IS DISTINCT FROM p_event_id
     OR v_reg_event.community_id IS DISTINCT FROM p_community_id THEN
    RETURN jsonb_build_object('error', 'Payment, registration, user, event and community mapping is invalid', 'code', 'ownership_mismatch');
  END IF;

  IF v_payment.status = 'success' THEN
    RETURN jsonb_build_object('error', 'This booking is already paid', 'code', 'already_paid');
  END IF;

  -- A completed refund / closed failed attempt may be re-quoted. An in-flight
  -- or unsettled refund debt must block it until resolved.
  IF v_payment.status IN ('refunded', 'failed') THEN
    IF v_payment.refund_claim_state = 'claimed'
       OR (v_payment.refund_status IS NOT NULL
           AND v_payment.refund_status NOT IN ('processed', 'failed'))
       OR (v_payment.refund_amount_due IS NOT NULL AND v_payment.refund_amount_due > 0
           AND NOT (v_payment.refund_status = 'processed')) THEN
      RETURN jsonb_build_object('error', 'A refund for the previous booking is still in progress', 'code', 'refund_in_progress');
    END IF;
  END IF;

  SELECT * INTO v_unresolved FROM public.payment_orders
  WHERE payment_id = p_payment_id
    AND provider_status = 'uncertain'
    AND local_status NOT IN ('failed', 'won', 'superseded', 'duplicate_capture', 'refund_required')
  ORDER BY created_at DESC LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'error', 'Your previous payment attempt is still being confirmed. Please wait a moment before trying again.',
      'code', 'previous_order_unresolved',
      'order_id', v_unresolved.id
    );
  END IF;

  -- PAY-8/13: a payment is in progress on an earlier, already expired order.
  SELECT * INTO v_unresolved FROM public.payment_orders
  WHERE payment_id = p_payment_id
    AND local_status IN ('creating', 'active', 'provider_uncertain')
    AND expires_at <= now() AND inflight_until > now()
  ORDER BY created_at DESC LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'error', 'Your previous payment is still being processed. Please wait a few minutes before trying again.',
      'code', 'previous_order_unresolved', 'order_id', v_unresolved.id
    );
  END IF;

  -- PAY-7/11: no payable order without a live hold; never outlive that hold.
  IF v_reg.status <> 'pending' OR v_reg.hold_expires_at IS NULL OR v_reg.hold_expires_at <= now() THEN
    RETURN jsonb_build_object('error', 'This checkout session has expired. Please start checkout again.', 'code', 'checkout_expired');
  END IF;
  p_expires_at := v_reg.hold_expires_at;

  SELECT * INTO v_event FROM public.events WHERE id = p_event_id;
  SELECT * INTO v_community FROM public.communities WHERE id = p_community_id;
  IF v_event.id IS NULL OR v_event.community_id <> p_community_id OR v_event.price <= 0
     OR v_event.deleted_at IS NOT NULL
     OR v_event.status <> 'published'
     OR v_event.cancellation_requested_at IS NOT NULL   -- REF-2
     OR COALESCE(v_event.end_date, v_event.start_date) < now()
     OR public.community_sales_block_reason(p_community_id) IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'This event is not available for paid checkout', 'code', 'event_unavailable');
  END IF;

  v_base := v_event.price;
  v_fee_net := round(v_base * COALESCE(v_community.commission_percent, 6) / 100.0)::INTEGER;
  v_gst := round(v_fee_net * v_cfg.gst_percent / 100.0)::INTEGER;
  v_fee_total := v_fee_net + v_gst;

  IF NOT v_cfg.coupons_enabled AND p_coupon_id IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'Coupons are temporarily unavailable.', 'code', 'coupons_disabled');
  END IF;

  v_discount := 0;
  v_funding := NULL;
  v_organizer := v_base;
  v_promo := 0;

  IF p_coupon_id IS NOT NULL THEN
    SELECT * INTO v_coupon FROM public.coupons WHERE id = p_coupon_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('error', 'Coupon was not found', 'code', 'coupon_not_found');
    END IF;

    -- Compute the current snapshot first. A valid live order with exactly the
    -- same snapshot can be reused even if the coupon was later paused/archived;
    -- those status changes only block NEW reservations.
    IF v_coupon.discount_type = 'percentage' THEN
      v_raw := floor(v_base * v_coupon.discount_value / 100.0)::INTEGER;
    ELSE
      v_raw := v_coupon.discount_value;
    END IF;
    IF v_coupon.max_discount_amount IS NOT NULL THEN
      v_raw := LEAST(v_raw, v_coupon.max_discount_amount);
    END IF;
    v_max_safe := LEAST(v_base - 1, v_base + v_fee_total - 100);
    v_discount := GREATEST(0, LEAST(v_raw, v_max_safe));

    v_funding := CASE WHEN v_coupon.creator_type = 'admin' THEN 'platform' ELSE 'organizer' END;
    IF v_funding = 'platform' THEN
      v_organizer := v_base;
      v_promo := v_discount;
    ELSE
      v_organizer := v_base - v_discount;
      v_promo := 0;
    END IF;
    p_code := v_coupon.code;
  END IF;

  v_customer := v_base - v_discount;
  v_amount := v_customer + v_fee_total;
  IF v_amount < 100 THEN
    RETURN jsonb_build_object('error', 'The payable amount is below the minimum payment amount', 'code', 'below_minimum_payment');
  END IF;

  -- Exact same live quote: reuse it instead of creating a duplicate order.
  SELECT * INTO v_existing FROM public.payment_orders
  WHERE payment_id = p_payment_id
    AND local_status IN ('creating', 'active')
    AND expires_at > now()
  ORDER BY created_at DESC LIMIT 1;
  IF FOUND
     AND v_existing.coupon_id IS NOT DISTINCT FROM p_coupon_id
     AND v_existing.base_ticket_amount = v_base
     AND v_existing.discount_amount = v_discount
     AND v_existing.customer_ticket_amount = v_customer
     AND v_existing.platform_fee_net = v_fee_net
     AND v_existing.platform_fee_gst = v_gst
     AND v_existing.platform_fee = v_fee_total
     AND v_existing.organizer_share = v_organizer
     AND v_existing.platform_coupon_cost = v_promo
     AND v_existing.amount = v_amount
     AND v_existing.currency = 'INR' THEN
    RETURN jsonb_build_object('ok', true, 'reused', true, 'order', to_jsonb(v_existing));
  END IF;

  -- New reservations require the coupon to still be active/applicable and
  -- within limits. Reused locked orders returned above bypass these checks.
  IF p_coupon_id IS NOT NULL THEN
    IF v_coupon.status <> 'active' THEN
      RETURN jsonb_build_object('error', 'This coupon is no longer active', 'code', 'coupon_inactive');
    END IF;
    IF now() < v_coupon.valid_from THEN
      RETURN jsonb_build_object('error', 'This coupon is not active yet', 'code', 'coupon_not_started');
    END IF;
    IF v_coupon.valid_until IS NOT NULL AND now() > v_coupon.valid_until THEN
      RETURN jsonb_build_object('error', 'This coupon has expired', 'code', 'coupon_expired');
    END IF;
    IF NOT public.coupon_is_applicable_to_event(v_coupon.id, p_event_id, p_community_id) THEN
      RETURN jsonb_build_object('error', 'This coupon is not valid for this event', 'code', 'coupon_scope_mismatch');
    END IF;
    IF v_base < v_coupon.min_ticket_amount THEN
      RETURN jsonb_build_object('error', 'This coupon requires a higher ticket price', 'code', 'coupon_min_ticket');
    END IF;
    IF v_discount <= 0 OR v_discount <> p_discount_amount THEN
      RETURN jsonb_build_object('error', 'This coupon cannot be applied to this ticket', 'code', 'coupon_no_discount');
    END IF;

    SELECT COUNT(*) INTO v_usage FROM public.coupon_redemptions
    WHERE coupon_id = v_coupon.id AND status IN ('reserved', 'redeemed', 'refunded');
    IF v_coupon.max_uses IS NOT NULL AND v_usage >= v_coupon.max_uses THEN
      RETURN jsonb_build_object('error', 'This coupon has reached its usage limit', 'code', 'coupon_exhausted');
    END IF;
    IF v_coupon.max_uses_per_user IS NOT NULL THEN
      SELECT COUNT(*) INTO v_user_usage FROM public.coupon_redemptions
      WHERE coupon_id = v_coupon.id AND user_id = p_user_id
        AND status IN ('reserved', 'redeemed', 'refunded');
      IF v_user_usage >= v_coupon.max_uses_per_user THEN
        RETURN jsonb_build_object('error', 'You have already used this coupon the maximum number of times', 'code', 'coupon_user_limit');
      END IF;
    END IF;
  END IF;

  -- PAY-13: an earlier Razorpay order stays payable at the provider, so its
  -- state must have been checked just now before another one may replace it.
  IF EXISTS (
    SELECT 1 FROM public.payment_orders
    WHERE payment_id = p_payment_id
      AND razorpay_order_id IS NOT NULL
      AND provider_status NOT IN ('captured', 'paid')
      AND local_status IN ('creating', 'active', 'provider_uncertain', 'expired', 'superseded', 'failed')
      AND created_at > now() - interval '24 hours'
      AND (provider_checked_at IS NULL OR provider_checked_at < now() - interval '60 seconds')
  ) THEN
    RETURN jsonb_build_object(
      'error', 'We are checking your previous payment attempt. Please try again in a moment.',
      'code', 'previous_order_check_required');
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.payment_orders
    WHERE payment_id = p_payment_id
      AND local_status IN ('creating', 'active', 'provider_uncertain')
      AND inflight_until > now()
  ) THEN
    RETURN jsonb_build_object(
      'error', 'Your previous payment is still being processed. Please wait a few minutes before trying again.',
      'code', 'previous_order_unresolved');
  END IF;

  -- Any other live local order is retained in history and locally superseded.
  FOR v_existing IN
    SELECT * FROM public.payment_orders
    WHERE payment_id = p_payment_id
      AND local_status IN ('creating', 'active', 'provider_uncertain')
    FOR UPDATE
  LOOP
    UPDATE public.payment_orders
    SET local_status = 'superseded', updated_at = now()
    WHERE id = v_existing.id;
    UPDATE public.coupon_redemptions
    SET status = 'released', released_at = now(), updated_at = now()
    WHERE payment_order_id = v_existing.id AND status = 'reserved';
  END LOOP;

  INSERT INTO public.payment_orders (
    payment_id, registration_id, user_id, event_id, community_id, coupon_id,
    coupon_code_snapshot, coupon_funding_source, base_ticket_amount, discount_amount,
    customer_ticket_amount, platform_fee_net, platform_fee_gst, platform_fee,
    organizer_share, platform_coupon_cost, amount, currency, receipt, attempt_no,
    local_status, provider_status, expires_at, created_at, updated_at
  ) VALUES (
    p_payment_id, p_registration_id, p_user_id, p_event_id, p_community_id, p_coupon_id,
    CASE WHEN p_coupon_id IS NOT NULL THEN p_code END, v_funding,
    v_base, v_discount, v_customer, v_fee_net, v_gst, v_fee_total,
    v_organizer, v_promo, v_amount, 'INR', p_receipt,
    COALESCE((SELECT MAX(attempt_no) FROM public.payment_orders WHERE payment_id = p_payment_id), 0) + 1,
    'creating', 'unknown', p_expires_at, now(), now()
  ) RETURNING * INTO v_order;

  IF p_coupon_id IS NOT NULL THEN
    INSERT INTO public.coupon_redemptions (
      coupon_id, payment_order_id, payment_id, registration_id, user_id,
      event_id, community_id, status, discount_amount, funding_source, expires_at
    ) VALUES (
      p_coupon_id, v_order.id, p_payment_id, p_registration_id, p_user_id,
      p_event_id, p_community_id, 'reserved', v_discount, v_funding, p_expires_at
    );
    UPDATE public.coupons
    SET first_reserved_at = COALESCE(first_reserved_at, now()), updated_at = now()
    WHERE id = p_coupon_id;
  END IF;

  -- Archive stale refund/attempt markers for the mutable workspace row only
  -- AFTER every coupon/order validation above has succeeded.
  IF v_payment.razorpay_payment_id IS NOT NULL
     OR v_payment.refund_status IS NOT NULL
     OR v_payment.refund_claim_state NOT IN ('none', '')
     OR v_payment.refund_reason IS NOT NULL
     OR v_payment.refunded_amount IS NOT NULL THEN
    INSERT INTO public.payment_audit_log (action, payment_id, details)
    VALUES ('payment_reused_after_refund', p_payment_id, jsonb_build_object(
      'prior_status', v_payment.status,
      'prior_refund_status', v_payment.refund_status,
      'prior_razorpay_payment_id', v_payment.razorpay_payment_id,
      'prior_razorpay_refund_id', v_payment.razorpay_refund_id,
      'prior_refunded_amount', v_payment.refunded_amount,
      'prior_refund_claim_state', v_payment.refund_claim_state,
      'prior_refund_reason', v_payment.refund_reason,
      'prior_refund_amount_due', v_payment.refund_amount_due,
      'prior_refund_attempt_count', v_payment.refund_attempt_count,
      'prior_refund_clawback_state', v_payment.refund_clawback_state,
      'new_payment_order_id', v_order.id
    ));
  END IF;

  UPDATE public.payments
  SET razorpay_order_id = NULL,
      razorpay_payment_id = NULL,
      amount = v_amount,
      platform_fee = v_fee_total,
      platform_fee_gst = v_gst,
      -- organizer_share is the "confirmed sale" marker used by refund policy;
      -- leave it NULL until confirm_payment_order writes the sale.
      organizer_share = NULL,
      ticket_price = 0,
      coupon_id = p_coupon_id,
      coupon_code_snapshot = CASE WHEN p_coupon_id IS NOT NULL THEN p_code END,
      coupon_funding_source = v_funding,
      base_ticket_amount = v_base,
      discount_amount = v_discount,
      customer_ticket_amount = v_customer,
      platform_coupon_cost = v_promo,
      active_payment_order_id = v_order.id,
      status = 'pending',
      failure_reason = NULL,
      -- refund_clawback_state is intentionally preserved: a durable debt must
      -- survive re-quotes/rebooking.
      refund_status = NULL,
      razorpay_refund_id = NULL,
      refunded_amount = NULL,
      refund_claim_state = 'none',
      refund_claim_at = NULL,
      refund_reason = NULL,
      refund_amount_due = NULL,
      refund_attempt_count = 0,
      created_at = now(),
      updated_at = now()
  WHERE id = p_payment_id;

  RETURN jsonb_build_object('ok', true, 'reused', false, 'order', to_jsonb(v_order));
END;
$function$;

-- Only an admin decision starts a cancellation (REF-2, TIX-15).
CREATE OR REPLACE FUNCTION public.cancel_event_and_enqueue_refunds(p_event_id uuid, p_caller_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_event RECORD;
  v_community RECORD;
  v_is_authorized BOOLEAN := FALSE;
  v_job_id UUID;
  v_reg RECORD;
  v_payment RECORD;
  v_total_regs INTEGER := 0;
  v_total_refunds INTEGER := 0;
  v_attended_count INTEGER := 0;
  v_event_status TEXT;
BEGIN
  -- 1. Lock the event row immediately
  SELECT * INTO v_event
  FROM public.events
  WHERE id = p_event_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Event not found', 'code', 404);
  END IF;

  IF v_event.status = 'cancelled' THEN
    RETURN jsonb_build_object('error', 'Event is already cancelled', 'code', 400);
  END IF;

  IF v_event.status = 'cancelling' THEN
    SELECT id INTO v_job_id FROM public.event_cancellation_jobs WHERE event_id = p_event_id;
    RETURN jsonb_build_object(
      'status', 'cancelling',
      'job_id', v_job_id,
      'message', 'Event cancellation is already in progress',
      'code', 409
    );
  END IF;

  -- 2. Authorization Verification
  SELECT * INTO v_community FROM public.communities WHERE id = v_event.community_id;
  IF p_caller_id IS NOT NULL AND p_caller_id = auth.uid() AND public.is_admin_user() THEN
    v_is_authorized := TRUE;
  END IF;

  IF NOT v_is_authorized THEN
    RETURN jsonb_build_object('error', 'Not authorized to cancel this event', 'code', 403);
  END IF;

  -- 3. Freeze Event Immediately (Blocks all new bookings & payments)
  UPDATE public.events
  SET status = 'cancelling', cancellation_requested_at = NULL, updated_at = clock_timestamp()
  WHERE id = p_event_id;

  -- 4. Create Master Cancellation Job
  INSERT INTO public.event_cancellation_jobs (
    event_id, initiated_by, status, created_at, updated_at
  ) VALUES (
    p_event_id, p_caller_id, 'pending', clock_timestamp(), clock_timestamp()
  ) RETURNING id INTO v_job_id;

  -- 5. Enqueue Tasks for All Active Registrations
  FOR v_reg IN
    SELECT r.id AS registration_id, r.user_id, r.status AS reg_status
    FROM public.registrations r
    WHERE r.event_id = p_event_id AND r.deleted_at IS NULL
    FOR UPDATE OF r
  LOOP
    v_total_regs := v_total_regs + 1;

    -- Lookup associated payment
    SELECT * INTO v_payment
    FROM public.payments
    WHERE registration_id = v_reg.registration_id
    ORDER BY created_at DESC
    LIMIT 1;

    IF v_reg.reg_status = 'attended' THEN
      -- Attended users keep ticket, no refund issued
      v_attended_count := v_attended_count + 1;
      IF v_payment.id IS NOT NULL THEN
        INSERT INTO public.refund_task_queue (
          job_id, event_id, payment_id, registration_id, amount,
          task_type, status, error_message
        ) VALUES (
          v_job_id, p_event_id, v_payment.id, v_reg.registration_id, CASE WHEN v_payment.status = 'success' THEN COALESCE(v_payment.customer_ticket_amount, GREATEST(v_payment.amount - COALESCE(v_payment.platform_fee, 0), 0)) ELSE v_payment.amount END,
          'refund', 'skipped_attended', 'Attendee already checked in; refund skipped'
        );
      ELSE
        INSERT INTO public.refund_task_queue (
          job_id, event_id, payment_id, registration_id, amount,
          task_type, status, error_message
        ) VALUES (
          v_job_id, p_event_id, NULL, v_reg.registration_id, 0,
          'cancel_only', 'skipped_attended', 'Attendee already checked in; cancellation skipped'
        );
      END IF;

    ELSIF v_payment.id IS NOT NULL AND v_payment.status = 'success' THEN
      v_total_refunds := v_total_refunds + 1;
      INSERT INTO public.refund_task_queue (
        job_id, event_id, payment_id, registration_id, amount,
        task_type, status
      ) VALUES (
        v_job_id, p_event_id, v_payment.id, v_reg.registration_id, CASE WHEN v_payment.status = 'success' THEN COALESCE(v_payment.customer_ticket_amount, GREATEST(v_payment.amount - COALESCE(v_payment.platform_fee, 0), 0)) ELSE v_payment.amount END,
        'refund', 'pending'
      );

    ELSIF v_payment.id IS NOT NULL AND v_payment.status = 'pending' AND v_payment.razorpay_order_id IS NOT NULL THEN
      -- In-flight pending payment with provider order; worker will check & refund if captured
      v_total_refunds := v_total_refunds + 1;
      INSERT INTO public.refund_task_queue (
        job_id, event_id, payment_id, registration_id, amount,
        task_type, status
      ) VALUES (
        v_job_id, p_event_id, v_payment.id, v_reg.registration_id, CASE WHEN v_payment.status = 'success' THEN COALESCE(v_payment.customer_ticket_amount, GREATEST(v_payment.amount - COALESCE(v_payment.platform_fee, 0), 0)) ELSE v_payment.amount END,
        'refund', 'pending'
      );

    ELSIF v_payment.id IS NOT NULL AND (v_payment.status = 'refunded' OR v_payment.refund_claim_state = 'issued') THEN
      -- Already refunded earlier
      INSERT INTO public.refund_task_queue (
        job_id, event_id, payment_id, registration_id, amount,
        task_type, status, error_message
      ) VALUES (
        v_job_id, p_event_id, v_payment.id, v_reg.registration_id, CASE WHEN v_payment.status = 'success' THEN COALESCE(v_payment.customer_ticket_amount, GREATEST(v_payment.amount - COALESCE(v_payment.platform_fee, 0), 0)) ELSE v_payment.amount END,
        'refund', 'completed', 'Already refunded prior to cancellation'
      );

    ELSE
      -- Free registration or failed payment: the registration is cancelled
      -- immediately below, so the cleanup task is already done.
      INSERT INTO public.refund_task_queue (
        job_id, event_id, payment_id, registration_id, amount,
        task_type, status, error_message
      ) VALUES (
        v_job_id, p_event_id, v_payment.id, v_reg.registration_id, 0,
        'cancel_only', 'completed', 'Cancelled at event cancellation'
      );
    END IF;
  END LOOP;

  -- 5b. Notify every active participant BEFORE the rows are cancelled/deleted.
  --     Deduped so a retried call cannot double-notify.
  INSERT INTO public.notifications (user_id, type, title, body, payload)
  SELECT r.user_id, 'event_cancelled', 'Event cancelled',
         'The event "' || v_event.title || '" has been cancelled.',
         jsonb_build_object('type', 'event', 'id', p_event_id)
  FROM public.registrations r
  WHERE r.event_id = p_event_id
    AND r.deleted_at IS NULL
    AND r.user_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.notifications n
      WHERE n.user_id = r.user_id
        AND n.type = 'event_cancelled'
        AND n.payload->>'id' = p_event_id::TEXT
    );

  -- 5c. Cancel every non-attended ticket immediately (Option A).
  --     cancel_registration_and_decrement is idempotent and refuses to touch
  --     `attended` registrations, so this is safe to run before the refunds.
  FOR v_reg IN
    SELECT r.id AS registration_id
    FROM public.registrations r
    WHERE r.event_id = p_event_id
      AND r.deleted_at IS NULL
      AND r.status <> 'attended'
  LOOP
    PERFORM public.cancel_registration_and_decrement(v_reg.registration_id, clock_timestamp());
  END LOOP;

  -- 6. Update Initial Job Counters
  UPDATE public.event_cancellation_jobs
  SET total_registrations = v_total_regs,
      total_refunds_eligible = v_total_refunds,
      refunds_skipped_attended = v_attended_count,
      updated_at = clock_timestamp()
  WHERE id = v_job_id;

  -- 7. Audit Log Entry
  INSERT INTO public.payment_audit_log (
    action, details
  ) VALUES (
    'event_cancellation_enqueued',
    jsonb_build_object(
      'event_id', p_event_id,
      'job_id', v_job_id,
      'initiated_by', p_caller_id,
      'total_registrations', v_total_regs,
      'total_refunds_eligible', v_total_refunds,
      'skipped_attended', v_attended_count
    )
  );

  -- 8. Finalize immediately when no work remains (all-attended / zero
  --    registrations / free-only). With pending refunds this is a no-op that
  --    just refreshes the job counters and leaves the event in `cancelling`.
  PERFORM public.update_cancellation_job_progress(v_job_id);

  SELECT status INTO v_event_status FROM public.events WHERE id = p_event_id;

  RETURN jsonb_build_object(
    'ok', true,
    'status', v_event_status,
    'job_id', v_job_id,
    'total_registrations', v_total_regs,
    'total_refunds_eligible', v_total_refunds,
    'skipped_attended', v_attended_count
  );
END;
$function$;


-- ── 2. Discussion bans ──────────────────────────────────────────────────────
CREATE TABLE public.discussion_bans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id uuid NOT NULL REFERENCES public.communities(id) ON DELETE CASCADE,
  event_id uuid REFERENCES public.events(id) ON DELETE CASCADE,   -- NULL = whole community
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  reason text CHECK (char_length(reason) <= 500),
  duration text NOT NULL DEFAULT '24h' CHECK (duration IN ('24h','7d','30d','indefinite')),
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  lifted_at timestamptz,
  lifted_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  CONSTRAINT discussion_bans_expiry CHECK ((duration = 'indefinite') = (expires_at IS NULL))
);
CREATE INDEX idx_discussion_bans_lookup ON public.discussion_bans(community_id, user_id) WHERE lifted_at IS NULL;
CREATE INDEX idx_discussion_bans_user ON public.discussion_bans(user_id);
CREATE INDEX idx_discussion_bans_event ON public.discussion_bans(event_id) WHERE event_id IS NOT NULL;
ALTER TABLE public.discussion_bans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.discussion_bans FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.discussion_bans TO authenticated;
GRANT ALL ON public.discussion_bans TO service_role;
CREATE POLICY discussion_bans_read ON public.discussion_bans FOR SELECT TO authenticated USING (
  user_id = auth.uid() OR public.has_community_permission(community_id, 'discussions.moderate')
  OR (event_id IS NOT NULL AND public.has_event_permission(event_id, 'discussions.moderate')));

INSERT INTO public.discussion_bans (community_id, event_id, user_id, duration, created_by, created_at)
SELECT e.community_id, x.event_id, x.user_id, 'indefinite', x.created_by, x.created_at
FROM public.event_restricted_users x JOIN public.events e ON e.id = x.event_id;

CREATE OR REPLACE FUNCTION public.is_discussion_banned(p_user_id uuid, p_community_id uuid, p_event_id uuid DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.discussion_bans b
    WHERE b.user_id = p_user_id AND b.community_id = p_community_id AND b.lifted_at IS NULL
      AND (b.expires_at IS NULL OR b.expires_at > now()) AND (b.event_id IS NULL OR b.event_id = p_event_id)) $$;

CREATE OR REPLACE FUNCTION public.can_post_in_discussion(p_event_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT auth.uid() IS NOT NULL AND NOT public.is_user_suspended(auth.uid()) AND EXISTS (
    SELECT 1 FROM public.events e JOIN public.communities c ON c.id = e.community_id
    WHERE e.id = p_event_id AND e.discussion_enabled AND e.deleted_at IS NULL
      AND c.deleted_at IS NULL AND c.closed_at IS NULL
      AND NOT public.is_discussion_banned(auth.uid(), e.community_id, e.id)
      AND (public.has_event_permission(e.id, 'discussions.moderate')
        OR (NOT e.discussion_restricted AND (public.is_community_member(e.community_id)
          -- FEAT-7: a valid ticket is enough, membership is not required.
          OR EXISTS (SELECT 1 FROM public.registrations r WHERE r.event_id = e.id AND r.user_id = auth.uid()
            AND r.deleted_at IS NULL AND r.status IN ('confirmed','attended')))))) $$;

CREATE OR REPLACE FUNCTION public.get_my_discussion_status(p_event_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT jsonb_build_object('can_post', public.can_post_in_discussion(p_event_id), 'ban', (
    SELECT jsonb_build_object('scope', CASE WHEN b.event_id IS NULL THEN 'community' ELSE 'event' END, 'expires_at', b.expires_at, 'reason', b.reason)
    FROM public.discussion_bans b JOIN public.events e ON e.id = p_event_id AND e.community_id = b.community_id
    WHERE b.user_id = auth.uid() AND b.lifted_at IS NULL AND (b.expires_at IS NULL OR b.expires_at > now())
      AND (b.event_id IS NULL OR b.event_id = p_event_id)
    ORDER BY b.expires_at DESC NULLS FIRST LIMIT 1)) $$;

-- Applies a ban. Callers check who may do this.
CREATE OR REPLACE FUNCTION public._apply_discussion_ban(p_actor uuid, p_community_id uuid, p_event_id uuid, p_user_id uuid, p_duration text, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v_expires timestamptz; v_id uuid; v_name text; v_reason text := left(NULLIF(btrim(COALESCE(p_reason, '')), ''), 500);
BEGIN
  IF p_duration NOT IN ('24h','7d','30d','indefinite') THEN RAISE EXCEPTION 'Choose 24 hours, 7 days, 30 days or indefinite'; END IF;
  v_expires := CASE p_duration WHEN '24h' THEN now() + interval '24 hours' WHEN '7d' THEN now() + interval '7 days' WHEN '30d' THEN now() + interval '30 days' END;
  SELECT name INTO v_name FROM public.communities WHERE id = p_community_id FOR KEY SHARE;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_community_id::text || p_user_id::text, 0));
  UPDATE public.discussion_bans SET lifted_at = now(), lifted_by = p_actor   -- a new decision replaces the old one
    WHERE community_id = p_community_id AND user_id = p_user_id AND lifted_at IS NULL
      AND (expires_at IS NULL OR expires_at > now()) AND event_id IS NOT DISTINCT FROM p_event_id;
  INSERT INTO public.discussion_bans (community_id, event_id, user_id, reason, duration, created_by, expires_at)
  VALUES (p_community_id, p_event_id, p_user_id, v_reason, p_duration, p_actor, v_expires) RETURNING id INTO v_id;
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
END $$;

CREATE OR REPLACE FUNCTION public.restrict_from_discussion(p_event_id uuid, p_user_id uuid, p_duration text DEFAULT '24h', p_reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v_community uuid;
BEGIN
  SELECT community_id INTO v_community FROM public.events WHERE id = p_event_id;
  IF v_community IS NULL OR NOT public.has_event_permission(p_event_id, 'discussions.moderate') THEN
    RAISE EXCEPTION 'You are not allowed to moderate this discussion' USING ERRCODE = '42501'; END IF;
  IF p_user_id = auth.uid() THEN RAISE EXCEPTION 'You cannot restrict yourself' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_user_id) THEN RAISE EXCEPTION 'Person not found'; END IF;
  IF EXISTS (SELECT 1 FROM public.profiles WHERE id = p_user_id AND is_admin)
     OR (EXISTS (SELECT 1 FROM public.communities WHERE id = v_community AND owner_id = p_user_id)) THEN
    RAISE EXCEPTION 'The community owner cannot be restricted' USING ERRCODE = '42501'; END IF;
  -- Whoever moderates the community bans community-wide; an event-only
  -- moderator can only affect that event.
  RETURN public._apply_discussion_ban(auth.uid(), v_community,
    CASE WHEN public.has_community_permission(v_community, 'discussions.moderate') THEN NULL ELSE p_event_id END,
    p_user_id, COALESCE(p_duration, '24h'), p_reason);
END $$;

CREATE OR REPLACE FUNCTION public.lift_discussion_ban(p_ban_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE b public.discussion_bans%ROWTYPE;
BEGIN
  SELECT * INTO b FROM public.discussion_bans WHERE id = p_ban_id FOR UPDATE;
  IF NOT FOUND OR NOT (public.has_community_permission(b.community_id, 'discussions.moderate')
      OR (b.event_id IS NOT NULL AND public.has_event_permission(b.event_id, 'discussions.moderate'))) THEN
    RAISE EXCEPTION 'You are not allowed to lift this restriction' USING ERRCODE = '42501'; END IF;
  IF b.user_id = auth.uid() AND NOT public.is_admin_user() THEN RAISE EXCEPTION 'You cannot lift your own restriction' USING ERRCODE = '42501'; END IF;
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
END $$;

-- Answers only about the caller, so nobody can probe someone else's state.
CREATE OR REPLACE FUNCTION public.can_join_community(p_community_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT auth.uid() IS NOT NULL AND public.is_community_accepting_members(p_community_id)
    AND NOT public.is_user_suspended(auth.uid()) AND NOT public.is_discussion_banned(auth.uid(), p_community_id) $$;

DROP POLICY community_members_self_insert ON public.community_members;
CREATE POLICY community_members_self_insert ON public.community_members FOR INSERT WITH CHECK (
  (user_id = auth.uid() AND role = 'MEMBER' AND permissions = '{}'::jsonb
    AND public.can_join_community(community_id))
  OR COALESCE(public.is_admin_user(), false));

DROP TABLE public.event_restricted_users;

CREATE OR REPLACE FUNCTION public.log_moderation_activity()   -- now only message removal
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF auth.uid() IS NULL OR OLD.user_id = auth.uid() THEN RETURN NULL; END IF;
  INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
  SELECT e.community_id, auth.uid(), 'discussion.message_removed', 'event_message', OLD.id, 'Removed a discussion message',
    jsonb_build_object('event_id', OLD.event_id, 'affected_user_id', OLD.user_id, 'removed_text', OLD.content)
  FROM public.events e WHERE e.id = OLD.event_id;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public._apply_discussion_ban(uuid,uuid,uuid,uuid,text,text), public.restrict_from_discussion(uuid,uuid,text,text),
  public.lift_discussion_ban(uuid), public.get_my_discussion_status(uuid), public.is_discussion_banned(uuid,uuid,uuid), public.can_join_community(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restrict_from_discussion(uuid,uuid,text,text), public.lift_discussion_ban(uuid),
  public.get_my_discussion_status(uuid), public.can_join_community(uuid) TO authenticated;

-- ── 3. Reports ──────────────────────────────────────────────────────────────
ALTER TABLE public.content_reports ADD COLUMN evidence jsonb, ADD COLUMN resolution_action text
  CHECK (resolution_action IN ('dismiss','warn','remove_message','restrict_discussion','resolved'));
-- One OPEN report per person and target; a later incident can be reported again.
DROP INDEX public.uq_content_reports_reporter_target;
CREATE UNIQUE INDEX uq_content_reports_open ON public.content_reports(reporter_id, target_type, target_id) WHERE status = 'open';
CREATE INDEX idx_content_reports_target ON public.content_reports(target_type, target_id);
CREATE INDEX idx_content_reports_target_user ON public.content_reports(target_user_id);

CREATE OR REPLACE FUNCTION public.fill_content_report()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF auth.uid() IS NOT NULL THEN NEW.reporter_id := auth.uid(); END IF;
  NEW.status := 'open'; NEW.reviewed_at := NULL; NEW.reviewed_by := NULL; NEW.resolution_action := NULL;
  NEW.evidence := NULL; NEW.target_user_id := NULL;
  CASE NEW.target_type
    WHEN 'event_message' THEN
      SELECT m.user_id, jsonb_build_object('text', m.content, 'event_id', m.event_id, 'event_title', e.title, 'community_id', e.community_id, 'posted_at', m.created_at)
        INTO NEW.target_user_id, NEW.evidence FROM public.event_messages m JOIN public.events e ON e.id = m.event_id WHERE m.id = NEW.target_id;
    WHEN 'event' THEN
      SELECT c.owner_id, jsonb_build_object('title', e.title, 'text', e.description, 'image_url', e.image_url, 'community_id', c.id, 'community_name', c.name)
        INTO NEW.target_user_id, NEW.evidence FROM public.events e JOIN public.communities c ON c.id = e.community_id WHERE e.id = NEW.target_id;
    WHEN 'community' THEN
      SELECT c.owner_id, jsonb_build_object('title', c.name, 'text', c.description, 'community_id', c.id)
        INTO NEW.target_user_id, NEW.evidence FROM public.communities c WHERE c.id = NEW.target_id;
    WHEN 'user' THEN
      SELECT p.id, jsonb_build_object('title', btrim(concat_ws(' ', p.first_name, p.last_name)), 'username', p.username)
        INTO NEW.target_user_id, NEW.evidence FROM public.profiles p WHERE p.id = NEW.target_id;
    ELSE NULL;
  END CASE;
  IF NEW.evidence IS NULL THEN RAISE EXCEPTION 'The reported content no longer exists'; END IF;
  IF NEW.target_type IN ('event_message','user') AND NEW.target_user_id = NEW.reporter_id THEN RAISE EXCEPTION 'You cannot report yourself'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_content_reports_fill BEFORE INSERT ON public.content_reports FOR EACH ROW EXECUTE FUNCTION public.fill_content_report();

REVOKE ALL ON public.content_reports FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.content_reports TO authenticated;
GRANT INSERT (reporter_id, target_type, target_id, target_user_id, reason, details) ON public.content_reports TO authenticated;
DROP POLICY content_reports_update_admin ON public.content_reports;

CREATE OR REPLACE FUNCTION public.admin_moderate_report(p_report_id uuid, p_action text, p_note text DEFAULT NULL, p_duration text DEFAULT '24h')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE r public.content_reports%ROWTYPE; v_ids uuid[]; v_note text := left(NULLIF(btrim(COALESCE(p_note, '')), ''), 500); v_community uuid;
BEGIN
  IF NOT public.is_admin_user() THEN RAISE EXCEPTION 'Admin access required' USING ERRCODE = '42501'; END IF;
  IF p_action NOT IN ('dismiss','warn','remove_message','restrict_discussion','resolved') THEN RAISE EXCEPTION 'Unknown action'; END IF;
  SELECT * INTO r FROM public.content_reports WHERE id = p_report_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'Report not found'); END IF;
  -- Every open report about the same thing is decided together.
  SELECT array_agg(id) INTO v_ids FROM (SELECT id FROM public.content_reports
    WHERE target_type = r.target_type AND target_id = r.target_id AND status = 'open' ORDER BY id FOR UPDATE) q;
  IF v_ids IS NULL THEN RETURN jsonb_build_object('error', 'This report was already handled'); END IF;

  IF p_action IN ('warn','restrict_discussion') AND (r.target_user_id IS NULL OR EXISTS (SELECT 1 FROM public.profiles WHERE id = r.target_user_id AND is_admin)) THEN
    RETURN jsonb_build_object('error', 'There is no account this action can apply to'); END IF;
  IF p_action = 'warn' THEN
    IF v_note IS NULL THEN RETURN jsonb_build_object('error', 'Write the warning to send'); END IF;
    INSERT INTO public.notifications (user_id, type, title, body, payload)
    VALUES (r.target_user_id, 'moderation_warning', 'Warning from Chigzo', v_note, jsonb_build_object('type', r.target_type, 'id', r.target_id));
  ELSIF p_action = 'remove_message' THEN
    IF r.target_type <> 'event_message' THEN RETURN jsonb_build_object('error', 'Only a message can be removed here'); END IF;
    DELETE FROM public.event_messages WHERE id = r.target_id;
    IF FOUND AND r.target_user_id IS NOT NULL THEN
      INSERT INTO public.notifications (user_id, type, title, body, payload)
      VALUES (r.target_user_id, 'message_removed', 'Your message was removed',
        'A message you posted broke the discussion rules and was removed.' || COALESCE(' ' || v_note, ''), jsonb_build_object('type', 'event', 'id', r.evidence->>'event_id'));
    END IF;
  ELSIF p_action = 'restrict_discussion' THEN
    v_community := COALESCE((r.evidence->>'community_id')::uuid, (SELECT community_id FROM public.events WHERE id = (r.evidence->>'event_id')::uuid));
    IF r.target_type <> 'event_message' OR v_community IS NULL THEN RETURN jsonb_build_object('error', 'This action applies to discussion messages only'); END IF;
    IF EXISTS (SELECT 1 FROM public.communities WHERE id = v_community AND owner_id = r.target_user_id) THEN
      RETURN jsonb_build_object('error', 'The community owner cannot be restricted in their own community. Warn them instead.'); END IF;
    PERFORM public._apply_discussion_ban(auth.uid(), v_community, NULL, r.target_user_id, p_duration, v_note);
  END IF;

  UPDATE public.content_reports SET status = CASE WHEN p_action = 'dismiss' THEN 'dismissed' ELSE 'actioned' END,
    resolution_action = p_action, reviewed_by = auth.uid(), reviewed_at = now() WHERE id = ANY(v_ids);
  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (auth.uid(), 'report_' || p_action, r.target_type, r.target_id, jsonb_strip_nulls(jsonb_build_object('report_ids', v_ids, 'note', v_note, 'affected_user_id', r.target_user_id)));
  INSERT INTO public.notifications (user_id, type, title, body, payload)
  SELECT DISTINCT reporter_id, 'report_reviewed', 'Your report was reviewed',
    CASE WHEN p_action = 'dismiss' THEN 'We reviewed your report and found no action was needed. Thank you for telling us.'
         ELSE 'We reviewed your report and took action. Thank you for telling us.' END, jsonb_build_object('type', 'report')
  FROM public.content_reports WHERE id = ANY(v_ids) AND reporter_id IS NOT NULL;
  RETURN jsonb_build_object('ok', true, 'reports', cardinality(v_ids));
END $$;
REVOKE ALL ON FUNCTION public.admin_moderate_report(uuid,text,text,text), public.fill_content_report() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_moderate_report(uuid,text,text,text) TO authenticated;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.discussion_bans;
  END IF;
END $$;
