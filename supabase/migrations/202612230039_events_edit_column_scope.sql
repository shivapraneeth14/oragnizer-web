-- =====================================================================
-- Phase 4 — RBAC/TIX: scope organizer event-edit to authorized form fields.
-- dev + TEST only. Production untouched.
--
-- Gap: authenticated held a TABLE-level UPDATE grant on public.events, so an
-- organizer/staff with events.edit could directly rewrite system/privileged
-- columns via PostgREST — violating:
--   * TIX-08 / RBAC-6  booked_count is system-derived, never organizer-editable
--   * TIX-2            ordinary edit cannot move an event to another community
--                      (community_id)
--   * RBAC-5           actual creator is recorded (created_by)
--   * TIX-16           cannot soft-delete a published event via edit to bypass
--                      the separate deletion permission / cancellation (deleted_at)
--   * integrity        id / created_at / updated_at are not client-writable
--
-- Fix: replace the table-level grant with a column-scoped grant covering only
-- the editable event-form fields (exactly what the organizer edit payload in
-- apps/organizer-web/src/hooks/use-events.ts sends). The system write paths
-- (reserve/confirm/release/increment/decrement, cancel-event edge fn,
-- deletion) are SECURITY DEFINER / service_role and bypass column grants, so
-- they are unaffected. RLS policies (events_grant_update / events_team_update)
-- and the lifecycle/capacity guard triggers continue to apply on top.
-- anon never updates events (no RLS grants it) — its stray UPDATE is removed.
-- =====================================================================

REVOKE UPDATE ON public.events FROM anon;
REVOKE UPDATE ON public.events FROM authenticated;

GRANT UPDATE (
  title,
  description,
  image_url,
  video_url,
  category,
  start_date,
  end_date,
  location,
  latitude,
  longitude,
  capacity,
  price,
  status,
  discussion_enabled,
  discussion_restricted
) ON public.events TO authenticated;
