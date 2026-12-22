-- ============================================================================
-- Defect CHIGZO-M-02: retire legacy refunds.manage and make manual refunds
-- platform-admin only.
--
-- 1. user_has_community_permission:
--    * refunds.manage returns true only for platform admins
--    * community owners no longer receive refunds.manage
--    * legacy ORGANIZER/MODERATOR lists and access grants cannot grant it
--    * all other permissions (owner/legacy/grant) keep existing behavior
-- 2. cancel_registration_and_claim_refund:
--    * explicit platform-admin check before any payment/registration mutation
-- 3. Existing organizer_access_grants rows with refunds.manage are cleaned up
--    safely (no row deletion).
-- ============================================================================

-- Clean active grant permissions safely. TEST currently has zero such rows.
UPDATE public.organizer_access_grants
SET permissions = array_remove(permissions, 'refunds.manage'),
    updated_at = now()
WHERE 'refunds.manage' = ANY(permissions)
  AND cardinality(permissions) > 1;

UPDATE public.organizer_access_grants
SET revoked_at = COALESCE(revoked_at, now()),
    updated_at = now()
WHERE 'refunds.manage' = ANY(permissions)
  AND cardinality(permissions) = 1
  AND revoked_at IS NULL;

CREATE OR REPLACE FUNCTION public.user_has_community_permission(
  p_user_id uuid,
  p_community_id uuid,
  p_permission text
)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT p_user_id IS NOT NULL AND p_permission IS NOT NULL AND (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = p_user_id AND p.is_admin = TRUE
    )
    OR (
      p_permission <> 'refunds.manage'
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
  v_decremented BOOLEAN := FALSE;
  v_payment RECORD;
  v_due INTEGER;
BEGIN
  -- Authorize: platform admin only. Community owners, legacy team roles, and
  -- delegated access grants must not issue manual refunds.
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = p_caller_id AND p.is_admin = TRUE
  ) THEN
    RETURN jsonb_build_object('error', 'Unauthorized: Insufficient permissions to refund this payment');
  END IF;

  SELECT p.registration_id, r.event_id, e.community_id
  INTO v_reg_id, v_event_id, v_community_id
  FROM public.payments p
  JOIN public.registrations r ON r.id = p.registration_id
  JOIN public.events e ON e.id = r.event_id
  WHERE p.id = p_payment_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment or registration not found');
  END IF;

  PERFORM 1 FROM public.events WHERE id = v_event_id FOR UPDATE;
  SELECT r.status INTO v_reg_status FROM public.registrations r WHERE r.id = v_reg_id FOR UPDATE;
  IF v_reg_status = 'attended' THEN
    RETURN jsonb_build_object('error', 'not_refundable_attended', 'message', 'This attendee already attended the event, so this ticket cannot be refunded.');
  END IF;
  IF v_reg_status = 'cancelled' THEN
    RETURN jsonb_build_object('error', 'already_cancelled', 'message', 'This registration is already cancelled.');
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF v_payment.status NOT IN ('success', 'failed') OR v_payment.razorpay_payment_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Payment is not refundable in its current state');
  END IF;

  UPDATE public.registrations
  SET status = 'cancelled', qr_code = NULL, deleted_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE id = v_reg_id;

  IF v_reg_status = 'confirmed' AND v_event_id IS NOT NULL THEN
    UPDATE public.events
    SET booked_count = GREATEST(0, booked_count - 1), updated_at = clock_timestamp()
    WHERE id = v_event_id;
    v_decremented := TRUE;
  END IF;

  IF v_payment.status = 'success' THEN
    v_due := COALESCE(v_payment.customer_ticket_amount,
      GREATEST(COALESCE(v_payment.amount, 0) - COALESCE(v_payment.platform_fee, 0), 0));
  ELSE
    v_due := COALESCE(v_payment.amount, 0);
  END IF;

  PERFORM public.record_refund_claim_obligation(
    p_payment_id, v_reg_id, v_event_id, v_community_id,
    'organizer_issue_refund', v_due,
    COALESCE(v_payment.refund_attempt_count, 0) + 1
  );

  UPDATE public.payments
  SET refund_claim_state = 'claimed',
      refund_claim_at = clock_timestamp(),
      refund_attempt_count = COALESCE(refund_attempt_count, 0) + 1,
      refund_reason = 'organizer_issue_refund',
      refund_amount_due = v_due,
      refund_status = NULL,
      refund_clawback_state = CASE WHEN v_payment.status = 'success' THEN 'pending' ELSE 'none' END,
      updated_at = clock_timestamp()
  WHERE id = p_payment_id;

  UPDATE public.coupon_redemptions
  SET status = 'refunded', refunded_at = now(), updated_at = now()
  WHERE payment_id = p_payment_id AND status = 'redeemed';

  RETURN jsonb_build_object(
    'ok', true, 'payment_id', p_payment_id, 'registration_id', v_reg_id,
    'amount', v_due, 'razorpay_payment_id', v_payment.razorpay_payment_id,
    'claim_attempt', COALESCE(v_payment.refund_attempt_count, 0) + 1,
    'decremented_capacity', v_decremented
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.user_has_community_permission(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.user_has_community_permission(uuid, uuid, text) TO service_role;

REVOKE ALL ON FUNCTION public.cancel_registration_and_claim_refund(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_registration_and_claim_refund(uuid, uuid) TO service_role;
