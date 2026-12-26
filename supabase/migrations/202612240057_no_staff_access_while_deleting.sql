-- Accounts rule 17: scheduling an account for deletion restricts its staff
-- access, exactly as suspension does. The old session ended, but signing in
-- again gave the access back during the 30 days. Choosing to keep the account
-- restores whatever access is still valid, because the grants are not touched.
CREATE OR REPLACE FUNCTION public._organizer_operation_open(p_user_id uuid, p_community_id uuid, p_permission text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.communities c
    JOIN public.profiles u ON u.id = p_user_id
    WHERE c.id = p_community_id
      AND p_permission IN (
        'events.view','events.create','events.edit','events.cancel','check_in.scan','check_in.view',
        'members.view','members.manage','media.manage','payout.view','payout.manage','community.edit',
        'discussions.moderate','coupons.manage')
      AND u.deleted_at IS NULL AND u.suspended_at IS NULL
      AND u.deletion_grace_started_at IS NULL
      AND c.deleted_at IS NULL
      AND NOT public.is_user_suspended(c.owner_id)
      -- RBAC-16 / TIX-18: closing leaves viewing, entry and money recovery.
      AND (c.deletion_grace_started_at IS NULL OR p_permission IN (
        'events.view','events.cancel','check_in.scan','check_in.view','members.view','payout.view','payout.manage'))
      -- Permanently closed: only the owner's own records remain readable.
      AND (c.closed_at IS NULL OR (c.owner_id = p_user_id AND p_permission IN (
        'events.view','check_in.view','members.view','payout.view','payout.manage')))
  );
$function$;
