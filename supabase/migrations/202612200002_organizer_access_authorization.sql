-- ============================================================================
-- CLUVO — Organizer scoped access: permission-aware authorization in existing
-- financial / cancellation RPCs (latest bodies, auth checks only).
-- ============================================================================

CREATE OR REPLACE FUNCTION public.is_community_finance_reader(p_community_id UUID)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = ''
AS $$
  SELECT public.has_community_permission(p_community_id, 'payout.view');
$$;

REVOKE ALL PRIVILEGES ON FUNCTION public.is_community_finance_reader(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_community_finance_reader(UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.organizer_confirm_manual_payout(
  p_payout_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_payout_community_id UUID;
  v_payout RECORD;
  v_community RECORD;
  v_new_balance INTEGER;
BEGIN
  -- Initial existence lookup without locks
  SELECT pi.community_id INTO v_payout_community_id
  FROM public.payout_items pi
  WHERE pi.id = p_payout_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.');
  END IF;

  -- Authorization check
  IF NOT public.user_has_community_permission(auth.uid(), v_payout_community_id, 'payout.manage') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Not authorized to confirm this payout.');
  END IF;

  -- GLOBAL LOCK HIERARCHY:
  -- Level 1: Lock community row FOR UPDATE
  SELECT c.* INTO v_community
  FROM public.communities c
  WHERE c.id = v_payout_community_id
  FOR UPDATE;

  -- Level 3: Lock payout_items row FOR UPDATE
  SELECT pi.* INTO v_payout
  FROM public.payout_items pi
  WHERE pi.id = p_payout_id
  FOR UPDATE;

  -- Strict status re-verification under exclusive lock
  IF v_payout.status != 'pending_confirmation' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'invalid_payout_status',
      'message', format('Payout is no longer pending confirmation (current status: %s).', v_payout.status)
    );
  END IF;

  IF v_community.wallet_balance < v_payout.amount THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Insufficient community wallet balance.');
  END IF;

  -- Atomic wallet balance debit
  UPDATE public.communities
  SET wallet_balance = wallet_balance - v_payout.amount
  WHERE id = v_payout_community_id
  RETURNING wallet_balance INTO v_new_balance;

  -- Atomic payout status transition
  UPDATE public.payout_items
  SET status = 'success',
      confirmed_by_user = auth.uid(),
      confirmed_at = clock_timestamp()
  WHERE id = p_payout_id;

  -- Append to immutable audit log
  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('wallet_debited', jsonb_build_object(
    'community_id', v_payout_community_id,
    'amount', v_payout.amount,
    'new_balance', v_new_balance,
    'reason', 'Manual payout confirmed: ' || COALESCE(v_payout.utr, ''),
    'payout_id', p_payout_id,
    'event_id', v_payout.event_id,
    'confirmed_by', auth.uid()
  ));

  RETURN jsonb_build_object(
    'ok', true,
    'payout_id', p_payout_id,
    'amount', v_payout.amount,
    'new_balance', v_new_balance,
    'status', 'success'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.organizer_dispute_manual_payout(
  p_payout_id UUID,
  p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_payout_community_id UUID;
  v_payout RECORD;
BEGIN
  IF p_reason IS NULL OR TRIM(p_reason) = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'A reason is required to dispute a payout.');
  END IF;

  SELECT pi.community_id INTO v_payout_community_id
  FROM public.payout_items pi
  WHERE pi.id = p_payout_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Payout record not found.');
  END IF;

  IF NOT public.user_has_community_permission(auth.uid(), v_payout_community_id, 'payout.manage') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Not authorized to dispute this payout.');
  END IF;

  -- GLOBAL LOCK HIERARCHY:
  -- Level 1: Lock community row FOR UPDATE
  PERFORM 1 FROM public.communities c
  WHERE c.id = v_payout_community_id
  FOR UPDATE;

  -- Level 3: Lock payout_items row FOR UPDATE
  SELECT pi.* INTO v_payout
  FROM public.payout_items pi
  WHERE pi.id = p_payout_id
  FOR UPDATE;

  -- Strict status re-verification under exclusive lock
  IF v_payout.status != 'pending_confirmation' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'invalid_payout_status',
      'message', format('Only payouts in pending confirmation state can be disputed (current status: %s).', v_payout.status)
    );
  END IF;

  -- Transition status to disputed without altering wallet_balance
  UPDATE public.payout_items
  SET status = 'disputed',
      dispute_reason = TRIM(p_reason),
      confirmed_by_user = auth.uid(),
      confirmed_at = clock_timestamp()
  WHERE id = p_payout_id;

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('payout_disputed', jsonb_build_object(
    'payout_id', p_payout_id,
    'community_id', v_payout_community_id,
    'event_id', v_payout.event_id,
    'amount', v_payout.amount,
    'utr', v_payout.utr,
    'dispute_reason', TRIM(p_reason),
    'user_id', auth.uid()
  ));

  RETURN jsonb_build_object(
    'ok', true,
    'payout_id', p_payout_id,
    'amount', v_payout.amount,
    'status', 'disputed'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_event_and_enqueue_refunds(
  p_event_id UUID,
  p_caller_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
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
  IF public.user_has_event_permission(p_caller_id, p_event_id, 'events.cancel') THEN
    v_is_authorized := TRUE;
  END IF;

  IF NOT v_is_authorized THEN
    RETURN jsonb_build_object('error', 'Not authorized to cancel this event', 'code', 403);
  END IF;

  -- 3. Freeze Event Immediately (Blocks all new bookings & payments)
  UPDATE public.events
  SET status = 'cancelling', updated_at = clock_timestamp()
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
          v_job_id, p_event_id, v_payment.id, v_reg.registration_id, COALESCE(v_payment.organizer_share, v_payment.amount),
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
        v_job_id, p_event_id, v_payment.id, v_reg.registration_id, COALESCE(v_payment.organizer_share, v_payment.amount),
        'refund', 'pending'
      );

    ELSIF v_payment.id IS NOT NULL AND v_payment.status = 'pending' AND v_payment.razorpay_order_id IS NOT NULL THEN
      -- In-flight pending payment with provider order; worker will check & refund if captured
      v_total_refunds := v_total_refunds + 1;
      INSERT INTO public.refund_task_queue (
        job_id, event_id, payment_id, registration_id, amount,
        task_type, status
      ) VALUES (
        v_job_id, p_event_id, v_payment.id, v_reg.registration_id, COALESCE(v_payment.organizer_share, v_payment.amount, 0),
        'refund', 'pending'
      );

    ELSIF v_payment.id IS NOT NULL AND (v_payment.status = 'refunded' OR v_payment.refund_claim_state = 'issued') THEN
      -- Already refunded earlier
      INSERT INTO public.refund_task_queue (
        job_id, event_id, payment_id, registration_id, amount,
        task_type, status, error_message
      ) VALUES (
        v_job_id, p_event_id, v_payment.id, v_reg.registration_id, COALESCE(v_payment.organizer_share, v_payment.amount),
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
$$;

CREATE OR REPLACE FUNCTION public.cancel_registration_and_claim_refund(p_payment_id uuid, p_caller_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_reg_id UUID;
  v_event_id UUID;
  v_community_id UUID;
  v_reg_status TEXT;
  v_booked_count_decremented BOOLEAN := FALSE;
  v_payment RECORD;
BEGIN
  -- Step 0: Identify foreign keys
  SELECT p.registration_id, r.event_id, e.community_id
  INTO v_reg_id, v_event_id, v_community_id
  FROM public.payments p
  JOIN public.registrations r ON r.id = p.registration_id
  JOIN public.events e ON e.id = r.event_id
  WHERE p.id = p_payment_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment or registration not found');
  END IF;

  -- 1. Authorization: owner, legacy team, admin, or refunds.manage grant
  IF NOT public.user_has_community_permission(p_caller_id, v_community_id, 'refunds.manage') THEN
    RETURN jsonb_build_object('error', 'Unauthorized: Insufficient permissions to refund this payment');
  END IF;

  -- 2. Global Lock Hierarchy Level 1: Lock Event Row FIRST
  -- Eliminates deadlock hazard with reserve_ticket_capacity and atomic_free_event_registration
  IF v_event_id IS NOT NULL THEN
    PERFORM 1 FROM public.events WHERE id = v_event_id FOR UPDATE;
  END IF;

  -- 3. Global Lock Hierarchy Level 2: Lock Registration Row SECOND
  SELECT r.status INTO v_reg_status
  FROM public.registrations r
  WHERE r.id = v_reg_id
  FOR UPDATE;

  -- Attended guard: attended tickets are permanently non-refundable
  IF v_reg_status = 'attended' THEN
    RETURN jsonb_build_object(
      'error', 'not_refundable_attended',
      'message', 'Attendee already attended the event - no refund'
    );
  END IF;

  IF v_reg_status = 'cancelled' THEN
    RETURN jsonb_build_object(
      'error', 'already_cancelled',
      'message', 'Registration is already cancelled'
    );
  END IF;

  -- 4. Global Lock Hierarchy Level 3: Lock Payment Row THIRD
  SELECT * INTO v_payment
  FROM public.payments
  WHERE id = p_payment_id
  FOR UPDATE;

  IF v_payment.status NOT IN ('success', 'failed') OR v_payment.razorpay_payment_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Payment is not refundable in its current state');
  END IF;

  -- 5. Atomic Cancellation: cancel ticket and clear QR code immediately
  UPDATE public.registrations
  SET status = 'cancelled',
      qr_code = NULL,
      deleted_at = clock_timestamp(),
      updated_at = clock_timestamp()
  WHERE id = v_reg_id;

  -- Exactly-once capacity decrement (only if prior status was confirmed)
  IF v_reg_status = 'confirmed' AND v_event_id IS NOT NULL THEN
    UPDATE public.events
    SET booked_count = GREATEST(0, booked_count - 1),
        updated_at = clock_timestamp()
    WHERE id = v_event_id;
    v_booked_count_decremented := TRUE;
  END IF;

  -- 6. Acquire refund claim & persist durable recovery debt in same transaction
  UPDATE public.payments
  SET refund_claim_state = 'claimed',
      refund_claim_at = clock_timestamp(),
      refund_attempt_count = COALESCE(refund_attempt_count, 0) + 1,
      refund_reason = 'organizer_issue_refund',
      refund_amount_due = COALESCE(v_payment.organizer_share, v_payment.amount),
      updated_at = clock_timestamp()
  WHERE id = p_payment_id;

  RETURN jsonb_build_object(
    'ok', true,
    'payment_id', p_payment_id,
    'registration_id', v_reg_id,
    'amount', v_payment.amount,
    'razorpay_payment_id', v_payment.razorpay_payment_id,
    'claim_attempt', COALESCE(v_payment.refund_attempt_count, 0) + 1,
    'decremented_capacity', v_booked_count_decremented
  );
END;
$function$;
