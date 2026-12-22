-- ============================================================================
-- Defect CHIGZO-H-07: honor event-scoped access grants in events RLS.
--
-- events_grant_select/update/delete previously only called
-- has_community_permission(community_id, ...), so an organizer_access_grants
-- row scoped to a specific event (event_id set) could not read or edit that
-- event directly through PostgREST (PATCH returned 200 [] with no change).
--
-- has_event_permission(event_id, permission) checks both community-level
-- permissions and event-scoped grants for that exact event. Fix #1's status
-- restriction on events_grant_update WITH CHECK is preserved.
-- ============================================================================

ALTER POLICY events_grant_select ON public.events
  USING (
    public.has_event_permission(id, 'events.view'::text)
    OR public.has_event_permission(id, 'events.create'::text)
    OR public.has_event_permission(id, 'events.edit'::text)
    OR public.has_event_permission(id, 'events.cancel'::text)
    OR public.has_event_permission(id, 'media.manage'::text)
    OR public.has_event_permission(id, 'payout.view'::text)
    OR public.has_event_permission(id, 'payout.manage'::text)
    OR public.has_event_permission(id, 'refunds.manage'::text)
    OR public.has_event_permission(id, 'discussions.moderate'::text)
    OR public.has_event_permission(id, 'check_in.scan'::text)
    OR public.has_event_permission(id, 'check_in.view'::text)
  );

ALTER POLICY events_grant_update ON public.events
  USING (
    public.has_event_permission(id, 'events.edit'::text)
  )
  WITH CHECK (
    public.has_event_permission(id, 'events.edit'::text)
    AND status IN ('draft'::text, 'published'::text)
  );

ALTER POLICY events_grant_delete ON public.events
  USING (
    public.has_event_permission(id, 'events.edit'::text)
  );
