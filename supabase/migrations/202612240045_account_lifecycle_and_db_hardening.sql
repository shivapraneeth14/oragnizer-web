-- Account deletion, community closure and general database hardening.
-- AUTH-02/04/05/07/09/10/11/12/14/15/18/20/23, DB-02/03/05/06/08..13/15..19, TIX-09/19, FEAT-15, DEP-13.

-- ---------------------------------------------------------------- 1. access defaults (DB-11, DB-12, DB-19)
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

DO $$
DECLARE t regclass;
BEGIN
  FOR t IN SELECT c.oid::regclass FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
           AND c.relkind IN ('r','p') AND c.relowner = 'postgres'::regrole LOOP
    EXECUTE format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON %s FROM anon, authenticated', t);
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON %s FROM anon', t);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM service_role', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['public.payments','public.payment_orders','public.coupon_redemptions','public.payout_items',
      'public.payout_transfers','public.payment_chargebacks','public.audit_log','public.refund_task_queue']::regclass[] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_no_truncate ON %s', t);
    EXECUTE format('CREATE TRIGGER trg_no_truncate BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION public.block_ledger_truncate()', t);
  END LOOP;
END $$;

-- Unused features keep their tables but accept no client writes.
DROP POLICY IF EXISTS community_applications_applicant_insert ON public.community_applications;
DROP POLICY IF EXISTS community_applications_applicant_update ON public.community_applications;
DROP POLICY IF EXISTS reviews_own_update ON public.reviews;
DROP POLICY IF EXISTS reviews_own_write ON public.reviews;
DROP POLICY IF EXISTS waitlist_self_insert ON public.waitlist_entries;
DROP POLICY IF EXISTS waitlist_self_delete ON public.waitlist_entries;
REVOKE INSERT, UPDATE, DELETE ON public.community_applications, public.reviews, public.waitlist_entries,
  public.join_requests, public.consent_log FROM authenticated;

-- ---------------------------------------------------------------- 2. profiles (AUTH-15, AUTH-18, AUTH-20, FEAT-19)
REVOKE ALL ON public.profiles FROM anon, authenticated;
GRANT SELECT (id, first_name, last_name, username, avatar_url) ON public.profiles TO anon, authenticated;
GRANT SELECT (created_at, updated_at) ON public.profiles TO authenticated;
GRANT UPDATE (first_name, last_name, username, avatar_url, updated_at) ON public.profiles TO authenticated;

-- Names are shown where someone acts in public or to the people running their
-- event. They cannot be listed in bulk.
CREATE OR REPLACE FUNCTION public.can_see_profile(p_user_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT p_user_id = auth.uid()
    OR public.is_admin_user()
    OR EXISTS (SELECT 1 FROM public.event_messages m WHERE m.user_id = p_user_id)
    OR EXISTS (SELECT 1 FROM public.communities c WHERE c.owner_id = p_user_id AND c.closed_at IS NULL
               AND c.deleted_at IS NULL AND NOT c.is_hidden)
    OR (auth.uid() IS NOT NULL AND (
      EXISTS (SELECT 1 FROM public.community_members cm WHERE cm.user_id = p_user_id AND public.is_community_team(cm.community_id))
      OR EXISTS (SELECT 1 FROM public.registrations r JOIN public.events e ON e.id = r.event_id
                 WHERE r.user_id = p_user_id AND (public.is_community_owner(e.community_id)
                   OR public.has_event_permission(e.id, 'check_in.view')))
      OR EXISTS (SELECT 1 FROM public.organizer_access_grants g WHERE g.user_id = p_user_id AND public.is_community_team(g.community_id))
      OR EXISTS (SELECT 1 FROM public.organizer_activity a WHERE a.actor_id = p_user_id AND public.is_community_team(a.community_id))));
$$;
REVOKE ALL ON FUNCTION public.can_see_profile(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_see_profile(uuid) TO anon, authenticated, service_role;
DROP POLICY IF EXISTS profiles_public_basic_read ON public.profiles;
CREATE POLICY profiles_public_basic_read ON public.profiles FOR SELECT USING (public.can_see_profile(id));

CREATE OR REPLACE FUNCTION public.get_my_account_status()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT jsonb_build_object('suspended', suspended_at IS NOT NULL, 'deleted', deleted_at IS NOT NULL,
    'deletion_grace_started_at', deletion_grace_started_at)
  FROM public.profiles WHERE id = auth.uid();
$$;

-- One rule for usernames. It applies when a name is set or changed, so an old
-- name that breaks it never blocks an unrelated update.
CREATE OR REPLACE FUNCTION public.is_valid_username(p text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path TO '' AS $$ SELECT p ~ '^[A-Za-z0-9_.]{3,30}$' $$;
CREATE OR REPLACE FUNCTION public.guard_username()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $$
BEGIN
  NEW.username := NULLIF(btrim(NEW.username), '');
  IF NEW.username IS NOT NULL AND NOT public.is_valid_username(NEW.username) THEN
    RAISE EXCEPTION 'Usernames use 3 to 30 letters, numbers, dots or underscores.' USING ERRCODE = '23514', CONSTRAINT = 'profiles_username_format';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_username_insert ON public.profiles;
CREATE TRIGGER trg_guard_username_insert BEFORE INSERT ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.guard_username();
DROP TRIGGER IF EXISTS trg_guard_username_update ON public.profiles;
CREATE TRIGGER trg_guard_username_update BEFORE UPDATE OF username ON public.profiles FOR EACH ROW
  WHEN (OLD.username IS DISTINCT FROM NEW.username) EXECUTE FUNCTION public.guard_username();
CREATE UNIQUE INDEX IF NOT EXISTS uq_profiles_username_ci ON public.profiles (lower(username)) WHERE username IS NOT NULL;

CREATE OR REPLACE FUNCTION public.username_available(p_username text, p_for uuid DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT NOT EXISTS (SELECT 1 FROM public.profiles WHERE lower(username) = lower(btrim(p_username)) AND id IS DISTINCT FROM p_for);
$$;

-- A sign-up is never refused because of a bad or taken suggested username.
DO $$
DECLARE d text := pg_get_functiondef('public.handle_new_user'::regproc);
BEGIN
  IF position('new.raw_user_meta_data->>''username'',' IN d) = 0 THEN RAISE EXCEPTION 'handle_new_user changed'; END IF;
  EXECUTE replace(d, 'new.raw_user_meta_data->>''username'',',
    'CASE WHEN public.is_valid_username(new.raw_user_meta_data->>''username'')
          AND public.username_available(new.raw_user_meta_data->>''username'')
          THEN new.raw_user_meta_data->>''username'' END,');
END $$;

CREATE OR REPLACE FUNCTION public.sync_profile_email()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  UPDATE public.profiles SET email = NEW.email, updated_at = now() WHERE id = NEW.id AND email IS DISTINCT FROM NEW.email;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS on_auth_user_email_changed ON auth.users;
CREATE TRIGGER on_auth_user_email_changed AFTER UPDATE OF email ON auth.users FOR EACH ROW
  WHEN (OLD.email IS DISTINCT FROM NEW.email AND NEW.email IS NOT NULL) EXECUTE FUNCTION public.sync_profile_email();

-- ---------------------------------------------------------------- 3. community names and approval (FEAT-15, FEAT-4)
CREATE OR REPLACE FUNCTION public.norm_name(p text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO '' AS $$ SELECT lower(regexp_replace(btrim(p), '\s+', ' ', 'g')) $$;
DROP INDEX IF EXISTS public.idx_communities_name;
DROP INDEX IF EXISTS public.idx_communities_name_unique;
CREATE UNIQUE INDEX IF NOT EXISTS uq_communities_live_name ON public.communities (public.norm_name(name))
  WHERE deleted_at IS NULL AND closed_at IS NULL;

CREATE OR REPLACE FUNCTION public.community_name_available(p_name text, p_user_id uuid DEFAULT NULL, p_community_id uuid DEFAULT NULL)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT NOT EXISTS (SELECT 1 FROM public.communities c WHERE public.norm_name(c.name) = public.norm_name(p_name)
           AND c.deleted_at IS NULL AND c.closed_at IS NULL AND c.id IS DISTINCT FROM p_community_id)
     AND NOT EXISTS (SELECT 1 FROM public.community_applications a WHERE public.norm_name(a.community_name) = public.norm_name(p_name)
           AND a.status = 'pending' AND (p_user_id IS NULL OR a.user_id <> p_user_id));
$$;

DO $$
DECLARE d text := pg_get_functiondef('public.admin_approve_community_application'::regproc); n text;
BEGIN
  n := replace(d, '  -- Verify user does not already own a live community',
    '  -- One approval per person at a time, so two applications cannot both pass.
  PERFORM 1 FROM public.profiles WHERE id = v_app.user_id FOR UPDATE;
  IF public.is_user_suspended(v_app.user_id)
     OR EXISTS (SELECT 1 FROM public.profiles WHERE id = v_app.user_id AND deletion_grace_started_at IS NOT NULL) THEN
    RETURN jsonb_build_object(''ok'', false, ''error'', ''This applicant''''s account is suspended or scheduled for deletion.'');
  END IF;

  -- Verify user does not already own a live community');
  n := replace(n, 'WHERE owner_id = v_app.user_id AND deleted_at IS NULL', 'WHERE owner_id = v_app.user_id AND deleted_at IS NULL AND closed_at IS NULL');
  n := replace(n, 'WHERE LOWER(TRIM(name)) = LOWER(TRIM(v_app.community_name))
      AND deleted_at IS NULL', 'WHERE public.norm_name(name) = public.norm_name(v_app.community_name)
      AND deleted_at IS NULL AND closed_at IS NULL');
  IF (length(n) - length(replace(n, 'closed_at IS NULL', ''))) <> 2 * length('closed_at IS NULL') OR position('FOR UPDATE;
  IF public.is_user_suspended' IN n) = 0 THEN RAISE EXCEPTION 'admin_approve_community_application changed'; END IF;
  EXECUTE n;
END $$;

-- ---------------------------------------------------------------- 4. closed communities stay closed (DB-09)
CREATE OR REPLACE FUNCTION public.is_community_frozen(p_community_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.communities c WHERE c.id = p_community_id
    AND (c.deletion_grace_started_at IS NOT NULL OR c.closed_at IS NOT NULL OR c.deleted_at IS NOT NULL));
$$;
DO $$
DECLARE f text; d text;
BEGIN
  FOREACH f IN ARRAY ARRAY['prevent_activity_on_closure_scheduled','prevent_event_activity_on_closure'] LOOP
    d := pg_get_functiondef(('public.' || f)::regproc);
    IF position('public.is_community_in_closure_grace(' IN d) = 0 THEN RAISE EXCEPTION '% changed', f; END IF;
    EXECUTE replace(replace(d, 'public.is_community_in_closure_grace(', 'public.is_community_frozen('),
      'while community closure is scheduled', 'while a community is closing or closed');
  END LOOP;
END $$;
-- Removing a deleted person's name from old rows is not new activity.
DO $$
DECLARE d text := pg_get_functiondef('public.prevent_event_activity_on_closure'::regproc); n text;
BEGIN
  n := replace(d, 'ARRAY[''booked_count'', ''updated_at'', ''status'']', 'ARRAY[''booked_count'', ''updated_at'', ''status'', ''created_by'']');
  IF n = d THEN RAISE EXCEPTION 'prevent_event_activity_on_closure changed'; END IF;
  EXECUTE n;
  d := pg_get_functiondef('public.prevent_activity_on_closure_scheduled'::regproc);
  n := replace(d, 'ELSIF TG_TABLE_NAME = ''payout_items'' THEN', 'ELSIF TG_TABLE_NAME = ''payout_items'' THEN
    IF TG_OP = ''UPDATE'' AND NEW.status = OLD.status AND NEW.amount = OLD.amount AND NEW.community_id = OLD.community_id THEN
      RETURN NEW;
    END IF;');
  IF n = d THEN RAISE EXCEPTION 'prevent_activity_on_closure_scheduled changed'; END IF;
  EXECUTE n;
END $$;

-- ---------------------------------------------------------------- 5. financial rows cannot be cascaded away (DB-10)
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT conname, pg_get_constraintdef(oid) def FROM pg_constraint
           WHERE conrelid = 'public.payment_orders'::regclass AND contype = 'f' AND confdeltype = 'c' LOOP
    EXECUTE format('ALTER TABLE public.payment_orders DROP CONSTRAINT %I', r.conname);
    EXECUTE format('ALTER TABLE public.payment_orders ADD CONSTRAINT %I %s', r.conname, replace(r.def, 'ON DELETE CASCADE', 'ON DELETE RESTRICT'));
  END LOOP;
END $$;
-- The sale ledger is immutable. The one permitted change is removing the link to
-- a person whose account is being purged; every other column must be identical.
CREATE OR REPLACE FUNCTION public.guard_sale_ledger()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.user_id IS NOT NULL AND NEW.user_id IS NULL
     AND to_jsonb(NEW) - 'user_id' = to_jsonb(OLD) - 'user_id'
     AND EXISTS (SELECT 1 FROM public.profiles WHERE id = OLD.user_id AND deletion_purging_at IS NOT NULL) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Financial records are append-only: % on %', TG_OP, TG_TABLE_NAME;
END $$;
REVOKE ALL ON FUNCTION public.guard_sale_ledger() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_payment_sales_immutable ON public.payment_sales;
CREATE TRIGGER trg_payment_sales_immutable BEFORE UPDATE OR DELETE ON public.payment_sales
  FOR EACH ROW EXECUTE FUNCTION public.guard_sale_ledger();
CREATE OR REPLACE FUNCTION public.block_payment_delete()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $$
BEGIN
  IF OLD.razorpay_order_id IS NOT NULL OR OLD.razorpay_payment_id IS NOT NULL THEN
    RAISE EXCEPTION 'A payment known to the provider cannot be deleted from %', TG_TABLE_NAME;
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS trg_block_payment_delete ON public.payments;
CREATE TRIGGER trg_block_payment_delete BEFORE DELETE ON public.payments FOR EACH ROW EXECUTE FUNCTION public.block_payment_delete();
DROP TRIGGER IF EXISTS trg_block_payment_delete ON public.payment_orders;
CREATE TRIGGER trg_block_payment_delete BEFORE DELETE ON public.payment_orders FOR EACH ROW EXECUTE FUNCTION public.block_payment_delete();

-- ---------------------------------------------------------------- 6. rate limits (DB-08, AUTH-23)
CREATE OR REPLACE FUNCTION public.check_rate_limit(p_identifier text, p_action text, p_max_requests integer DEFAULT 30, p_window_seconds integer DEFAULT 60)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  -- Counting and recording happen under one lock per caller and action.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_action || ':' || p_identifier, 7));
  IF (SELECT count(*) FROM public.rate_limits WHERE identifier = p_identifier AND action = p_action
        AND window_start > clock_timestamp() - make_interval(secs => p_window_seconds)) >= p_max_requests THEN
    RETURN false;
  END IF;
  INSERT INTO public.rate_limits (identifier, action, window_start, count) VALUES (p_identifier, p_action, clock_timestamp(), 1);
  RETURN true;
END $$;

-- ---------------------------------------------------------------- 7. what blocks a deletion or closure (AUTH-11, TIX-09)
-- One list used when a request is made, when an admin schedules it and again
-- before the permanent step. A failed query raises, so it never reads as "clear".
CREATE OR REPLACE FUNCTION public.account_deletion_blockers(p_user_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('code', code, 'message', msg) ORDER BY ord), '[]'::jsonb) FROM (
    SELECT 1 ord, 'administrator' code, 'An administrator account cannot be deleted.' msg
      FROM public.profiles WHERE id = p_user_id AND is_admin
    UNION ALL
    SELECT 2, 'owns_community', 'You are the organizer of ' || string_agg('"' || name || '"', ', ') || '. Contact support at chigzo.app@gmail.com to close it first.'
      FROM public.communities WHERE owner_id = p_user_id AND closed_at IS NULL HAVING count(*) > 0
    UNION ALL
    SELECT 3, 'community_balance', 'A closed community of yours still has money to settle.'
      FROM public.communities c WHERE c.owner_id = p_user_id AND c.closed_at IS NOT NULL
        AND (c.wallet_balance <> 0 OR EXISTS (SELECT 1 FROM public.payout_items p WHERE p.community_id = c.id
             AND p.status IN ('pending','processing','pending_confirmation','disputed'))) HAVING count(*) > 0
    UNION ALL
    SELECT 4, 'active_tickets', 'You have ' || count(*) || ' ticket(s) for events that have not ended. Cancel them or wait for the events to end.'
      FROM public.registrations r JOIN public.events e ON e.id = r.event_id
      WHERE r.user_id = p_user_id AND r.status = 'confirmed' AND e.status NOT IN ('cancelled')
        AND COALESCE(e.end_date, e.start_date) > now() HAVING count(*) > 0
    UNION ALL
    SELECT 5, 'payment_in_progress', 'A payment is still being processed. Wait for it to complete or fail.'
      FROM (SELECT p.id FROM public.payments p JOIN public.registrations r ON r.id = p.registration_id
              WHERE r.user_id = p_user_id AND p.status = 'pending'
            UNION ALL SELECT o.id FROM public.payment_orders o WHERE o.user_id = p_user_id
              AND o.local_status IN ('creating','active','provider_uncertain','refund_required')
            UNION ALL SELECT r.id FROM public.registrations r WHERE r.user_id = p_user_id AND r.status = 'pending' AND r.hold_expires_at > now()) x
      HAVING count(*) > 0
    UNION ALL
    -- A failed refund is still owed, however old it is.
    SELECT 6, 'refund_outstanding', 'A refund is still owed or being processed. It must be completed first.'
      FROM public.payments p JOIN public.registrations r ON r.id = p.registration_id
      WHERE r.user_id = p_user_id AND (p.refund_claim_state = 'claimed' OR COALESCE(p.refund_amount_due, 0) > 0
        OR p.refund_status IN ('requested','approved','pending','queued','failed')) HAVING count(*) > 0
    UNION ALL
    SELECT 7, 'team_member', 'You are on the team of ' || string_agg('"' || c.name || '"', ', ') || '. Leave those communities first.'
      FROM public.community_members m JOIN public.communities c ON c.id = m.community_id
      WHERE m.user_id = p_user_id AND m.role IN ('MODERATOR','ORGANIZER') AND c.closed_at IS NULL HAVING count(*) > 0
  ) b;
$$;

CREATE OR REPLACE FUNCTION public.community_closure_blockers(p_community_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  WITH pays AS (SELECT p.* FROM public.payments p JOIN public.registrations r ON r.id = p.registration_id
                JOIN public.events e ON e.id = r.event_id WHERE e.community_id = p_community_id)
  SELECT COALESCE(jsonb_agg(jsonb_build_object('code', code, 'message', msg) ORDER BY ord), '[]'::jsonb) FROM (
    -- An event that has passed its end is finished, whatever its label says.
    SELECT 1 ord, 'active_events' code, count(*) || ' event(s) have not ended or been cancelled.' msg
      FROM public.events e WHERE e.community_id = p_community_id AND e.deleted_at IS NULL
        AND (e.status = 'cancelling' OR (e.status NOT IN ('completed','cancelled') AND COALESCE(e.end_date, e.start_date) > now()))
      HAVING count(*) > 0
    UNION ALL
    SELECT 2, 'bookings_in_progress', count(*) || ' booking(s) are still being paid for.'
      FROM public.registrations r JOIN public.events e ON e.id = r.event_id
      WHERE e.community_id = p_community_id AND r.status = 'pending' HAVING count(*) > 0
    UNION ALL
    SELECT 3, 'payments_in_progress', 'A payment is still being processed.'
      FROM (SELECT id FROM pays WHERE status = 'pending' UNION ALL
            SELECT id FROM public.payment_orders WHERE community_id = p_community_id
              AND local_status IN ('creating','active','provider_uncertain','refund_required')) x HAVING count(*) > 0
    UNION ALL
    SELECT 4, 'refunds_outstanding', count(*) || ' refund(s) are still owed or being processed.'
      FROM pays WHERE refund_claim_state = 'claimed' OR COALESCE(refund_amount_due, 0) > 0
        OR refund_status IN ('requested','approved','pending','queued','failed') HAVING count(*) > 0
    UNION ALL
    SELECT 5, 'cancellation_in_progress', 'An event cancellation is still being processed.'
      FROM public.event_cancellation_jobs j JOIN public.events e ON e.id = j.event_id
      WHERE e.community_id = p_community_id AND j.status <> 'completed' HAVING count(*) > 0
    UNION ALL
    SELECT 6, 'payouts_open', count(*) || ' payout(s) are waiting for confirmation or disputed.'
      FROM public.payout_items WHERE community_id = p_community_id
        AND status IN ('pending','processing','pending_confirmation','disputed') HAVING count(*) > 0
    UNION ALL
    SELECT 7, 'wallet_balance', 'The wallet balance is not zero.'
      FROM public.communities WHERE id = p_community_id AND wallet_balance <> 0
    UNION ALL
    SELECT 8, 'active_subscription', 'A subscription is still active.'
      FROM public.community_subscriptions WHERE community_id = p_community_id AND status = 'active' HAVING count(*) > 0
  ) b;
$$;

-- ---------------------------------------------------------------- 8. account deletion (AUTH-02/04/05/07/10/14, DB-03, DB-15)
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS deletion_requested_by text CHECK (deletion_requested_by IN ('self','admin')),
  ADD COLUMN IF NOT EXISTS deletion_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS deletion_next_attempt_at timestamptz;
ALTER TABLE public.communities ADD COLUMN IF NOT EXISTS deletion_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS deletion_next_attempt_at timestamptz;
ALTER TABLE public.communities ALTER COLUMN owner_id DROP NOT NULL;
ALTER TABLE public.communities DROP CONSTRAINT IF EXISTS communities_live_has_owner;
ALTER TABLE public.communities ADD CONSTRAINT communities_live_has_owner CHECK (owner_id IS NOT NULL OR closed_at IS NOT NULL);
ALTER TABLE public.event_cancellation_jobs ALTER COLUMN initiated_by DROP NOT NULL;
ALTER TABLE public.event_cancellation_jobs DROP CONSTRAINT event_cancellation_jobs_initiated_by_fkey,
  ADD CONSTRAINT event_cancellation_jobs_initiated_by_fkey FOREIGN KEY (initiated_by) REFERENCES public.profiles(id) ON DELETE SET NULL;
UPDATE public.registrations r SET checked_in_by = NULL
  WHERE checked_in_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = r.checked_in_by);
ALTER TABLE public.registrations DROP CONSTRAINT IF EXISTS registrations_checked_in_by_fkey,
  ADD CONSTRAINT registrations_checked_in_by_fkey FOREIGN KEY (checked_in_by) REFERENCES public.profiles(id) ON DELETE SET NULL;

-- Proof of consent outlives the account, without naming the person.
ALTER TABLE public.consent_log ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE public.consent_log ADD COLUMN IF NOT EXISTS subject_ref text;
ALTER TABLE public.consent_log DROP CONSTRAINT consent_log_user_id_fkey,
  ADD CONSTRAINT consent_log_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION public.start_account_deletion(p_user_id uuid, p_actor_id uuid, p_details jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v public.profiles%ROWTYPE; v_blockers jsonb; v_self boolean := p_user_id = p_actor_id;
BEGIN
  SELECT * INTO v FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'user_not_found'); END IF;
  IF v.deletion_grace_started_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'already', true, 'grace_started_at', v.deletion_grace_started_at);
  END IF;
  v_blockers := public.account_deletion_blockers(p_user_id);
  IF v_blockers <> '[]'::jsonb THEN RETURN jsonb_build_object('ok', false, 'error', 'blocked', 'blockers', v_blockers); END IF;
  UPDATE public.profiles SET deletion_grace_started_at = now(), deletion_requested_by = CASE WHEN v_self THEN 'self' ELSE 'admin' END,
    deletion_attempts = 0, deletion_next_attempt_at = NULL, deletion_purging_at = NULL WHERE id = p_user_id;
  DELETE FROM auth.refresh_tokens WHERE user_id = p_user_id::text;
  DELETE FROM auth.sessions WHERE user_id = p_user_id;
  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (p_actor_id, CASE WHEN v_self THEN 'deletion_requested' ELSE 'deletion_grace_started_by_admin' END, 'user', p_user_id,
          COALESCE(p_details, '{}'::jsonb) || jsonb_build_object('grace_days', 30));
  RETURN jsonb_build_object('ok', true, 'grace_started_at', now());
END $$;

-- Restoring and purging take the same row lock, so only one can win.
CREATE OR REPLACE FUNCTION public.cancel_account_deletion(p_user_id uuid, p_actor_id uuid, p_details jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v public.profiles%ROWTYPE;
BEGIN
  SELECT * INTO v FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'user_not_found'); END IF;
  IF v.deletion_grace_started_at IS NULL THEN RETURN jsonb_build_object('ok', true, 'cancelled', false); END IF;
  IF v.deletion_purging_at > now() - interval '30 minutes' THEN RETURN jsonb_build_object('ok', false, 'error', 'purging'); END IF;
  UPDATE public.profiles SET deletion_grace_started_at = NULL, deletion_purging_at = NULL, deletion_requested_by = NULL,
    deletion_attempts = 0, deletion_next_attempt_at = NULL WHERE id = p_user_id;
  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (p_actor_id, CASE WHEN p_actor_id = p_user_id THEN 'deletion_cancelled' ELSE 'deletion_cancelled_by_admin' END, 'user', p_user_id,
          COALESCE(p_details, '{}'::jsonb));
  RETURN jsonb_build_object('ok', true, 'cancelled', true);
END $$;

-- Skipped accounts wait their turn again instead of filling every batch, and a
-- claim left by a crashed run expires after 30 minutes.
CREATE OR REPLACE FUNCTION public.claim_due_deletions(p_limit integer DEFAULT 50)
RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $$
  WITH due AS (
    SELECT id FROM public.profiles
    WHERE deletion_grace_started_at <= now() - interval '30 days'
      AND (deletion_purging_at IS NULL OR deletion_purging_at < now() - interval '30 minutes')
      AND COALESCE(deletion_next_attempt_at, '-infinity') <= now()
    ORDER BY deletion_attempts, deletion_grace_started_at LIMIT p_limit FOR UPDATE SKIP LOCKED)
  UPDATE public.profiles p SET deletion_purging_at = now() FROM due WHERE p.id = due.id RETURNING p.id;
$$;
CREATE OR REPLACE FUNCTION public.claim_due_community_deletions(p_limit integer DEFAULT 50)
RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $$
  WITH due AS (
    SELECT id FROM public.communities
    WHERE deletion_grace_started_at <= now() - interval '30 days' AND closed_at IS NULL
      AND (deletion_purging_at IS NULL OR deletion_purging_at < now() - interval '30 minutes')
      AND COALESCE(deletion_next_attempt_at, '-infinity') <= now()
    ORDER BY deletion_attempts, deletion_grace_started_at LIMIT p_limit FOR UPDATE SKIP LOCKED)
  UPDATE public.communities c SET deletion_purging_at = now() FROM due WHERE c.id = due.id RETURNING c.id;
$$;
CREATE OR REPLACE FUNCTION public.release_deletion_claim(p_kind text, p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF p_kind = 'account' THEN
    UPDATE public.profiles SET deletion_purging_at = NULL, deletion_attempts = deletion_attempts + 1,
      deletion_next_attempt_at = now() + LEAST(interval '1 hour' * power(2, LEAST(deletion_attempts, 5)), interval '24 hours') WHERE id = p_id;
  ELSE
    UPDATE public.communities SET deletion_purging_at = NULL, deletion_attempts = deletion_attempts + 1,
      deletion_next_attempt_at = now() + LEAST(interval '1 hour' * power(2, LEAST(deletion_attempts, 5)), interval '24 hours') WHERE id = p_id;
  END IF;
END $$;

DO $$
DECLARE d text := pg_get_functiondef('public.detach_user_financial_links'::regproc); n text;
BEGIN
  n := replace(d, '  RETURN jsonb_build_object(
    ''payment_sales''', '  -- Links and text left in operational tables.
  UPDATE public.registrations SET checked_in_by = NULL WHERE checked_in_by = p_user_id;
  UPDATE public.payout_transfers SET recorded_by_admin = NULLIF(recorded_by_admin, p_user_id),
    confirmed_by_user = NULLIF(confirmed_by_user, p_user_id), resolved_by_admin = NULLIF(resolved_by_admin, p_user_id)
    WHERE p_user_id IN (recorded_by_admin, confirmed_by_user, resolved_by_admin);
  UPDATE public.app_security_config SET updated_by = NULL WHERE updated_by = p_user_id;
  UPDATE public.profiles SET suspended_by = NULL WHERE suspended_by = p_user_id;
  UPDATE public.organizer_activity SET
      target_id = NULLIF(target_id, p_user_id),
      summary = replace(replace(summary, COALESCE(v_email, ''__no_email__''), ''[redacted]''), p_user_id::text, ''[redacted]''),
      details = replace(replace(details::text, COALESCE(v_email, ''__no_email__''), ''[redacted]''), p_user_id::text, ''[redacted]'')::jsonb
    WHERE target_id = p_user_id OR concat(summary, details::text) LIKE ANY (ARRAY[''%'' || p_user_id || ''%'', ''%'' || v_email || ''%'']);
  UPDATE public.admin_alerts SET details = replace(replace(details::text, COALESCE(v_email, ''__no_email__''), ''[redacted]''), p_user_id::text, ''[redacted]'')::jsonb
    WHERE details::text LIKE ANY (ARRAY[''%'' || p_user_id || ''%'', ''%'' || v_email || ''%'']);
  UPDATE public.notifications SET body = replace(body, COALESCE(v_email, ''__no_email__''), ''[redacted]''),
      payload = replace(replace(payload::text, COALESCE(v_email, ''__no_email__''), ''[redacted]''), p_user_id::text, ''[redacted]'')::jsonb
    WHERE concat(body, payload::text) LIKE ANY (ARRAY[''%'' || p_user_id || ''%'', ''%'' || v_email || ''%'']);
  UPDATE public.content_reports SET
      reason = replace(replace(reason, COALESCE(v_email, ''__no_email__''), ''[redacted]''), p_user_id::text, ''[redacted]''),
      details = replace(replace(details, COALESCE(v_email, ''__no_email__''), ''[redacted]''), p_user_id::text, ''[redacted]''),
      target_id = CASE WHEN target_type = ''user'' AND target_id = p_user_id THEN NULL ELSE target_id END,
      evidence = replace(replace((CASE WHEN target_user_id = p_user_id THEN (CASE WHEN target_type = ''user'' THEN evidence - ''title'' ELSE evidence END) - ''username'' ELSE evidence END)::text, COALESCE(v_email, ''__no_email__''), ''[redacted]''), p_user_id::text, ''[redacted]'')::jsonb
    WHERE target_user_id = p_user_id OR (target_type = ''user'' AND target_id = p_user_id)
       OR concat(reason, details, evidence::text) LIKE ANY (ARRAY[''%'' || p_user_id || ''%'', ''%'' || v_email || ''%'']);
  -- Invitations sent to the address, and contact details of a closed community.
  DELETE FROM public.organizer_access_grants WHERE lower(email) = lower(v_email);
  UPDATE public.communities SET owner_id = NULL, contact_email = NULL, contact_phone = NULL
    WHERE owner_id = p_user_id AND closed_at IS NOT NULL;

  RETURN jsonb_build_object(
    ''payment_sales''');
  IF n = d THEN RAISE EXCEPTION 'detach_user_financial_links changed'; END IF;
  EXECUTE n;
  d := pg_get_functiondef('public.delete_user_auth_cascade'::regproc);
  n := replace(d, 'WHERE owner_id = p_user_id) THEN', 'WHERE owner_id = p_user_id AND closed_at IS NULL) THEN');
  n := replace(n, 'DELETE FROM public.consent_log WHERE user_id = p_user_id;',
    'UPDATE public.consent_log SET subject_ref = encode(sha256(convert_to(p_user_id::text, ''UTF8'')), ''hex''), user_id = NULL WHERE user_id = p_user_id;');
  IF position('subject_ref' IN n) = 0 OR position('closed_at IS NULL' IN n) = 0 THEN RAISE EXCEPTION 'delete_user_auth_cascade changed'; END IF;
  EXECUTE n;
END $$;
ALTER TABLE public.content_reports ALTER COLUMN target_id DROP NOT NULL;

-- The whole purge is one transaction: everything is removed, or nothing is.
CREATE OR REPLACE FUNCTION public.purge_account(p_user_id uuid, p_avatar_public_id text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v public.profiles%ROWTYPE; v_blockers jsonb;
BEGIN
  SELECT * INTO v FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'already_gone'); END IF;
  IF v.deletion_purging_at IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_claimed'); END IF;
  IF v.deletion_grace_started_at IS NULL OR v.deletion_grace_started_at > now() - interval '30 days' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'grace_not_finished');
  END IF;
  v_blockers := public.account_deletion_blockers(p_user_id);
  IF v_blockers <> '[]'::jsonb THEN RETURN jsonb_build_object('ok', false, 'reason', 'blocked', 'blockers', v_blockers); END IF;
  IF NOT public.delete_user_auth_cascade(p_user_id) THEN RAISE EXCEPTION 'The sign-in account was not found'; END IF;
  IF p_avatar_public_id IS NOT NULL THEN INSERT INTO public.media_cleanup_jobs (public_id, status) VALUES (p_avatar_public_id, 'pending'); END IF;
  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (NULL, 'account_purged', 'user', NULL, jsonb_build_object('grace_days', 30, 'requested_by', v.deletion_requested_by));
  RETURN jsonb_build_object('ok', true);
END $$;

-- ---------------------------------------------------------------- 9. community closure (TIX-09, AUTH-02)
CREATE OR REPLACE FUNCTION public.schedule_community_closure(p_community_id uuid, p_actor_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v public.communities%ROWTYPE; v_blockers jsonb;
BEGIN
  SELECT * INTO v FROM public.communities WHERE id = p_community_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'not_found'); END IF;
  IF v.closed_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'already_closed'); END IF;
  IF v.deletion_grace_started_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'already_scheduled'); END IF;
  v_blockers := public.community_closure_blockers(p_community_id);
  IF v_blockers <> '[]'::jsonb THEN RETURN jsonb_build_object('ok', false, 'error', 'blocked', 'blockers', v_blockers); END IF;
  UPDATE public.communities SET deletion_grace_started_at = now(), is_hidden_before_deletion = is_hidden, is_hidden = true,
    deletion_attempts = 0, deletion_next_attempt_at = NULL WHERE id = p_community_id;
  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (p_actor_id, 'community_closure_scheduled_by_admin', 'community', p_community_id, jsonb_build_object('community_name', v.name, 'grace_days', 30));
  IF v.owner_id IS NOT NULL THEN
    INSERT INTO public.notifications (user_id, type, title, body, payload) VALUES (v.owner_id, 'community_closure', 'Community closure scheduled',
      '"' || v.name || '" will close in 30 days. Contact support if you want to keep it.', jsonb_build_object('type', 'community', 'id', v.id));
  END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

CREATE OR REPLACE FUNCTION public.cancel_community_closure(p_community_id uuid, p_actor_id uuid, p_by text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v public.communities%ROWTYPE;
BEGIN
  SELECT * INTO v FROM public.communities WHERE id = p_community_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'not_found'); END IF;
  IF v.closed_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'already_closed'); END IF;
  IF v.deletion_grace_started_at IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'not_scheduled'); END IF;
  IF v.deletion_purging_at > now() - interval '30 minutes' THEN RETURN jsonb_build_object('ok', false, 'error', 'closing'); END IF;
  UPDATE public.communities SET deletion_grace_started_at = NULL, deletion_purging_at = NULL, deletion_attempts = 0, deletion_next_attempt_at = NULL,
    is_hidden = COALESCE(is_hidden_before_deletion, false), is_hidden_before_deletion = NULL WHERE id = p_community_id;
  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (p_actor_id, 'community_closure_cancelled_by_' || CASE WHEN p_by = 'admin' THEN 'admin' ELSE 'owner' END, 'community', p_community_id, '{}'::jsonb);
  RETURN jsonb_build_object('ok', true);
END $$;

-- Closing keeps every event, booking and financial row. Only access, bank
-- details and memberships end.
CREATE OR REPLACE FUNCTION public.close_community(p_community_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v public.communities%ROWTYPE; v_blockers jsonb;
BEGIN
  SELECT * INTO v FROM public.communities WHERE id = p_community_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_found'); END IF;
  IF v.closed_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'already_closed'); END IF;
  IF v.deletion_purging_at IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_claimed'); END IF;
  IF v.deletion_grace_started_at IS NULL OR v.deletion_grace_started_at > now() - interval '30 days' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'grace_not_finished');
  END IF;
  v_blockers := public.community_closure_blockers(p_community_id);
  IF v_blockers <> '[]'::jsonb THEN RETURN jsonb_build_object('ok', false, 'reason', 'blocked', 'blockers', v_blockers); END IF;
  UPDATE public.community_beneficiaries SET account_holder = '[redacted]', bank_account_number = '[redacted]', bank_ifsc = '[redacted]',
    label = '', is_active = false WHERE community_id = p_community_id;
  UPDATE public.communities SET closed_at = now(), deletion_grace_started_at = NULL, deletion_purging_at = NULL,
    is_hidden = true, is_hidden_before_deletion = NULL WHERE id = p_community_id;
  DELETE FROM public.community_members WHERE community_id = p_community_id;
  DELETE FROM public.join_requests WHERE community_id = p_community_id;
  INSERT INTO public.audit_log (action, target_type, target_id, details)
  VALUES ('community_closed', 'community', p_community_id, jsonb_build_object('community_name', v.name));
  RETURN jsonb_build_object('ok', true);
END $$;

-- ---------------------------------------------------------------- 10. event cancellation cannot get stuck (DB-02)
CREATE OR REPLACE FUNCTION public.advance_cancellation_jobs()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE j record; v_done int := 0; v_failed jsonb := '[]'::jsonb;
BEGIN
  FOR j IN SELECT id FROM public.event_cancellation_jobs WHERE status <> 'completed' ORDER BY updated_at LIMIT 100 LOOP
    BEGIN
      PERFORM public.update_cancellation_job_progress(j.id); v_done := v_done + 1;
    EXCEPTION WHEN OTHERS THEN v_failed := v_failed || jsonb_build_object('job_id', j.id, 'error', SQLERRM);
    END;
  END LOOP;
  RETURN jsonb_build_object('advanced', v_done, 'failed', v_failed);
END $$;

-- ---------------------------------------------------------------- 11. worker health (AUTH-12, REC-09, DEP-06)
CREATE TABLE IF NOT EXISTS public.worker_health (
  worker text PRIMARY KEY,
  max_silence interval NOT NULL,
  last_success_at timestamptz,
  last_failure_at timestamptz,
  last_error text,
  monitored_since timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.worker_health ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.worker_health FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.worker_health TO authenticated;
GRANT ALL ON public.worker_health TO service_role;
DROP POLICY IF EXISTS worker_health_admin_read ON public.worker_health;
CREATE POLICY worker_health_admin_read ON public.worker_health FOR SELECT USING (public.is_admin_user());
INSERT INTO public.worker_health (worker, max_silence) VALUES ('reconcile-payments', '15 minutes'),
  ('process-cancellation-queue', '15 minutes'), ('purge-deleted-accounts', '3 hours') ON CONFLICT (worker) DO NOTHING;

CREATE OR REPLACE FUNCTION public.record_worker_run(p_worker text, p_ok boolean, p_error text DEFAULT NULL)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $$
  UPDATE public.worker_health SET
    last_success_at = CASE WHEN p_ok THEN now() ELSE last_success_at END,
    last_failure_at = CASE WHEN p_ok THEN last_failure_at ELSE now() END,
    last_error = CASE WHEN p_ok THEN NULL ELSE left(p_error, 300) END
  WHERE worker = p_worker;
$$;

CREATE OR REPLACE FUNCTION public.check_worker_health()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE w record; v_late int := 0; v_title text;
BEGIN
  FOR w IN SELECT *, COALESCE(last_success_at, monitored_since) < now() - max_silence AS late FROM public.worker_health LOOP
    v_title := 'Background job ' || w.worker || ' has stopped succeeding';
    IF w.late THEN
      v_late := v_late + 1;
      INSERT INTO public.admin_alerts (severity, category, title, details)
      SELECT 'critical', 'ops', v_title, jsonb_build_object('worker', w.worker, 'last_success_at', w.last_success_at, 'last_error', w.last_error)
      WHERE NOT EXISTS (SELECT 1 FROM public.admin_alerts WHERE title = v_title AND status IN ('open','acknowledged'));
    ELSE
      UPDATE public.admin_alerts SET status = 'resolved', details = COALESCE(details, '{}'::jsonb) || jsonb_build_object('resolved_by', 'job succeeded', 'recovered_at', w.last_success_at)
      WHERE title = v_title AND status IN ('open','acknowledged');
    END IF;
  END LOOP;
  RETURN v_late;
END $$;

DO $$
DECLARE v_missing text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule('check-worker-health', '*/5 * * * *', 'select public.check_worker_health()');
    PERFORM cron.schedule('prune-rate-limits', '41 * * * *', $c$delete from public.rate_limits where window_start < now() - interval '1 day'$c$);
    -- Always scheduled. Without its Vault secrets it does nothing useful, and
    -- check_worker_health() reports that instead of nobody ever noticing.
    PERFORM cron.schedule('purge-deleted-accounts', '17 * * * *', $c$select net.http_post(
      url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url' limit 1) || '/functions/v1/purge-deleted-accounts',
      headers := jsonb_build_object('Content-Type', 'application/json',
        'x-purge-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'purge_secret' limit 1)),
      body := '{}'::jsonb, timeout_milliseconds := 120000)$c$);
  END IF;
END $$;

-- ---------------------------------------------------------------- 12. notices (TIX-19)
CREATE OR REPLACE FUNCTION public.notify_registration()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF NEW.user_id IS NULL THEN RETURN NEW; END IF;
  INSERT INTO public.notifications (user_id, type, title, body, payload)
  SELECT NEW.user_id, 'registration_confirmed', 'Registration confirmed', 'You are registered for "' || e.title || '".',
         jsonb_build_object('type', 'event', 'id', NEW.event_id)
  FROM public.events e WHERE e.id = NEW.event_id;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'registration notice failed: %', SQLERRM; -- a notice never undoes a booking
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_notify_registration ON public.registrations;
CREATE TRIGGER trg_notify_registration AFTER INSERT ON public.registrations FOR EACH ROW
  WHEN (NEW.status = 'confirmed') EXECUTE FUNCTION public.notify_registration();
DROP TRIGGER IF EXISTS trg_notify_registration_confirmed ON public.registrations;
CREATE TRIGGER trg_notify_registration_confirmed AFTER UPDATE OF status ON public.registrations FOR EACH ROW
  WHEN (NEW.status = 'confirmed' AND OLD.status NOT IN ('confirmed','attended')) EXECUTE FUNCTION public.notify_registration();

-- ---------------------------------------------------------------- 13. indexes and constraints (DB-06, DB-17, DB-18)
DROP INDEX IF EXISTS public.idx_audit_log_payment;
DROP INDEX IF EXISTS public.idx_profiles_username;
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.conrelid::regclass AS t, cl.relname, a.attname FROM pg_constraint c
      JOIN pg_class cl ON cl.oid = c.conrelid
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
        AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1]) LOOP
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %s (%I)', left('fk_' || r.relname || '_' || r.attname, 63), r.t, r.attname);
  END LOOP;
  FOR r IN SELECT conrelid::regclass AS t, conname AS attname FROM pg_constraint
           WHERE NOT convalidated AND connamespace = 'public'::regnamespace AND contype IN ('c','f') LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', r.t, r.attname);
    EXCEPTION WHEN check_violation OR foreign_key_violation THEN
      RAISE WARNING 'Constraint % on % still has old rows that break it', r.attname, r.t;
    END;
  END LOOP;
END $$;

-- ---------------------------------------------------------------- 13b. media lifecycle (FEAT-01, FEAT-24)
-- Whatever replaces or removes an image, the old file is queued here. The worker
-- deletes a file only after checking that nothing uses it any more.
ALTER TABLE public.media_cleanup_jobs ADD COLUMN IF NOT EXISTS resource_type text NOT NULL DEFAULT 'image'
  CHECK (resource_type IN ('image', 'video'));

-- 'https://res.cloudinary.com/<cloud>/image/upload/v1/<folder>/<name>.jpg' -> '<folder>/<name>'
CREATE OR REPLACE FUNCTION public.media_path(p_url text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO '' AS $$
  SELECT CASE WHEN p_url ~ '^https://res\.cloudinary\.com/[^/]+/(image|video)/upload/(.*/)?v[0-9]+/.+'
    THEN regexp_replace(regexp_replace(split_part(p_url, '?', 1), '^.*?/upload/(.*?/)?v[0-9]+/', ''), '\.[A-Za-z0-9]+$', '') END;
$$;

CREATE OR REPLACE FUNCTION public.media_in_use(p_public_id text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles WHERE public.media_path(avatar_url) = p_public_id)
      OR EXISTS (SELECT 1 FROM public.communities WHERE p_public_id IN (public.media_path(banner_url), public.media_path(community_avatar_url)))
      OR EXISTS (SELECT 1 FROM public.events WHERE p_public_id IN (public.media_path(image_url), public.media_path(video_url)))
      OR EXISTS (SELECT 1 FROM public.media WHERE p_public_id IN (public.media_path(url), public.media_path(thumbnail_url)))
      -- Kept while it is evidence for a report.
      OR EXISTS (SELECT 1 FROM public.content_reports WHERE public.media_path(evidence ->> 'image_url') = p_public_id);
$$;

CREATE OR REPLACE FUNCTION public.queue_replaced_media()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE k text; v_old text; v_new text;
BEGIN
  FOREACH k IN ARRAY TG_ARGV LOOP
    v_old := to_jsonb(OLD) ->> k;
    v_new := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(NEW) ->> k END;
    IF v_old IS DISTINCT FROM v_new AND public.media_path(v_old) IS NOT NULL THEN
      INSERT INTO public.media_cleanup_jobs (public_id, resource_type)
      VALUES (public.media_path(v_old), CASE WHEN v_old LIKE '%/video/upload/%' THEN 'video' ELSE 'image' END);
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

-- Images shown to other people come from our own media store (or, for a profile
-- photo, from the Google account it was signed up with).
CREATE OR REPLACE FUNCTION public.guard_media_source()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $$
DECLARE k text; v text;
BEGIN
  FOREACH k IN ARRAY TG_ARGV LOOP
    v := NULLIF(to_jsonb(NEW) ->> k, '');
    IF v IS NOT NULL AND (TG_OP = 'INSERT' OR v IS DISTINCT FROM to_jsonb(OLD) ->> k)
       AND v !~ '^https://res\.cloudinary\.com/'
       AND NOT (k = 'avatar_url' AND v ~ '^https://[a-z0-9]+\.googleusercontent\.com/') THEN
      RAISE EXCEPTION 'Images and videos must be uploaded through the app.' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('profiles', $a$'avatar_url'$a$), ('communities', $a$'banner_url','community_avatar_url'$a$),
      ('events', $a$'image_url','video_url'$a$), ('media', $a$'url','thumbnail_url'$a$)) v(t, cols) LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_queue_replaced_media ON public.%I', r.t);
    EXECUTE format('CREATE TRIGGER trg_queue_replaced_media AFTER UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.queue_replaced_media(%s)', r.t, r.cols);
    EXECUTE format('DROP TRIGGER IF EXISTS trg_guard_media_source ON public.%I', r.t);
    EXECUTE format('CREATE TRIGGER trg_guard_media_source BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.guard_media_source(%s)', r.t, r.cols);
  END LOOP;
END $$;

-- ---------------------------------------------------------------- 13c. community contact and application notices (FEAT-16, FEAT-18, FEAT-21)
-- The contact a community publishes is public, also to signed-out visitors.
DO $$
DECLARE d text := pg_get_functiondef('public.get_public_community_by_id(uuid)'::regprocedure); n text;
BEGIN
  n := replace(replace(d, 'deleted_at timestamp with time zone)', 'deleted_at timestamp with time zone, contact_email text, contact_phone text)'),
               E'    c.deleted_at\n  FROM', E'    c.deleted_at,\n    c.contact_email,\n    c.contact_phone\n  FROM');
  IF n NOT LIKE '%c.contact_phone%' OR n NOT LIKE '%contact_phone text)%' THEN RAISE EXCEPTION 'get_public_community_by_id changed'; END IF;
  DROP FUNCTION public.get_public_community_by_id(uuid);
  EXECUTE n;
  d := pg_get_functiondef('public.get_public_communities'::regproc);
  n := replace(d, '1), 100)', '1), 1000)');
  IF n = d THEN RAISE EXCEPTION 'get_public_communities changed'; END IF;
  EXECUTE n;
END $$;
REVOKE ALL ON FUNCTION public.get_public_community_by_id(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_community_by_id(uuid) TO anon, authenticated, service_role;
GRANT SELECT (contact_email, contact_phone) ON public.communities TO anon;

-- The applicant is told inside the app, whether or not the email arrives.
CREATE OR REPLACE FUNCTION public.notify_application_decision()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  INSERT INTO public.notifications (user_id, type, title, body, payload)
  VALUES (NEW.user_id, 'community_application',
    CASE NEW.status WHEN 'approved' THEN 'Community approved' ELSE 'Community application update' END,
    CASE NEW.status WHEN 'approved' THEN '"' || NEW.community_name || '" is approved. You can now create events.'
      ELSE '"' || NEW.community_name || '" was not approved. ' || COALESCE(NEW.rejection_reason, 'You can update it and apply again.') END,
    CASE WHEN NEW.community_id IS NOT NULL THEN jsonb_build_object('type', 'community', 'id', NEW.community_id) ELSE '{}'::jsonb END);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_notify_application_decision ON public.community_applications;
CREATE TRIGGER trg_notify_application_decision AFTER UPDATE OF status ON public.community_applications
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('approved', 'rejected') AND NEW.user_id IS NOT NULL)
  EXECUTE FUNCTION public.notify_application_decision();

-- ---------------------------------------------------------------- 13d. pause switch for new sales (DEP-04)
-- Stops new bookings everywhere while a release or an incident is handled.
-- Payments already started, cancellations and refunds continue.
ALTER TABLE public.app_security_config ADD COLUMN IF NOT EXISTS sales_paused boolean NOT NULL DEFAULT false;

DO $$
DECLARE d text := pg_get_functiondef('public.community_sales_block_reason'::regproc); n text;
BEGIN
  n := replace(d, 'SELECT CASE', $r$SELECT CASE
    WHEN (SELECT s.sales_paused FROM public.app_security_config s LIMIT 1) THEN 'sales_paused'$r$);
  IF n = d THEN RAISE EXCEPTION 'community_sales_block_reason changed'; END IF;
  EXECUTE n;
END $$;

CREATE OR REPLACE FUNCTION public.admin_set_sales_paused(p_paused boolean, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF NOT public.is_admin_user() THEN RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501'; END IF;
  IF length(btrim(COALESCE(p_reason, ''))) < 5 THEN RAISE EXCEPTION 'A reason of at least 5 characters is required.' USING ERRCODE = '22023'; END IF;
  UPDATE public.app_security_config SET sales_paused = p_paused, updated_at = now(), updated_by = auth.uid() WHERE sales_paused IS DISTINCT FROM p_paused;
  IF FOUND THEN
    INSERT INTO public.audit_log (actor_id, action, target_type, details)
    VALUES (auth.uid(), CASE WHEN p_paused THEN 'sales_paused' ELSE 'sales_resumed' END, 'platform', jsonb_build_object('reason', btrim(p_reason)));
  END IF;
  RETURN jsonb_build_object('ok', true, 'sales_paused', p_paused);
END $$;
REVOKE ALL ON FUNCTION public.admin_set_sales_paused(boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_sales_paused(boolean, text) TO authenticated;

-- ---------------------------------------------------------------- 14. who may call these
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS f FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (
      'media_in_use','queue_replaced_media','notify_application_decision','username_available','community_name_available','account_deletion_blockers','community_closure_blockers','start_account_deletion',
      'cancel_account_deletion','claim_due_deletions','claim_due_community_deletions','release_deletion_claim','purge_account',
      'schedule_community_closure','cancel_community_closure','close_community','advance_cancellation_jobs','record_worker_run',
      'check_worker_health','check_rate_limit','detach_user_financial_links','delete_user_auth_cascade') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', r.f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.f);
  END LOOP;
  REVOKE ALL ON FUNCTION public.guard_username(), public.sync_profile_email(), public.block_payment_delete(), public.notify_registration() FROM PUBLIC, anon, authenticated;
  REVOKE ALL ON FUNCTION public.get_my_account_status() FROM PUBLIC, anon;
  GRANT EXECUTE ON FUNCTION public.get_my_account_status() TO authenticated;
  GRANT EXECUTE ON FUNCTION public.is_valid_username(text), public.norm_name(text), public.is_community_frozen(uuid) TO authenticated, service_role;
END $$;
