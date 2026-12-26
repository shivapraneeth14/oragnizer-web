-- 202612230021_mfa_enforcement_config.sql
-- Phase 1 — MFA enforcement switch (persisted). Enforcement is OFF by default and is
-- turned on only via admin-mfa-enforce (which requires admin + AAL2 + enforcement_safe),
-- so the single admin can never be locked out before enrolling.

CREATE TABLE IF NOT EXISTS public.app_security_config (
  id           boolean PRIMARY KEY DEFAULT true CHECK (id),   -- singleton row
  mfa_enforced boolean NOT NULL DEFAULT false,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   uuid
);
INSERT INTO public.app_security_config (id, mfa_enforced) VALUES (true, false)
  ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.app_security_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.app_security_config FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.app_security_config TO service_role;

-- Readable by everyone (just a boolean): the login page and layout use it to decide
-- whether to force the MFA step.
CREATE OR REPLACE FUNCTION public.is_mfa_enforced()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT COALESCE((SELECT mfa_enforced FROM public.app_security_config WHERE id), false);
$fn$;
GRANT EXECUTE ON FUNCTION public.is_mfa_enforced() TO anon, authenticated, service_role;

-- Setter — service_role only (called by the admin-mfa-enforce edge function after it
-- has verified admin + AAL2 + that enforcement is safe).
CREATE OR REPLACE FUNCTION public.set_mfa_enforced(p_enabled boolean, p_actor uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  IF p_enabled AND NOT public.admin_mfa_enforcement_safe() THEN
    RAISE EXCEPTION 'cannot enforce MFA: not every admin has a verified factor and recovery codes';
  END IF;
  UPDATE public.app_security_config
     SET mfa_enforced = p_enabled, updated_at = now(), updated_by = p_actor
   WHERE id;
  RETURN p_enabled;
END $fn$;
REVOKE ALL ON FUNCTION public.set_mfa_enforced(boolean,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_mfa_enforced(boolean,uuid) TO service_role;
