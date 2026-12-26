-- Guard event lifecycle status against direct client writes.
--
-- Repro fixed: a direct REST PATCH on public.events could set
-- status = 'cancelled' (or 'cancelling'/'completed'), bypassing the
-- cancel-event edge + cancel_event_and_enqueue_refunds RPC and therefore
-- skipping refund-job/queue creation and leaving paid registrations confirmed.
--
-- Design:
--  * Direct client roles (anon/authenticated) may create/update events only in
--    'draft' or 'published' status (normal organizer/admin event form flow).
--  * Lifecycle states ('cancelling', 'cancelled', 'completed') are managed only
--    by trusted server contexts: SECURITY DEFINER RPCs run as their owner
--    (current_user = postgres) and edge functions use service_role.
--  * Existing capacity/start-date/cancelled-mutation guards are unchanged.

CREATE OR REPLACE FUNCTION public.guard_event_lifecycle_transition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  -- Only direct client roles are restricted. SECURITY DEFINER functions
  -- (cancellation RPC/worker) and service_role remain authoritative.
  IF current_user IN ('anon', 'authenticated') THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.status NOT IN ('draft', 'published') THEN
        RAISE EXCEPTION 'Event lifecycle status "%" cannot be set directly; new events must be draft or published', NEW.status
          USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;

    -- UPDATE: lifecycle-owned rows are immutable to clients.
    IF OLD.status IN ('cancelling', 'cancelled', 'completed') THEN
      RAISE EXCEPTION 'Event in lifecycle status "%" cannot be modified directly; use the cancellation workflow', OLD.status
        USING ERRCODE = '42501';
    END IF;

    -- UPDATE: clients cannot move into lifecycle states.
    IF NEW.status IS DISTINCT FROM OLD.status
       AND NEW.status NOT IN ('draft', 'published') THEN
      RAISE EXCEPTION 'Event status transition to "%" must go through the cancellation workflow', NEW.status
        USING ERRCODE = '42501';
    END IF;

    IF NEW.status NOT IN ('draft', 'published') THEN
      RAISE EXCEPTION 'Event must remain in draft or published status during direct edits'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_event_lifecycle_transition ON public.events;
CREATE TRIGGER trg_guard_event_lifecycle_transition
BEFORE INSERT OR UPDATE ON public.events
FOR EACH ROW EXECUTE FUNCTION public.guard_event_lifecycle_transition();

-- Defense-in-depth: RLS policies also restrict direct client status values
-- while preserving every existing permission requirement.
ALTER POLICY events_grant_update ON public.events
  USING (
    has_community_permission(community_id, 'events.edit'::text)
  )
  WITH CHECK (
    has_community_permission(community_id, 'events.edit'::text)
    AND status IN ('draft'::text, 'published'::text)
  );

ALTER POLICY events_team_update ON public.events
  USING (
    (is_community_owner(community_id) OR is_community_team(community_id))
  )
  WITH CHECK (
    (is_community_owner(community_id) OR is_community_team(community_id))
    AND status IN ('draft'::text, 'published'::text)
  );

ALTER POLICY events_grant_insert ON public.events
  WITH CHECK (
    has_community_permission(community_id, 'events.create'::text)
    AND status IN ('draft'::text, 'published'::text)
  );

ALTER POLICY events_team_insert ON public.events
  WITH CHECK (
    (is_community_owner(community_id) OR is_community_team(community_id))
    AND status IN ('draft'::text, 'published'::text)
  );
