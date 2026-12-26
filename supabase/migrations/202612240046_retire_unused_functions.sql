-- Removes database functions nothing calls any more (DB-13, DEP-13, TIX-23).
-- Kept apart from 45 and applied only after the edge functions that used them
-- have been replaced, so a deployment never breaks the version still running.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS f FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (
      'audit_log_team_read','initiate_wallet_withdrawal','increment_event_booked','decrement_event_booked','set_config','notify_user',
      'check_rate_limit_strict','reconcile_payments','refund_wallet','sync_payout_status_update','verify_group','verify_wallet',
      'scrub_payment_audit_details','check_in_registration') LOOP
    EXECUTE format('DROP FUNCTION %s', r.f);
  END LOOP;
END $$;
