-- ============================================================================
-- CLUVO — Organizer scoped access: grants, activity log, permission helpers,
-- RLS additions, activity triggers and check-in scanner tracking.
--
-- Delegated organizer access lives in organizer_access_grants (never in
-- community_members), so customer membership/roles and all customer apps stay
-- untouched.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Tables
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.organizer_access_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id UUID NOT NULL REFERENCES public.communities(id) ON DELETE CASCADE,
  event_id UUID REFERENCES public.events(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  user_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
  permissions TEXT[] NOT NULL,
  granted_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoked_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ,
  CONSTRAINT organizer_access_grants_email_lower CHECK (email = lower(btrim(email)) AND email <> ''),
  CONSTRAINT organizer_access_grants_permissions_nonempty CHECK (cardinality(permissions) > 0),
  CONSTRAINT organizer_access_grants_permissions_valid CHECK (
    permissions <@ ARRAY[
      'events.view','events.create','events.edit','events.cancel',
      'check_in.scan','check_in.view',
      'members.view','members.manage',
      'media.manage',
      'payout.view','payout.manage',
      'community.edit',
      'discussions.moderate',
      'refunds.manage'
    ]::TEXT[]
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS organizer_access_grants_active_unique
  ON public.organizer_access_grants (
    community_id,
    lower(email),
    COALESCE(event_id, '00000000-0000-0000-0000-000000000000'::UUID)
  )
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_access_grants_user ON public.organizer_access_grants(user_id);
CREATE INDEX IF NOT EXISTS idx_access_grants_community ON public.organizer_access_grants(community_id);
CREATE INDEX IF NOT EXISTS idx_access_grants_event ON public.organizer_access_grants(event_id);
CREATE INDEX IF NOT EXISTS idx_access_grants_email ON public.organizer_access_grants(lower(email));

CREATE TABLE IF NOT EXISTS public.organizer_activity (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  community_id UUID NOT NULL REFERENCES public.communities(id) ON DELETE CASCADE,
  actor_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id UUID,
  summary TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_organizer_activity_community_created
  ON public.organizer_activity(community_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_organizer_activity_actor_created
  ON public.organizer_activity(community_id, actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_organizer_activity_action
  ON public.organizer_activity(community_id, action);

ALTER TABLE public.organizer_access_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organizer_activity ENABLE ROW LEVEL SECURITY;

-- No client policies: all reads/writes go through service-role edge functions.
REVOKE ALL ON public.organizer_access_grants FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.organizer_activity FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.organizer_access_grants TO service_role;
GRANT ALL ON public.organizer_activity TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Scan attribution
-- ----------------------------------------------------------------------------

ALTER TABLE public.registrations
  ADD COLUMN IF NOT EXISTS checked_in_by UUID;

-- ----------------------------------------------------------------------------
-- 3. Self-join must never carry permissions (privilege escalation guard)
-- ----------------------------------------------------------------------------

DROP POLICY IF EXISTS community_members_self_insert ON public.community_members;
CREATE POLICY community_members_self_insert ON public.community_members
  FOR INSERT WITH CHECK (
    (
      user_id = auth.uid()
      AND role = 'MEMBER'
      AND permissions = '{}'::JSONB
      AND public.is_community_accepting_members(community_id)
    )
    OR COALESCE(public.is_admin_user(), false)
  );

-- ----------------------------------------------------------------------------
-- 4. Permission helpers
-- ----------------------------------------------------------------------------

-- Internal helper taking an explicit user id (used by RPCs called from edge
-- functions with service role, and by the public wrappers below).
CREATE OR REPLACE FUNCTION public.user_has_community_permission(
  p_user_id UUID,
  p_community_id UUID,
  p_permission TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT p_user_id IS NOT NULL AND p_permission IS NOT NULL AND (
    EXISTS (
      SELECT 1 FROM public.communities c
      WHERE c.id = p_community_id AND c.owner_id = p_user_id
    )
    OR EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = p_user_id AND p.is_admin = TRUE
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
            'discussions.moderate',
            'refunds.manage'
          ))
          OR (cm.role = 'MODERATOR' AND p_permission IN (
            'events.view','events.create','events.edit','events.cancel',
            'check_in.scan','check_in.view',
            'members.view',
            'discussions.moderate',
            'refunds.manage'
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
    )
  );
$$;

CREATE OR REPLACE FUNCTION public.user_has_event_permission(
  p_user_id UUID,
  p_event_id UUID,
  p_permission TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT p_user_id IS NOT NULL AND p_permission IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.events e
    WHERE e.id = p_event_id
      AND (
        public.user_has_community_permission(p_user_id, e.community_id, p_permission)
        OR EXISTS (
          SELECT 1 FROM public.organizer_access_grants g
          WHERE g.event_id = p_event_id
            AND g.user_id = p_user_id
            AND g.revoked_at IS NULL
            AND (g.expires_at IS NULL OR g.expires_at > now())
            AND p_permission = ANY(g.permissions)
        )
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.has_community_permission(
  p_community_id UUID,
  p_permission TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.user_has_community_permission(auth.uid(), p_community_id, p_permission);
$$;

CREATE OR REPLACE FUNCTION public.has_event_permission(
  p_event_id UUID,
  p_permission TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.user_has_event_permission(auth.uid(), p_event_id, p_permission);
$$;

-- Any active relationship (owner, legacy team, or grant of any scope).
CREATE OR REPLACE FUNCTION public.has_any_community_access(p_community_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL AND (
    EXISTS (
      SELECT 1 FROM public.communities c
      WHERE c.id = p_community_id AND c.owner_id = auth.uid()
    )
    OR EXISTS (
      SELECT 1 FROM public.community_members cm
      WHERE cm.community_id = p_community_id
        AND cm.user_id = auth.uid()
        AND cm.role IN ('OWNER', 'ORGANIZER', 'MODERATOR')
    )
    OR EXISTS (
      SELECT 1 FROM public.organizer_access_grants g
      WHERE g.community_id = p_community_id
        AND g.user_id = auth.uid()
        AND g.revoked_at IS NULL
        AND (g.expires_at IS NULL OR g.expires_at > now())
    )
    OR public.is_admin_user()
  );
$$;

-- Registration-scoped helper for payments RLS (SECURITY DEFINER avoids nested
-- RLS evaluation on registrations).
CREATE OR REPLACE FUNCTION public.has_registration_permission(
  p_registration_id UUID,
  p_permission TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.registrations r
    WHERE r.id = p_registration_id
      AND public.user_has_event_permission(auth.uid(), r.event_id, p_permission)
  );
$$;

REVOKE ALL ON FUNCTION public.user_has_community_permission(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.user_has_event_permission(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.user_has_community_permission(UUID, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.user_has_event_permission(UUID, UUID, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.has_community_permission(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.has_event_permission(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.has_any_community_access(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.has_registration_permission(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_community_permission(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_event_permission(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_any_community_access(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_registration_permission(UUID, TEXT) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 5. Additional permissive RLS policies for delegated grants.
--    Existing owner/legacy-team policies stay untouched for compatibility.
-- ----------------------------------------------------------------------------

-- communities: read for anyone with a relation; update for community.edit
DROP POLICY IF EXISTS communities_grant_read ON public.communities;
CREATE POLICY communities_grant_read ON public.communities
  FOR SELECT USING (public.has_any_community_access(id));

DROP POLICY IF EXISTS communities_grant_update ON public.communities;
CREATE POLICY communities_grant_update ON public.communities
  FOR UPDATE USING (public.has_community_permission(id, 'community.edit'))
  WITH CHECK (public.has_community_permission(id, 'community.edit'));

-- community_members: read for members.view / members.manage
DROP POLICY IF EXISTS community_members_grant_read ON public.community_members;
CREATE POLICY community_members_grant_read ON public.community_members
  FOR SELECT USING (
    public.has_community_permission(community_id, 'members.view')
    OR public.has_community_permission(community_id, 'members.manage')
  );

-- events
DROP POLICY IF EXISTS events_grant_select ON public.events;
CREATE POLICY events_grant_select ON public.events
  FOR SELECT USING (
    public.has_community_permission(community_id, 'events.view')
    OR public.has_community_permission(community_id, 'events.create')
    OR public.has_community_permission(community_id, 'events.edit')
    OR public.has_community_permission(community_id, 'events.cancel')
    OR public.has_community_permission(community_id, 'media.manage')
    OR public.has_community_permission(community_id, 'payout.view')
    OR public.has_community_permission(community_id, 'payout.manage')
    OR public.has_community_permission(community_id, 'refunds.manage')
    OR public.has_community_permission(community_id, 'discussions.moderate')
    OR public.has_event_permission(id, 'check_in.scan')
    OR public.has_event_permission(id, 'check_in.view')
  );

DROP POLICY IF EXISTS events_grant_insert ON public.events;
CREATE POLICY events_grant_insert ON public.events
  FOR INSERT WITH CHECK (public.has_community_permission(community_id, 'events.create'));

DROP POLICY IF EXISTS events_grant_update ON public.events;
CREATE POLICY events_grant_update ON public.events
  FOR UPDATE USING (public.has_community_permission(community_id, 'events.edit'))
  WITH CHECK (public.has_community_permission(community_id, 'events.edit'));

DROP POLICY IF EXISTS events_grant_delete ON public.events;
CREATE POLICY events_grant_delete ON public.events
  FOR DELETE USING (public.has_community_permission(community_id, 'events.edit'));

-- registrations: read only for explicit view/finance permissions (not scan-only)
DROP POLICY IF EXISTS registrations_grant_read ON public.registrations;
CREATE POLICY registrations_grant_read ON public.registrations
  FOR SELECT USING (
    public.has_event_permission(event_id, 'check_in.view')
    OR public.has_event_permission(event_id, 'refunds.manage')
    OR public.has_event_permission(event_id, 'payout.view')
    OR public.has_event_permission(event_id, 'payout.manage')
  );

-- payments
DROP POLICY IF EXISTS payments_grant_read ON public.payments;
CREATE POLICY payments_grant_read ON public.payments
  FOR SELECT USING (
    public.has_registration_permission(registration_id, 'payout.view')
    OR public.has_registration_permission(registration_id, 'payout.manage')
    OR public.has_registration_permission(registration_id, 'refunds.manage')
  );

-- payout_items
DROP POLICY IF EXISTS payout_items_grant_read ON public.payout_items;
CREATE POLICY payout_items_grant_read ON public.payout_items
  FOR SELECT USING (
    public.has_community_permission(community_id, 'payout.view')
    OR public.has_community_permission(community_id, 'payout.manage')
  );

-- payment_sales
DROP POLICY IF EXISTS payment_sales_grant_read ON public.payment_sales;
CREATE POLICY payment_sales_grant_read ON public.payment_sales
  FOR SELECT USING (
    public.has_community_permission(community_id, 'payout.view')
    OR public.has_community_permission(community_id, 'payout.manage')
  );

-- media
DROP POLICY IF EXISTS media_grant_select ON public.media;
CREATE POLICY media_grant_select ON public.media
  FOR SELECT USING (
    (mediable_type = 'community' AND public.has_community_permission(mediable_id, 'media.manage'))
    OR (mediable_type = 'event' AND public.has_event_permission(mediable_id, 'media.manage'))
  );

DROP POLICY IF EXISTS media_grant_insert ON public.media;
CREATE POLICY media_grant_insert ON public.media
  FOR INSERT WITH CHECK (
    (mediable_type = 'community' AND public.has_community_permission(mediable_id, 'media.manage'))
    OR (mediable_type = 'event' AND public.has_event_permission(mediable_id, 'media.manage'))
  );

DROP POLICY IF EXISTS media_grant_delete ON public.media;
CREATE POLICY media_grant_delete ON public.media
  FOR DELETE USING (
    (mediable_type = 'community' AND public.has_community_permission(mediable_id, 'media.manage'))
    OR (mediable_type = 'event' AND public.has_event_permission(mediable_id, 'media.manage'))
  );

-- event_messages moderation
DROP POLICY IF EXISTS event_messages_grant_select ON public.event_messages;
CREATE POLICY event_messages_grant_select ON public.event_messages
  FOR SELECT USING (public.has_event_permission(event_id, 'discussions.moderate'));

DROP POLICY IF EXISTS event_messages_grant_update ON public.event_messages;
CREATE POLICY event_messages_grant_update ON public.event_messages
  FOR UPDATE USING (public.has_event_permission(event_id, 'discussions.moderate'));

DROP POLICY IF EXISTS event_messages_grant_delete ON public.event_messages;
CREATE POLICY event_messages_grant_delete ON public.event_messages
  FOR DELETE USING (public.has_event_permission(event_id, 'discussions.moderate'));

-- event_restricted_users moderation
DROP POLICY IF EXISTS event_restricted_users_grant_select ON public.event_restricted_users;
CREATE POLICY event_restricted_users_grant_select ON public.event_restricted_users
  FOR SELECT USING (public.has_event_permission(event_id, 'discussions.moderate'));

DROP POLICY IF EXISTS event_restricted_users_grant_insert ON public.event_restricted_users;
CREATE POLICY event_restricted_users_grant_insert ON public.event_restricted_users
  FOR INSERT WITH CHECK (public.has_event_permission(event_id, 'discussions.moderate'));

DROP POLICY IF EXISTS event_restricted_users_grant_delete ON public.event_restricted_users;
CREATE POLICY event_restricted_users_grant_delete ON public.event_restricted_users
  FOR DELETE USING (public.has_event_permission(event_id, 'discussions.moderate'));

-- ----------------------------------------------------------------------------
-- 6. Activity triggers for direct organizer-web writes
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.log_event_activity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor UUID := auth.uid();
  v_changed JSONB := '{}'::JSONB;
BEGIN
  IF v_actor IS NULL THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.communities c WHERE c.id = CASE WHEN TG_OP = 'DELETE' THEN OLD.community_id ELSE NEW.community_id END) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
    VALUES (
      NEW.community_id, v_actor, 'event.created', 'event', NEW.id,
      'Created event "' || NEW.title || '"',
      jsonb_build_object('title', NEW.title, 'start_date', NEW.start_date, 'status', NEW.status)
    );
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
    VALUES (
      OLD.community_id, v_actor, 'event.deleted', 'event', OLD.id,
      'Deleted event "' || OLD.title || '"',
      jsonb_build_object('title', OLD.title)
    );
    RETURN OLD;
  END IF;

  v_changed := jsonb_strip_nulls(jsonb_build_object(
    'title', CASE WHEN NEW.title IS DISTINCT FROM OLD.title THEN jsonb_build_object('from', OLD.title, 'to', NEW.title) END,
    'description', CASE WHEN NEW.description IS DISTINCT FROM OLD.description THEN jsonb_build_object('from', OLD.description, 'to', NEW.description) END,
    'start_date', CASE WHEN NEW.start_date IS DISTINCT FROM OLD.start_date THEN jsonb_build_object('from', OLD.start_date, 'to', NEW.start_date) END,
    'end_date', CASE WHEN NEW.end_date IS DISTINCT FROM OLD.end_date THEN jsonb_build_object('from', OLD.end_date, 'to', NEW.end_date) END,
    'location', CASE WHEN NEW.location IS DISTINCT FROM OLD.location THEN jsonb_build_object('from', OLD.location, 'to', NEW.location) END,
    'capacity', CASE WHEN NEW.capacity IS DISTINCT FROM OLD.capacity THEN jsonb_build_object('from', OLD.capacity, 'to', NEW.capacity) END,
    'price', CASE WHEN NEW.price IS DISTINCT FROM OLD.price THEN jsonb_build_object('from', OLD.price, 'to', NEW.price) END,
    'status', CASE WHEN NEW.status IS DISTINCT FROM OLD.status THEN jsonb_build_object('from', OLD.status, 'to', NEW.status) END,
    'discussion_enabled', CASE WHEN NEW.discussion_enabled IS DISTINCT FROM OLD.discussion_enabled THEN jsonb_build_object('from', OLD.discussion_enabled, 'to', NEW.discussion_enabled) END,
    'discussion_restricted', CASE WHEN NEW.discussion_restricted IS DISTINCT FROM OLD.discussion_restricted THEN jsonb_build_object('from', OLD.discussion_restricted, 'to', NEW.discussion_restricted) END
  ));

  IF v_changed <> '{}'::JSONB THEN
    INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
    VALUES (
      NEW.community_id, v_actor,
      CASE WHEN NEW.status = 'cancelled' AND OLD.status IS DISTINCT FROM 'cancelled' THEN 'event.cancelled' ELSE 'event.updated' END,
      'event', NEW.id,
      CASE WHEN NEW.status = 'cancelled' AND OLD.status IS DISTINCT FROM 'cancelled'
        THEN 'Cancelled event "' || NEW.title || '"'
        ELSE 'Updated event "' || NEW.title || '"'
      END,
      v_changed
    );
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_events_activity ON public.events;
CREATE TRIGGER trg_events_activity
  AFTER INSERT OR UPDATE OR DELETE ON public.events
  FOR EACH ROW EXECUTE FUNCTION public.log_event_activity();

CREATE OR REPLACE FUNCTION public.log_media_activity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor UUID := auth.uid();
  v_row public.media;
  v_community_id UUID;
BEGIN
  IF v_actor IS NULL THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN v_row := OLD; ELSE v_row := NEW; END IF;

  IF v_row.mediable_type = 'community' THEN
    v_community_id := v_row.mediable_id;
  ELSIF v_row.mediable_type = 'event' THEN
    SELECT community_id INTO v_community_id FROM public.events WHERE id = v_row.mediable_id;
  END IF;
  IF v_community_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.communities c WHERE c.id = v_community_id) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
  VALUES (
    v_community_id,
    v_actor,
    CASE WHEN TG_OP = 'DELETE' THEN 'media.deleted' ELSE 'media.uploaded' END,
    'media',
    v_row.id,
    CASE WHEN TG_OP = 'DELETE' THEN 'Deleted media' ELSE 'Uploaded media' END
      || ' (' || v_row.type || ') for '
      || CASE WHEN v_row.mediable_type = 'community' THEN 'community' ELSE 'event' END,
    jsonb_build_object('media_type', v_row.type, 'mediable_type', v_row.mediable_type, 'mediable_id', v_row.mediable_id)
  );
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_media_activity ON public.media;
CREATE TRIGGER trg_media_activity
  AFTER INSERT OR DELETE ON public.media
  FOR EACH ROW EXECUTE FUNCTION public.log_media_activity();

CREATE OR REPLACE FUNCTION public.log_payout_activity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor UUID := auth.uid();
  v_action TEXT;
  v_summary TEXT;
BEGIN
  IF v_actor IS NULL OR NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.communities c WHERE c.id = NEW.community_id) THEN
    RETURN NEW;
  END IF;
  IF NEW.status = 'success' THEN
    v_action := 'payout.confirmed';
    v_summary := 'Confirmed manual payout';
  ELSIF NEW.status = 'disputed' THEN
    v_action := 'payout.disputed';
    v_summary := 'Disputed manual payout';
  ELSIF NEW.status = 'cancelled' THEN
    v_action := 'payout.cancelled';
    v_summary := 'Cancelled manual payout';
  ELSE
    RETURN NEW;
  END IF;

  INSERT INTO public.organizer_activity (community_id, actor_id, action, target_type, target_id, summary, details)
  VALUES (
    NEW.community_id, v_actor, v_action, 'payout', NEW.id, v_summary,
    jsonb_build_object('amount', NEW.amount, 'status', NEW.status, 'reference', NEW.utr)
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_payout_items_activity ON public.payout_items;
CREATE TRIGGER trg_payout_items_activity
  AFTER UPDATE OF status ON public.payout_items
  FOR EACH ROW EXECUTE FUNCTION public.log_payout_activity();

-- ----------------------------------------------------------------------------
-- 7. Check-in RPC: scanner attribution + activity log
-- ----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.check_in_registration(TEXT);

CREATE OR REPLACE FUNCTION public.check_in_registration(
  p_qr_code TEXT,
  p_checked_in_by UUID DEFAULT NULL
)
RETURNS TABLE (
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
  v_reg RECORD;
  v_name TEXT;
  v_community_id UUID;
BEGIN
  SELECT r.id, r.event_id, r.user_id, r.status, r.checked_in, r.checked_in_at,
         e.title AS event_title, (e.status = 'cancelled') AS event_cancelled,
         e.end_date AS event_end, e.community_id AS community_id
  INTO v_reg
  FROM public.registrations r
  JOIN public.events e ON e.id = r.event_id
  WHERE r.qr_code = p_qr_code
    AND r.deleted_at IS NULL;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'Invalid QR code'::TEXT, NULL::TEXT, NULL::TEXT, NULL::UUID, NULL::UUID, FALSE;
    RETURN;
  END IF;

  v_community_id := v_reg.community_id;

  SELECT COALESCE(
    NULLIF(trim(coalesce(first_name, '') || ' ' || coalesce(last_name, '')), ''),
    username,
    'Unknown'
  ) INTO v_name
  FROM public.profiles WHERE id = v_reg.user_id;

  IF v_reg.event_cancelled THEN
    RETURN QUERY SELECT FALSE, 'Event cancelled'::TEXT, v_name, v_reg.event_title, v_reg.event_id, v_reg.id, FALSE;
    RETURN;
  END IF;

  IF v_reg.status = 'cancelled' THEN
    RETURN QUERY SELECT FALSE, 'Registration cancelled'::TEXT, v_name, v_reg.event_title, v_reg.event_id, v_reg.id, FALSE;
    RETURN;
  END IF;

  IF v_reg.checked_in THEN
    RETURN QUERY SELECT TRUE, 'Already checked in'::TEXT, v_name, v_reg.event_title, v_reg.event_id, v_reg.id, TRUE;
    RETURN;
  END IF;

  IF v_reg.status != 'confirmed' THEN
    RETURN QUERY SELECT FALSE, 'Registration not confirmed'::TEXT, v_name, v_reg.event_title, v_reg.event_id, v_reg.id, FALSE;
    RETURN;
  END IF;

  IF v_reg.event_end IS NOT NULL AND v_reg.event_end < NOW() THEN
    RETURN QUERY SELECT FALSE, 'Event has ended'::TEXT, v_name, v_reg.event_title, v_reg.event_id, v_reg.id, FALSE;
    RETURN;
  END IF;

  UPDATE public.registrations
  SET checked_in = TRUE,
      checked_in_at = NOW(),
      checked_in_by = p_checked_in_by,
      status = 'attended',
      updated_at = NOW()
  WHERE id = v_reg.id;

  INSERT INTO public.organizer_activity (
    community_id, actor_id, action, target_type, target_id, summary, details
  ) VALUES (
    v_community_id,
    p_checked_in_by,
    'check_in.scanned',
    'registration',
    v_reg.id,
    'Scanned ticket for ' || COALESCE(v_name, 'Unknown') || ' — ' || v_reg.event_title,
    jsonb_build_object(
      'event_id', v_reg.event_id,
      'event_title', v_reg.event_title,
      'attendee_name', v_name
    )
  );

  RETURN QUERY SELECT TRUE, 'Checked in successfully'::TEXT, v_name, v_reg.event_title, v_reg.event_id, v_reg.id, FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.check_in_registration(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_in_registration(TEXT, UUID) TO service_role;
