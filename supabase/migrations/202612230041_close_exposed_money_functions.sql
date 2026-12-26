-- journal_post_chargeback_reversal had no caller check and was executable by
-- every signed-in user, who could post external/clearing journal entries.
-- The __legacy payout bodies kept their default PUBLIC grant after migration
-- 37 revoked anon/authenticated, so an AAL1 admin session could still pay out.
-- PUBLIC must be revoked by name: revoking the member roles does nothing to it.
DO $$
DECLARE f record;
BEGIN
  FOR f IN
    SELECT oid::regprocedure AS sig FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND prokind = 'f'
      AND (proname LIKE '%\_\_legacy' OR proname LIKE 'journal\_post%' OR proname IN ('post_journal', 'record_chargeback'))
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.sig);
  END LOOP;
  FOR f IN
    SELECT oid::regprocedure AS sig FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND prokind = 'f'
      AND (proname LIKE 'admin\_%' OR proname = 'get_admin_profiles') AND proname NOT LIKE '%\_\_legacy'
      AND has_function_privilege('authenticated', oid, 'EXECUTE')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', f.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', f.sig);
  END LOOP;
END $$;
