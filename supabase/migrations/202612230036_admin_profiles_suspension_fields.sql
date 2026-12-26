-- =====================================================================
-- Phase 4 · Group 3 (support) — expose suspension state to the admin portal.
-- get_admin_profiles now also returns suspended_at / suspended_by /
-- suspension_reason so the admin UI can show the TRUE suspension state
-- (distinct from the deletion grace / soft-delete columns). dev + TEST only.
-- The RETURNS TABLE signature changes, so drop + recreate.
-- =====================================================================

DROP FUNCTION IF EXISTS public.get_admin_profiles(boolean, boolean, boolean);

CREATE FUNCTION public.get_admin_profiles(p_include_deleted boolean DEFAULT false, p_deleted_only boolean DEFAULT false, p_scheduled_only boolean DEFAULT false)
RETURNS TABLE(
  id uuid, email text, first_name text, last_name text, username text,
  avatar_url text, is_admin boolean, created_at timestamptz,
  deleted_at timestamptz, deletion_grace_started_at timestamptz,
  suspended_at timestamptz, suspended_by uuid, suspension_reason text
)
LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $function$
  SELECT
    p.id, p.email, p.first_name, p.last_name, p.username, p.avatar_url,
    p.is_admin, p.created_at, p.deleted_at, p.deletion_grace_started_at,
    p.suspended_at, p.suspended_by, p.suspension_reason
  FROM public.profiles p
  WHERE public.is_admin_user()
    AND (
      CASE
        WHEN p_scheduled_only THEN (p.deleted_at IS NULL AND p.deletion_grace_started_at IS NOT NULL)
        WHEN p_deleted_only THEN (p.deleted_at IS NOT NULL)
        WHEN NOT p_include_deleted THEN (p.deleted_at IS NULL AND p.deletion_grace_started_at IS NULL)
        ELSE TRUE
      END
    )
  ORDER BY p.created_at DESC;
$function$;
