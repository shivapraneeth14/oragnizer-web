-- The emergency pause for new bookings had no control in the admin dashboard.
-- The settings table stays unreadable from the browser; an administrator with a
-- second factor can read this one value.
CREATE OR REPLACE FUNCTION public.admin_get_sales_paused()
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF NOT public.is_admin_user() THEN RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501'; END IF;
  RETURN COALESCE((SELECT sales_paused FROM public.app_security_config WHERE id), false);
END $$;
REVOKE ALL ON FUNCTION public.admin_get_sales_paused() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_get_sales_paused() TO authenticated, service_role;
