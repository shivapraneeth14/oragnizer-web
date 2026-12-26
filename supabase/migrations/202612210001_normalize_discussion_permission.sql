-- ============================================================================
-- CLUVO — Normalize existing organizer access grants:
-- Moderate discussions now requires View events (the UI hides discussion
-- moderation until View events is selected). Existing grants that already
-- include discussions.moderate get events.view added so they keep working.
-- ============================================================================

UPDATE public.organizer_access_grants
SET permissions = array_append(permissions, 'events.view'),
    updated_at = now()
WHERE 'discussions.moderate' = ANY(permissions)
  AND NOT ('events.view' = ANY(permissions));
