-- Staff with events.create could not save a draft. Saving returns the new row, so
-- the row must pass a read policy at once, but has_event_permission() looks the
-- event up in the table, where the row being inserted is not visible yet.
-- events.create is only ever granted for a whole community, so checking the row's
-- own community_id gives the same answer for every event that already exists.
-- Only that one condition changes; the other ten are as before.
ALTER POLICY events_grant_select ON public.events
  USING (
    public.has_event_permission(id, 'events.view'::text)
    OR public.has_community_permission(community_id, 'events.create'::text)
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
