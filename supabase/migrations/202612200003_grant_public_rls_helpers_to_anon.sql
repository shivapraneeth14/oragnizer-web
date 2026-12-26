-- ============================================================================
-- CLUVO — Fix public (anon) reads broken by grant RLS helper execute grants
--
-- The new permissive grant policies (communities_grant_read,
-- events_grant_select, media_grant_select, ...) evaluate the permission helper
-- functions for every role that queries the table, including anon (chigzo-web
-- public pages). The helpers were only granted to authenticated/service_role,
-- so anon queries failed with:
--   42501 permission denied for function public.has_any_community_access
--
-- These helpers safely return false when auth.uid() is NULL, so granting
-- EXECUTE to anon restores public reads without exposing any protected rows.
-- ============================================================================

GRANT EXECUTE ON FUNCTION public.has_community_permission(UUID, TEXT) TO anon;
GRANT EXECUTE ON FUNCTION public.has_event_permission(UUID, TEXT) TO anon;
GRANT EXECUTE ON FUNCTION public.has_any_community_access(UUID) TO anon;
GRANT EXECUTE ON FUNCTION public.has_registration_permission(UUID, TEXT) TO anon;
